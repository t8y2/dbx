//! RFC 6238 TOTP generation for SSH keyboard-interactive MFA.
//!
//! Headless hosts (`dbx-mcp`) have no prompt UI, so `request_ssh_prompt`
//! returns `None` and any keyboard-interactive challenge fails closed. A
//! connection that stores its TOTP secret can answer the challenge locally
//! instead, which keeps the fail-closed guarantee for every *other* prompt
//! (host keys, unknown questions) while making MFA bastions reachable.
//!
//! Scope is deliberately narrow: RFC 6238 with its defaults (HMAC-SHA1, 6
//! digits, 30-second steps), which is what authenticator apps and the MFA
//! bastions DBX targets use in practice. HOTP counter mode, alternate digits
//! and alternate periods are out of scope rather than guessed at.

use hmac::{Hmac, Mac};
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

/// RFC 6238 default time step, in seconds.
const TIME_STEP_SECS: u64 = 30;

/// RFC 6238 default code length.
const CODE_DIGITS: u32 = 6;

/// Seconds before a step ends at which [`generate_code_now`] switches early.
///
/// RFC 6238 §5.2 recommends accepting the adjacent steps because a code can
/// cross a step boundary between generation and verification: a code computed
/// at second 29.9 of a step is already stale when the server reads it a moment
/// later. One step either way is the conventional tolerance and keeps the
/// window at three codes rather than the fifty the RFC warns about for HOTP.
const BOUNDARY_TOLERANCE_SECS: u64 = 3;

/// Decodes Base32 (RFC 4648 §6), the encoding every authenticator app exports
/// its secret in.
///
/// Accepts both cases and tolerates `=` padding and interior whitespace, because
/// secrets get copied out of provisioning pages and QR-code exports where all
/// three appear. Eight characters carry five bytes; a trailing partial group is
/// decoded by the same shift-accumulate loop and simply yields fewer bytes,
/// which is what the unpadded form requires. Kept local rather than taking a
/// dependency for the single call site here.
fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 5 / 8 + 1);
    let (mut acc, mut bits) = (0u32, 0u32);
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a',
            b'2'..=b'7' => byte - b'2' + 26,
            // Padding and layout whitespace carry no bits.
            b'=' | b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => return None,
        };
        acc = (acc << 5) | u32::from(value);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// Generates the code for one explicit time step.
///
/// `unix_time` is passed in rather than read from the clock so the RFC 6238
/// test vectors can drive this directly.
pub fn generate_code(secret: &str, unix_time: u64) -> Result<String, String> {
    let key =
        base32_decode(secret).ok_or_else(|| "TOTP secret is not valid Base32 (expected A-Z and 2-7).".to_string())?;
    Ok(code_for_counter(&key, unix_time / TIME_STEP_SECS))
}

/// Generates the code to submit now, tolerating a step boundary.
///
/// Inside the last [`BOUNDARY_TOLERANCE_SECS`] of a step the *next* step's code
/// is returned instead: the current one expires before the server can verify
/// it, and the server accepts the next step early under the same tolerance it
/// uses for late codes. Everywhere else this is the plain current-step code.
pub fn generate_code_now(secret: &str, unix_time: u64) -> Result<String, String> {
    let step = unix_time / TIME_STEP_SECS;
    let step = if unix_time % TIME_STEP_SECS + BOUNDARY_TOLERANCE_SECS >= TIME_STEP_SECS { step + 1 } else { step };
    let key =
        base32_decode(secret).ok_or_else(|| "TOTP secret is not valid Base32 (expected A-Z and 2-7).".to_string())?;
    Ok(code_for_counter(&key, step))
}

/// Computes the RFC 4226 code for an explicit counter value.
fn code_for_counter(key: &[u8], counter: u64) -> String {
    let counter = counter.to_be_bytes();

    let mut mac = HmacSha1::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(&counter);
    let digest = mac.finalize().into_bytes();

    // RFC 4226 §5.3 dynamic truncation: the low nibble of the last byte picks
    // the 4-byte window, then the top bit is masked off to avoid sign issues.
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);

    format!("{:0width$}", binary % 10u32.pow(CODE_DIGITS), width = CODE_DIGITS as usize)
}

