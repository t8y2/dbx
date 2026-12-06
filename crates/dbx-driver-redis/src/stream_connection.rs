use combine::{
    parser::combinator::AnySendSyncPartialState,
    stream::{decoder::Decoder, PointerOffset},
};
use futures_util::StreamExt;
use redis::{aio::AsyncStream, Cmd, ConnectionAddr, ConnectionInfo, FromRedisValue, Msg, Value};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider},
    pki_types::{CertificateDer, ServerName, UnixTime},
    DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use std::{io::Cursor, sync::Arc};
use tokio::{
    io::{split, AsyncWriteExt, ReadHalf, WriteHalf},
    net::TcpStream,
};

type Transport = Box<dyn AsyncStream + Send + Sync + Unpin>;
type RespDecoder = Decoder<AnySendSyncPartialState, PointerOffset<[u8]>>;

pub fn stream_error_message(error: &redis::RedisError) -> String {
    match (error.code(), error.detail()) {
        (Some(code), Some(detail)) => format!("{code} {detail}"),
        (Some(code), None) => code.to_string(),
        _ => error.to_string(),
    }
}

pub struct RedisMonitor(MonitorConnection);

enum MonitorConnection {
    Legacy(redis::aio::Monitor),
    Explicit { transport: Transport, decoder: RespDecoder },
}

impl RedisMonitor {
    pub(super) fn legacy(monitor: redis::aio::Monitor) -> Self {
        Self(MonitorConnection::Legacy(monitor))
    }

    pub(super) async fn open(
        info: ConnectionInfo,
        certificates: Option<redis::TlsCertificates>,
    ) -> Result<Self, String> {
        let (mut transport, mut decoder) = open_authenticated_transport(info, certificates).await?;
        command(&mut decoder, &mut transport, &redis::cmd("MONITOR")).await?;
        Ok(Self(MonitorConnection::Explicit { transport, decoder }))
    }

    pub async fn next_message(&mut self) -> Result<String, String> {
        match &mut self.0 {
            MonitorConnection::Legacy(monitor) => {
                monitor.on_message::<String>().next().await.ok_or_else(|| "Redis MONITOR connection closed".to_string())
            }
            MonitorConnection::Explicit { transport, decoder } => redis::parse_redis_value_async(decoder, transport)
                .await
                .and_then(Value::extract_error)
                .and_then(|value| String::from_redis_value(value).map_err(Into::into))
                .map_err(|error| stream_error_message(&error)),
        }
    }
}

pub struct RedisPubSub(PubSubConnection);

enum PubSubConnection {
    Legacy(redis::aio::PubSub),
    Explicit { transport: Transport, decoder: RespDecoder },
}

impl RedisPubSub {
    pub(super) fn legacy(pubsub: redis::aio::PubSub) -> Self {
        Self(PubSubConnection::Legacy(pubsub))
    }

    pub(super) async fn open(
        info: ConnectionInfo,
        certificates: Option<redis::TlsCertificates>,
    ) -> Result<Self, String> {
        let (transport, decoder) = open_authenticated_transport(info, certificates).await?;
        Ok(Self(PubSubConnection::Explicit { transport, decoder }))
    }

    pub fn split(self) -> (RedisSubscriptionWriter, RedisSubscriptionReader) {
        match self.0 {
            PubSubConnection::Legacy(pubsub) => {
                let (sink, stream) = pubsub.split();
                (
                    RedisSubscriptionWriter(SubscriptionWriter::Legacy(sink)),
                    RedisSubscriptionReader(SubscriptionReader::Legacy(stream)),
                )
            }
            PubSubConnection::Explicit { transport, decoder } => {
                let (reader, writer) = split(transport);
                (
                    RedisSubscriptionWriter(SubscriptionWriter::Explicit(writer)),
                    RedisSubscriptionReader(SubscriptionReader::Explicit { reader, decoder }),
                )
            }
        }
    }
}

pub struct RedisSubscriptionWriter(SubscriptionWriter);

enum SubscriptionWriter {
    Legacy(redis::aio::PubSubSink),
    Explicit(WriteHalf<Transport>),
}

impl RedisSubscriptionWriter {
    pub async fn subscribe(&mut self, channel: &str) -> Result<(), String> {
        match &mut self.0 {
            SubscriptionWriter::Legacy(sink) => sink.subscribe(channel).await.map_err(|error| error.to_string()),
            SubscriptionWriter::Explicit(writer) => send_subscription(writer, "SUBSCRIBE", channel).await,
        }
    }

    pub async fn psubscribe(&mut self, pattern: &str) -> Result<(), String> {
        match &mut self.0 {
            SubscriptionWriter::Legacy(sink) => sink.psubscribe(pattern).await.map_err(|error| error.to_string()),
            SubscriptionWriter::Explicit(writer) => send_subscription(writer, "PSUBSCRIBE", pattern).await,
        }
    }

    pub async fn unsubscribe(&mut self, channel: &str) -> Result<(), String> {
        match &mut self.0 {
            SubscriptionWriter::Legacy(sink) => sink.unsubscribe(channel).await.map_err(|error| error.to_string()),
            SubscriptionWriter::Explicit(writer) => send_subscription(writer, "UNSUBSCRIBE", channel).await,
        }
    }

