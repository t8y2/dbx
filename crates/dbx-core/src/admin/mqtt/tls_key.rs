//! MQTT mTLS 客户端私钥规范化辅助模块。
//!
//! `rumqttc` 依赖的 `rustls 0.22` (`ring`) 在解析 ECDSA 私钥时，要求 RFC 5915
//! `ECPrivateKey` 结构中必须包含可选的 `[1] publicKey BIT STRING`（且为未压缩点格式）。
//! 按 RFC 5915，`publicKey` 属于 OPTIONAL 字段；OpenSSL / Java / Go / Paho 等工具导出的
//! PKCS#8 或 SEC1 EC 私钥可能会省略该字段，从而被 `ring` 拒绝。
//!
//! 本模块在 `ring` 无法直接解析时，复用工作区已有的 `aws-lc-rs` 为 P-256 / P-384 私钥
//! 推导未压缩公钥点并重新编码为标准 PKCS#8 v1；其他密钥类型及非法密钥均原样返回，
//! 以保留 `rustls` 原有的错误处理路径。

use aws_lc_rs::encoding::AsBigEndian;
use aws_lc_rs::signature::{
    EcdsaKeyPair, EcdsaSigningAlgorithm, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING, ECDSA_P384_SHA384_ASN1_SIGNING,
};
use rumqttc::tokio_rustls::rustls::{
    self,
    pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer},
};

const SUPPORTED_ECDSA_ALGORITHMS: [&EcdsaSigningAlgorithm; 2] =
    [&ECDSA_P256_SHA256_ASN1_SIGNING, &ECDSA_P384_SHA384_ASN1_SIGNING];

/// 规范化 MQTT 客户端私钥，以兼容 `rustls 0.22` (`ring`)。
///
/// - 若 `ring` 已可直接解析该私钥（RSA / 带完整公钥的 ECDSA / Ed25519），则原样返回；
/// - 若为省略可选 `publicKey`（或含压缩点等需规范化格式）的 P-256 / P-384 PKCS#8 或 SEC1 EC 私钥，
///   则从私钥标量推导未压缩公钥点并重新编码为 PKCS#8 v1；
/// - 其他不支持或损坏的私钥保持原样返回，交由 `rustls` 产出原有错误。
pub(super) fn normalize_client_private_key_for_rustls(key: PrivateKeyDer<'static>) -> PrivateKeyDer<'static> {
    if rustls::crypto::ring::sign::any_supported_type(&key).is_ok() {
        return key;
    }

    try_normalize_ec_private_key(&key).unwrap_or(key)
}

fn try_normalize_ec_private_key(key: &PrivateKeyDer<'_>) -> Option<PrivateKeyDer<'static>> {
    match key {
        PrivateKeyDer::Pkcs8(pkcs8) => {
            let der = pkcs8.secret_pkcs8_der();
            if !is_single_der_sequence(der) {
                return None;
            }
            SUPPORTED_ECDSA_ALGORITHMS.iter().find_map(|alg| normalize_ec_pkcs8_with_alg(alg, der))
        }
        PrivateKeyDer::Sec1(sec1) => {
            let der = sec1.secret_sec1_der();
            if !is_sec1_ec_private_key_der(der) {
                return None;
            }
            SUPPORTED_ECDSA_ALGORITHMS.iter().find_map(|alg| normalize_ec_sec1_with_alg(alg, der))
        }
        _ => None,
    }
}

fn normalize_ec_pkcs8_with_alg(
    alg: &'static EcdsaSigningAlgorithm,
    pkcs8_der: &[u8],
) -> Option<PrivateKeyDer<'static>> {
    let parsed = EcdsaKeyPair::from_pkcs8(alg, pkcs8_der).ok()?;
    reencode_key_pair_as_pkcs8_v1(alg, &parsed)
}

fn normalize_ec_sec1_with_alg(alg: &'static EcdsaSigningAlgorithm, sec1_der: &[u8]) -> Option<PrivateKeyDer<'static>> {
    // `from_private_key_der` 会依次尝试 PKCS#8 与 RFC 5915 SEC1；
    // 调用前已由 `is_sec1_ec_private_key_der` 校验顶层为 RFC 5915 `ECPrivateKey` 且无尾部多余字节。
    let parsed = EcdsaKeyPair::from_private_key_der(alg, sec1_der).ok()?;
    reencode_key_pair_as_pkcs8_v1(alg, &parsed)
}

fn reencode_key_pair_as_pkcs8_v1(
    alg: &'static EcdsaSigningAlgorithm,
    parsed: &EcdsaKeyPair,
) -> Option<PrivateKeyDer<'static>> {
    // AWS-LC 在解析缺少 `publicKey` 的 EC 私钥时会保留 `EC_PKEY_NO_PUBKEY` 编码标志，
    // 直接对 `parsed` 调用 `to_pkcs8v1()` 仍会省略公钥字段。
    // 这里使用定长大端标量与推导出的未压缩公钥点重建干净的 `EcdsaKeyPair`，
    // 再导出包含 `[1] publicKey`（未压缩点）的标准 PKCS#8 v1 文档。
    let private_scalar = parsed.private_key().as_be_bytes().ok()?;
    let public_key = parsed.public_key().as_ref();
    let rebuilt = EcdsaKeyPair::from_private_key_and_public_key(alg, private_scalar.as_ref(), public_key).ok()?;
    let pkcs8_doc = rebuilt.to_pkcs8v1().ok()?;
    Some(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8_doc.as_ref().to_vec())))
}

