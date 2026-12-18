use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use crate::error::TraceError;
use crate::fsutil::{
    is_prohibited_secret_value, is_safe_identifier, validate_managed_file, validate_state_dir,
};

pub const ALLOWED_PAIRS_FILE: &str = "allowed_pairs";
pub const ALLOWLISTS_FILE: &str = "allowlists";

#[derive(Debug, Clone, Default)]
pub struct CliAllowFlags {
    pub pairs: Vec<String>,
    pub sessions: Vec<String>,
    pub terminals: Vec<String>,
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AllowConfig {
    pub allowed_pairs: BTreeSet<(String, String)>,
    pub allowed_sessions: BTreeSet<String>,
    pub allowed_terminals: BTreeSet<String>,
    pub allowed_names: BTreeSet<String>,
}

impl AllowConfig {
    pub fn load(
        state_dir: &Path,
        flags: &CliAllowFlags,
        create_state_dir: bool,
    ) -> Result<Self, TraceError> {
        if create_state_dir {
            validate_state_dir(state_dir, true)?;
        } else {
            validate_state_dir(state_dir, false)?;
        }
        let mut config = AllowConfig::default();
        let pairs_path = state_dir.join(ALLOWED_PAIRS_FILE);
        if validate_managed_file(&pairs_path, false)? {
            let text = fs::read_to_string(&pairs_path)?;
            for line in text.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let line = line.strip_prefix("pair ").unwrap_or(line).trim();
                config.add_pair(line)?;
            }
        }
        let lists_path = state_dir.join(ALLOWLISTS_FILE);
        if validate_managed_file(&lists_path, false)? {
            let text = fs::read_to_string(&lists_path)?;
            for line in text.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let (key, value) = line
                    .split_once(' ')
                    .or_else(|| line.split_once('='))
                    .or_else(|| line.split_once(':'))
                    .ok_or(TraceError::InvalidConfig("invalid allowlist entry"))?;
                let value = value.trim();
                validate_allow_value(value)?;
                match key.trim() {
                    "session" | "allow_session" => {
                        config.allowed_sessions.insert(value.to_string());
                    }
                    "terminal" | "allow_terminal" => {
                        config.allowed_terminals.insert(value.to_string());
                    }
                    "name" | "allow_name" => {
                        config.allowed_names.insert(value.to_string());
                    }
                    _ => return Err(TraceError::InvalidConfig("invalid allowlist key")),
                }
            }
        }
        for pair in &flags.pairs {
            config.add_pair(pair.trim())?;
        }
        for value in &flags.sessions {
            validate_allow_value(value)?;
            config.allowed_sessions.insert(value.clone());
        }
        for value in &flags.terminals {
            validate_allow_value(value)?;
            config.allowed_terminals.insert(value.clone());
        }
        for value in &flags.names {
            validate_allow_value(value)?;
            config.allowed_names.insert(value.clone());
        }
        config.validate_repository_uniqueness()?;
        Ok(config)
    }

    pub fn add_pair(&mut self, text: &str) -> Result<(), TraceError> {
        let (project, repository) = text.split_once(':').ok_or(TraceError::InvalidConfig(
            "allowed pair must be project:repository",
        ))?;
        if repository.contains(':') {
            return Err(TraceError::InvalidConfig(
                "allowed pair must be project:repository",
            ));
        }
        validate_slug(project)?;
        validate_slug(repository)?;
        self.allowed_pairs
            .insert((project.to_string(), repository.to_string()));
        Ok(())
    }

    pub fn validate_repository_uniqueness(&self) -> Result<(), TraceError> {
        let mut by_repo: BTreeMap<&str, &str> = BTreeMap::new();
        for (project, repository) in &self.allowed_pairs {
            if let Some(previous) = by_repo.insert(repository.as_str(), project.as_str()) {
                if previous != project.as_str() {
                    return Err(TraceError::InvalidConfig(
                        "repository must belong to a single project",
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn require_pair(&self, project: &str, repository: &str) -> Result<(), TraceError> {
        if !self
            .allowed_pairs
            .contains(&(project.to_string(), repository.to_string()))
        {
            return Err(TraceError::Rejected("project/repository pair not allowed"));
        }
        Ok(())
    }

    pub fn is_allowed_session(&self, value: &str) -> bool {
        self.allowed_sessions.contains(value)
    }

    pub fn is_allowed_terminal(&self, value: &str) -> bool {
        self.allowed_terminals.contains(value)
    }

    pub fn is_allowed_name(&self, value: &str) -> bool {
        self.allowed_names.contains(value)
    }
}

fn validate_allow_value(value: &str) -> Result<(), TraceError> {
    if !is_safe_identifier(value) || is_prohibited_secret_value(value) {
        return Err(TraceError::InvalidConfig("invalid allowlist value"));
    }
    Ok(())
}

pub fn validate_slug(value: &str) -> Result<(), TraceError> {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return Err(TraceError::Rejected("invalid slug length"));
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(TraceError::Rejected("invalid slug first character"));
    }
    for byte in &bytes[1..] {
        if !(byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || *byte == b'.'
            || *byte == b'_'
            || *byte == b'-')
        {
            return Err(TraceError::Rejected("invalid slug character"));
        }
    }
    if value.contains("..") {
        return Err(TraceError::Rejected("slug must not contain .."));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert!(validate_slug("patrolworks").is_ok());
        assert!(validate_slug("tracepatrol-1.0_x").is_ok());
        assert!(validate_slug("Patrol").is_err());
        assert!(validate_slug("../patrol").is_err());
        assert!(validate_slug("a..b").is_err());
        assert!(validate_slug("").is_err());
        assert!(validate_slug(&"a".repeat(65)).is_err());
    }

    #[test]
    fn duplicate_repository_rejected() {
        let mut cfg = AllowConfig::default();
        cfg.add_pair("patrolworks:tracepatrol").unwrap();
        cfg.add_pair("other:tracepatrol").unwrap();
        assert!(cfg.validate_repository_uniqueness().is_err());
    }
}
