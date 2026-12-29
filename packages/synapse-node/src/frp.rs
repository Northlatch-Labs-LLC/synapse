//! TOML-safe `frpc.toml` config builder mirroring `packages/device-runtime/src/tunnel/frp.ts`.

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrpError {
    #[error("Invalid {field} for frpc config: CR/LF characters are not allowed")]
    CrLfNotAllowed { field: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrpcConfigInput {
    pub server_addr: String,
    pub server_port: u16,
    pub auth_token: String,
    pub registration_token: String,
    pub local_port: u16,
    pub vhost_host: String,
}

/// Escape a string for inclusion inside a TOML basic string (`"..."`).
/// Rejects `\r` and `\n` to prevent line-based TOML key/section injection.
pub fn escape_toml_string(value: &str, field_name: &str) -> Result<String, FrpError> {
    if value.contains('\r') || value.contains('\n') {
        return Err(FrpError::CrLfNotAllowed {
            field: field_name.to_string(),
        });
    }
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    Ok(out)
}

/// Build a TOML-safe `frpc.toml` configuration.
pub fn build_frpc_config(input: &FrpcConfigInput) -> Result<String, FrpError> {
    let server_addr = escape_toml_string(&input.server_addr, "serverAddr")?;
    let auth_token = escape_toml_string(&input.auth_token, "authToken")?;
    let registration_token =
        escape_toml_string(&input.registration_token, "registrationToken")?;
    let vhost_host = escape_toml_string(&input.vhost_host, "vhostHost")?;

    Ok([
        format!("serverAddr = \"{server_addr}\""),
        format!("serverPort = {}", input.server_port),
        "auth.method = \"token\"".to_string(),
        format!("auth.token = \"{auth_token}\""),
        String::new(),
        "[[proxies]]".to_string(),
        format!("name = \"device-{registration_token}\""),
        "type = \"http\"".to_string(),
        "localIP = \"127.0.0.1\"".to_string(),
        format!("localPort = {}", input.local_port),
        format!("customDomains = [\"{vhost_host}\"]"),
        "# device runtime listens on loopback; frps routes /d/<token>/* to it.".to_string(),
        format!("locations = [\"/d/{registration_token}\"]"),
        String::new(),
    ]
    .join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input() -> FrpcConfigInput {
        FrpcConfigInput {
            server_addr: "edge.synapse.test".into(),
            server_port: 7000,
            auth_token: "tok-123".into(),
            registration_token: "reg-abc".into(),
            local_port: 8443,
            vhost_host: "dev.synapse.test".into(),
        }
    }

    #[test]
    fn builds_expected_frpc_toml() {
        let cfg = build_frpc_config(&sample_input()).unwrap();
        assert!(cfg.contains("serverAddr = \"edge.synapse.test\""));
        assert!(cfg.contains("serverPort = 7000"));
        assert!(cfg.contains("auth.token = \"tok-123\""));
        assert!(cfg.contains("name = \"device-reg-abc\""));
        assert!(cfg.contains("localPort = 8443"));
        assert!(cfg.contains("customDomains = [\"dev.synapse.test\"]"));
        assert!(cfg.contains("locations = [\"/d/reg-abc\"]"));
    }

    #[test]
    fn escapes_backslashes_and_quotes_against_toml_injection() {
        let mut inp = sample_input();
        inp.auth_token = r#"evil" + foo = "bar" \"#.into();
        inp.vhost_host = r#"a"b\c"#.into();
        let cfg = build_frpc_config(&inp).unwrap();
        assert!(cfg.contains(r#"auth.token = "evil\" + foo = \"bar\" \\""#));
        assert!(cfg.contains(r#"customDomains = ["a\"b\\c"]"#));
    }

    #[test]
    fn rejects_cr_and_lf_in_all_string_fields() {
        let payloads = [
            "ok\n[[proxies]]\nname = \"pwn\"",
            "ok\r[[proxies]]",
            "ok\r\n",
        ];
        for payload in payloads {
            let mut a = sample_input();
            a.server_addr = payload.into();
            assert_eq!(
                build_frpc_config(&a),
                Err(FrpError::CrLfNotAllowed {
                    field: "serverAddr".into()
                })
            );

            let mut b = sample_input();
            b.auth_token = payload.into();
            assert_eq!(
                build_frpc_config(&b),
                Err(FrpError::CrLfNotAllowed {
                    field: "authToken".into()
                })
            );

            let mut c = sample_input();
            c.registration_token = payload.into();
            assert_eq!(
                build_frpc_config(&c),
                Err(FrpError::CrLfNotAllowed {
                    field: "registrationToken".into()
                })
            );

            let mut d = sample_input();
            d.vhost_host = payload.into();
            assert_eq!(
                build_frpc_config(&d),
                Err(FrpError::CrLfNotAllowed {
                    field: "vhostHost".into()
                })
            );
        }
    }
}
