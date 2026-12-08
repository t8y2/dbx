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
