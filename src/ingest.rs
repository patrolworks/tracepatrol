use crate::config::AllowConfig;
use crate::error::TraceError;
use crate::trace1::{normalize_json_line, Event, IngestMode};

/// Parse a JSONL input into redacted, normalized events. Blank lines are ignored; the whole
/// input is validated before any writer transaction is opened, so invalid input has zero
/// persistence.
pub fn normalize_batch(
    input: &[u8],
    config: &AllowConfig,
    mode: IngestMode,
    cli_pair: Option<(&str, &str)>,
) -> Result<Vec<Event>, TraceError> {
    let text = std::str::from_utf8(input).map_err(|_| TraceError::InvalidJson)?;
    let mut events = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        events.push(normalize_json_line(
            line.as_bytes(),
            config,
            mode,
            cli_pair,
        )?);
    }
    Ok(events)
}
