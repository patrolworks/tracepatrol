use crate::fsutil::{is_prohibited_secret_value, is_safe_identifier};

pub const SENSITIVE_KEYS: &[&str] = &[
    "authorization",
    "cookie",
    "password",
    "secret",
    "token",
    "api_key",
    "credential",
    "access_token",
    "refresh_token",
    "private_key",
    "id_token",
    "bearer",
    "basic",
    "jwt",
];

/// Normalize an object key exactly as specified: ASCII lowercase and '-' -> '_'.
pub fn normalize_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for ch in key.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower == '-' {
            out.push('_');
        } else {
            out.push(lower);
        }
    }
    out
}

/// Sensitive-key match is exact on the normalized key (never substring: token != tokens).
pub fn is_sensitive_key(key: &str) -> bool {
    let normalized = normalize_key(key);
    SENSITIVE_KEYS
        .iter()
        .any(|sensitive| *sensitive == normalized)
}

pub const GEN_AI_KEYS: &[&str] = &[
    "gen_ai.operation.name",
    "gen_ai.provider.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.total_tokens",
    "gen_ai.usage.cost",
    "gen_ai.error.type",
    "gen_ai.duration.ms",
];

pub const ATTRIBUTE_KEYS: &[&str] = &[
    "http.request.method",
    "http.route",
    "http.response.status_code",
    "db.system",
    "db.operation.name",
    "db.namespace",
    "tool.name",
    "tool.outcome",
    "error.type",
    "tracepatrol.project",
    "tracepatrol.repository",
    "tracepatrol.terminal",
    "tracepatrol.session_id",
    "tracepatrol.card",
    "tracepatrol.issue",
    "tracepatrol.pr",
    "tracepatrol.step",
    "tracepatrol.run_id",
    "tracepatrol.token.type",
    // R6.3.1 Patrol profile exclusive keys (admitted only on the closed `patrol.v1` path).
    "tracepatrol.profile",
    "tracepatrol.visibility",
    "tracepatrol.card_ref",
    "tracepatrol.stage",
];

pub fn is_allowed_attribute_key(key: &str) -> bool {
    GEN_AI_KEYS.contains(&key) || ATTRIBUTE_KEYS.contains(&key)
}

/// Return true if an allowlisted identifier string is safe to persist (no control chars,
/// whitespace, known secret literal patterns, or oversized value).
pub fn is_safe_admitted_value(value: &str) -> bool {
    is_safe_identifier(value) && !is_prohibited_secret_value(value)
}

/// Attributes allowlist validation is a pure function over (key, value, context). Unknown keys,
/// nested values, sensitive keys and values outside the typed domain are dropped.
pub fn is_sensitive_attribute_key(key: &str) -> bool {
    is_sensitive_key(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_key_exact_normalized() {
        assert!(is_sensitive_key("Authorization"));
        assert!(is_sensitive_key("api-key"));
        assert!(is_sensitive_key("API_KEY"));
        assert!(is_sensitive_key("access-token"));
        assert!(is_sensitive_key("access_token"));
        assert!(is_sensitive_key("private-key"));
        assert!(is_sensitive_key("token"));
        assert!(!is_sensitive_key("tokens"));
        assert!(!is_sensitive_key("input_tokens"));
        assert!(!is_sensitive_key("output_tokens"));
        assert!(!is_sensitive_key("authorization_header"));
    }

    #[test]
    fn allowlist_keys_are_exact() {
        assert!(is_allowed_attribute_key("gen_ai.request.model"));
        assert!(is_allowed_attribute_key("tool.name"));
        assert!(!is_allowed_attribute_key("gen_ai.prompt"));
        assert!(!is_allowed_attribute_key("gen_ai.request.temperature"));
        assert!(!is_allowed_attribute_key("unknown.attr"));
    }

    #[test]
    fn prohibited_values() {
        let bearer = format!("{} {}", "Bearer", "some-value");
        let basic = format!("{} {}", "Basic", "abc");
        let private_block = ["-----", "BEGIN", " ", "PRIVATE", " ", "KEY", "-----"].concat();
        assert!(is_prohibited_secret_value(&bearer));
        assert!(is_prohibited_secret_value(&basic));
        assert!(is_prohibited_secret_value(&private_block));
        assert!(!is_prohibited_secret_value("safe-name"));
    }
}
