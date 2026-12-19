//! MQTT TLS X.509 v1 服务端与 CA 证书兼容校验模块。
//!
//! `rumqttc` 依赖的 `rustls 0.22` (`rustls-webpki 0.102`) 在 `Cert::from_der` 中
//! 严格要求终端证书为 X.509 v3，导致两类场景在面对 EMQX / 旧版 OpenSSL 生成的
//! X.509 v1 服务端证书时都会直接返回 `UnsupportedCertVersion`：
//! 1. 常规证书校验模式下，`WebPkiServerVerifier::verify_server_cert` 拒绝 v1 终端证书；
//! 2. 即使开启 `tls_skip_verify`，`verify_tls12_signature` / `verify_tls13_signature`
//!    仍会调用 `webpki::EndEntityCert::try_from` 提取公钥，同样触发 `UnsupportedCertVersion`。
//!
//! 本模块保留 `WebPkiServerVerifier` 作为所有 X.509 v3 证书的首选校验路径，仅在
//! `rustls-webpki` 返回 `UnsupportedCertVersion` 且对端终端证书确为合法 X.509 v1 时
//! 走严格校验回退：完整校验证书有效期、信任链签名（支持直签与 v3 中间 CA，禁止 v1 中间 CA）、
//! CA `NameConstraints`、Subject CN 主机名/IP 匹配以及 TLS 1.2/1.3 握手签名。

use std::net::IpAddr;
use std::sync::Arc;

use chrono::NaiveDate;
use rumqttc::tokio_rustls::rustls::{
    self,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    client::WebPkiServerVerifier,
    crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider, WebPkiSupportedAlgorithms},
    pki_types::{CertificateDer, ServerName, SignatureVerificationAlgorithm, TrustAnchor, UnixTime},
    CertificateError, DigitallySignedStruct, Error, PeerMisbehaved, RootCertStore, SignatureScheme,
};

const MAX_INTERMEDIATE_DEPTH: usize = 6;
const MAX_SIGNATURE_CHECKS: usize = 100;

/// OID 2.5.4.3 (commonName)
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
/// OID 2.5.29.15 (keyUsage)
const OID_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x0f];
/// OID 2.5.29.17 (subjectAltName)
const OID_SUBJECT_ALT_NAME: &[u8] = &[0x55, 0x1d, 0x11];
/// OID 2.5.29.19 (basicConstraints)
const OID_BASIC_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x13];
/// OID 2.5.29.30 (nameConstraints)
const OID_NAME_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x1e];
/// OID 2.5.29.37 (extKeyUsage)
const OID_EXT_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x25];
/// OID 1.3.6.1.5.5.7.3.1 (id-kp-serverAuth)
const OID_EKU_SERVER_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];
/// OID 2.5.29.37.0 (anyExtendedKeyUsage)
const OID_EKU_ANY: &[u8] = &[0x55, 0x1d, 0x25, 0x00];

/// 向 `RootCertStore` 添加自定义 CA 证书；在 `rustls` 默认解析失败时，兼容显式编码
/// `[0] version = 0` 的 X.509 v1 CA 证书。
pub(super) fn add_root_certificates(store: &mut RootCertStore, certs: Vec<CertificateDer<'static>>) -> usize {
    let mut added = 0;
    for cert in certs {
        if store.add(cert.clone()).is_ok() {
            added += 1;
            continue;
        }
        if let Ok(anchor) = parse_x509_v1_trust_anchor(cert.as_ref()) {
            store.roots.push(anchor);
            added += 1;
        }
    }
    added
}

/// 构建默认严格证书校验器（X.509 v3 走 `WebPkiServerVerifier`，X.509 v1 终端证书走严格回退校验）。
pub(super) fn build_verified_server_verifier(roots: Arc<RootCertStore>) -> Result<Arc<dyn ServerCertVerifier>, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let webpki = WebPkiServerVerifier::builder_with_provider(roots.clone(), provider.clone())
        .build()
        .map_err(|e| format!("构建 MQTT TLS 证书校验器失败: {e}"))?;
    Ok(Arc::new(MqttServerCertVerifier { webpki, roots, provider }))
}

/// 构建跳过服务端证书链校验的校验器（仍会校验 TLS 1.2/1.3 握手签名，并兼容 X.509 v1 公钥提取）。
pub(super) fn build_insecure_server_verifier() -> Arc<dyn ServerCertVerifier> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Arc::new(NoCertificateVerification { provider })
}

