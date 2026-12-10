//! Decryption of legacy OpenSSL PEM-encrypted private keys.
//!
//! Traditional OpenSSL PEM encryption (RFC 1421 / `PEM_do_header`) wraps a
//! PKCS#1 / SEC1 / PKCS#8 DER private key inside a PEM block carrying
//! `Proc-Type: 4,ENCRYPTED` and `DEK-Info: <CIPHER>,<HEX-IV>` headers, using
//! OpenSSL's `EVP_BytesToKey` (MD5, iteration count 1, 8-byte salt from the
//! prefix of the IV) and CBC mode with PKCS#7 padding.
//!
//! `russh::keys::decode_secret_key` only handles `DEK-Info: AES-128-CBC` (and
//! only for RSA keys), leaving `DES-EDE3-CBC`, `AES-192-CBC`, `AES-256-CBC`,
//! and encrypted EC keys undecrypted so their raw ciphertext fails ASN.1 DER
//! decoding. This module decrypts those legacy PEM blocks into a zeroized
//! plaintext PEM document before handing them to `russh::keys`.

use std::fmt;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use openssl::hash::{Hasher, MessageDigest};
use openssl::symm::{Cipher, Crypter, Mode};
use zeroize::{Zeroize, Zeroizing};

const PEM_BEGIN_PREFIX: &str = "-----BEGIN ";
const PEM_END_PREFIX: &str = "-----END ";
const PEM_BOUNDARY_SUFFIX: &str = "-----";
const PEM_LINE_WIDTH: usize = 64;
const EVP_SALT_LEN: usize = 8;

/// Errors produced when inspecting or decrypting legacy OpenSSL PEM-encrypted private keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegacyPemError {
    /// The key carries legacy PEM encryption headers, but no passphrase was supplied.
    PassphraseRequired,
    /// Decryption failed due to an invalid passphrase or corrupted ciphertext.
    InvalidPassphrase,
    /// The `DEK-Info` cipher is not supported by this decryptor.
    UnsupportedCipher(String),
    /// The legacy PEM encryption headers (`Proc-Type` / `DEK-Info`) are malformed.
    MalformedHeader(String),
    /// The encrypted PEM envelope or base64 payload is malformed.
    MalformedBody(String),
}

impl fmt::Display for LegacyPemError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PassphraseRequired => write!(f, "SSH private key is encrypted and requires a passphrase"),
            Self::InvalidPassphrase => write!(f, "Invalid passphrase or corrupted encrypted SSH private key"),
            Self::UnsupportedCipher(cipher) => write!(f, "Unsupported legacy PEM encryption cipher: {cipher}"),
            Self::MalformedHeader(detail) => write!(f, "Invalid encrypted PEM header: {detail}"),
            Self::MalformedBody(detail) => write!(f, "Invalid encrypted PEM body: {detail}"),
        }
    }
}

impl std::error::Error for LegacyPemError {}

/// A decrypted traditional OpenSSL PEM private key whose plaintext PEM content
/// is automatically zeroized on drop.
pub struct DecryptedLegacyPem {
    /// PEM label (for example `"RSA PRIVATE KEY"` or `"EC PRIVATE KEY"`).
    pub label: String,
    /// Unencrypted PEM document ready to pass to `russh::keys::decode_secret_key(..., None)`.
    pub pem: Zeroizing<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LegacyPemCbcCipher {
    DesEde3,
    Aes128,
    Aes192,
    Aes256,
}

impl LegacyPemCbcCipher {
    fn from_dek_name(name: &str) -> Result<Self, LegacyPemError> {
        let normalized = name.trim().to_ascii_uppercase();
        match normalized.as_str() {
            "DES-EDE3-CBC" => Ok(Self::DesEde3),
            "AES-128-CBC" => Ok(Self::Aes128),
            "AES-192-CBC" => Ok(Self::Aes192),
            "AES-256-CBC" => Ok(Self::Aes256),
            "" => Err(LegacyPemError::MalformedHeader("missing cipher name in DEK-Info header".to_string())),
            _ => Err(LegacyPemError::UnsupportedCipher(normalized)),
        }
    }

    fn key_len(self) -> usize {
        match self {
            Self::DesEde3 => 24,
            Self::Aes128 => 16,
            Self::Aes192 => 24,
            Self::Aes256 => 32,
        }
    }

    fn iv_len(self) -> usize {
        match self {
            Self::DesEde3 => 8,
            Self::Aes128 | Self::Aes192 | Self::Aes256 => 16,
        }
    }

