use std::fs::{self, DirBuilder, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::OnceLock;

use crate::error::TraceError;

pub const STATE_DIR_MODE: u32 = 0o700;
pub const FILE_MODE: u32 = 0o600;

pub fn current_uid() -> Result<u32, TraceError> {
    static UID: OnceLock<u32> = OnceLock::new();
    if let Some(uid) = UID.get() {
        return Ok(*uid);
    }
    // Measure the effective process uid by creating a file as this process in TMPDIR
    // (HOME can point to another owner or be "/" and must never define identity).
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix).map_err(|_| TraceError::Io)?;
    let probe = std::env::temp_dir().join(format!(
        "tracepatrol-uid-{}-{}",
        std::process::id(),
        hex::encode(suffix)
    ));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(FILE_MODE)
        .open(&probe)?;
    let meta = file.metadata()?;
    drop(file);
    let _ = fs::remove_file(&probe);
    let uid = meta.uid();
    let _ = UID.set(uid);
    Ok(uid)
}

pub fn validate_state_dir(path: &Path, create: bool) -> Result<(), TraceError> {
    validate_state_dir_with_uid(path, create, current_uid()?)
}

fn validate_state_dir_with_uid(path: &Path, create: bool, uid: u32) -> Result<(), TraceError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(TraceError::Rejected(
                    "state directory must be a real directory",
                ));
            }
            if meta.permissions().mode() & 0o777 != STATE_DIR_MODE {
                return Err(TraceError::Rejected(
                    "state directory permissions must be 0700",
                ));
            }
            if meta.uid() != uid {
                return Err(TraceError::Rejected("state directory owner mismatch"));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Err(TraceError::NotFound);
            }
            let mut builder = DirBuilder::new();
            builder.mode(STATE_DIR_MODE).recursive(true);
            match builder.create(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            let meta = fs::symlink_metadata(path)?;
            if meta.file_type().is_symlink()
                || !meta.is_dir()
                || meta.permissions().mode() & 0o777 != STATE_DIR_MODE
                || meta.uid() != uid
            {
                return Err(TraceError::Rejected("state directory failed validation"));
            }
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// Validate an existing managed file or sidecar. Returns whether it existed.
pub fn validate_managed_file(path: &Path, require_existing: bool) -> Result<bool, TraceError> {
    let uid = current_uid()?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(TraceError::Rejected("managed file must be a regular file"));
            }
            if meta.permissions().mode() & 0o777 != FILE_MODE {
                return Err(TraceError::Rejected(
                    "managed file permissions must be 0600",
                ));
            }
            if meta.uid() != uid {
                return Err(TraceError::Rejected("managed file owner mismatch"));
            }
            if meta.nlink() != 1 {
                return Err(TraceError::Rejected("managed file must not be hardlinked"));
            }
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if require_existing {
                Err(TraceError::NotFound)
            } else {
                Ok(false)
            }
        }
        Err(error) => Err(error.into()),
    }
}

pub fn path_exists_no_follow(path: &Path) -> Result<bool, TraceError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub fn ensure_private_file(path: &Path, create: bool) -> Result<bool, TraceError> {
    if create {
        let existed = validate_managed_file(path, false)?;
        if !existed {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(FILE_MODE)
                .open(path)?;
            let meta = file.metadata()?;
            if !meta.is_file()
                || meta.permissions().mode() & 0o777 != FILE_MODE
                || meta.nlink() != 1
                || meta.uid() != current_uid()?
            {
                return Err(TraceError::Rejected("managed file validation failed"));
            }
            Ok(false)
        } else {
            Ok(true)
        }
    } else {
        validate_managed_file(path, false)
    }
}

pub fn set_file_0600(path: &Path) -> Result<(), TraceError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.nlink() != 1 {
        return Err(TraceError::Rejected("invalid managed file"));
    }
    if meta.uid() != current_uid()? {
        return Err(TraceError::Rejected("managed file owner mismatch"));
    }
    let mut permissions = meta.permissions();
    permissions.set_mode(FILE_MODE);
    fs::set_permissions(path, permissions)?;
    Ok(())
}

pub fn is_safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

pub fn is_prohibited_secret_value(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if lower.contains("bearer ")
        || lower.contains("basic ")
        || lower.contains("-----begin")
        || lower.contains("private key")
    {
        return true;
    }
    // Conservative JWT-shaped literal: three dot-separated base64url-ish segments.
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() == 3
        && parts.iter().all(|part| !part.is_empty() && part.len() >= 8)
        && parts.iter().all(|part| {
            part.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
    {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_private_dir(label: &str) -> PathBuf {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let path = std::env::temp_dir().join(format!(
            "tracepatrol-fsutil-unit-{label}-{}-{}",
            std::process::id(),
            hex::encode(random)
        ));
        let mut builder = DirBuilder::new();
        builder.mode(STATE_DIR_MODE);
        builder.create(&path).unwrap();
        path
    }

    #[test]
    fn state_dir_owner_mismatch_is_rejected() {
        let dir = temp_private_dir("owner");
        let real_uid = current_uid().unwrap();
        assert!(validate_state_dir_with_uid(&dir, false, real_uid).is_ok());
        let hostile_uid = if real_uid == u32::MAX {
            0
        } else {
            real_uid + 1
        };
        assert!(matches!(
            validate_state_dir_with_uid(&dir, false, hostile_uid),
            Err(TraceError::Rejected("state directory owner mismatch"))
        ));
        let _ = fs::remove_dir_all(&dir);
    }
}