#[derive(Debug)]
struct MqttServerCertVerifier {
    webpki: Arc<WebPkiServerVerifier>,
    roots: Arc<RootCertStore>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for MqttServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        match self.webpki.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now) {
            Ok(verified) => Ok(verified),
            Err(err) if is_unsupported_cert_version_error(&err) => {
                // 仅当终端证书本身是合法 X.509 v1 时才进入回退；v3 终端配 v1 中间 CA 或 v2/损坏证书保持原错拒绝。
                let Ok(v1_cert) = parse_x509_v1_cert(end_entity.as_ref()) else {
                    return Err(err);
                };
                verify_v1_server_cert(
                    &v1_cert,
                    intermediates,
                    server_name,
                    now,
                    &self.roots,
                    self.provider.signature_verification_algorithms.all,
                )?;
                Ok(ServerCertVerified::assertion())
            }
            Err(err) => Err(err),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature_with_v1_fallback(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature_with_v1_fallback(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

#[derive(Debug)]
struct NoCertificateVerification {
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature_with_v1_fallback(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature_with_v1_fallback(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn is_unsupported_cert_version_error(err: &Error) -> bool {
    matches!(
        err,
        Error::InvalidCertificate(CertificateError::Other(other))
            if format!("{other:?}").contains("UnsupportedCertVersion")
    )
}

pub(super) fn verify_tls12_signature_with_v1_fallback(
    message: &[u8],
    cert: &CertificateDer<'_>,
    dss: &DigitallySignedStruct,
    supported: &WebPkiSupportedAlgorithms,
) -> Result<HandshakeSignatureValid, Error> {
    match verify_tls12_signature(message, cert, dss, supported) {
        Ok(valid) => Ok(valid),
        Err(err) if is_unsupported_cert_version_error(&err) => {
            verify_tls12_v1_signature(message, cert.as_ref(), dss.scheme, dss.signature(), supported, err)
        }
        Err(err) => Err(err),
    }
}

fn verify_tls12_v1_signature(
    message: &[u8],
    cert_der: &[u8],
    scheme: SignatureScheme,
    signature: &[u8],
    supported: &WebPkiSupportedAlgorithms,
    fallback_err: Error,
) -> Result<HandshakeSignatureValid, Error> {
    let Ok(v1_cert) = parse_x509_v1_cert(cert_der) else {
        return Err(fallback_err);
    };
    let possible_algs = lookup_scheme_algorithms(supported, scheme)?;
    for alg in possible_algs {
        if alg.public_key_alg_id().as_ref() != v1_cert.spki_alg {
            continue;
        }
        return alg
            .verify_signature(v1_cert.spki_key, message, signature)
            .map(|()| HandshakeSignatureValid::assertion())
            .map_err(|_| CertificateError::BadSignature.into());
    }
    Err(CertificateError::BadSignature.into())
}

pub(super) fn verify_tls13_signature_with_v1_fallback(
    message: &[u8],
    cert: &CertificateDer<'_>,
    dss: &DigitallySignedStruct,
    supported: &WebPkiSupportedAlgorithms,
) -> Result<HandshakeSignatureValid, Error> {
    match verify_tls13_signature(message, cert, dss, supported) {
        Ok(valid) => Ok(valid),
        Err(err) if is_unsupported_cert_version_error(&err) => {
            verify_tls13_v1_signature(message, cert.as_ref(), dss.scheme, dss.signature(), supported, err)
        }
        Err(err) => Err(err),
    }
}

fn verify_tls13_v1_signature(
    message: &[u8],
    cert_der: &[u8],
    scheme: SignatureScheme,
    signature: &[u8],
    supported: &WebPkiSupportedAlgorithms,
    fallback_err: Error,
) -> Result<HandshakeSignatureValid, Error> {
    if !is_tls13_signature_scheme(scheme) {
        return Err(PeerMisbehaved::SignedHandshakeWithUnadvertisedSigScheme.into());
    }
    let Ok(v1_cert) = parse_x509_v1_cert(cert_der) else {
        return Err(fallback_err);
    };
    let alg = lookup_scheme_algorithms(supported, scheme)?[0];
    if alg.public_key_alg_id().as_ref() != v1_cert.spki_alg {
        return Err(CertificateError::BadSignature.into());
    }
    alg.verify_signature(v1_cert.spki_key, message, signature)
        .map(|()| HandshakeSignatureValid::assertion())
        .map_err(|_| CertificateError::BadSignature.into())
}

fn is_tls13_signature_scheme(scheme: SignatureScheme) -> bool {
    matches!(
        scheme,
        SignatureScheme::ECDSA_NISTP521_SHA512
            | SignatureScheme::ECDSA_NISTP384_SHA384
            | SignatureScheme::ECDSA_NISTP256_SHA256
            | SignatureScheme::RSA_PSS_SHA512
            | SignatureScheme::RSA_PSS_SHA384
            | SignatureScheme::RSA_PSS_SHA256
            | SignatureScheme::ED25519
    )
}

fn lookup_scheme_algorithms(
    supported: &WebPkiSupportedAlgorithms,
    scheme: SignatureScheme,
) -> Result<&'static [&'static dyn SignatureVerificationAlgorithm], Error> {
    supported
        .mapping
        .iter()
        .find_map(|(mapped, algs)| (*mapped == scheme && !algs.is_empty()).then_some(*algs))
        .ok_or_else(|| PeerMisbehaved::SignedHandshakeWithUnadvertisedSigScheme.into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum X509Version {
    V1,
    V3,
}

#[derive(Clone, Copy)]
struct BasicConstraints {
    is_ca: bool,
    path_len_constraint: Option<usize>,
}

struct ParsedX509Cert<'a> {
    version: X509Version,
    tbs_raw: &'a [u8],
    outer_sig_alg: &'a [u8],
    signature: &'a [u8],
    issuer: &'a [u8],
    not_before: i64,
    not_after: i64,
    subject: &'a [u8],
    spki_raw: &'a [u8],
    spki_alg: &'a [u8],
    spki_key: &'a [u8],
    basic_constraints: Option<BasicConstraints>,
    key_usage_cert_sign: Option<bool>,
    eku_allows_server_auth: Option<bool>,
    subject_alt_name: Option<&'a [u8]>,
    name_constraints: Option<&'a [u8]>,
}

fn parse_x509_v1_trust_anchor(der: &[u8]) -> Result<TrustAnchor<'static>, CertificateError> {
    let cert = parse_x509_v1_cert(der)?;
    Ok(TrustAnchor {
        subject: cert.subject.to_vec().into(),
        subject_public_key_info: cert.spki_raw.to_vec().into(),
        name_constraints: None,
    })
}

fn parse_x509_v1_cert(der: &[u8]) -> Result<ParsedX509Cert<'_>, CertificateError> {
    parse_x509_cert(der, X509Version::V1)
}

fn parse_x509_v3_intermediate(der: &[u8]) -> Result<ParsedX509Cert<'_>, CertificateError> {
    parse_x509_cert(der, X509Version::V3)
}

fn parse_x509_cert(der: &[u8], expected_version: X509Version) -> Result<ParsedX509Cert<'_>, CertificateError> {
    let mut outer = DerReader::new(der);
    let cert_seq = outer.expect_tag(0x30)?;
    outer.expect_end()?;

    let mut cert = DerReader::new(cert_seq);
    let (tbs_value, tbs_raw) = cert.expect_tag_with_raw(0x30)?;
    let outer_sig_alg = cert.expect_tag(0x30)?;
    let signature = cert.expect_bit_string_no_unused_bits()?;
    cert.expect_end()?;

    let mut tbs = DerReader::new(tbs_value);
    let version = if tbs.peek_tag() == Some(0xa0) {
        let version_wrapper = tbs.expect_tag(0xa0)?;
        let mut ver_reader = DerReader::new(version_wrapper);
        let ver_int = ver_reader.expect_tag(0x02)?;
        ver_reader.expect_end()?;
        match ver_int {
            [0x00] => X509Version::V1,
            [0x02] => X509Version::V3,
            _ => return Err(CertificateError::BadEncoding),
        }
    } else {
        X509Version::V1
    };

    if version != expected_version {
        return Err(CertificateError::BadEncoding);
    }

    // 与 rustls-webpki 一致，宽松接受非规范序列号，但要求为非空 INTEGER。
    let serial = tbs.expect_tag(0x02)?;
    if serial.is_empty() {
        return Err(CertificateError::BadEncoding);
    }

    let tbs_sig_alg = tbs.expect_tag(0x30)?;
    if tbs_sig_alg != outer_sig_alg {
        return Err(CertificateError::BadEncoding);
    }

    let issuer = tbs.expect_tag(0x30)?;
    let validity_seq = tbs.expect_tag(0x30)?;
    let (not_before, not_after) = parse_validity(validity_seq)?;
    let subject = tbs.expect_tag(0x30)?;
    let spki_raw = tbs.expect_tag(0x30)?;
    let (spki_alg, spki_key) = parse_spki_inner(spki_raw)?;

    let mut basic_constraints = None;
    let mut key_usage_cert_sign = None;
    let mut eku_allows_server_auth = None;
    let mut subject_alt_name = None;
    let mut name_constraints = None;

    match version {
        X509Version::V1 => {
            // X.509 v1 不允许携带 issuerUniqueID / subjectUniqueID / extensions。
            tbs.expect_end()?;
        }
        X509Version::V3 => {
            if !tbs.is_empty() {
                let ext_wrapper = tbs.expect_tag(0xa3)?;
                tbs.expect_end()?;
                let mut wrapper = DerReader::new(ext_wrapper);
                let exts_seq = wrapper.expect_tag(0x30)?;
                wrapper.expect_end()?;
                parse_v3_extensions(
                    exts_seq,
                    &mut basic_constraints,
                    &mut key_usage_cert_sign,
                    &mut eku_allows_server_auth,
                    &mut subject_alt_name,
                    &mut name_constraints,
                )?;
            }
        }
    }

    Ok(ParsedX509Cert {
        version,
        tbs_raw,
        outer_sig_alg,
        signature,
        issuer,
        not_before,
        not_after,
        subject,
        spki_raw,
        spki_alg,
        spki_key,
        basic_constraints,
        key_usage_cert_sign,
        eku_allows_server_auth,
        subject_alt_name,
        name_constraints,
    })
}

fn parse_spki_inner(spki_inner: &[u8]) -> Result<(&[u8], &[u8]), CertificateError> {
    let mut reader = DerReader::new(spki_inner);
    let alg = reader.expect_tag(0x30)?;
    let key = reader.expect_bit_string_no_unused_bits()?;
    reader.expect_end()?;
    Ok((alg, key))
}

fn parse_validity(validity_inner: &[u8]) -> Result<(i64, i64), CertificateError> {
    let mut reader = DerReader::new(validity_inner);
    let not_before = parse_x509_time(&mut reader)?;
    let not_after = parse_x509_time(&mut reader)?;
    reader.expect_end()?;
    Ok((not_before, not_after))
}

fn parse_x509_time(reader: &mut DerReader<'_>) -> Result<i64, CertificateError> {
    let (tag, bytes, _) = reader.read_tlv()?;
    let (year, rest) = match tag {
        // RFC 5280 §4.1.2.5.1: UTCTime 必须为 YYMMDDHHMMSSZ，50..=99 -> 19xx，00..=49 -> 20xx。
        0x17 => {
            if bytes.len() != 13 || bytes[12] != b'Z' {
                return Err(CertificateError::BadEncoding);
            }
            let yy = parse_ascii_u32(&bytes[0..2])?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy } as i32;
            (year, &bytes[2..12])
        }
        // RFC 5280 §4.1.2.5.2: GeneralizedTime 必须为 YYYYMMDDHHMMSSZ。
        0x18 => {
            if bytes.len() != 15 || bytes[14] != b'Z' {
                return Err(CertificateError::BadEncoding);
            }
            let year = parse_ascii_u32(&bytes[0..4])? as i32;
            (year, &bytes[4..14])
        }
        _ => return Err(CertificateError::BadEncoding),
    };

    let month = parse_ascii_u32(&rest[0..2])?;
    let day = parse_ascii_u32(&rest[2..4])?;
    let hour = parse_ascii_u32(&rest[4..6])?;
    let minute = parse_ascii_u32(&rest[6..8])?;
    let second = parse_ascii_u32(&rest[8..10])?;

    let date = NaiveDate::from_ymd_opt(year, month, day).ok_or(CertificateError::BadEncoding)?;
    let datetime = date.and_hms_opt(hour, minute, second).ok_or(CertificateError::BadEncoding)?;
    Ok(datetime.and_utc().timestamp())
}

fn parse_ascii_u32(bytes: &[u8]) -> Result<u32, CertificateError> {
    let mut value = 0u32;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return Err(CertificateError::BadEncoding);
        }
        value = value * 10 + u32::from(byte - b'0');
    }
    Ok(value)
}

fn check_validity_window(cert: &ParsedX509Cert<'_>, now: UnixTime) -> Result<(), Error> {
    if cert.not_before > cert.not_after {
        return Err(CertificateError::Expired.into());
    }
    let now_secs = i64::try_from(now.as_secs()).map_err(|_| CertificateError::Expired)?;
    if now_secs < cert.not_before {
        return Err(CertificateError::NotValidYet.into());
    }
    if now_secs > cert.not_after {
        return Err(CertificateError::Expired.into());
    }
    Ok(())
}

