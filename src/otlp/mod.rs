//! Local OTLP/HTTP receiver (R6.1.2).

pub mod generated;
pub mod json;
pub mod model;
pub mod proto;
pub mod server;

pub use model::{Limits, DEFAULT_LIMITS};
pub use server::{generate_token, load_token, serve, MediaType, ServerConfig, TOKEN_FILE};