    fn block_size(self) -> usize {
        match self {
            Self::DesEde3 => 8,
            Self::Aes128 | Self::Aes192 | Self::Aes256 => 16,
        }
    }

    fn openssl_cipher(self) -> Cipher {
        match self {
            Self::DesEde3 => Cipher::des_ede3_cbc(),
            Self::Aes128 => Cipher::aes_128_cbc(),
            Self::Aes192 => Cipher::aes_192_cbc(),
            Self::Aes256 => Cipher::aes_256_cbc(),
        }
    }
}

struct LegacyEncryptedPemBlock {
    label: String,
    dek_info: String,
    body_base64: String,
}

/// Returns `true` if `secret` contains a traditional OpenSSL PEM-encrypted
/// private key block (`Proc-Type: 4,ENCRYPTED` / `DEK-Info:`).
pub fn is_legacy_encrypted_pem(secret: &str) -> bool {
    !matches!(extract_legacy_encrypted_block(secret), Ok(None))
}

/// Decrypts a traditional OpenSSL PEM-encrypted private key if present.
///
/// - Returns `Ok(None)` when `secret` is NOT a legacy OpenSSL PEM-encrypted
///   key (e.g. unencrypted PEM, OpenSSH private key, PKCS#8 `ENCRYPTED PRIVATE
///   KEY`, or PuTTY PPK), allowing callers to fall through to normal decoding.
/// - Returns `Ok(Some(DecryptedLegacyPem))` when a legacy encrypted PEM block
///   was successfully decrypted and validated as an ASN.1 DER `SEQUENCE`.
/// - Returns `Err(LegacyPemError)` when a legacy encrypted PEM block is
///   detected but cannot be decrypted (missing/wrong passphrase, unsupported
///   cipher, or malformed header/body).
pub fn decrypt_legacy_encrypted_pem(
    secret: &str,
    passphrase: Option<&str>,
) -> Result<Option<DecryptedLegacyPem>, LegacyPemError> {
    let Some(block) = extract_legacy_encrypted_block(secret)? else {
        return Ok(None);
    };

    let (cipher, iv) = parse_dek_info(&block.dek_info)?;
    let Some(passphrase) = passphrase else {
        return Err(LegacyPemError::PassphraseRequired);
    };

    let ciphertext = BASE64_STANDARD
        .decode(block.body_base64.as_bytes())
        .map_err(|e| LegacyPemError::MalformedBody(format!("invalid base64 payload: {e}")))?;

    let block_size = cipher.block_size();
    if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(block_size) {
        return Err(LegacyPemError::MalformedBody(format!(
            "encrypted PEM payload length ({}) is not a valid multiple of cipher block size ({block_size})",
            ciphertext.len()
        )));
    }

    let salt: [u8; EVP_SALT_LEN] = iv[..EVP_SALT_LEN].try_into().expect("legacy PEM IV is always at least 8 bytes");
    let derived_key = evp_bytes_to_key_md5(passphrase.as_bytes(), &salt, cipher.key_len())?;

    let plaintext = decrypt_cbc_pkcs7(cipher, &derived_key, &iv, &ciphertext)?;

    if !is_exact_der_sequence(&plaintext) {
        return Err(LegacyPemError::InvalidPassphrase);
    }

    let pem = encode_plaintext_pem(&block.label, &plaintext);
    Ok(Some(DecryptedLegacyPem { label: block.label, pem }))
}

fn parse_begin_label(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let label = trimmed.strip_prefix(PEM_BEGIN_PREFIX)?.strip_suffix(PEM_BOUNDARY_SUFFIX)?;
    if label.is_empty() || label.contains(PEM_BOUNDARY_SUFFIX) {
        return None;
    }
    Some(label)
}

fn is_end_label(line: &str, expected_label: &str) -> bool {
    let trimmed = line.trim();
    trimmed.strip_prefix(PEM_END_PREFIX).and_then(|rest| rest.strip_suffix(PEM_BOUNDARY_SUFFIX)) == Some(expected_label)
}

fn extract_legacy_encrypted_block(secret: &str) -> Result<Option<LegacyEncryptedPemBlock>, LegacyPemError> {
    let content = secret.strip_prefix('\u{FEFF}').unwrap_or(secret);
    let lines: Vec<&str> = content.lines().collect();
    let mut index = 0;

    while index < lines.len() {
        let Some(label) = parse_begin_label(lines[index]) else {
            index += 1;
            continue;
        };
        index += 1;

        let mut block_lines = Vec::new();
        let mut found_end = false;
        while index < lines.len() {
            if is_end_label(lines[index], label) {
                found_end = true;
                index += 1;
                break;
            }
            block_lines.push(lines[index]);
            index += 1;
        }

        // OpenSSH and PKCS#8 encrypted private keys manage encryption inside
        // their own binary envelopes rather than via RFC 1421 PEM headers.
        if label == "OPENSSH PRIVATE KEY" || label == "ENCRYPTED PRIVATE KEY" {
            continue;
        }

        let (headers, body_base64) = split_pem_headers_and_body(&block_lines);

        let mut proc_type: Option<&str> = None;
        let mut dek_info: Option<&str> = None;
        for (name, value) in &headers {
            if name.eq_ignore_ascii_case("Proc-Type") {
                if proc_type.is_some() {
                    return Err(LegacyPemError::MalformedHeader("duplicate Proc-Type header".to_string()));
                }
                proc_type = Some(value.as_str());
            } else if name.eq_ignore_ascii_case("DEK-Info") {
                if dek_info.is_some() {
                    return Err(LegacyPemError::MalformedHeader("duplicate DEK-Info header".to_string()));
                }
                dek_info = Some(value.as_str());
            }
        }

        if proc_type.is_none() && dek_info.is_none() {
            continue;
        }

        if let Some(proc_val) = proc_type {
            let Some((version, kind)) = proc_val.split_once(',') else {
                return Err(LegacyPemError::MalformedHeader(format!("invalid Proc-Type header: {proc_val}")));
            };
            if kind.trim().eq_ignore_ascii_case("ENCRYPTED") {
                if version.trim() != "4" {
                    return Err(LegacyPemError::MalformedHeader(format!("unsupported Proc-Type version: {proc_val}")));
                }
            } else if dek_info.is_some() {
                return Err(LegacyPemError::MalformedHeader(format!(
                    "DEK-Info header requires Proc-Type: 4,ENCRYPTED (found Proc-Type: {proc_val})"
                )));
            } else {
                continue;
            }
        } else {
            return Err(LegacyPemError::MalformedHeader(
                "missing Proc-Type: 4,ENCRYPTED header for DEK-Info encrypted PEM key".to_string(),
            ));
        }

        if !found_end {
            return Err(LegacyPemError::MalformedBody(format!(
                "missing {PEM_END_PREFIX}{label}{PEM_BOUNDARY_SUFFIX} boundary"
            )));
        }

        let Some(dek_val) = dek_info else {
            return Err(LegacyPemError::MalformedHeader("missing DEK-Info header for encrypted PEM key".to_string()));
        };

        if body_base64.is_empty() {
            return Err(LegacyPemError::MalformedBody("empty encrypted PEM body".to_string()));
        }

        return Ok(Some(LegacyEncryptedPemBlock {
            label: label.to_string(),
            dek_info: dek_val.to_string(),
            body_base64,
        }));
    }

    Ok(None)
}

fn split_pem_headers_and_body(lines: &[&str]) -> (Vec<(String, String)>, String) {
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut body = String::new();
    let mut in_headers = true;

    for line in lines {
        let trimmed = line.trim();
        if in_headers {
            if trimmed.is_empty() {
                if !headers.is_empty() {
                    in_headers = false;
                }
                continue;
            }
            if !headers.is_empty() && (line.starts_with(' ') || line.starts_with('\t')) {
                if let Some((_, last_value)) = headers.last_mut() {
                    last_value.push_str(trimmed);
                }
                continue;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.push((name.trim().to_string(), value.trim().to_string()));
                continue;
            }
            in_headers = false;
        }

        if !trimmed.is_empty() {
            body.extend(trimmed.chars().filter(|ch| !ch.is_ascii_whitespace()));
        }
    }

    (headers, body)
}

fn parse_dek_info(dek_info: &str) -> Result<(LegacyPemCbcCipher, Vec<u8>), LegacyPemError> {
    let Some((cipher_name, iv_hex)) = dek_info.split_once(',') else {
        return Err(LegacyPemError::MalformedHeader(
            "DEK-Info header must have format '<cipher>,<hex-iv>'".to_string(),
        ));
    };

    let cipher = LegacyPemCbcCipher::from_dek_name(cipher_name)?;
    let iv = decode_hex_iv(iv_hex.trim(), cipher.iv_len())?;
    Ok((cipher, iv))
}

fn decode_hex_iv(hex: &str, expected_bytes: usize) -> Result<Vec<u8>, LegacyPemError> {
    let expected_hex_len = expected_bytes * 2;
    if hex.len() != expected_hex_len {
        return Err(LegacyPemError::MalformedHeader(format!(
            "DEK-Info IV must be {expected_hex_len} hex characters (got {})",
            hex.len()
        )));
    }

    let bytes = hex.as_bytes();
    let mut iv = Vec::with_capacity(expected_bytes);
    for &[hi_byte, lo_byte] in bytes.as_chunks::<2>().0 {
        let hi = decode_hex_nibble(hi_byte).ok_or_else(|| {
            LegacyPemError::MalformedHeader("DEK-Info IV contains invalid hex characters".to_string())
        })?;
        let lo = decode_hex_nibble(lo_byte).ok_or_else(|| {
            LegacyPemError::MalformedHeader("DEK-Info IV contains invalid hex characters".to_string())
        })?;
        iv.push((hi << 4) | lo);
    }
    Ok(iv)
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Derives a symmetric key using OpenSSL's `EVP_BytesToKey` with MD5 and count = 1:
/// `D_1 = MD5(passphrase || salt)`, `D_i = MD5(D_{i-1} || passphrase || salt)`.
fn evp_bytes_to_key_md5(
    passphrase: &[u8],
    salt: &[u8; EVP_SALT_LEN],
    key_len: usize,
) -> Result<Zeroizing<Vec<u8>>, LegacyPemError> {
    const MD5_DIGEST_LEN: usize = 16;
    let mut derived = Zeroizing::new(Vec::with_capacity(key_len.next_multiple_of(MD5_DIGEST_LEN)));
    let mut prev_digest: Zeroizing<Vec<u8>> = Zeroizing::new(Vec::with_capacity(MD5_DIGEST_LEN));

    while derived.len() < key_len {
        let mut hasher = Hasher::new(MessageDigest::md5())
            .map_err(|e| LegacyPemError::MalformedBody(format!("MD5 initialization failed: {e}")))?;
        if !prev_digest.is_empty() {
            hasher
                .update(&prev_digest)
                .map_err(|e| LegacyPemError::MalformedBody(format!("MD5 update failed: {e}")))?;
        }
        hasher.update(passphrase).map_err(|e| LegacyPemError::MalformedBody(format!("MD5 update failed: {e}")))?;
        hasher.update(salt).map_err(|e| LegacyPemError::MalformedBody(format!("MD5 update failed: {e}")))?;
        let digest = hasher.finish().map_err(|e| LegacyPemError::MalformedBody(format!("MD5 finalize failed: {e}")))?;

        prev_digest.zeroize();
        prev_digest.extend_from_slice(&digest);
        derived.extend_from_slice(&digest);
    }

    derived[key_len..].zeroize();
    derived.truncate(key_len);
    Ok(derived)
}

fn decrypt_cbc_pkcs7(
    cipher: LegacyPemCbcCipher,
    key: &[u8],
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, LegacyPemError> {
    let mut crypter = Crypter::new(cipher.openssl_cipher(), Mode::Decrypt, key, Some(iv))
        .map_err(|_| LegacyPemError::InvalidPassphrase)?;
    crypter.pad(true);

    let mut plaintext = Zeroizing::new(vec![0u8; ciphertext.len() + cipher.block_size()]);
    let mut written = crypter.update(ciphertext, &mut plaintext).map_err(|_| LegacyPemError::InvalidPassphrase)?;
    written += crypter.finalize(&mut plaintext[written..]).map_err(|_| LegacyPemError::InvalidPassphrase)?;

    plaintext[written..].zeroize();
    plaintext.truncate(written);
    Ok(plaintext)
}

/// Validates that `der` is a canonical ASN.1 DER `SEQUENCE` whose outer length
/// matches `der.len()` exactly. This catches the ~1/256 case where a wrong
/// passphrase produces random bytes that happen to end with valid PKCS#7 padding.
fn is_exact_der_sequence(der: &[u8]) -> bool {
    if der.len() < 3 || der[0] != 0x30 {
        return false;
    }

    let len_byte = der[1];
    let (header_len, content_len) = match len_byte.cmp(&0x80) {
        std::cmp::Ordering::Less => (2usize, len_byte as usize),
        // Indefinite length is not valid DER.
        std::cmp::Ordering::Equal => return false,
        std::cmp::Ordering::Greater => {
            let num_len_bytes = (len_byte & 0x7f) as usize;
            if num_len_bytes > 4 || der.len() < 2 + num_len_bytes {
                return false;
            }
            // DER requires the shortest length encoding (no leading zero byte, and >= 128).
            if der[2] == 0 {
                return false;
            }
            let mut len = 0usize;
            for &byte in &der[2..2 + num_len_bytes] {
                len = (len << 8) | (byte as usize);
            }
            if len < 0x80 {
                return false;
            }
            (2 + num_len_bytes, len)
        }
    };

    content_len > 0 && header_len.checked_add(content_len) == Some(der.len())
}

fn encode_plaintext_pem(label: &str, der: &[u8]) -> Zeroizing<String> {
    let mut b64 = Zeroizing::new(String::with_capacity(der.len().div_ceil(3) * 4));
    BASE64_STANDARD.encode_string(der, &mut b64);

    let line_breaks = b64.len().div_ceil(PEM_LINE_WIDTH);
    let mut pem = Zeroizing::new(String::with_capacity(
        PEM_BEGIN_PREFIX.len()
            + PEM_END_PREFIX.len()
            + label.len() * 2
            + PEM_BOUNDARY_SUFFIX.len() * 2
            + b64.len()
            + line_breaks
            + 3,
    ));
    pem.push_str(PEM_BEGIN_PREFIX);
    pem.push_str(label);
    pem.push_str(PEM_BOUNDARY_SUFFIX);
    pem.push('\n');
    for chunk in b64.as_bytes().chunks(PEM_LINE_WIDTH) {
        pem.push_str(std::str::from_utf8(chunk).expect("base64 output is valid ASCII"));
        pem.push('\n');
    }
    pem.push_str(PEM_END_PREFIX);
    pem.push_str(label);
    pem.push_str(PEM_BOUNDARY_SUFFIX);
    pem.push('\n');
    pem
}

#[cfg(test)]
mod tests {
    use openssl::ec::{Asn1Flag, EcGroup, EcKey};
    use openssl::nid::Nid;
    use openssl::rsa::Rsa;
    use openssl::symm::encrypt;

    use super::*;

    fn craft_legacy_pem(
        label: &str,
        cipher_name: &str,
        cipher: Cipher,
        passphrase: &[u8],
        iv: &[u8],
        payload: &[u8],
    ) -> String {
        let salt: [u8; EVP_SALT_LEN] = iv[..EVP_SALT_LEN].try_into().unwrap();
        let key = evp_bytes_to_key_md5(passphrase, &salt, cipher.key_len()).unwrap();
        let ciphertext = encrypt(cipher, &key, Some(iv), payload).unwrap();
        let mut iv_hex = String::with_capacity(iv.len() * 2);
        for byte in iv {
            use std::fmt::Write as _;
            let _ = write!(&mut iv_hex, "{byte:02X}");
        }
        let encoded = BASE64_STANDARD.encode(&ciphertext);
        let mut pem = format!("-----BEGIN {label}-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: {cipher_name},{iv_hex}\n\n");
        for chunk in encoded.as_bytes().chunks(64) {
            pem.push_str(std::str::from_utf8(chunk).unwrap());
            pem.push('\n');
        }
        pem.push_str(&format!("-----END {label}-----\n"));
        pem
    }

    #[test]
    fn decrypts_openssl_rsa_pem_for_all_supported_legacy_ciphers() {
        let rsa = Rsa::generate(2048).expect("generate RSA key");
        let expected_plain = String::from_utf8(rsa.private_key_to_pem().expect("plain PKCS#1 PEM")).unwrap();
        let passphrase = "correct-horse-battery-staple";

        let cases = [
            ("DES-EDE3-CBC", Cipher::des_ede3_cbc()),
            ("AES-128-CBC", Cipher::aes_128_cbc()),
            ("AES-192-CBC", Cipher::aes_192_cbc()),
            ("AES-256-CBC", Cipher::aes_256_cbc()),
        ];

        for (expected_cipher_name, openssl_cipher) in cases {
            let encrypted_bytes = rsa
                .private_key_to_pem_passphrase(openssl_cipher, passphrase.as_bytes())
                .expect("encrypt RSA PEM with OpenSSL");
            let encrypted_pem = String::from_utf8(encrypted_bytes).unwrap();

            assert!(
                encrypted_pem.contains("Proc-Type: 4,ENCRYPTED"),
                "{expected_cipher_name} PEM should carry Proc-Type: 4,ENCRYPTED"
            );
            assert!(
                encrypted_pem.contains(&format!("DEK-Info: {expected_cipher_name},")),
                "{expected_cipher_name} PEM should carry DEK-Info for {expected_cipher_name}: {encrypted_pem}"
            );
            assert!(is_legacy_encrypted_pem(&encrypted_pem));

            let decrypted = decrypt_legacy_encrypted_pem(&encrypted_pem, Some(passphrase))
                .expect("legacy PEM decryption should succeed")
                .expect("legacy PEM should be detected");

            assert_eq!(decrypted.label, "RSA PRIVATE KEY");
            assert_eq!(decrypted.pem.as_str(), expected_plain, "mismatch for {expected_cipher_name}");
        }
    }

    #[test]
    fn decrypts_openssl_ec_pem_for_3des_and_aes_ciphers() {
        let mut group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).expect("P-256 group");
        group.set_asn1_flag(Asn1Flag::NAMED_CURVE);
        let ec = EcKey::generate(&group).expect("generate EC key");
        let expected_plain = String::from_utf8(ec.private_key_to_pem().expect("plain SEC1 PEM")).unwrap();
        let passphrase = "ec-secret-passphrase";

        for (expected_cipher_name, openssl_cipher) in [
            ("DES-EDE3-CBC", Cipher::des_ede3_cbc()),
            ("AES-128-CBC", Cipher::aes_128_cbc()),
            ("AES-192-CBC", Cipher::aes_192_cbc()),
            ("AES-256-CBC", Cipher::aes_256_cbc()),
        ] {
            let encrypted_bytes = ec
                .private_key_to_pem_passphrase(openssl_cipher, passphrase.as_bytes())
                .expect("encrypt EC PEM with OpenSSL");
            let encrypted_pem = String::from_utf8(encrypted_bytes).unwrap();
            assert!(encrypted_pem.contains("-----BEGIN EC PRIVATE KEY-----"));
            assert!(encrypted_pem.contains(&format!("DEK-Info: {expected_cipher_name},")));

            let decrypted = decrypt_legacy_encrypted_pem(&encrypted_pem, Some(passphrase))
                .expect("EC legacy PEM decryption should succeed")
                .expect("EC legacy PEM should be detected");

            assert_eq!(decrypted.label, "EC PRIVATE KEY");
            assert_eq!(decrypted.pem.as_str(), expected_plain, "mismatch for {expected_cipher_name}");
        }
    }

    #[test]
    fn rejects_missing_passphrase_and_wrong_passphrase_cleanly() {
        let rsa = Rsa::generate(2048).expect("generate RSA key");
        let passphrase = "s3cr3t-passphrase!";
        let encrypted_pem = String::from_utf8(
            rsa.private_key_to_pem_passphrase(Cipher::des_ede3_cbc(), passphrase.as_bytes()).unwrap(),
        )
        .unwrap();

        let missing_err = match decrypt_legacy_encrypted_pem(&encrypted_pem, None) {
            Err(err) => err,
            Ok(_) => panic!("missing passphrase must fail"),
        };
        assert_eq!(missing_err, LegacyPemError::PassphraseRequired);
        assert!(missing_err.to_string().contains("requires a passphrase"));

        for wrong in ["wrong-passphrase", "", "s3cr3t-passphrase", "S3CR3T-PASSPHRASE!"] {
            let wrong_err = match decrypt_legacy_encrypted_pem(&encrypted_pem, Some(wrong)) {
                Err(err) => err,
                Ok(_) => panic!("wrong passphrase {wrong:?} must fail"),
            };
            assert_eq!(wrong_err, LegacyPemError::InvalidPassphrase);
            let msg = wrong_err.to_string();
            assert!(msg.contains("Invalid passphrase"), "{msg}");
            assert!(!msg.contains("ASN.1"), "{msg}");
            assert!(!msg.contains("DER"), "{msg}");
        }
    }

    #[test]
    fn handles_bom_crlf_case_variations_folded_headers_no_blank_line_and_preceding_blocks() {
        let mut group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).expect("P-256 group");
        group.set_asn1_flag(Asn1Flag::NAMED_CURVE);
        let ec = EcKey::generate(&group).expect("generate EC key");
        let expected_plain = String::from_utf8(ec.private_key_to_pem().unwrap()).unwrap();
        let passphrase = "p@ss-with-unicode-密码";
        let encrypted_pem =
            String::from_utf8(ec.private_key_to_pem_passphrase(Cipher::des_ede3_cbc(), passphrase.as_bytes()).unwrap())
                .unwrap();

        // Extract DEK-Info IV and body to build a quirky-but-valid RFC 1421 PEM variant.
        let dek_line = encrypted_pem.lines().find(|line| line.starts_with("DEK-Info:")).unwrap();
        let (_, iv_hex) = dek_line.split_once(',').unwrap();
        let body: Vec<&str> = encrypted_pem
            .lines()
            .skip_while(|line| !line.is_empty())
            .skip(1)
            .take_while(|line| !line.starts_with("-----END "))
            .collect();

        let quirky = format!(
            "\u{FEFF}Bag Attributes\r\n    friendlyName: legacy\r\n\
             -----BEGIN EC PARAMETERS-----\r\nBggqhkjOPQMBBw==\r\n-----END EC PARAMETERS-----\r\n\
             -----BEGIN EC PRIVATE KEY-----\r\n\
             dek-info: des-ede3-cbc, \r\n\t{}\r\n\
             proc-type: 4, encrypted\r\n\
             {}\r\n\
             -----END EC PRIVATE KEY-----\r\n",
            iv_hex.to_ascii_lowercase(),
            body.join("\r\n")
        );

        let decrypted = decrypt_legacy_encrypted_pem(&quirky, Some(passphrase))
            .expect("quirky legacy PEM should decrypt")
            .expect("quirky legacy PEM should be detected");
        assert_eq!(decrypted.label, "EC PRIVATE KEY");
        assert_eq!(decrypted.pem.as_str(), expected_plain);
    }

    #[test]
    fn passes_through_non_legacy_key_formats_unchanged() {
        let rsa = Rsa::generate(2048).expect("generate RSA key");
        let plain_rsa = String::from_utf8(rsa.private_key_to_pem().unwrap()).unwrap();
        assert!(!is_legacy_encrypted_pem(&plain_rsa));
        assert!(decrypt_legacy_encrypted_pem(&plain_rsa, None).unwrap().is_none());

        let openssh = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----\n";
        assert!(!is_legacy_encrypted_pem(openssh));
        assert!(decrypt_legacy_encrypted_pem(openssh, Some("pass")).unwrap().is_none());

        let pkcs8_encrypted = "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIF\n-----END ENCRYPTED PRIVATE KEY-----\n";
        assert!(!is_legacy_encrypted_pem(pkcs8_encrypted));
        assert!(decrypt_legacy_encrypted_pem(pkcs8_encrypted, Some("pass")).unwrap().is_none());

        let ppk = "PuTTY-User-Key-File-2: ssh-rsa\nEncryption: aes256-cbc\n";
        assert!(!is_legacy_encrypted_pem(ppk));
        assert!(decrypt_legacy_encrypted_pem(ppk, Some("pass")).unwrap().is_none());
    }

    #[test]
    fn rejects_unsupported_cipher_and_malformed_headers_or_body() {
        let unsupported = "-----BEGIN RSA PRIVATE KEY-----\n\
            Proc-Type: 4,ENCRYPTED\n\
            DEK-Info: BF-CBC,0102030405060708\n\n\
            AAAAAAAAAAAAAAAA\n\
            -----END RSA PRIVATE KEY-----\n";
        assert!(is_legacy_encrypted_pem(unsupported));
        assert!(matches!(
            decrypt_legacy_encrypted_pem(unsupported, Some("pass")),
            Err(LegacyPemError::UnsupportedCipher(ref c)) if c == "BF-CBC"
        ));

        let missing_dek = "-----BEGIN RSA PRIVATE KEY-----\n\
            Proc-Type: 4,ENCRYPTED\n\n\
            AAAAAAAAAAAAAAAA\n\
            -----END RSA PRIVATE KEY-----\n";
        assert!(matches!(
            decrypt_legacy_encrypted_pem(missing_dek, Some("pass")),
            Err(LegacyPemError::MalformedHeader(_))
        ));

        let missing_proc = "-----BEGIN RSA PRIVATE KEY-----\n\
            DEK-Info: DES-EDE3-CBC,0102030405060708\n\n\
            AAAAAAAAAAAAAAAA\n\
            -----END RSA PRIVATE KEY-----\n";
        assert!(matches!(
            decrypt_legacy_encrypted_pem(missing_proc, Some("pass")),
            Err(LegacyPemError::MalformedHeader(_))
        ));

        let bad_iv_len = "-----BEGIN RSA PRIVATE KEY-----\n\
            Proc-Type: 4,ENCRYPTED\n\
            DEK-Info: DES-EDE3-CBC,01020304\n\n\
            AAAAAAAAAAAAAAAA\n\
            -----END RSA PRIVATE KEY-----\n";
        assert!(matches!(
            decrypt_legacy_encrypted_pem(bad_iv_len, Some("pass")),
            Err(LegacyPemError::MalformedHeader(_))
        ));

        let bad_iv_hex = "-----BEGIN RSA PRIVATE KEY-----\n\
            Proc-Type: 4,ENCRYPTED\n\
            DEK-Info: DES-EDE3-CBC,01020304050607ZZ\n\n\
            AAAAAAAAAAAAAAAA\n\
            -----END RSA PRIVATE KEY-----\n";
        assert!(matches!(
            decrypt_legacy_encrypted_pem(bad_iv_hex, Some("pass")),
            Err(LegacyPemError::MalformedHeader(_))
        ));

        let missing_end = "-----BEGIN RSA PRIVATE KEY-----\n\
            Proc-Type: 4,ENCRYPTED\n\
            DEK-Info: DES-EDE3-CBC,0102030405060708\n\n\
            AAAAAAAAAAAAAAAA\n";
        assert!(matches!(
            decrypt_legacy_encrypted_pem(missing_end, Some("pass")),
            Err(LegacyPemError::MalformedBody(_))
        ));

        let unaligned_body = format!(
            "-----BEGIN RSA PRIVATE KEY-----\n\
             Proc-Type: 4,ENCRYPTED\n\
             DEK-Info: DES-EDE3-CBC,0102030405060708\n\n\
             {}\n\
             -----END RSA PRIVATE KEY-----\n",
            BASE64_STANDARD.encode([1u8, 2, 3, 4, 5])
        );
        assert!(matches!(
            decrypt_legacy_encrypted_pem(&unaligned_body, Some("pass")),
            Err(LegacyPemError::MalformedBody(_))
        ));

        // Simulate the ~1/256 case where CBC+PKCS#7 succeeds on garbage that is not DER SEQUENCE.
        let non_der_payload = craft_legacy_pem(
            "RSA PRIVATE KEY",
            "DES-EDE3-CBC",
            Cipher::des_ede3_cbc(),
            b"pass",
            &[0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88],
            b"definitely-not-asn1-der-sequence",
        );
        assert!(matches!(
            decrypt_legacy_encrypted_pem(&non_der_payload, Some("pass")),
            Err(LegacyPemError::InvalidPassphrase)
        ));
    }

    #[test]
    fn der_sequence_validator_checks_canonical_der_lengths() {
        // Short-form DER SEQUENCE: tag 0x30, len 3, 3 bytes of content.
        assert!(is_exact_der_sequence(&[0x30, 0x03, 0x02, 0x01, 0x00]));
        // 1-byte long-form DER SEQUENCE (128 bytes content).
        let mut len_128 = vec![0x30, 0x81, 0x80];
        len_128.resize(3 + 128, 0xAA);
        assert!(is_exact_der_sequence(&len_128));
        // 2-byte long-form DER SEQUENCE (256 bytes content).
        let mut len_256 = vec![0x30, 0x82, 0x01, 0x00];
        len_256.resize(4 + 256, 0xBB);
        assert!(is_exact_der_sequence(&len_256));

        // Reject invalid tag, indefinite length, non-minimal long form, trailing/truncated bytes.
        assert!(!is_exact_der_sequence(&[]));
        assert!(!is_exact_der_sequence(&[0x30, 0x00]));
        assert!(!is_exact_der_sequence(&[0x31, 0x03, 0x02, 0x01, 0x00]));
        assert!(!is_exact_der_sequence(&[0x30, 0x80, 0x00, 0x00]));
        assert!(!is_exact_der_sequence(&[0x30, 0x81, 0x03, 0x02, 0x01, 0x00]));
        assert!(!is_exact_der_sequence(&[0x30, 0x82, 0x00, 0x80]));
        assert!(!is_exact_der_sequence(&[0x30, 0x03, 0x02, 0x01, 0x00, 0xFF]));
        assert!(!is_exact_der_sequence(&[0x30, 0x04, 0x02, 0x01, 0x00]));
    }
}