/// Whether this one prompt is asking for a one-time code.
///
/// This is a *text* match only, and callers must not submit a code because of
/// it alone: [`challenge_plan`] decides which answers may be generated.
pub fn is_totp_prompt(prompt: &str) -> bool {
    let prompt = prompt.to_lowercase();
    const MARKERS: [&str; 9] =
        ["otp", "totp", "one-time", "one time", "verification code", "authenticator", "验证码", "动态密码", "动态口令"];
    MARKERS.iter().any(|marker| prompt.contains(marker))
}

/// How many prompts in one challenge may be answered with a generated code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeAnswer {
    /// Leave every prompt to the dialog.
    None,
    /// Generate a code for the prompt at this index; its siblings stay
    /// interactive.
    At(usize),
}

/// Decides, per challenge, which — if any — prompt gets a locally generated code.
///
/// The decision has to span the whole challenge because the server verifies the
/// answers as one unit: a form that pairs `Password:` with `OTP Code:` must be
/// answered field by field, and refusing the whole form would push the code
/// prompt into a dialog the user has no code for.
///
/// Recognising a code prompt is not enough on its own. The rules below keep the
/// generated answer off any prompt that is plainly asking for something else,
/// and off a challenge the server may treat as a credential form:
///
/// * a non-blank secret must be configured, and no code may have been spent yet
///   in this session, so a rejected round falls back to the dialog instead of
///   burning fresh codes;
/// * exactly one prompt may look like a code request — two of them is a shape
///   DBX has never seen and cannot answer safely;
/// * a multi-prompt challenge is only answered when every other prompt is
///   recognisably *not* a credential request. Anything that could be a password
///   field (`Password:`, `Passphrase:`, an empty or unrecognised question) keeps
///   the whole challenge interactive, because a generated code alongside a
///   guessed credential is worse than one extra dialog.
///
/// An echoed code prompt is answered: several bastions flag the OTP field as
/// echo-visible while masking it on their side, and refusing those would make a
/// correctly configured connection unusable. The code is short lived and single
/// use, and it is what the user would have typed anyway.
pub fn challenge_plan(secret: Option<&str>, prompts: &[(&str, bool)], totp_spent: bool) -> CodeAnswer {
    if totp_spent {
        return CodeAnswer::None;
    }
    if secret.is_none_or(|secret| secret.trim().is_empty()) {
        return CodeAnswer::None;
    }

    let mut code_at = None;
    for (index, (prompt, _echo)) in prompts.iter().enumerate() {
        if is_totp_prompt(prompt) {
            if code_at.is_some() {
                return CodeAnswer::None;
            }
            code_at = Some(index);
        }
    }
    let Some(code_at) = code_at else {
        return CodeAnswer::None;
    };

    // A lone code prompt is the common MFA shape.
    if prompts.len() == 1 {
        return CodeAnswer::At(code_at);
    }

    // With siblings, every one of them must be clearly not a credential prompt.
    let siblings_are_safe = prompts
        .iter()
        .enumerate()
        .filter(|(index, _)| *index != code_at)
        .all(|(_, (prompt, _))| is_non_credential_prompt(prompt));
    if siblings_are_safe {
        CodeAnswer::At(code_at)
    } else {
        CodeAnswer::None
    }
}