fn parse_v3_extensions<'a>(
    exts_seq: &'a [u8],
    basic_constraints: &mut Option<BasicConstraints>,
    key_usage_cert_sign: &mut Option<bool>,
    eku_allows_server_auth: &mut Option<bool>,
    subject_alt_name: &mut Option<&'a [u8]>,
    name_constraints: &mut Option<&'a [u8]>,
) -> Result<(), CertificateError> {
    let mut reader = DerReader::new(exts_seq);
    if reader.is_empty() {
        return Err(CertificateError::BadEncoding);
    }

    let mut seen_oids: Vec<&'a [u8]> = Vec::new();
    while !reader.is_empty() {
        let ext_seq = reader.expect_tag(0x30)?;
        let mut ext = DerReader::new(ext_seq);
        let oid = ext.expect_tag(0x06)?;
        if seen_oids.contains(&oid) {
            return Err(CertificateError::BadEncoding);
        }
        seen_oids.push(oid);

        let critical = if ext.peek_tag() == Some(0x01) {
            let val = ext.expect_tag(0x01)?;
            match val {
                [0xff] => true,
                // DER 中 DEFAULT FALSE 不应显式编码，遇到非法值直接拒绝。
                _ => return Err(CertificateError::BadEncoding),
            }
        } else {
            false
        };
        let extn_value = ext.expect_tag(0x04)?;
        ext.expect_end()?;

        match oid {
            OID_BASIC_CONSTRAINTS => {
                *basic_constraints = Some(parse_basic_constraints(extn_value)?);
            }
            OID_KEY_USAGE => {
                *key_usage_cert_sign = Some(parse_key_usage_cert_sign(extn_value)?);
            }
            OID_EXT_KEY_USAGE => {
                *eku_allows_server_auth = Some(parse_eku_allows_server_auth(extn_value)?);
            }
            OID_SUBJECT_ALT_NAME => {
                let mut san_reader = DerReader::new(extn_value);
                let san_seq = san_reader.expect_tag(0x30)?;
                san_reader.expect_end()?;
                *subject_alt_name = Some(san_seq);
            }
            OID_NAME_CONSTRAINTS => {
                let mut nc_reader = DerReader::new(extn_value);
                let nc_seq = nc_reader.expect_tag(0x30)?;
                nc_reader.expect_end()?;
                *name_constraints = Some(nc_seq);
            }
            _ if critical => return Err(CertificateError::BadEncoding),
            _ => {}
        }
    }
    Ok(())
}

fn parse_basic_constraints(extn_value: &[u8]) -> Result<BasicConstraints, CertificateError> {
    let mut outer = DerReader::new(extn_value);
    let seq = outer.expect_tag(0x30)?;
    outer.expect_end()?;

    let mut reader = DerReader::new(seq);
    let is_ca = if reader.peek_tag() == Some(0x01) {
        match reader.expect_tag(0x01)? {
            [0xff] => true,
            [0x00] => false,
            _ => return Err(CertificateError::BadEncoding),
        }
    } else {
        false
    };

    let path_len_constraint = if !reader.is_empty() {
        let bytes = reader.expect_tag(0x02)?;
        if bytes.is_empty() || (bytes[0] & 0x80) != 0 || bytes.len() > std::mem::size_of::<usize>() {
            return Err(CertificateError::BadEncoding);
        }
        let mut value = 0usize;
        for &byte in bytes {
            value = (value << 8) | usize::from(byte);
        }
        Some(value)
    } else {
        None
    };

    reader.expect_end()?;
    Ok(BasicConstraints { is_ca, path_len_constraint })
}

fn parse_key_usage_cert_sign(extn_value: &[u8]) -> Result<bool, CertificateError> {
    let mut reader = DerReader::new(extn_value);
    let bits = reader.expect_tag(0x03)?;
    reader.expect_end()?;
    let (&unused_bits, data) = bits.split_first().ok_or(CertificateError::BadEncoding)?;
    if unused_bits > 7 || (data.is_empty() && unused_bits != 0) {
        return Err(CertificateError::BadEncoding);
    }
    // RFC 5280 §4.2.1.3: keyCertSign 为第 5 位（MSB 起始，对应首字节 0x04）。
    let has_bit5 = match data {
        [] => false,
        [first] => unused_bits <= 2 && (first & 0x04) != 0,
        [first, ..] => (first & 0x04) != 0,
    };
    Ok(has_bit5)
}

fn parse_eku_allows_server_auth(extn_value: &[u8]) -> Result<bool, CertificateError> {
    let mut outer = DerReader::new(extn_value);
    let seq = outer.expect_tag(0x30)?;
    outer.expect_end()?;

    let mut reader = DerReader::new(seq);
    if reader.is_empty() {
        return Err(CertificateError::BadEncoding);
    }
    while !reader.is_empty() {
        let oid = reader.expect_tag(0x06)?;
        if oid == OID_EKU_SERVER_AUTH || oid == OID_EKU_ANY {
            return Ok(true);
        }
    }
    Ok(false)
}

fn verify_v1_server_cert(
    end_entity: &ParsedX509Cert<'_>,
    intermediates: &[CertificateDer<'_>],
    server_name: &ServerName<'_>,
    now: UnixTime,
    roots: &RootCertStore,
    supported_algs: &[&dyn SignatureVerificationAlgorithm],
) -> Result<(), Error> {
    debug_assert!(end_entity.version == X509Version::V1);
    check_validity_window(end_entity, now)?;

    let leaf_cns = extract_common_names(end_entity.subject)?;
    let mut visited = vec![(end_entity.subject, end_entity.spki_raw)];
    let mut path_sans: Vec<&[u8]> = Vec::new();
    let mut remaining_sig_checks = MAX_SIGNATURE_CHECKS;

    verify_chain_to_root(
        end_entity,
        &leaf_cns,
        server_name,
        intermediates,
        roots,
        now,
        supported_algs,
        0,
        &mut visited,
        &mut path_sans,
        &mut remaining_sig_checks,
    )?;

    verify_server_name_against_cns(&leaf_cns, server_name)
}

#[allow(clippy::too_many_arguments)]
fn verify_chain_to_root<'a>(
    current: &ParsedX509Cert<'a>,
    leaf_cns: &[String],
    server_name: &ServerName<'_>,
    intermediates: &'a [CertificateDer<'a>],
    roots: &RootCertStore,
    now: UnixTime,
    supported_algs: &[&dyn SignatureVerificationAlgorithm],
    sub_ca_count: usize,
    visited: &mut Vec<(&'a [u8], &'a [u8])>,
    path_sans: &mut Vec<&'a [u8]>,
    remaining_sig_checks: &mut usize,
) -> Result<(), Error> {
    let mut best_error: Option<Error> = None;

    for anchor in &roots.roots {
        if anchor.subject.as_ref() != current.issuer {
            continue;
        }
        consume_signature_budget(remaining_sig_checks)?;
        match verify_cert_signature(
            supported_algs,
            anchor.subject_public_key_info.as_ref(),
            current.tbs_raw,
            current.outer_sig_alg,
            current.signature,
        ) {
            Ok(()) => {
                if let Some(nc) = anchor.name_constraints.as_ref() {
                    if let Err(err) = check_name_constraints(nc.as_ref(), server_name, leaf_cns, path_sans) {
                        best_error = Some(err);
                        continue;
                    }
                }
                return Ok(());
            }
            Err(err) => {
                best_error = Some(err);
            }
        }
    }

    if sub_ca_count >= MAX_INTERMEDIATE_DEPTH {
        return Err(best_error.unwrap_or_else(|| CertificateError::UnknownIssuer.into()));
    }

    for inter_der in intermediates {
        let Ok(inter) = parse_x509_v3_intermediate(inter_der.as_ref()) else {
            continue;
        };
        if inter.subject != current.issuer {
            continue;
        }
        if visited.iter().any(|&(subj, spki)| subj == inter.subject && spki == inter.spki_raw) {
            continue;
        }
        let Some(bc) = inter.basic_constraints else {
            continue;
        };
        if !bc.is_ca || bc.path_len_constraint.is_some_and(|max_len| sub_ca_count > max_len) {
            continue;
        }
        if inter.key_usage_cert_sign == Some(false) || inter.eku_allows_server_auth == Some(false) {
            continue;
        }
        if let Err(err) = check_validity_window(&inter, now) {
            best_error.get_or_insert(err);
            continue;
        }

        consume_signature_budget(remaining_sig_checks)?;
        if let Err(err) = verify_cert_signature(
            supported_algs,
            inter.spki_raw,
            current.tbs_raw,
            current.outer_sig_alg,
            current.signature,
        ) {
            best_error = Some(err);
            continue;
        }

        if let Some(nc) = inter.name_constraints {
            if let Err(err) = check_name_constraints(nc, server_name, leaf_cns, path_sans) {
                best_error = Some(err);
                continue;
            }
        }

        visited.push((inter.subject, inter.spki_raw));
        let pushed_san = if let Some(san) = inter.subject_alt_name {
            path_sans.push(san);
            true
        } else {
            false
        };

        let result = verify_chain_to_root(
            &inter,
            leaf_cns,
            server_name,
            intermediates,
            roots,
            now,
            supported_algs,
            sub_ca_count + 1,
            visited,
            path_sans,
            remaining_sig_checks,
        );

        if pushed_san {
            path_sans.pop();
        }
        visited.pop();

        match result {
            Ok(()) => return Ok(()),
            Err(err) => {
                best_error = Some(err);
            }
        }
    }

    Err(best_error.unwrap_or_else(|| CertificateError::UnknownIssuer.into()))
}

fn consume_signature_budget(remaining: &mut usize) -> Result<(), Error> {
    *remaining = remaining.checked_sub(1).ok_or_else(|| Error::InvalidCertificate(CertificateError::BadSignature))?;
    Ok(())
}

fn verify_cert_signature(
    supported_algs: &[&dyn SignatureVerificationAlgorithm],
    issuer_spki_inner: &[u8],
    tbs_raw: &[u8],
    sig_alg_inner: &[u8],
    signature: &[u8],
) -> Result<(), Error> {
    let (pub_alg, pub_key) = parse_spki_inner(issuer_spki_inner).map_err(Error::InvalidCertificate)?;
    for alg in supported_algs {
        if alg.signature_alg_id().as_ref() != sig_alg_inner || alg.public_key_alg_id().as_ref() != pub_alg {
            continue;
        }
        return alg.verify_signature(pub_key, tbs_raw, signature).map_err(|_| CertificateError::BadSignature.into());
    }
    Err(CertificateError::BadSignature.into())
}

