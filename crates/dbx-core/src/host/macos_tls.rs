//! macOS native-tls cannot negotiate TLS 1.3. Opt individual HTTPS clients
//! into rustls with system and enterprise roots without changing reqwest globally.

pub(crate) fn client_config(
    service: &str,
    certs: Vec<rustls::pki_types::CertificateDer<'static>>,
) -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    // Like reqwest's native-roots backend, tolerate individual legacy certificates.
    roots.add_parsable_certificates(certs);
    if roots.is_empty() {
        return Err(format!("No usable system trust anchors for {service} HTTPS"));
    }
    let tls =
        rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|error| format!("Failed to configure {service} TLS: {error}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
    Ok(tls)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_rejects_an_empty_trust_store() {
        assert!(client_config("test", Vec::new()).is_err());
        assert!(client_config("test", vec![vec![0_u8; 4].into()]).is_err());
    }

    #[test]
    fn tls_accepts_system_roots_alongside_invalid_certificates() {
        let mut roots = rustls_native_certs::load_native_certs().certs;
        roots.push(vec![0_u8; 4].into());
        reqwest::Client::builder().use_preconfigured_tls(client_config("test", roots).unwrap()).build().unwrap();
    }
}
