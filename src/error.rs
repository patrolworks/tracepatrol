use thiserror::Error;

pub const IDEMPOTENCY_ID_MISMATCH: &str = "id payload mismatch";
pub const IDEMPOTENCY_ID_REUSED: &str = "id already used by another event";
pub const IDEMPOTENCY_SPAN_ID_ROWS: &str = "span identity and id point to different rows";
pub const IDEMPOTENCY_SPAN_ID_MISMATCH: &str = "span id payload mismatch";

/// Sanitized error type: variants never carry raw input values, paths, secrets or SQL text.
#[derive(Debug, Error)]
pub enum TraceError {
    #[error("invalid json")]
    InvalidJson,
    #[error("invalid field: {0}")]
    InvalidField(&'static str),
    #[error("permanent rejection: {0}")]
    Rejected(&'static str),
    #[error("conflict: {0}")]
    Conflict(&'static str),
    #[error("profile rejection: {}", .0.as_str())]
    Profile(crate::profile::ProfileReason),
    #[error("not found")]
    NotFound,
    #[error("writer lock held")]
    Locked,
    #[error("cursor expired")]
    CursorExpired,
    #[error("store id mismatch")]
    StoreIdMismatch,
    #[error("storage busy")]
    StorageBusy,
    #[error("storage full")]
    StorageFull,
    #[error("invalid configuration: {0}")]
    InvalidConfig(&'static str),
    #[error("io error")]
    Io,
    #[error("database error")]
    Database,
    #[error("deadline exceeded")]
    Timeout,
    #[error("usage error: {0}")]
    Usage(&'static str),
    #[error("line {line}: {source}")]
    BatchLine {
        line: usize,
        source: Box<TraceError>,
    },
}

impl TraceError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidJson => "invalid_json",
            Self::InvalidField(_) => "invalid_field",
            Self::Rejected(_) => "rejected",
            Self::Conflict(_) => "conflict",
            Self::Profile(_) => "profile_rejected",
            Self::NotFound => "not_found",
            Self::Locked => "locked",
            Self::CursorExpired => "cursor_expired",
            Self::StoreIdMismatch => "store_id_mismatch",
            Self::StorageBusy => "storage_busy",
            Self::StorageFull => "storage_full",
            Self::InvalidConfig(_) => "invalid_config",
            Self::Io => "io_error",
            Self::Database => "database_error",
            Self::Timeout => "timeout",
            Self::Usage(_) => "usage",
            Self::BatchLine { source, .. } => source.code(),
        }
    }

    /// Idempotency conflict: same `(project, repository, id)` with a divergent canonical payload
    /// (or an id already bound to another row). Other conflicts (repository owner, span
    /// merge/status) stay generic.
    pub fn is_idempotency_conflict(&self) -> bool {
        match self {
            Self::Conflict(reason) => matches!(
                *reason,
                IDEMPOTENCY_ID_MISMATCH
                    | IDEMPOTENCY_ID_REUSED
                    | IDEMPOTENCY_SPAN_ID_ROWS
                    | IDEMPOTENCY_SPAN_ID_MISMATCH
            ),
            Self::BatchLine { source, .. } => source.is_idempotency_conflict(),
            _ => false,
        }
    }

    pub fn profile_reason(&self) -> Option<crate::profile::ProfileReason> {
        match self {
            Self::Profile(reason) => Some(*reason),
            Self::BatchLine { source, .. } => source.profile_reason(),
            _ => None,
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::InvalidJson => "invalid JSON".to_string(),
            Self::InvalidField(field) => format!("invalid field: {field}"),
            Self::Rejected(reason) => format!("permanent rejection: {reason}"),
            Self::Conflict(reason) => format!("conflict: {reason}"),
            Self::Profile(reason) => format!("profile rejection: {}", reason.as_str()),
            Self::NotFound => "not found".to_string(),
            Self::Locked => "writer lock held".to_string(),
            Self::CursorExpired => "cursor expired".to_string(),
            Self::StoreIdMismatch => "store id mismatch".to_string(),
            Self::StorageBusy => "storage busy".to_string(),
            Self::StorageFull => "storage full".to_string(),
            Self::InvalidConfig(reason) => format!("invalid configuration: {reason}"),
            Self::Io => "io error".to_string(),
            Self::Database => "database error".to_string(),
            Self::Timeout => "deadline exceeded".to_string(),
            Self::Usage(reason) => format!("usage error: {reason}"),
            Self::BatchLine { line, source } => {
                format!("line {line}: {}", source.message())
            }
        }
    }
}

impl From<std::io::Error> for TraceError {
    fn from(_: std::io::Error) -> Self {
        Self::Io
    }
}

impl From<rusqlite::Error> for TraceError {
    fn from(error: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode;
        match error {
            rusqlite::Error::SqliteFailure(err, _) => match err.code {
                ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => Self::StorageBusy,
                ErrorCode::DiskFull => Self::StorageFull,
                _ => Self::Database,
            },
            rusqlite::Error::QueryReturnedNoRows => Self::NotFound,
            _ => Self::Database,
        }
    }
}