    pub async fn punsubscribe(&mut self, pattern: &str) -> Result<(), String> {
        match &mut self.0 {
            SubscriptionWriter::Legacy(sink) => sink.punsubscribe(pattern).await.map_err(|error| error.to_string()),
            SubscriptionWriter::Explicit(writer) => send_subscription(writer, "PUNSUBSCRIBE", pattern).await,
        }
    }
}

async fn send_subscription(writer: &mut WriteHalf<Transport>, command: &str, target: &str) -> Result<(), String> {
    writer.write_all(&redis::cmd(command).arg(target).get_packed_command()).await.map_err(|error| error.to_string())
}

pub struct RedisSubscriptionReader(SubscriptionReader);

enum SubscriptionReader {
    Legacy(redis::aio::PubSubStream),
    Explicit { reader: ReadHalf<Transport>, decoder: RespDecoder },
}

impl RedisSubscriptionReader {
    pub async fn next_message(&mut self) -> Option<redis::RedisResult<Msg>> {
        match &mut self.0 {
            SubscriptionReader::Legacy(stream) => stream.next().await.map(Ok),
            SubscriptionReader::Explicit { reader, decoder } => loop {
                match redis::parse_redis_value_async(decoder, reader).await.and_then(Value::extract_error) {
                    Ok(value) => {
                        if let Some(message) = Msg::from_owned_value(value) {
                            return Some(Ok(message));
                        }
                    }
                    Err(error) => return Some(Err(error)),
                }
            },
        }
    }
}

async fn open_authenticated_transport(
    info: ConnectionInfo,
    certificates: Option<redis::TlsCertificates>,
) -> Result<(Transport, RespDecoder), String> {
    let mut transport = open_transport(info.addr(), certificates).await?;
    let mut decoder = Decoder::new();
    let settings = info.redis_settings();
    if let Some(auth) = super::redis_auth_command(settings) {
        command(&mut decoder, &mut transport, &auth).await?;
    }
    if settings.db() != 0 {
        command(&mut decoder, &mut transport, redis::cmd("SELECT").arg(settings.db())).await?;
    }
    Ok((transport, decoder))
}

async fn command(decoder: &mut RespDecoder, transport: &mut Transport, command: &Cmd) -> Result<(), String> {
    transport.write_all(&command.get_packed_command()).await.map_err(|error| error.to_string())?;
    let reply = redis::parse_redis_value_async(decoder, transport)
        .await
        .and_then(Value::extract_error)
        .map_err(|error| stream_error_message(&error))?;
    if reply == Value::Okay {
        Ok(())
    } else {
        Err("Redis did not confirm the stream setup command".to_string())
    }
}

async fn open_transport(
    address: &ConnectionAddr,
    certificates: Option<redis::TlsCertificates>,
) -> Result<Transport, String> {
    match address {
        ConnectionAddr::Tcp(host, port) => {
            let tcp = TcpStream::connect((host.as_str(), *port)).await.map_err(|error| error.to_string())?;
            Ok(Box::new(tcp))
        }
        ConnectionAddr::TcpTls { host, port, insecure, .. } => {
            let tcp = TcpStream::connect((host.as_str(), *port)).await.map_err(|error| error.to_string())?;
            let name = ServerName::try_from(host.clone()).map_err(|error| error.to_string())?;
            let connector = tokio_rustls::TlsConnector::from(Arc::new(tls_config(certificates, *insecure)?));
            let stream = connector.connect(name, tcp).await.map_err(|error| error.to_string())?;
            Ok(Box::new(stream))
        }
        _ => Err("Redis stream requires a TCP address".to_string()),
    }
}

fn tls_config(certificates: Option<redis::TlsCertificates>, insecure: bool) -> Result<rustls::ClientConfig, String> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?;
    let mut roots = RootCertStore::empty();
    let client_tls = match certificates {
        Some(certificates) => {
            if let Some(pem) = certificates.root_cert {
                let certs = rustls_pemfile::certs(&mut Cursor::new(pem))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|error| error.to_string())?;
                if certs.is_empty() {
                    return Err("Redis CA certificate file contains no certificates".to_string());
                }
                for cert in certs {
                    roots.add(cert).map_err(|error| error.to_string())?;
                }
            } else if !insecure {
                load_system_roots(&mut roots)?;
            }
            certificates.client_tls
        }
        None => {
            if !insecure {
                load_system_roots(&mut roots)?;
            }
            None
        }
    };
    let builder = builder.with_root_certificates(roots);
    let mut config = if let Some(client) = client_tls {
        let certs = rustls_pemfile::certs(&mut Cursor::new(client.client_cert))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let key = rustls_pemfile::private_key(&mut Cursor::new(client.client_key))
            .map_err(|error| error.to_string())?
            .ok_or("Redis TLS client key is missing")?;
        builder.with_client_auth_cert(certs, key).map_err(|error| error.to_string())?
    } else {
        builder.with_no_client_auth()
    };
    if insecure {
        config.enable_sni = false;
        config.dangerous().set_certificate_verifier(Arc::new(SkipCertificateVerification(provider)));
    }
    Ok(config)
}

fn load_system_roots(roots: &mut RootCertStore) -> Result<(), String> {
    let result = rustls_native_certs::load_native_certs();
    if let Some(error) = result.errors.into_iter().next() {
        return Err(error.to_string());
    }
    for cert in result.certs {
        roots.add(cert).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Debug)]
struct SkipCertificateVerification(Arc<CryptoProvider>);

impl ServerCertVerifier for SkipCertificateVerification {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, signature, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, signature, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}
