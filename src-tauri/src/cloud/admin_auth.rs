//! Super-admin passphrase hashing and session-token verification.
//!
//! Format stored in `user.admin_passphrase_hash`:
//! `pf_admin_v1$<iterations>$<salt_hex>$<sha256_of_pbkdf2_dk_hex>`
//!
//! Double-hashing the derived key (`verifier = SHA-256(dk)`) gives two properties:
//! 1. Local `cloud-user-v2-*.json` stores only `hex(dk)` (`adminToken`), never the
//!    plaintext passphrase.
//! 2. Reading `user.admin_passphrase_hash` from MySQL does not yield `dk`, so an
//!    attacker with database read access still cannot forge `adminToken`.
//! 3. Rotating `admin_passphrase_hash` in MySQL immediately invalidates all
//!    previously cached `adminToken` sessions on every computer.

use aws_lc_rs::{
    constant_time::verify_slices_are_equal,
    pbkdf2::{derive, PBKDF2_HMAC_SHA256},
};
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;

pub const PASSPHRASE_REQUIRED_PREFIX: &str = "ADMIN_PASSPHRASE_REQUIRED:";
const SCHEME: &str = "pf_admin_v1";
const MIN_ITERATIONS: u32 = 10_000;
const MAX_ITERATIONS: u32 = 2_000_000;
const DERIVED_KEY_LEN: usize = 32;
const VERIFIER_LEN: usize = 32;

struct ParsedHash {
    iterations: NonZeroU32,
    salt: Vec<u8>,
    verifier: [u8; VERIFIER_LEN],
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn hex_decode(input: &str) -> Option<Vec<u8>> {
    if input.len() % 2 != 0 {
        return None;
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let hi = (chunk[0] as char).to_digit(16)?;
        let lo = (chunk[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

fn parse_hash(stored_hash: &str) -> Option<ParsedHash> {
    let mut parts = stored_hash.trim().split('$');
    let scheme = parts.next()?;
    let iter_str = parts.next()?;
    let salt_hex = parts.next()?;
    let verifier_hex = parts.next()?;
    if parts.next().is_some() || scheme != SCHEME {
        return None;
    }
    let iterations_raw: u32 = iter_str.parse().ok()?;
    if !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&iterations_raw) {
        return None;
    }
    let iterations = NonZeroU32::new(iterations_raw)?;
    let salt = hex_decode(salt_hex)?;
    if !(16..=64).contains(&salt.len()) {
        return None;
    }
    let verifier_vec = hex_decode(verifier_hex)?;
    let verifier: [u8; VERIFIER_LEN] = verifier_vec.try_into().ok()?;
    Some(ParsedHash {
        iterations,
        salt,
        verifier,
    })
}

pub fn is_valid_hash_format(stored_hash: &str) -> bool {
    parse_hash(stored_hash).is_some()
}

/// Produce a `pf_admin_v1$...` record string for a passphrase and salt.
#[cfg(test)]
pub fn hash_passphrase(passphrase: &str, salt: &[u8], iterations: u32) -> Result<String, String> {
    if passphrase.is_empty() {
        return Err("管理员口令不能为空".into());
    }
    if !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&iterations) {
        return Err("PBKDF2 迭代次数超出允许范围".into());
    }
    if !(16..=64).contains(&salt.len()) {
        return Err("盐值长度需在 16 至 64 字节之间".into());
    }
    let mut dk = [0u8; DERIVED_KEY_LEN];
    derive(
        PBKDF2_HMAC_SHA256,
        NonZeroU32::new(iterations).unwrap(),
        salt,
        passphrase.as_bytes(),
        &mut dk,
    );
    let verifier = Sha256::digest(&dk);
    Ok(format!(
        "{SCHEME}${iterations}${}${}",
        hex_encode(salt),
        hex_encode(&verifier)
    ))
}

/// Verify an interactive admin passphrase against the database hash.
/// On success returns the hex-encoded derived key (`adminToken`) to store locally.
pub fn verify_passphrase(passphrase: &str, stored_hash: &str) -> Result<String, String> {
    let parsed = parse_hash(stored_hash)
        .ok_or_else(|| "管理员账号尚未正确配置口令哈希，请联系数据库管理员".to_owned())?;
    if passphrase.is_empty() {
        return Err(format!(
            "{PASSPHRASE_REQUIRED_PREFIX}该账号为超级管理员，请输入管理员口令"
        ));
    }
    let mut dk = [0u8; DERIVED_KEY_LEN];
    derive(
        PBKDF2_HMAC_SHA256,
        parsed.iterations,
        &parsed.salt,
        passphrase.as_bytes(),
        &mut dk,
    );
    let actual_verifier = Sha256::digest(&dk);
    if verify_slices_are_equal(&actual_verifier[..], &parsed.verifier[..]).is_err() {
        return Err("管理员口令错误".into());
    }
    Ok(hex_encode(&dk))
}

/// Fast constant-time verification of a cached local `adminToken` against the DB hash.
pub fn verify_session_token(admin_token_hex: &str, stored_hash: &str) -> bool {
    let Some(parsed) = parse_hash(stored_hash) else {
        return false;
    };
    let Some(dk) = hex_decode(admin_token_hex.trim()) else {
        return false;
    };
    if dk.len() != DERIVED_KEY_LEN {
        return false;
    }
    let actual_verifier = Sha256::digest(&dk);
    verify_slices_are_equal(&actual_verifier[..], &parsed.verifier[..]).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passphrase_verification_produces_valid_session_token_and_rejects_wrong_inputs() {
        let salt = [0x42u8; 16];
        let stored = hash_passphrase("My-Super-Secret-2026!", &salt, 10_000).unwrap();
        assert!(is_valid_hash_format(&stored));

        let token = verify_passphrase("My-Super-Secret-2026!", &stored).unwrap();
        assert_eq!(token.len(), 64);
        assert!(verify_session_token(&token, &stored));

        // Wrong passphrase fails.
        assert_eq!(
            verify_passphrase("wrong-passphrase", &stored).unwrap_err(),
            "管理员口令错误"
        );
        // Empty passphrase asks for passphrase.
        assert!(verify_passphrase("", &stored)
            .unwrap_err()
            .starts_with(PASSPHRASE_REQUIRED_PREFIX));

        // Database verifier itself cannot be used as a session token.
        let db_verifier = stored.rsplit('$').next().unwrap();
        assert!(!verify_session_token(db_verifier, &stored));

        // Rotating hash in DB invalidates old session token immediately.
        let rotated = hash_passphrase("New-Secret-2026!", &salt, 10_000).unwrap();
        assert!(!verify_session_token(&token, &rotated));
    }

    #[test]
    fn malformed_hashes_fail_closed() {
        for bad in [
            "",
            "plain-password",
            "pf_admin_v1$100$00112233445566778899aabbccddeeff$00",
            "pf_admin_v1$10000$short$0000000000000000000000000000000000000000000000000000000000000000",
        ] {
            assert!(!is_valid_hash_format(bad));
            assert!(verify_passphrase("anything", bad).is_err());
            assert!(!verify_session_token(&"aa".repeat(32), bad));
        }
    }
}