/// 返回单个顶层 DER SEQUENCE 的内容切片；若存在非规范长度编码或尾部多余字节则返回 `None`。
fn unwrap_single_der_sequence(der: &[u8]) -> Option<&[u8]> {
    if der.first().copied() != Some(0x30) {
        return None;
    }
    let first_len = *der.get(1)?;
    let (header_len, content_len) = if first_len < 0x80 {
        (2usize, usize::from(first_len))
    } else if first_len == 0x80 || first_len == 0xff {
        return None;
    } else {
        let len_octets = usize::from(first_len & 0x7f);
        if len_octets > std::mem::size_of::<usize>() {
            return None;
        }
        let len_bytes = der.get(2..2 + len_octets)?;
        if len_bytes.first().copied() == Some(0) {
            return None;
        }
        let mut content_len = 0usize;
        for &byte in len_bytes {
            content_len = (content_len << 8) | usize::from(byte);
        }
        if content_len < 0x80 {
            return None;
        }
        (2 + len_octets, content_len)
    };

    if header_len.checked_add(content_len)? != der.len() {
        return None;
    }
    Some(&der[header_len..])
}

fn is_single_der_sequence(der: &[u8]) -> bool {
    unwrap_single_der_sequence(der).is_some()
}

/// 确认输入是完整的 RFC 5915 `ECPrivateKey` DER（顶层 SEQUENCE，以 version=1 与 OCTET STRING 开头），
/// 避免把误标为 `BEGIN EC PRIVATE KEY` 的 PKCS#8 数据交给 `from_private_key_der` 误判。
fn is_sec1_ec_private_key_der(der: &[u8]) -> bool {
    let Some(content) = unwrap_single_der_sequence(der) else {
        return false;
    };
    content.starts_with(&[0x02, 0x01, 0x01, 0x04])
}