fn extract_common_names(subject_inner: &[u8]) -> Result<Vec<String>, Error> {
    let mut cns = Vec::new();
    let mut rdn_seq = DerReader::new(subject_inner);
    while !rdn_seq.is_empty() {
        let rdn_set = rdn_seq.expect_tag(0x31).map_err(Error::InvalidCertificate)?;
        let mut rdn = DerReader::new(rdn_set);
        while !rdn.is_empty() {
            let atv_seq = rdn.expect_tag(0x30).map_err(Error::InvalidCertificate)?;
            let mut atv = DerReader::new(atv_seq);
            let oid = atv.expect_tag(0x06).map_err(Error::InvalidCertificate)?;
            let (val_tag, val_bytes, _) = atv.read_tlv().map_err(Error::InvalidCertificate)?;
            atv.expect_end().map_err(Error::InvalidCertificate)?;

            if oid == OID_COMMON_NAME {
                let decoded = decode_directory_string(val_tag, val_bytes).map_err(Error::InvalidCertificate)?;
                if decoded.contains('\0') {
                    return Err(CertificateError::BadEncoding.into());
                }
                cns.push(decoded);
            }
        }
    }
    Ok(cns)
}

fn decode_directory_string(tag: u8, bytes: &[u8]) -> Result<String, CertificateError> {
    match tag {
        // UTF8String / PrintableString / IA5String
        0x0c | 0x13 | 0x16 => std::str::from_utf8(bytes).map(str::to_owned).map_err(|_| CertificateError::BadEncoding),
        // TeletexString / T61String（仅接受 ASCII 子集，避免歧义编码绕过）
        0x14 if bytes.is_ascii() => {
            std::str::from_utf8(bytes).map(str::to_owned).map_err(|_| CertificateError::BadEncoding)
        }
        // BMPString (UCS-2 / UTF-16BE)
        0x1e => {
            let (pairs, remainder) = bytes.as_chunks::<2>();
            if !remainder.is_empty() {
                return Err(CertificateError::BadEncoding);
            }
            let units = pairs.iter().map(|&pair| u16::from_be_bytes(pair));
            char::decode_utf16(units).collect::<Result<String, _>>().map_err(|_| CertificateError::BadEncoding)
        }
        _ => Err(CertificateError::BadEncoding),
    }
}

fn verify_server_name_against_cns(cns: &[String], server_name: &ServerName<'_>) -> Result<(), Error> {
    let matched = match server_name {
        ServerName::DnsName(dns) => {
            let reference = dns.as_ref().strip_suffix('.').unwrap_or(dns.as_ref());
            cns.iter().any(|cn| dns_cn_matches(cn, reference))
        }
        ServerName::IpAddress(ip) => {
            let target = IpAddr::from(*ip);
            cns.iter().any(|cn| cn.parse::<IpAddr>().ok() == Some(target))
        }
        _ => false,
    };

    if matched {
        Ok(())
    } else {
        Err(CertificateError::NotValidForName.into())
    }
}

fn dns_cn_matches(presented: &str, reference: &str) -> bool {
    if presented.is_empty()
        || reference.is_empty()
        || !presented.is_ascii()
        || presented.starts_with('.')
        || presented.ends_with('.')
        || presented.parse::<IpAddr>().is_ok()
    {
        return false;
    }

    if let Some(suffix) = presented.strip_prefix("*.") {
        // 仅允许最左侧独立通配符，且后缀至少包含两段标签（如 *.example.com）。
        if suffix.contains('*') || !suffix.contains('.') || !is_valid_dns_labels(suffix) {
            return false;
        }
        let Some((first_label, ref_rest)) = reference.split_once('.') else {
            return false;
        };
        !first_label.is_empty() && is_valid_dns_label(first_label) && ref_rest.eq_ignore_ascii_case(suffix)
    } else {
        !presented.contains('*') && is_valid_dns_labels(presented) && presented.eq_ignore_ascii_case(reference)
    }
}

fn is_valid_dns_labels(host: &str) -> bool {
    !host.is_empty() && host.split('.').all(is_valid_dns_label)
}

fn is_valid_dns_label(label: &str) -> bool {
    !label.is_empty()
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check_name_constraints(
    nc_inner: &[u8],
    server_name: &ServerName<'_>,
    leaf_cns: &[String],
    path_sans: &[&[u8]],
) -> Result<(), Error> {
    let mut reader = DerReader::new(nc_inner);
    let permitted = if reader.peek_tag() == Some(0xa0) {
        Some(reader.expect_tag(0xa0).map_err(Error::InvalidCertificate)?)
    } else {
        None
    };
    let excluded = if reader.peek_tag() == Some(0xa1) {
        Some(reader.expect_tag(0xa1).map_err(Error::InvalidCertificate)?)
    } else {
        None
    };
    reader.expect_end().map_err(Error::InvalidCertificate)?;

    let mut dns_names: Vec<String> = Vec::new();
    let mut ip_addrs: Vec<IpAddr> = Vec::new();
    match server_name {
        ServerName::DnsName(dns) => dns_names.push(dns.as_ref().strip_suffix('.').unwrap_or(dns.as_ref()).to_owned()),
        ServerName::IpAddress(ip) => ip_addrs.push(IpAddr::from(*ip)),
        _ => {}
    }
    for cn in leaf_cns {
        if let Ok(ip) = cn.parse::<IpAddr>() {
            if !ip_addrs.contains(&ip) {
                ip_addrs.push(ip);
            }
        } else if !cn.is_empty() && !dns_names.iter().any(|existing| existing.eq_ignore_ascii_case(cn)) {
            dns_names.push(cn.clone());
        }
    }
    for &san_seq in path_sans {
        let mut san = DerReader::new(san_seq);
        while !san.is_empty() {
            let (tag, value, _) = san.read_tlv().map_err(Error::InvalidCertificate)?;
            match tag {
                0x82 => {
                    if let Ok(dns) = std::str::from_utf8(value) {
                        dns_names.push(dns.to_owned());
                    }
                }
                0x87 => {
                    if let Some(ip) = parse_san_ip_bytes(value) {
                        ip_addrs.push(ip);
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(permitted_bytes) = permitted {
        let mut has_dns_constraint = false;
        let mut dns_matched = vec![false; dns_names.len()];
        let mut has_ip_constraint = false;
        let mut ip_matched = vec![false; ip_addrs.len()];

        for (tag, base) in parse_general_subtrees(permitted_bytes)? {
            match tag {
                0x82 => {
                    has_dns_constraint = true;
                    let base_dns = std::str::from_utf8(base).map_err(|_| CertificateError::BadEncoding)?;
                    for (idx, name) in dns_names.iter().enumerate() {
                        if dns_matches_constraint(name, base_dns) {
                            dns_matched[idx] = true;
                        }
                    }
                }
                0x87 => {
                    has_ip_constraint = true;
                    for (idx, &ip) in ip_addrs.iter().enumerate() {
                        if ip_matches_constraint(ip, base)? {
                            ip_matched[idx] = true;
                        }
                    }
                }
                // 与 rustls-webpki 一致：保守拒绝 directoryName NameConstraints（每张证书都有 Subject DN）。
                0xa4 => return Err(CertificateError::NotValidForName.into()),
                _ => {}
            }
        }
        if (has_dns_constraint && dns_matched.iter().any(|&ok| !ok))
            || (has_ip_constraint && ip_matched.iter().any(|&ok| !ok))
        {
            return Err(CertificateError::NotValidForName.into());
        }
    }

    if let Some(excluded_bytes) = excluded {
        for (tag, base) in parse_general_subtrees(excluded_bytes)? {
            match tag {
                0x82 => {
                    let base_dns = std::str::from_utf8(base).map_err(|_| CertificateError::BadEncoding)?;
                    if dns_names.iter().any(|name| dns_matches_constraint(name, base_dns)) {
                        return Err(CertificateError::NotValidForName.into());
                    }
                }
                0x87 => {
                    for &ip in &ip_addrs {
                        if ip_matches_constraint(ip, base)? {
                            return Err(CertificateError::NotValidForName.into());
                        }
                    }
                }
                0xa4 => return Err(CertificateError::NotValidForName.into()),
                _ => {}
            }
        }
    }

    Ok(())
}

fn parse_general_subtrees(bytes: &[u8]) -> Result<Vec<(u8, &[u8])>, Error> {
    let mut subtrees = Vec::new();
    let mut reader = DerReader::new(bytes);
    while !reader.is_empty() {
        let subtree_seq = reader.expect_tag(0x30).map_err(Error::InvalidCertificate)?;
        let mut subtree = DerReader::new(subtree_seq);
        let (tag, value, _) = subtree.read_tlv().map_err(Error::InvalidCertificate)?;
        // RFC 5280 §4.2.1.10: minimum/maximum 必须缺省。
        subtree.expect_end().map_err(Error::InvalidCertificate)?;
        subtrees.push((tag, value));
    }
    Ok(subtrees)
}

fn dns_matches_constraint(name: &str, constraint: &str) -> bool {
    if constraint.is_empty() {
        return true;
    }
    let name = name.strip_suffix('.').unwrap_or(name);
    let (is_wildcard, normalized) = match name.strip_prefix("*.") {
        Some(rest) => (true, rest),
        None => (false, name),
    };
    if let Some(dot_suffix) = constraint.strip_prefix('.') {
        if is_wildcard && normalized.eq_ignore_ascii_case(dot_suffix) {
            return true;
        }
        normalized.len() > dot_suffix.len()
            && normalized.as_bytes()[normalized.len() - dot_suffix.len() - 1] == b'.'
            && normalized[normalized.len() - dot_suffix.len()..].eq_ignore_ascii_case(dot_suffix)
    } else if normalized.eq_ignore_ascii_case(constraint) {
        true
    } else {
        normalized.len() > constraint.len()
            && normalized.as_bytes()[normalized.len() - constraint.len() - 1] == b'.'
            && normalized[normalized.len() - constraint.len()..].eq_ignore_ascii_case(constraint)
    }
}

fn parse_san_ip_bytes(bytes: &[u8]) -> Option<IpAddr> {
    match bytes.len() {
        4 => Some(IpAddr::V4(std::net::Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]))),
        16 => {
            let octets: [u8; 16] = bytes.try_into().ok()?;
            Some(IpAddr::V6(std::net::Ipv6Addr::from(octets)))
        }
        _ => None,
    }
}

fn ip_matches_constraint(ip: IpAddr, constraint: &[u8]) -> Result<bool, Error> {
    match (ip, constraint.len()) {
        (IpAddr::V4(v4), 8) => {
            let addr = v4.octets();
            Ok((0..4).all(|i| (addr[i] & constraint[i + 4]) == (constraint[i] & constraint[i + 4])))
        }
        (IpAddr::V6(v6), 32) => {
            let addr = v6.octets();
            Ok((0..16).all(|i| (addr[i] & constraint[i + 16]) == (constraint[i] & constraint[i + 16])))
        }
        (_, 8 | 32) => Ok(false),
        _ => Err(CertificateError::BadEncoding.into()),
    }
}

struct DerReader<'a>(&'a [u8]);

impl<'a> DerReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self(bytes)
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn peek_tag(&self) -> Option<u8> {
        self.0.first().copied()
    }

    fn expect_end(&self) -> Result<(), CertificateError> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(CertificateError::BadEncoding)
        }
    }

    fn read_tlv(&mut self) -> Result<(u8, &'a [u8], &'a [u8]), CertificateError> {
        let tag = *self.0.first().ok_or(CertificateError::BadEncoding)?;
        let first_len = *self.0.get(1).ok_or(CertificateError::BadEncoding)?;
        let (header_len, content_len) = if first_len < 0x80 {
            (2usize, usize::from(first_len))
        } else if first_len == 0x80 || first_len == 0xff {
            return Err(CertificateError::BadEncoding);
        } else {
            let len_octets = usize::from(first_len & 0x7f);
            if len_octets == 0 || len_octets > 4 {
                return Err(CertificateError::BadEncoding);
            }
            let len_bytes = self.0.get(2..2 + len_octets).ok_or(CertificateError::BadEncoding)?;
            if len_bytes[0] == 0 {
                return Err(CertificateError::BadEncoding);
            }
            let mut content_len = 0usize;
            for &byte in len_bytes {
                content_len = (content_len << 8) | usize::from(byte);
            }
            if content_len < 0x80 {
                return Err(CertificateError::BadEncoding);
            }
            (2 + len_octets, content_len)
        };

        let total_len = header_len.checked_add(content_len).ok_or(CertificateError::BadEncoding)?;
        let full = self.0.get(..total_len).ok_or(CertificateError::BadEncoding)?;
        let value = &full[header_len..];
        self.0 = &self.0[total_len..];
        Ok((tag, value, full))
    }

    fn expect_tag(&mut self, expected: u8) -> Result<&'a [u8], CertificateError> {
        let (tag, value, _) = self.read_tlv()?;
        if tag != expected {
            return Err(CertificateError::BadEncoding);
        }
        Ok(value)
    }

    fn expect_tag_with_raw(&mut self, expected: u8) -> Result<(&'a [u8], &'a [u8]), CertificateError> {
        let (tag, value, raw) = self.read_tlv()?;
        if tag != expected {
            return Err(CertificateError::BadEncoding);
        }
        Ok((value, raw))
    }

    fn expect_bit_string_no_unused_bits(&mut self) -> Result<&'a [u8], CertificateError> {
        let value = self.expect_tag(0x03)?;
        let (&unused_bits, rest) = value.split_first().ok_or(CertificateError::BadEncoding)?;
        if unused_bits != 0 {
            return Err(CertificateError::BadEncoding);
        }
        Ok(rest)
    }
}

