//! Canonical JSON envelope serialization, Ed25519 signing/verification,
//! argument hashing, expiry validation, and replay protection.
//!
//! Mirrors `packages/device-protocol/src/envelope.ts` and
//! `packages/device-runtime/src/envelope.ts`.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EnvelopeError {
    #[error("unknown signature_kid: {0}")]
    UnknownKeyId(String),
    #[error("invalid signature encoding: {0}")]
    InvalidSignatureEncoding(String),
    #[error("envelope signature verification failed")]
    InvalidSignature,
    #[error("envelope expired")]
    ExpiredEnvelope,
    #[error("attempt already executed")]
    ReplayDetected,
    #[error("input_hash mismatch")]
    InputHashMismatch,
    #[error("serialization error: {0}")]
    Serialization(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationEnvelope {
    pub operation_id: String,
    pub attempt_id: String,
    pub runtime_session_id: String,
    pub runtime_capability_id: String,
    pub runtime_exposure_id: String,
    pub runtime_tool_id: String,
    pub runtime_tool_revision_id: String,
    pub input_hash: String,
    pub task_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_authorization: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cua_focus_scope_id: Option<String>,
    pub issued_at: String,
    pub expires_at: String,
    pub signature_kid: String,
    pub signature: String,
}

/// Deterministic canonical JSON serializer matching `canonicalizeEnvelopePayload`.
/// Object keys are sorted lexicographically and `Value::Null` inside objects is
/// preserved while `None` fields omitted before serialization are absent.
pub fn canonicalize_json(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).expect("primitive JSON serialization cannot fail")
        }
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonicalize_json).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let k_json = serde_json::to_string(k).expect("string key serialization");
                    let v_json = canonicalize_json(&map[k]);
                    format!("{k_json}:{v_json}")
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

/// Compute `sha256:<hex>` of the canonical JSON representation of `value`.
pub fn hash_arguments(value: &Value) -> String {
    let canonical = canonicalize_json(value);
    let digest = Sha256::digest(canonical.as_bytes());
    format!("sha256:{}", hex::encode(digest))
}

/// Canonicalize an `OperationEnvelope` with its `signature` field removed.
pub fn canonical_envelope_signing_payload(
    envelope: &OperationEnvelope,
) -> Result<String, EnvelopeError> {
    let mut val =
        serde_json::to_value(envelope).map_err(|e| EnvelopeError::Serialization(e.to_string()))?;
    if let Some(obj) = val.as_object_mut() {
        obj.remove("signature");
    }
    Ok(canonicalize_json(&val))
}

/// Sign an `OperationEnvelope` in-place (setting `envelope.signature`) using Ed25519.
pub fn sign_envelope(
    envelope: &mut OperationEnvelope,
    signing_key: &SigningKey,
) -> Result<String, EnvelopeError> {
    let payload = canonical_envelope_signing_payload(envelope)?;
    let sig: Signature = signing_key.sign(payload.as_bytes());
    let encoded = BASE64.encode(sig.to_bytes());
    envelope.signature = encoded.clone();
    Ok(encoded)
}

pub struct InMemoryEnvelopeVerifier {
    replay_capacity: usize,
    replay: HashMap<String, DateTime<Utc>>,
    replay_order: VecDeque<String>,
}

impl InMemoryEnvelopeVerifier {
    pub fn new(replay_capacity: usize) -> Self {
        Self {
            replay_capacity,
            replay: HashMap::new(),
            replay_order: VecDeque::new(),
        }
    }

    fn gc(&mut self, now: DateTime<Utc>) {
        if self.replay.len() <= self.replay_capacity {
            return;
        }
        self.replay.retain(|_, exp| *exp >= now);
        while self.replay.len() > self.replay_capacity {
            let Some(oldest) = self.replay_order.pop_front() else {
                break;
            };
            self.replay.remove(&oldest);
        }
        if self.replay_order.len() > self.replay.len().saturating_mul(2) {
            let replay = &self.replay;
            self.replay_order.retain(|id| replay.contains_key(id));
        }
    }