#[cfg(test)]
pub(super) mod test_helpers {
    use aws_lc_rs::encoding::AsBigEndian;
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{
        EcdsaKeyPair, EcdsaSigningAlgorithm, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING, ECDSA_P384_SHA384_ASN1_SIGNING,
        ECDSA_P521_SHA512_ASN1_SIGNING,
    };
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};

    /// OID 1.2.840.10045.2.1 (id-ecPublicKey)
    const OID_EC_PUBLIC_KEY: &[u8] = &[0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
    /// OID 1.2.840.10045.3.1.7 (prime256v1 / secp256r1)
    const OID_PRIME256V1: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
    /// OID 1.3.132.0.34 (secp384r1)
    const OID_SECP384R1: &[u8] = &[0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22];
    /// OID 1.3.132.0.35 (secp521r1)
    const OID_SECP521R1: &[u8] = &[0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23];
    /// OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
    const OID_ECDSA_WITH_SHA256: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
    /// OID 1.2.840.10045.4.3.3 (ecdsa-with-SHA384)
    const OID_ECDSA_WITH_SHA384: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03];
    /// OID 2.5.4.3 (commonName)
    const OID_COMMON_NAME: &[u8] = &[0x06, 0x03, 0x55, 0x04, 0x03];

    #[derive(Clone, Copy)]
    pub enum TestEcCurve {
        P256,
        P384,
        P521,
    }

    impl TestEcCurve {
        pub fn signing_alg(self) -> &'static EcdsaSigningAlgorithm {
            match self {
                Self::P256 => &ECDSA_P256_SHA256_ASN1_SIGNING,
                Self::P384 => &ECDSA_P384_SHA384_ASN1_SIGNING,
                Self::P521 => &ECDSA_P521_SHA512_ASN1_SIGNING,
            }
        }

        pub fn curve_oid(self) -> &'static [u8] {
            match self {
                Self::P256 => OID_PRIME256V1,
                Self::P384 => OID_SECP384R1,
                Self::P521 => OID_SECP521R1,
            }
        }

        fn sig_alg_oid(self) -> &'static [u8] {
            match self {
                Self::P256 => OID_ECDSA_WITH_SHA256,
                Self::P384 => OID_ECDSA_WITH_SHA384,
                Self::P521 => unreachable!("P-521 self-signed cert not needed"),
            }
        }
    }

    fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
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

    fn der_sequence(parts: &[&[u8]]) -> Vec<u8> {
        let mut body = Vec::new();
        for part in parts {
            body.extend_from_slice(part);
        }
        der_tlv(0x30, &body)
    }

    fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
        let mut body = Vec::with_capacity(bytes.len() + 1);
        body.push(0x00);
        body.extend_from_slice(bytes);
        der_tlv(0x03, &body)
    }

    pub fn encode_pem(label: &str, der: &[u8]) -> String {
        let encoded = BASE64_STANDARD.encode(der);
        let mut pem = format!("-----BEGIN {label}-----\n");
        for chunk in encoded.as_bytes().chunks(64) {
            pem.push_str(std::str::from_utf8(chunk).unwrap());
            pem.push('\n');
        }
        pem.push_str(&format!("-----END {label}-----\n"));
        pem
    }

    pub fn encode_sec1_ec_private_key_der(
        scalar: &[u8],
        parameters_oid: Option<&[u8]>,
        public_key: Option<&[u8]>,
    ) -> Vec<u8> {
        let version = [0x02u8, 0x01, 0x01];
        let private_key = der_tlv(0x04, scalar);
        let parameters = parameters_oid.map(|oid| der_tlv(0xa0, oid));
        let public_key_field = public_key.map(|pk| der_tlv(0xa1, &der_bit_string(pk)));

        let mut parts: Vec<&[u8]> = vec![&version, &private_key];
        if let Some(ref params) = parameters {
            parts.push(params);
        }
        if let Some(ref pk) = public_key_field {
            parts.push(pk);
        }
        der_sequence(&parts)
    }

    pub fn encode_ec_pkcs8_v1_der(
        curve: TestEcCurve,
        scalar: &[u8],
        inner_parameters: bool,
        public_key: Option<&[u8]>,
    ) -> Vec<u8> {
        let version = [0x02u8, 0x01, 0x00];
        let alg_id = der_sequence(&[OID_EC_PUBLIC_KEY, curve.curve_oid()]);
        let inner_params = inner_parameters.then_some(curve.curve_oid());
        let ec_private_key = encode_sec1_ec_private_key_der(scalar, inner_params, public_key);
        let private_key_octet = der_tlv(0x04, &ec_private_key);
        der_sequence(&[&version, &alg_id, &private_key_octet])
    }

    pub fn compress_uncompressed_ec_point(uncompressed: &[u8]) -> Vec<u8> {
        assert_eq!(uncompressed[0], 0x04);
        let coord_len = (uncompressed.len() - 1) / 2;
        let x = &uncompressed[1..1 + coord_len];
        let y = &uncompressed[1 + coord_len..];
        let prefix = if y[coord_len - 1] & 1 == 0 { 0x02 } else { 0x03 };
        let mut compressed = Vec::with_capacity(1 + coord_len);
        compressed.push(prefix);
        compressed.extend_from_slice(x);
        compressed
    }

    pub fn generate_ec_key_pair(curve: TestEcCurve) -> (EcdsaKeyPair, Vec<u8>, Vec<u8>) {
        let key_pair = EcdsaKeyPair::generate(curve.signing_alg()).unwrap();
        let scalar = key_pair.private_key().as_be_bytes().unwrap().as_ref().to_vec();
        let public_key = key_pair.public_key().as_ref().to_vec();
        (key_pair, scalar, public_key)
    }

    /// 构造一张可被 `rustls-webpki` 解析的最小自签名 X.509 v3 证书（DER）。
    pub fn build_self_signed_ec_cert_der(curve: TestEcCurve, key_pair: &EcdsaKeyPair, cn: &str) -> Vec<u8> {
        build_test_certificate(curve, key_pair, cn, key_pair, cn, true, None)
    }

    pub fn build_test_certificate(
        curve: TestEcCurve,
        key_pair: &EcdsaKeyPair,
        cn: &str,
        issuer: &EcdsaKeyPair,
        issuer_cn: &str,
        v3: bool,
        ip: Option<[u8; 4]>,
    ) -> Vec<u8> {
        let version_v3 = if v3 { der_tlv(0xa0, &[0x02, 0x01, 0x02]) } else { Vec::new() };
        let serial = [0x02u8, 0x01, 0x01];
        let sig_alg = der_sequence(&[curve.sig_alg_oid()]);
        let cn_attr = der_sequence(&[OID_COMMON_NAME, &der_tlv(0x0c, cn.as_bytes())]);
        let rdn = der_tlv(0x31, &cn_attr);
        let name = der_sequence(&[&rdn]);
        let not_before = der_tlv(0x17, b"240101000000Z");
        let not_after = der_tlv(0x17, b"491231235959Z");
        let validity = der_sequence(&[&not_before, &not_after]);
        let spki_alg = der_sequence(&[OID_EC_PUBLIC_KEY, curve.curve_oid()]);
        let spki_key = der_bit_string(key_pair.public_key().as_ref());
        let spki = der_sequence(&[&spki_alg, &spki_key]);

        let issuer_attr = der_sequence(&[OID_COMMON_NAME, &der_tlv(0x0c, issuer_cn.as_bytes())]);
        let issuer_name = der_sequence(&[&der_tlv(0x31, &issuer_attr)]);
        let extensions = ip
            .map(|ip| {
                let san = der_sequence(&[&der_tlv(0x87, &ip)]);
                let extension = der_sequence(&[&[0x06, 0x03, 0x55, 0x1d, 0x11], &der_tlv(0x04, &san)]);
                der_tlv(0xa3, &der_sequence(&[&extension]))
            })
            .unwrap_or_default();
        let tbs = der_sequence(&[&version_v3, &serial, &sig_alg, &issuer_name, &validity, &name, &spki, &extensions]);
        let signature = issuer.sign(&SystemRandom::new(), &tbs).unwrap();
        let sig_bits = der_bit_string(signature.as_ref());
        der_sequence(&[&tbs, &sig_alg, &sig_bits])
    }
}

