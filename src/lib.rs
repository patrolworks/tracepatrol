#![forbid(unsafe_code)]
//! tracepatrol core: trace/1 normalization, redaction, SQLite store and CLI.

pub mod canonical;
pub mod cli;
pub mod config;
pub mod correlation;
pub mod emit;
pub mod error;
pub mod fsutil;
pub mod ingest;
pub mod json;
pub mod otlp;
pub mod profile;
pub mod redact;
pub mod store;
pub mod trace1;