    /// Verify signature, expiry, replay resistance, and `input_hash` at `now`.
    pub fn verify_at(
        &mut self,
        envelope: &OperationEnvelope,
        actual_args_hash: &str,
        server_public_keys: &HashMap<String, VerifyingKey>,
        now: DateTime<Utc>,
    ) -> Result<(), EnvelopeError> {
        let pubkey = server_public_keys
            .get(&envelope.signature_kid)
            .ok_or_else(|| EnvelopeError::UnknownKeyId(envelope.signature_kid.clone()))?;

        let sig_bytes = BASE64
            .decode(&envelope.signature)
            .map_err(|e| EnvelopeError::InvalidSignatureEncoding(e.to_string()))?;
        let signature = Signature::from_slice(&sig_bytes)
            .map_err(|e| EnvelopeError::InvalidSignatureEncoding(e.to_string()))?;

        let payload = canonical_envelope_signing_payload(envelope)?;
        pubkey
            .verify(payload.as_bytes(), &signature)
            .map_err(|_| EnvelopeError::InvalidSignature)?;

        let expires_at = DateTime::parse_from_rfc3339(&envelope.expires_at)
            .map_err(|_| EnvelopeError::ExpiredEnvelope)?
            .with_timezone(&Utc);
        if expires_at < now {
            return Err(EnvelopeError::ExpiredEnvelope);
        }

        if self.replay.contains_key(&envelope.attempt_id) {
            return Err(EnvelopeError::ReplayDetected);
        }
        self.replay
            .insert(envelope.attempt_id.clone(), expires_at);
        self.replay_order.push_back(envelope.attempt_id.clone());
        self.gc(now);

        if actual_args_hash != envelope.input_hash {
            return Err(EnvelopeError::InputHashMismatch);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use serde_json::json;

    fn test_signing_key() -> SigningKey {
        let mut seed = [0u8; 32];
        getrandom::getrandom(&mut seed).unwrap();
        SigningKey::from_bytes(&seed)
    }

    fn sample_envelope(args: &Value, expires_at: DateTime<Utc>) -> OperationEnvelope {
        OperationEnvelope {
            operation_id: "00000000-0000-0000-0000-000000000001".into(),
            attempt_id: "00000000-0000-0000-0000-000000000002".into(),
            runtime_session_id: "00000000-0000-0000-0000-000000000003".into(),
            runtime_capability_id: "00000000-0000-0000-0000-000000000004".into(),
            runtime_exposure_id: "00000000-0000-0000-0000-000000000005".into(),
            runtime_tool_id: "00000000-0000-0000-0000-000000000006".into(),
            runtime_tool_revision_id: "00000000-0000-0000-0000-000000000007".into(),
            input_hash: hash_arguments(args),
            task_mode: "interactive".into(),
            runtime_authorization: None,
            cua_focus_scope_id: None,
            issued_at: Utc::now().to_rfc3339(),
            expires_at: expires_at.to_rfc3339(),
            signature_kid: "kid-1".into(),
            signature: String::new(),
        }
    }

    #[test]
    fn canonical_json_sorts_nested_keys_deterministically() {
        let a = json!({"b": 1, "a": {"z": true, "m": [2, 1]}});
        let b = json!({"a": {"m": [2, 1], "z": true}, "b": 1});
        assert_eq!(canonicalize_json(&a), canonicalize_json(&b));
        assert_eq!(
            canonicalize_json(&a),
            r#"{"a":{"m":[2,1],"z":true},"b":1}"#
        );
        assert_eq!(hash_arguments(&a), hash_arguments(&b));
    }

    #[test]
    fn sign_and_verify_succeeds_and_rejects_tampering() {
        let sk = test_signing_key();
        let mut keys = HashMap::new();
        keys.insert("kid-1".to_string(), sk.verifying_key());

        let args = json!({"path": "/tmp/a", "recursive": false});
        let now = Utc::now();
        let mut env = sample_envelope(&args, now + Duration::minutes(5));
        sign_envelope(&mut env, &sk).unwrap();

        let mut verifier = InMemoryEnvelopeVerifier::new(100);
        let args_hash = hash_arguments(&args);
        assert_eq!(verifier.verify_at(&env, &args_hash, &keys, now), Ok(()));

        // Replay must be rejected
        assert_eq!(
            verifier.verify_at(&env, &args_hash, &keys, now),
            Err(EnvelopeError::ReplayDetected)
        );

        // Tampered payload must fail signature verification
        let mut tampered = env.clone();
        tampered.attempt_id = "00000000-0000-0000-0000-000000000099".into();
        assert_eq!(
            verifier.verify_at(&tampered, &args_hash, &keys, now),
            Err(EnvelopeError::InvalidSignature)
        );
    }

    #[test]
    fn rejects_expired_unparseable_unknown_kid_and_hash_mismatch() {
        let sk = test_signing_key();
        let mut keys = HashMap::new();
        keys.insert("kid-1".to_string(), sk.verifying_key());

        let args = json!({"cmd": "ls"});
        let now = Utc::now();
        let mut verifier = InMemoryEnvelopeVerifier::new(100);

        // Expired
        let mut expired = sample_envelope(&args, now - Duration::seconds(1));
        sign_envelope(&mut expired, &sk).unwrap();
        assert_eq!(
            verifier.verify_at(&expired, &hash_arguments(&args), &keys, now),
            Err(EnvelopeError::ExpiredEnvelope)
        );

        // Unparseable expires_at fails closed as ExpiredEnvelope
        let mut bad_exp = sample_envelope(&args, now + Duration::minutes(5));
        bad_exp.expires_at = "not-a-timestamp".into();
        sign_envelope(&mut bad_exp, &sk).unwrap();
        assert_eq!(
            verifier.verify_at(&bad_exp, &hash_arguments(&args), &keys, now),
            Err(EnvelopeError::ExpiredEnvelope)
        );

        // Unknown kid
        let mut unknown = sample_envelope(&args, now + Duration::minutes(5));
        unknown.signature_kid = "kid-unknown".into();
        sign_envelope(&mut unknown, &sk).unwrap();
        assert_eq!(
            verifier.verify_at(&unknown, &hash_arguments(&args), &keys, now),
            Err(EnvelopeError::UnknownKeyId("kid-unknown".into()))
        );

        // Input hash mismatch
        let mut mismatch = sample_envelope(&args, now + Duration::minutes(5));
        sign_envelope(&mut mismatch, &sk).unwrap();
        assert_eq!(
            verifier.verify_at(&mismatch, "sha256:deadbeef", &keys, now),
            Err(EnvelopeError::InputHashMismatch)
        );
    }

    #[test]
    fn evicts_oldest_unexpired_replay_entries_when_capacity_exceeded() {
        let sk = test_signing_key();
        let mut keys = HashMap::new();
        keys.insert("kid-1".to_string(), sk.verifying_key());

        let args = json!({"cmd": "ls"});
        let args_hash = hash_arguments(&args);
        let now = Utc::now();
        let mut verifier = InMemoryEnvelopeVerifier::new(2);

        let mut env1 = sample_envelope(&args, now + Duration::minutes(5));
        env1.attempt_id = "attempt-1".into();
        sign_envelope(&mut env1, &sk).unwrap();

        let mut env2 = sample_envelope(&args, now + Duration::minutes(5));
        env2.attempt_id = "attempt-2".into();
        sign_envelope(&mut env2, &sk).unwrap();

        let mut env3 = sample_envelope(&args, now + Duration::minutes(5));
        env3.attempt_id = "attempt-3".into();
        sign_envelope(&mut env3, &sk).unwrap();

        assert_eq!(verifier.verify_at(&env1, &args_hash, &keys, now), Ok(()));
        assert_eq!(verifier.verify_at(&env2, &args_hash, &keys, now), Ok(()));
        assert_eq!(verifier.verify_at(&env3, &args_hash, &keys, now), Ok(()));

        assert_eq!(verifier.replay.len(), 2);
        // env2 and env3 are retained -> replay rejected
        assert_eq!(
            verifier.verify_at(&env2, &args_hash, &keys, now),
            Err(EnvelopeError::ReplayDetected)
        );
        assert_eq!(
            verifier.verify_at(&env3, &args_hash, &keys, now),
            Err(EnvelopeError::ReplayDetected)
        );
        // env1 was evicted -> accepted again
        assert_eq!(verifier.verify_at(&env1, &args_hash, &keys, now), Ok(()));
    }
}