#[cfg(test)]
mod tests {
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::Ed25519KeyPair;
    use rumqttc::tokio_rustls::rustls::{
        self,
        pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer, PrivateSec1KeyDer},
        SignatureScheme,
    };

    use super::test_helpers::{
        compress_uncompressed_ec_point, encode_ec_pkcs8_v1_der, encode_sec1_ec_private_key_der, generate_ec_key_pair,
        TestEcCurve,
    };
    use super::*;

    fn verify_ring_signing_matches_public_key(
        normalized: &PrivateKeyDer<'_>,
        scheme: SignatureScheme,
        expected_public_key: &[u8],
    ) {
        let signing_key = rustls::crypto::ring::sign::any_supported_type(normalized)
            .expect("规范化后的 EC 私钥应能被 rustls/ring 解析");
        let signer = signing_key.choose_scheme(&[scheme]).expect("应支持目标 ECDSA 签名算法");
        let message = b"dbx-mqtt-mtls-pkcs8-signature-check";
        let signature = signer.sign(message).expect("规范化后的私钥应能正常签名");

        let provider = rustls::crypto::ring::default_provider();
        let verifier = provider
            .signature_verification_algorithms
            .mapping
            .iter()
            .find(|(mapped_scheme, _)| *mapped_scheme == scheme)
            .and_then(|(_, algs)| algs.first())
            .copied()
            .expect("ring provider 应包含目标 ECDSA 验签算法");
        verifier
            .verify_signature(expected_public_key, message, &signature)
            .expect("规范化后私钥产出的签名必须与原私钥推导出的公钥匹配");
    }

    #[test]
    fn normalizes_p256_pkcs8_private_key_without_optional_public_key() {
        let (_, scalar, public_key) = generate_ec_key_pair(TestEcCurve::P256);

        for inner_parameters in [false, true] {
            let der_without_pubkey = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &scalar, inner_parameters, None);
            let raw_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der_without_pubkey));

            assert!(
                rustls::crypto::ring::sign::any_supported_type(&raw_key).is_err(),
                "复现前提：省略 optional publicKey 时 ring 应拒绝 P-256 PKCS#8 私钥"
            );

            let normalized = normalize_client_private_key_for_rustls(raw_key);
            verify_ring_signing_matches_public_key(&normalized, SignatureScheme::ECDSA_NISTP256_SHA256, &public_key);
        }
    }

    #[test]
    fn normalizes_p384_pkcs8_private_key_without_optional_public_key() {
        let (_, scalar, public_key) = generate_ec_key_pair(TestEcCurve::P384);
        let der_without_pubkey = encode_ec_pkcs8_v1_der(TestEcCurve::P384, &scalar, false, None);
        let raw_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der_without_pubkey));

        assert!(
            rustls::crypto::ring::sign::any_supported_type(&raw_key).is_err(),
            "复现前提：省略 optional publicKey 时 ring 应拒绝 P-384 PKCS#8 私钥"
        );

        let normalized = normalize_client_private_key_for_rustls(raw_key);
        verify_ring_signing_matches_public_key(&normalized, SignatureScheme::ECDSA_NISTP384_SHA384, &public_key);
    }

    #[test]
    fn normalizes_p256_and_p384_sec1_private_keys_without_optional_public_key() {
        let cases = [
            (TestEcCurve::P256, SignatureScheme::ECDSA_NISTP256_SHA256, true),
            (TestEcCurve::P256, SignatureScheme::ECDSA_NISTP256_SHA256, false),
            (TestEcCurve::P384, SignatureScheme::ECDSA_NISTP384_SHA384, true),
        ];

        for (curve, scheme, include_curve_params) in cases {
            let (_, scalar, public_key) = generate_ec_key_pair(curve);
            let sec1_der =
                encode_sec1_ec_private_key_der(&scalar, include_curve_params.then_some(curve.curve_oid()), None);
            let raw_key = PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(sec1_der));

            assert!(
                rustls::crypto::ring::sign::any_supported_type(&raw_key).is_err(),
                "复现前提：省略 optional publicKey 时 ring 应拒绝 SEC1 EC 私钥"
            );

            let normalized = normalize_client_private_key_for_rustls(raw_key);
            verify_ring_signing_matches_public_key(&normalized, scheme, &public_key);
        }
    }

    #[test]
    fn normalizes_compressed_public_key_and_short_scalar_ec_pkcs8_keys() {
        let (_, scalar, public_key) = generate_ec_key_pair(TestEcCurve::P256);
        let compressed = compress_uncompressed_ec_point(&public_key);
        let compressed_der = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &scalar, false, Some(&compressed));
        let compressed_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(compressed_der));
        assert!(rustls::crypto::ring::sign::any_supported_type(&compressed_key).is_err());

        let normalized_compressed = normalize_client_private_key_for_rustls(compressed_key);
        verify_ring_signing_matches_public_key(
            &normalized_compressed,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            &public_key,
        );

        let short_scalar = [0x11u8; 31];
        let short_der = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &short_scalar, false, None);
        let expected_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &short_der).unwrap();
        let short_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(short_der));
        assert!(rustls::crypto::ring::sign::any_supported_type(&short_key).is_err());

        let normalized_short = normalize_client_private_key_for_rustls(short_key);
        verify_ring_signing_matches_public_key(
            &normalized_short,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            expected_pair.public_key().as_ref(),
        );
    }

    #[test]
    fn leaves_already_supported_keys_unchanged() {
        let (ec_pair, _, _) = generate_ec_key_pair(TestEcCurve::P256);
        let ec_pkcs8 = ec_pair.to_pkcs8v1().unwrap().as_ref().to_vec();
        let normalized_ec =
            normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(ec_pkcs8.clone())));
        assert_eq!(normalized_ec.secret_der(), ec_pkcs8.as_slice());

        let ed25519_doc = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let ed25519_bytes = ed25519_doc.as_ref().to_vec();
        let normalized_ed = normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
            ed25519_bytes.clone(),
        )));
        assert_eq!(normalized_ed.secret_der(), ed25519_bytes.as_slice());
    }

    #[test]
    fn rejects_mismatched_trailing_mislabeled_and_unsupported_keys_unchanged() {
        let (_, scalar_a, _) = generate_ec_key_pair(TestEcCurve::P256);
        let (_, _, public_key_b) = generate_ec_key_pair(TestEcCurve::P256);

        // 1. 携带错误公钥点的 P-256 PKCS#8 不得被静默覆盖
        let mismatched = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &scalar_a, false, Some(&public_key_b));
        let out_mismatched =
            normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(mismatched.clone())));
        assert_eq!(out_mismatched.secret_der(), mismatched.as_slice());
        assert!(rustls::crypto::ring::sign::any_supported_type(&out_mismatched).is_err());

        // 2. 顶层 DER SEQUENCE 存在尾部脏字节时不得接受
        let mut with_trailing = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &scalar_a, false, None);
        with_trailing.extend_from_slice(&[0xde, 0xad]);
        let out_trailing = normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
            with_trailing.clone(),
        )));
        assert_eq!(out_trailing.secret_der(), with_trailing.as_slice());
        assert!(rustls::crypto::ring::sign::any_supported_type(&out_trailing).is_err());

        // 3. PKCS#8 DER 被误放进 `BEGIN EC PRIVATE KEY`（Sec1）时不得误判
        let pkcs8_in_sec1 = encode_ec_pkcs8_v1_der(TestEcCurve::P256, &scalar_a, false, None);
        let out_mislabeled = normalize_client_private_key_for_rustls(PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(
            pkcs8_in_sec1.clone(),
        )));
        assert_eq!(out_mislabeled.secret_der(), pkcs8_in_sec1.as_slice());
        assert!(rustls::crypto::ring::sign::any_supported_type(&out_mislabeled).is_err());

        // 4. ring 不支持的 P-521 曲线原样返回
        let (_, p521_scalar, _) = generate_ec_key_pair(TestEcCurve::P521);
        let p521_der = encode_ec_pkcs8_v1_der(TestEcCurve::P521, &p521_scalar, false, None);
        let out_p521 =
            normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(p521_der.clone())));
        assert_eq!(out_p521.secret_der(), p521_der.as_slice());
        assert!(rustls::crypto::ring::sign::any_supported_type(&out_p521).is_err());

        // 5. 损坏字节原样返回
        let garbage = vec![0x30, 0x03, 0x01, 0x02, 0x03];
        let out_garbage =
            normalize_client_private_key_for_rustls(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(garbage.clone())));
        assert_eq!(out_garbage.secret_der(), garbage.as_slice());
        assert!(rustls::crypto::ring::sign::any_supported_type(&out_garbage).is_err());
    }
}