#[cfg(test)]
pub(super) mod test_helpers {
    use aws_lc_rs::encoding::{AsDer, Pkcs8V1Der};
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::rsa::{self, KeySize};
    use aws_lc_rs::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING, RSA_PKCS1_SHA256};

    /// OID 1.2.840.10045.2.1 (id-ecPublicKey)
    const OID_EC_PUBLIC_KEY: &[u8] = &[0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
    /// OID 1.2.840.10045.3.1.7 (prime256v1)
    const OID_PRIME256V1: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
    /// OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
    const OID_ECDSA_WITH_SHA256: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
    /// OID 1.2.840.113549.1.1.1 (rsaEncryption)
    const OID_RSA_ENCRYPTION: &[u8] = &[0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
    /// OID 1.2.840.113549.1.1.11 (sha256WithRSAEncryption)
    const OID_RSA_WITH_SHA256: &[u8] = &[0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
    /// OID 2.5.4.3 (commonName)
    const OID_CN_TLV: &[u8] = &[0x06, 0x03, 0x55, 0x04, 0x03];
    /// OID 2.5.4.10 (organizationName)
    const OID_ORG_TLV: &[u8] = &[0x06, 0x03, 0x55, 0x04, 0x0a];

    pub enum TestSigner {
        EcP256(EcdsaKeyPair),
        Rsa2048(rsa::KeyPair),
    }

    impl TestSigner {
        pub fn generate_p256() -> Self {
            Self::EcP256(EcdsaKeyPair::generate(&ECDSA_P256_SHA256_ASN1_SIGNING).unwrap())
        }

        pub fn generate_rsa2048() -> Self {
            Self::Rsa2048(rsa::KeyPair::generate(KeySize::Rsa2048).unwrap())
        }

        pub fn pkcs8_der(&self) -> Vec<u8> {
            match self {
                Self::EcP256(kp) => kp.to_pkcs8v1().unwrap().as_ref().to_vec(),
                Self::Rsa2048(kp) => {
                    let der: Pkcs8V1Der<'static> = kp.as_der().unwrap();
                    der.as_ref().to_vec()
                }
            }
        }

        pub fn spki_der(&self) -> Vec<u8> {
            match self {
                Self::EcP256(kp) => {
                    let alg = der_sequence(&[OID_EC_PUBLIC_KEY, OID_PRIME256V1]);
                    let key = der_bit_string(kp.public_key().as_ref());
                    der_sequence(&[&alg, &key])
                }
                Self::Rsa2048(kp) => {
                    let alg = der_sequence(&[OID_RSA_ENCRYPTION, &[0x05, 0x00]]);
                    let key = der_bit_string(kp.public_key().as_ref());
                    der_sequence(&[&alg, &key])
                }
            }
        }

        pub fn sig_alg_der(&self) -> Vec<u8> {
            match self {
                Self::EcP256(_) => der_sequence(&[OID_ECDSA_WITH_SHA256]),
                Self::Rsa2048(_) => der_sequence(&[OID_RSA_WITH_SHA256, &[0x05, 0x00]]),
            }
        }

        pub fn sign(&self, message: &[u8]) -> Vec<u8> {
            let rng = SystemRandom::new();
            match self {
                Self::EcP256(kp) => kp.sign(&rng, message).unwrap().as_ref().to_vec(),
                Self::Rsa2048(kp) => {
                    let mut sig = vec![0u8; kp.public_modulus_len()];
                    kp.sign(&RSA_PKCS1_SHA256, &rng, message, &mut sig).unwrap();
                    sig
                }
            }
        }
    }

    #[derive(Clone, Copy)]
    pub enum CertVersionEncoding {
        V1Implicit,
        V1Explicit,
        V2Explicit,
        V3,
    }

    pub struct CertSpec<'a> {
        pub version: CertVersionEncoding,
        pub serial: u8,
        pub issuer_name: Vec<u8>,
        pub subject_name: Vec<u8>,
        pub not_before: Vec<u8>,
        pub not_after: Vec<u8>,
        pub subject_spki: &'a [u8],
        pub extensions: Vec<Vec<u8>>,
    }

    pub fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(content.len() + 5);
        out.push(tag);
        let len = content.len();
        if len < 0x80 {
            out.push(len as u8);
        } else if len <= 0xff {
            out.push(0x81);
            out.push(len as u8);
        } else {
            out.push(0x82);
            out.push((len >> 8) as u8);
            out.push((len & 0xff) as u8);
        }
        out.extend_from_slice(content);
        out
    }

    pub fn der_sequence(parts: &[&[u8]]) -> Vec<u8> {
        let mut body = Vec::new();
        for part in parts {
            body.extend_from_slice(part);
        }
        der_tlv(0x30, &body)
    }

    pub fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
        let mut body = Vec::with_capacity(bytes.len() + 1);
        body.push(0x00);
        body.extend_from_slice(bytes);
        der_tlv(0x03, &body)
    }

    pub fn utc_time(s: &str) -> Vec<u8> {
        der_tlv(0x17, s.as_bytes())
    }

    pub fn generalized_time(s: &str) -> Vec<u8> {
        der_tlv(0x18, s.as_bytes())
    }

    pub fn name_with_cn(cn: &str) -> Vec<u8> {
        name_with_cn_tag(0x0c, cn.as_bytes())
    }

    pub fn name_with_cn_tag(tag: u8, cn_bytes: &[u8]) -> Vec<u8> {
        let cn_attr = der_sequence(&[OID_CN_TLV, &der_tlv(tag, cn_bytes)]);
        let rdn = der_tlv(0x31, &cn_attr);
        der_sequence(&[&rdn])
    }

    pub fn name_with_org_only(org: &str) -> Vec<u8> {
        let org_attr = der_sequence(&[OID_ORG_TLV, &der_tlv(0x0c, org.as_bytes())]);
        let rdn = der_tlv(0x31, &org_attr);
        der_sequence(&[&rdn])
    }

    pub fn ext_raw(oid_bytes: &[u8], critical: bool, value_der: &[u8]) -> Vec<u8> {
        let oid = der_tlv(0x06, oid_bytes);
        let crit = [0x01u8, 0x01, 0xff];
        let val = der_tlv(0x04, value_der);
        if critical {
            der_sequence(&[&oid, &crit, &val])
        } else {
            der_sequence(&[&oid, &val])
        }
    }

    pub fn ext_basic_constraints(is_ca: bool, path_len: Option<u8>, critical: bool) -> Vec<u8> {
        let mut parts: Vec<Vec<u8>> = Vec::new();
        if is_ca {
            parts.push(vec![0x01, 0x01, 0xff]);
        }
        if let Some(len) = path_len {
            parts.push(vec![0x02, 0x01, len]);
        }
        let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
        let bc = der_sequence(&refs);
        ext_raw(super::OID_BASIC_CONSTRAINTS, critical, &bc)
    }

    pub fn ext_key_usage(first_byte: u8, unused_bits: u8, critical: bool) -> Vec<u8> {
        let ku = der_tlv(0x03, &[unused_bits, first_byte]);
        ext_raw(super::OID_KEY_USAGE, critical, &ku)
    }

    pub fn ext_eku(oids: &[&[u8]], critical: bool) -> Vec<u8> {
        let items: Vec<Vec<u8>> = oids.iter().map(|oid| der_tlv(0x06, oid)).collect();
        let refs: Vec<&[u8]> = items.iter().map(Vec::as_slice).collect();
        let eku = der_sequence(&refs);
        ext_raw(super::OID_EXT_KEY_USAGE, critical, &eku)
    }

    pub fn ext_san_dns(dns: &str) -> Vec<u8> {
        let gn = der_tlv(0x82, dns.as_bytes());
        let san = der_sequence(&[&gn]);
        ext_raw(super::OID_SUBJECT_ALT_NAME, false, &san)
    }

    pub fn ext_san_ipv4(octets: [u8; 4]) -> Vec<u8> {
        let gn = der_tlv(0x87, &octets);
        let san = der_sequence(&[&gn]);
        ext_raw(super::OID_SUBJECT_ALT_NAME, false, &san)
    }

    pub fn ext_name_constraints(permitted: &[Vec<u8>], excluded: &[Vec<u8>]) -> Vec<u8> {
        let mut parts: Vec<Vec<u8>> = Vec::new();
        if !permitted.is_empty() {
            let subtrees: Vec<Vec<u8>> = permitted.iter().map(|gn| der_sequence(&[gn])).collect();
            let mut body = Vec::new();
            for st in &subtrees {
                body.extend_from_slice(st);
            }
            parts.push(der_tlv(0xa0, &body));
        }
        if !excluded.is_empty() {
            let subtrees: Vec<Vec<u8>> = excluded.iter().map(|gn| der_sequence(&[gn])).collect();
            let mut body = Vec::new();
            for st in &subtrees {
                body.extend_from_slice(st);
            }
            parts.push(der_tlv(0xa1, &body));
        }
        let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
        let nc = der_sequence(&refs);
        ext_raw(super::OID_NAME_CONSTRAINTS, true, &nc)
    }

    pub fn build_signed_cert(spec: &CertSpec<'_>, issuer_signer: &TestSigner) -> Vec<u8> {
        let sig_alg = issuer_signer.sig_alg_der();
        let serial = [0x02u8, 0x01, spec.serial];
        let validity = der_sequence(&[&spec.not_before, &spec.not_after]);
        let mut tbs_parts: Vec<Vec<u8>> = Vec::new();
        match spec.version {
            CertVersionEncoding::V1Implicit => {}
            CertVersionEncoding::V1Explicit => tbs_parts.push(der_tlv(0xa0, &[0x02, 0x01, 0x00])),
            CertVersionEncoding::V2Explicit => tbs_parts.push(der_tlv(0xa0, &[0x02, 0x01, 0x01])),
            CertVersionEncoding::V3 => tbs_parts.push(der_tlv(0xa0, &[0x02, 0x01, 0x02])),
        }
        tbs_parts.push(serial.to_vec());
        tbs_parts.push(sig_alg.clone());
        tbs_parts.push(spec.issuer_name.clone());
        tbs_parts.push(validity);
        tbs_parts.push(spec.subject_name.clone());
        tbs_parts.push(spec.subject_spki.to_vec());
        if !spec.extensions.is_empty() {
            let ext_refs: Vec<&[u8]> = spec.extensions.iter().map(Vec::as_slice).collect();
            let exts_seq = der_sequence(&ext_refs);
            tbs_parts.push(der_tlv(0xa3, &exts_seq));
        }
        let tbs_refs: Vec<&[u8]> = tbs_parts.iter().map(Vec::as_slice).collect();
        let tbs = der_sequence(&tbs_refs);
        let signature = issuer_signer.sign(&tbs);
        let sig_bits = der_bit_string(&signature);
        der_sequence(&[&tbs, &sig_alg, &sig_bits])
    }

    pub fn valid_now_unix() -> rumqttc::tokio_rustls::rustls::pki_types::UnixTime {
        // 2026-06-01T00:00:00Z
        rumqttc::tokio_rustls::rustls::pki_types::UnixTime::since_unix_epoch(std::time::Duration::from_secs(
            1_780_272_000,
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{RSA_PKCS1_SHA256, RSA_PSS_SHA256};

    use super::test_helpers::*;
    use super::*;

    fn root_store_from_ders(ders: &[Vec<u8>]) -> Arc<RootCertStore> {
        let mut store = RootCertStore::empty();
        let added = add_root_certificates(&mut store, ders.iter().map(|d| CertificateDer::from(d.clone())).collect());
        assert_eq!(added, ders.len(), "所有测试 CA 证书都应成功加入 RootCertStore");
        Arc::new(store)
    }

    fn make_v3_ca(signer: &TestSigner, cn: &str, extra_exts: Vec<Vec<u8>>) -> Vec<u8> {
        let mut extensions = vec![ext_basic_constraints(true, None, true), ext_key_usage(0x04, 2, true)];
        extensions.extend(extra_exts);
        build_signed_cert(
            &CertSpec {
                version: CertVersionEncoding::V3,
                serial: 1,
                issuer_name: name_with_cn(cn),
                subject_name: name_with_cn(cn),
                not_before: utc_time("240101000000Z"),
                not_after: utc_time("491231235959Z"),
                subject_spki: &signer.spki_der(),
                extensions,
            },
            signer,
        )
    }

    fn make_v1_leaf(
        version: CertVersionEncoding,
        issuer_cn: &str,
        subject_name: Vec<u8>,
        subject_signer: &TestSigner,
        issuer_signer: &TestSigner,
        not_before: Vec<u8>,
        not_after: Vec<u8>,
    ) -> Vec<u8> {
        build_signed_cert(
            &CertSpec {
                version,
                serial: 2,
                issuer_name: name_with_cn(issuer_cn),
                subject_name,
                not_before,
                not_after,
                subject_spki: &subject_signer.spki_der(),
                extensions: Vec::new(),
            },
            issuer_signer,
        )
    }

    #[test]
    fn webpki_rejects_v1_server_cert_while_mqtt_verifier_accepts_trusted_v1_certs() {
        let ca_signer = TestSigner::generate_p256();
        let server_signer = TestSigner::generate_p256();
        let ca_der = make_v3_ca(&ca_signer, "dbx-test-ca", Vec::new());

        let cases = [
            ("broker.example.com", ServerName::try_from("broker.example.com").unwrap()),
            ("broker.example.com", ServerName::try_from("BROKER.EXAMPLE.COM").unwrap()),
            ("*.example.com", ServerName::try_from("mqtt.example.com").unwrap()),
            ("127.0.0.1", ServerName::try_from("127.0.0.1").unwrap()),
            ("::1", ServerName::try_from("::1").unwrap()),
        ];

        let roots = root_store_from_ders(&[ca_der]);
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let plain_webpki = WebPkiServerVerifier::builder_with_provider(roots.clone(), provider).build().unwrap();
        let mqtt_verifier = build_verified_server_verifier(roots).unwrap();

        for (cn, server_name) in cases {
            let leaf_der = make_v1_leaf(
                CertVersionEncoding::V1Implicit,
                "dbx-test-ca",
                name_with_cn(cn),
                &server_signer,
                &ca_signer,
                utc_time("240101000000Z"),
                generalized_time("20550101000000Z"),
            );
            let leaf = CertificateDer::from(leaf_der);

            let webpki_err = plain_webpki
                .verify_server_cert(&leaf, &[], &server_name, &[], valid_now_unix())
                .expect_err("复现前提：标准 WebPkiServerVerifier 应因 UnsupportedCertVersion 拒绝 v1 服务端证书");
            assert!(
                is_unsupported_cert_version_error(&webpki_err),
                "expected UnsupportedCertVersion, got {webpki_err:?}"
            );

            mqtt_verifier
                .verify_server_cert(&leaf, &[], &server_name, &[], valid_now_unix())
                .unwrap_or_else(|e| panic!("合法 v1 证书 (CN={cn}) 应通过严格校验: {e:?}"));
        }
    }

    #[test]
    fn accepts_explicit_v1_rsa_server_and_explicit_v1_rsa_ca_and_v3_intermediate_chain() {
        let root_signer = TestSigner::generate_rsa2048();
        let inter_signer = TestSigner::generate_p256();
        let leaf_signer = TestSigner::generate_rsa2048();

        // 显式 [0] version=0 编码的 v1 根 CA
        let root_ca_der = build_signed_cert(
            &CertSpec {
                version: CertVersionEncoding::V1Explicit,
                serial: 1,
                issuer_name: name_with_cn("legacy-v1-root-ca"),
                subject_name: name_with_cn("legacy-v1-root-ca"),
                not_before: utc_time("240101000000Z"),
                not_after: utc_time("491231235959Z"),
                subject_spki: &root_signer.spki_der(),
                extensions: Vec::new(),
            },
            &root_signer,
        );
        let roots = root_store_from_ders(&[root_ca_der]);
        let verifier = build_verified_server_verifier(roots).unwrap();

        // 1. 显式 v1 RSA 根 CA 直签显式 v1 RSA 服务端证书（含 PrintableString / BMPString CN）
        let bmp_cn: Vec<u8> = "emqx.local".encode_utf16().flat_map(u16::to_be_bytes).collect();
        let direct_leaf = make_v1_leaf(
            CertVersionEncoding::V1Explicit,
            "legacy-v1-root-ca",
            name_with_cn_tag(0x1e, &bmp_cn),
            &leaf_signer,
            &root_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        verifier
            .verify_server_cert(
                &CertificateDer::from(direct_leaf),
                &[],
                &ServerName::try_from("emqx.local").unwrap(),
                &[],
                valid_now_unix(),
            )
            .expect("显式 v1 RSA CA 直签的显式 v1 RSA 证书应通过校验");

        // 2. v1 根 CA -> v3 中间 CA -> v1 服务端证书
        let inter_der = build_signed_cert(
            &CertSpec {
                version: CertVersionEncoding::V3,
                serial: 3,
                issuer_name: name_with_cn("legacy-v1-root-ca"),
                subject_name: name_with_cn("v3-inter-ca"),
                not_before: utc_time("240101000000Z"),
                not_after: utc_time("491231235959Z"),
                subject_spki: &inter_signer.spki_der(),
                extensions: vec![
                    ext_basic_constraints(true, Some(0), true),
                    ext_key_usage(0x04, 2, true),
                    ext_eku(&[OID_EKU_SERVER_AUTH], false),
                ],
            },
            &root_signer,
        );
        let chained_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "v3-inter-ca",
            name_with_cn("chained.example.com"),
            &leaf_signer,
            &inter_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        verifier
            .verify_server_cert(
                &CertificateDer::from(chained_leaf),
                &[CertificateDer::from(inter_der)],
                &ServerName::try_from("chained.example.com").unwrap(),
                &[],
                valid_now_unix(),
            )
            .expect("v1 服务端证书经合法 v3 中间 CA 链接至 v1 根 CA 时应通过校验");
    }

    #[test]
    fn rejects_untrusted_tampered_expired_and_not_yet_valid_v1_certs() {
        let trusted_ca = TestSigner::generate_p256();
        let rogue_ca = TestSigner::generate_p256();
        let server_signer = TestSigner::generate_p256();
        let roots = root_store_from_ders(&[make_v3_ca(&trusted_ca, "dbx-test-ca", Vec::new())]);
        let verifier = build_verified_server_verifier(roots).unwrap();
        let server_name = ServerName::try_from("127.0.0.1").unwrap();

        // 1. 伪造 CA（即便伪造了相同的 Issuer CN）必须拒绝
        let rogue_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &rogue_ca,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        let rogue_err = verifier
            .verify_server_cert(&CertificateDer::from(rogue_leaf), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(rogue_err, Error::InvalidCertificate(CertificateError::BadSignature));

        // 2. 未知 Issuer 必须拒绝
        let unknown_issuer_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "other-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &rogue_ca,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        let unknown_err = verifier
            .verify_server_cert(&CertificateDer::from(unknown_issuer_leaf), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(unknown_err, Error::InvalidCertificate(CertificateError::UnknownIssuer));

        // 3. 篡改签名字节必须拒绝
        let mut tampered = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &trusted_ca,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        let tampered_err = verifier
            .verify_server_cert(&CertificateDer::from(tampered), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(tampered_err, Error::InvalidCertificate(CertificateError::BadSignature));

        // 4. 已过期证书必须拒绝
        let expired_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &trusted_ca,
            utc_time("200101000000Z"),
            utc_time("250101000000Z"),
        );
        let expired_err = verifier
            .verify_server_cert(&CertificateDer::from(expired_leaf), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(expired_err, Error::InvalidCertificate(CertificateError::Expired));

        // 5. 尚未生效证书必须拒绝
        let future_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &trusted_ca,
            utc_time("300101000000Z"),
            utc_time("400101000000Z"),
        );
        let future_err = verifier
            .verify_server_cert(&CertificateDer::from(future_leaf), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(future_err, Error::InvalidCertificate(CertificateError::NotValidYet));

        // 6. notBefore > notAfter 非法有效期必须拒绝
        let inverted_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("127.0.0.1"),
            &server_signer,
            &trusted_ca,
            utc_time("400101000000Z"),
            utc_time("240101000000Z"),
        );
        let inverted_err = verifier
            .verify_server_cert(&CertificateDer::from(inverted_leaf), &[], &server_name, &[], valid_now_unix())
            .unwrap_err();
        assert_eq!(inverted_err, Error::InvalidCertificate(CertificateError::Expired));
    }

    #[test]
    fn rejects_invalid_cn_hostnames_wildcards_nul_injection_and_malformed_versions() {
        let ca_signer = TestSigner::generate_p256();
        let server_signer = TestSigner::generate_p256();
        let roots = root_store_from_ders(&[make_v3_ca(&ca_signer, "dbx-test-ca", Vec::new())]);
        let verifier = build_verified_server_verifier(roots).unwrap();

        let bad_name_cases = [
            (name_with_cn("other.example.com"), ServerName::try_from("broker.example.com").unwrap()),
            (name_with_cn("127.0.0.2"), ServerName::try_from("127.0.0.1").unwrap()),
            (name_with_cn("*.example.com"), ServerName::try_from("example.com").unwrap()),
            (name_with_cn("*.example.com"), ServerName::try_from("a.b.example.com").unwrap()),
            (name_with_cn("*.com"), ServerName::try_from("example.com").unwrap()),
            (name_with_cn("*"), ServerName::try_from("localhost").unwrap()),
            (name_with_cn("m*.example.com"), ServerName::try_from("mqtt.example.com").unwrap()),
            (name_with_cn("*.0.0.1"), ServerName::try_from("127.0.0.1").unwrap()),
            (name_with_org_only("EMQX"), ServerName::try_from("broker.example.com").unwrap()),
        ];

        for (subject, server_name) in bad_name_cases {
            let leaf = make_v1_leaf(
                CertVersionEncoding::V1Implicit,
                "dbx-test-ca",
                subject,
                &server_signer,
                &ca_signer,
                utc_time("240101000000Z"),
                utc_time("491231235959Z"),
            );
            let err = verifier
                .verify_server_cert(&CertificateDer::from(leaf), &[], &server_name, &[], valid_now_unix())
                .unwrap_err();
            assert_eq!(err, Error::InvalidCertificate(CertificateError::NotValidForName));
        }

        // CN 含 NUL 字节注入必须拒绝
        let nul_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "dbx-test-ca",
            name_with_cn("broker.example.com\0.evil.com"),
            &server_signer,
            &ca_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        assert!(verifier
            .verify_server_cert(
                &CertificateDer::from(nul_leaf),
                &[],
                &ServerName::try_from("broker.example.com").unwrap(),
                &[],
                valid_now_unix(),
            )
            .is_err());

        // X.509 v2 证书不得被 v1 回退接受
        let v2_leaf = make_v1_leaf(
            CertVersionEncoding::V2Explicit,
            "dbx-test-ca",
            name_with_cn("broker.example.com"),
            &server_signer,
            &ca_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        assert!(verifier
            .verify_server_cert(
                &CertificateDer::from(v2_leaf),
                &[],
                &ServerName::try_from("broker.example.com").unwrap(),
                &[],
                valid_now_unix(),
            )
            .is_err());

        // 非法携带 [3] extensions 的 v1 证书必须拒绝
        let v1_with_ext = build_signed_cert(
            &CertSpec {
                version: CertVersionEncoding::V1Implicit,
                serial: 9,
                issuer_name: name_with_cn("dbx-test-ca"),
                subject_name: name_with_cn("broker.example.com"),
                not_before: utc_time("240101000000Z"),
                not_after: utc_time("491231235959Z"),
                subject_spki: &server_signer.spki_der(),
                extensions: vec![ext_san_dns("broker.example.com")],
            },
            &ca_signer,
        );
        assert!(verifier
            .verify_server_cert(
                &CertificateDer::from(v1_with_ext),
                &[],
                &ServerName::try_from("broker.example.com").unwrap(),
                &[],
                valid_now_unix(),
            )
            .is_err());
    }

    #[test]
    fn rejects_v1_intermediates_unqualified_v3_intermediates_and_name_constraint_violations() {
        let root_signer = TestSigner::generate_p256();
        let bad_inter_signer = TestSigner::generate_p256();
        let leaf_signer = TestSigner::generate_p256();
        let root_der = make_v3_ca(&root_signer, "root-ca", Vec::new());
        let roots = root_store_from_ders(&[root_der]);
        let verifier = build_verified_server_verifier(roots).unwrap();
        let server_name = ServerName::try_from("victim.example.com").unwrap();

        let forged_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "bad-inter",
            name_with_cn("victim.example.com"),
            &leaf_signer,
            &bad_inter_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );

        // 1. 禁止 v1 终端证书冒充中间 CA（防 BasicConstraints 提权）
        let v1_inter = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "root-ca",
            name_with_cn("bad-inter"),
            &bad_inter_signer,
            &root_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        assert!(verifier
            .verify_server_cert(
                &CertificateDer::from(forged_leaf.clone()),
                &[CertificateDer::from(v1_inter)],
                &server_name,
                &[],
                valid_now_unix(),
            )
            .is_err());

        // 2. 禁止缺少 BasicConstraints cA=true / 缺少 keyCertSign / EKU 不含 serverAuth / 未知 critical 扩展的 v3 中间证书
        let bad_v3_ext_sets = [
            vec![ext_basic_constraints(false, None, true)],
            vec![ext_key_usage(0x04, 2, true)],
            vec![ext_basic_constraints(true, None, true), ext_key_usage(0x80, 7, true)],
            vec![
                ext_basic_constraints(true, None, true),
                ext_eku(&[&[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02]], false), // clientAuth only
            ],
            vec![
                ext_basic_constraints(true, None, true),
                ext_raw(&[0x55, 0x1d, 0x3f], true, &[0x05, 0x00]), // unknown critical ext
            ],
        ];
        for exts in bad_v3_ext_sets {
            let bad_inter = build_signed_cert(
                &CertSpec {
                    version: CertVersionEncoding::V3,
                    serial: 5,
                    issuer_name: name_with_cn("root-ca"),
                    subject_name: name_with_cn("bad-inter"),
                    not_before: utc_time("240101000000Z"),
                    not_after: utc_time("491231235959Z"),
                    subject_spki: &bad_inter_signer.spki_der(),
                    extensions: exts,
                },
                &root_signer,
            );
            assert!(verifier
                .verify_server_cert(
                    &CertificateDer::from(forged_leaf.clone()),
                    &[CertificateDer::from(bad_inter)],
                    &server_name,
                    &[],
                    valid_now_unix(),
                )
                .is_err());
        }

        // 3. CA NameConstraints 必须对 v1 证书生效（permittedSubtrees & excludedSubtrees）
        let constrained_ca_der = make_v3_ca(
            &root_signer,
            "constrained-ca",
            vec![ext_name_constraints(
                &[der_tlv(0x82, b"allowed.example.com")],
                &[der_tlv(0x82, b"blocked.allowed.example.com")],
            )],
        );
        let constrained_verifier = build_verified_server_verifier(root_store_from_ders(&[constrained_ca_der])).unwrap();

        let permitted_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "constrained-ca",
            name_with_cn("mqtt.allowed.example.com"),
            &leaf_signer,
            &root_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        constrained_verifier
            .verify_server_cert(
                &CertificateDer::from(permitted_leaf),
                &[],
                &ServerName::try_from("mqtt.allowed.example.com").unwrap(),
                &[],
                valid_now_unix(),
            )
            .expect("命中 permittedSubtrees 的 v1 证书应通过");

        let disallowed_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "constrained-ca",
            name_with_cn("evil.other.com"),
            &leaf_signer,
            &root_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        assert_eq!(
            constrained_verifier
                .verify_server_cert(
                    &CertificateDer::from(disallowed_leaf),
                    &[],
                    &ServerName::try_from("evil.other.com").unwrap(),
                    &[],
                    valid_now_unix(),
                )
                .unwrap_err(),
            Error::InvalidCertificate(CertificateError::NotValidForName)
        );

        let excluded_leaf = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "constrained-ca",
            name_with_cn("blocked.allowed.example.com"),
            &leaf_signer,
            &root_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        assert_eq!(
            constrained_verifier
                .verify_server_cert(
                    &CertificateDer::from(excluded_leaf),
                    &[],
                    &ServerName::try_from("blocked.allowed.example.com").unwrap(),
                    &[],
                    valid_now_unix(),
                )
                .unwrap_err(),
            Error::InvalidCertificate(CertificateError::NotValidForName)
        );
    }

    #[test]
    fn verifies_tls12_and_tls13_handshake_signatures_for_v1_certs_and_rejects_tampering() {
        let rsa_signer = TestSigner::generate_rsa2048();
        let ec_signer = TestSigner::generate_p256();
        let ca_der = make_v3_ca(&ec_signer, "sig-ca", Vec::new());
        let verified = build_verified_server_verifier(root_store_from_ders(&[ca_der])).unwrap();
        let supported = &rustls::crypto::ring::default_provider().signature_verification_algorithms;

        let rsa_v1 = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "sig-ca",
            name_with_cn("127.0.0.1"),
            &rsa_signer,
            &ec_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );
        let ec_v1 = make_v1_leaf(
            CertVersionEncoding::V1Implicit,
            "sig-ca",
            name_with_cn("127.0.0.1"),
            &ec_signer,
            &ec_signer,
            utc_time("240101000000Z"),
            utc_time("491231235959Z"),
        );

        let msg = b"tls-handshake-transcript-hash";
        let rng = SystemRandom::new();

        // RSA PKCS#1 (TLS 1.2) & RSA PSS (TLS 1.3)
        let TestSigner::Rsa2048(ref rsa_kp) = rsa_signer else { unreachable!() };
        let mut pkcs1_sig = vec![0u8; rsa_kp.public_modulus_len()];
        rsa_kp.sign(&RSA_PKCS1_SHA256, &rng, msg, &mut pkcs1_sig).unwrap();
        let mut pss_sig = vec![0u8; rsa_kp.public_modulus_len()];
        rsa_kp.sign(&RSA_PSS_SHA256, &rng, msg, &mut pss_sig).unwrap();
        let ec_sig = ec_signer.sign(msg);

        let mut bad_pss = pss_sig.clone();
        bad_pss[0] ^= 0xff;

        let dummy_err = || Error::InvalidCertificate(CertificateError::BadEncoding);
        verify_tls12_v1_signature(msg, &rsa_v1, SignatureScheme::RSA_PKCS1_SHA256, &pkcs1_sig, supported, dummy_err())
            .unwrap();
        verify_tls13_v1_signature(msg, &rsa_v1, SignatureScheme::RSA_PSS_SHA256, &pss_sig, supported, dummy_err())
            .unwrap();
        verify_tls12_v1_signature(msg, &ec_v1, SignatureScheme::ECDSA_NISTP256_SHA256, &ec_sig, supported, dummy_err())
            .unwrap();
        verify_tls13_v1_signature(msg, &ec_v1, SignatureScheme::ECDSA_NISTP256_SHA256, &ec_sig, supported, dummy_err())
            .unwrap();

        // TLS 1.3 禁止使用 RSA_PKCS1_SHA256
        assert_eq!(
            verify_tls13_v1_signature(
                msg,
                &rsa_v1,
                SignatureScheme::RSA_PKCS1_SHA256,
                &pkcs1_sig,
                supported,
                dummy_err(),
            )
            .unwrap_err(),
            Error::PeerMisbehaved(PeerMisbehaved::SignedHandshakeWithUnadvertisedSigScheme)
        );
        // 篡改握手签名必须拒绝
        assert_eq!(
            verify_tls13_v1_signature(msg, &rsa_v1, SignatureScheme::RSA_PSS_SHA256, &bad_pss, supported, dummy_err())
                .unwrap_err(),
            Error::InvalidCertificate(CertificateError::BadSignature)
        );
        // 公钥与证书不匹配必须拒绝
        assert_eq!(
            verify_tls13_v1_signature(msg, &ec_v1, SignatureScheme::RSA_PSS_SHA256, &pss_sig, supported, dummy_err())
                .unwrap_err(),
            Error::InvalidCertificate(CertificateError::BadSignature)
        );

        // 额外确认：标准 v3 证书依旧正常走 WebPkiServerVerifier 路径
        let v3_leaf = CertificateDer::from(build_signed_cert(
            &CertSpec {
                version: CertVersionEncoding::V3,
                serial: 7,
                issuer_name: name_with_cn("sig-ca"),
                subject_name: name_with_cn("127.0.0.1"),
                not_before: utc_time("240101000000Z"),
                not_after: utc_time("491231235959Z"),
                subject_spki: &ec_signer.spki_der(),
                extensions: vec![ext_san_ipv4([127, 0, 0, 1])],
            },
            &ec_signer,
        ));
        verified
            .verify_server_cert(
                &v3_leaf,
                &[],
                &ServerName::try_from("127.0.0.1").unwrap(),
                &[],
                UnixTime::since_unix_epoch(Duration::from_secs(1_780_272_000)),
            )
            .expect("标准 X.509 v3 证书应保持原有校验行为");
    }
}