/// Whether a prompt is clearly asking for something other than a credential.
///
/// Deliberately narrow: only wording DBX can attribute to a non-secret answer
/// qualifies. An unrecognised prompt counts as a credential so the challenge
/// stays interactive.
fn is_non_credential_prompt(prompt: &str) -> bool {
    let prompt = prompt.to_lowercase();
    const MARKERS: [&str; 6] = ["username", "user name", "account", "domain", "登录名", "用户名"];
    MARKERS.iter().any(|marker| prompt.contains(marker))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 6238 Appendix B, SHA-1 rows. The SHA-256/SHA-512 rows use different
    /// secrets and are out of scope for this module.
    ///
    /// The RFC tabulates 8-digit codes; DBX implements the 6-digit default that
    /// authenticator apps and bastions use, so each expected value below is the
    /// low 6 digits of the RFC's 8. (`T=1111111109` is `07081804` in the RFC,
    /// hence `081804` here.)
    #[test]
    fn rfc6238_sha1_vectors() {
        // ASCII "12345678901234567890", the RFC's seed, in Base32.
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        let vectors = [
            (59u64, "287082"),
            (1111111109, "081804"),
            (1111111111, "050471"),
            (1234567890, "005924"),
            (2000000000, "279037"),
            (20000000000, "353130"),
        ];
        for (time, expected) in vectors {
            assert_eq!(generate_code(secret, time).unwrap(), expected, "T={time}");
        }
    }

    #[test]
    fn base32_decodes_the_rfc_seed() {
        assert_eq!(base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap(), b"12345678901234567890");
        assert!(base32_decode("GEZD1NBV").is_none(), "'1' is outside the alphabet");
    }

    /// Secrets arrive from provisioning pages in whatever case and padding the
    /// page used, so the decoder must not reject a perfectly valid secret.
    #[test]
    fn base32_accepts_lowercase_padding_and_whitespace() {
        let expected = b"12345678901234567890";
        assert_eq!(base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap(), expected);
        assert_eq!(base32_decode("gezdgnbvgy3tqojqgezdgnbvgy3tqojq").unwrap(), expected);
        assert_eq!(base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ====").unwrap(), expected);
        assert_eq!(base32_decode(" GEZDGNBV GY3TQOJQ GEZDGNBVGY3TQOJQ \n").unwrap(), expected);
    }

    /// Near a step boundary the next step's code is submitted, because the
    /// current one would expire before the server could verify it.
    #[test]
    fn code_switches_to_the_next_step_near_the_boundary() {
        let secret = "JBSWY3DPEHPK3PXP";
        let step_start = 1_700_000_010u64 - 1_700_000_010 % TIME_STEP_SECS;
        let current = generate_code(secret, step_start).unwrap();

        // Comfortably inside the step: current code.
        assert_eq!(generate_code_now(secret, step_start).unwrap(), current);
        assert_eq!(generate_code_now(secret, step_start + 10).unwrap(), current);

        // Within the tolerance window: next step's code.
        let next = generate_code(secret, step_start + TIME_STEP_SECS).unwrap();
        assert_eq!(generate_code_now(secret, step_start + TIME_STEP_SECS - 1).unwrap(), next);
        assert_eq!(generate_code_now(secret, step_start + TIME_STEP_SECS - BOUNDARY_TOLERANCE_SECS).unwrap(), next);
    }

    /// The same code must repeat within a step and change across one.
    #[test]
    fn codes_are_stable_within_a_step() {
        let secret = "JBSWY3DPEHPK3PXP";
        let start = 1_700_000_000u64 - 1_700_000_000 % TIME_STEP_SECS;
        assert_eq!(generate_code(secret, start).unwrap(), generate_code(secret, start + TIME_STEP_SECS - 1).unwrap());
        assert_ne!(generate_code(secret, start).unwrap(), generate_code(secret, start + TIME_STEP_SECS).unwrap());
    }

    #[test]
    fn prompt_matching_covers_the_common_bastion_wording() {
        assert!(is_totp_prompt("OTP Code: "));
        assert!(is_totp_prompt("Verification code:"));
        assert!(is_totp_prompt("Enter your authenticator token"));
        assert!(is_totp_prompt("请输入验证码"));
        assert!(is_totp_prompt("动态密码"));
    }

    /// Anything DBX cannot attribute to a TOTP challenge must not be answered
    /// on the user's behalf — those prompts stay interactive or fail closed.
    #[test]
    fn prompt_matching_leaves_unknown_questions_alone() {
        assert!(!is_totp_prompt("Password: "));
        assert!(!is_totp_prompt("Which account do you want?"));
        assert!(!is_totp_prompt(""));
    }

    const SECRET: Option<&str> = Some("JBSWY3DPEHPK3PXP");

    /// The lone-code-prompt shape most bastions use.
    #[test]
    fn challenge_answers_a_lone_code_prompt() {
        assert_eq!(
            challenge_plan(SECRET, &[("Please enter the mobile app OTP verification code:", true)], false),
            CodeAnswer::At(0)
        );
        assert_eq!(challenge_plan(SECRET, &[("OTP Code: ", false)], false), CodeAnswer::At(0));
        assert_eq!(challenge_plan(SECRET, &[("请输入验证码", false)], false), CodeAnswer::At(0));
    }

    /// A bastion that masks the field but still flags it echo-visible must not
    /// be locked out; a real one sends exactly this shape.
    #[test]
    fn challenge_answers_an_echoed_code_prompt() {
        assert_eq!(challenge_plan(SECRET, &[("Verification code:", true)], false), CodeAnswer::At(0));
    }

    /// A code paired with a username is answerable field by field: the username
    /// is not a secret.
    #[test]
    fn challenge_answers_a_code_prompt_beside_a_username() {
        let prompts = [("Username: ", false), ("OTP Code: ", false)];
        assert_eq!(challenge_plan(SECRET, &prompts, false), CodeAnswer::At(1));
    }

    /// A code beside anything that could be a password keeps the challenge
    /// interactive: a generated code plus a guessed credential is worse than
    /// one extra dialog.
    #[test]
    fn challenge_refuses_when_a_sibling_may_be_a_credential() {
        assert_eq!(challenge_plan(SECRET, &[("Password: ", false), ("OTP Code: ", false)], false), CodeAnswer::None);
        assert_eq!(challenge_plan(SECRET, &[("Passphrase: ", false), ("OTP Code: ", false)], false), CodeAnswer::None);
        // An unrecognised question is treated as a credential.
        assert_eq!(challenge_plan(SECRET, &[("Which role?", false), ("OTP Code: ", false)], false), CodeAnswer::None);
    }

    /// Two prompts that both look like code requests is a shape DBX cannot
    /// attribute, so it stays interactive rather than guessing.
    #[test]
    fn challenge_refuses_two_code_prompts() {
        let prompts = [("OTP Code: ", false), ("Verification code: ", false)];
        assert_eq!(challenge_plan(SECRET, &prompts, false), CodeAnswer::None);
    }

    /// A challenge with no code prompt at all stays interactive.
    #[test]
    fn challenge_ignores_prompts_without_a_code_request() {
        assert_eq!(challenge_plan(SECRET, &[("Password: ", false)], false), CodeAnswer::None);
        assert_eq!(challenge_plan(SECRET, &[], false), CodeAnswer::None);
    }

    /// A code is single-use per session: once spent, later rounds are prompted.
    #[test]
    fn challenge_answers_nothing_once_the_code_was_spent() {
        let prompts = [("OTP Code: ", false)];
        assert_eq!(challenge_plan(SECRET, &prompts, false), CodeAnswer::At(0));
        assert_eq!(challenge_plan(SECRET, &prompts, true), CodeAnswer::None);
    }

    /// No secret, or only whitespace, keeps the previous interactive behaviour.
    #[test]
    fn challenge_requires_a_configured_secret() {
        let prompts = [("OTP Code: ", false)];
        assert_eq!(challenge_plan(None, &prompts, false), CodeAnswer::None);
        assert_eq!(challenge_plan(Some(""), &prompts, false), CodeAnswer::None);
        assert_eq!(challenge_plan(Some("   "), &prompts, false), CodeAnswer::None);
    }
}
