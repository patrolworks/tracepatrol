#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs::{self, DirBuilder};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use sha2::{Digest, Sha256};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct TestDir {
    pub path: PathBuf,
}

impl TestDir {
    pub fn new(label: &str) -> Self {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "tracepatrol-test-{label}-{}-{counter}-{}",
            std::process::id(),
            hex::encode(random)
        ));
        let _ = fs::remove_dir_all(&path);
        let mut builder = DirBuilder::new();
        builder.mode(0o700);
        builder.create(&path).unwrap();
        Self { path }
    }

    pub fn state_dir(&self) -> PathBuf {
        self.path.join("state")
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn random_canary(prefix: &str) -> String {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).unwrap();
    format!("{prefix}{}", hex::encode(bytes))
}

pub fn write_0600(path: &Path, contents: &[u8]) {
    fs::write(path, contents).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}

pub fn create_state_dir(path: &Path) {
    if !path.exists() {
        let mut builder = DirBuilder::new();
        builder.mode(0o700);
        builder.create(path).unwrap();
    }
}

pub fn write_allowed_pairs(state: &Path, pairs: &[&str]) {
    create_state_dir(state);
    let text = pairs.join("\n") + "\n";
    write_0600(&state.join("allowed_pairs"), text.as_bytes());
}

pub fn write_allowlists(state: &Path, entries: &[&str]) {
    write_0600(
        &state.join("allowlists"),
        (entries.join("\n") + "\n").as_bytes(),
    );
}

pub fn run_bin(args: &[&str], stdin: &[u8]) -> Output {
    run_bin_env(args, stdin, &[])
}

pub fn run_bin_env(args: &[&str], stdin: &[u8], envs: &[(&str, &str)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tracepatrol"));
    command.args(args).envs(envs.iter().copied());
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn tracepatrol");
    if let Err(error) = child.stdin.as_mut().unwrap().write_all(stdin) {
        // A command that rejects its arguments/state before reading stdin may exit first;
        // closing the pipe is expected for rejected-input tests and must not race-fail them.
        assert_eq!(
            error.kind(),
            std::io::ErrorKind::BrokenPipe,
            "write stdin: {error}"
        );
    }
    drop(child.stdin.take());
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stdout_reader = std::thread::spawn(move || {
        let mut data = Vec::new();
        let mut stdout = stdout;
        let _ = stdout.read_to_end(&mut data);
        data
    });
    let stderr_reader = std::thread::spawn(move || {
        let mut data = Vec::new();
        let mut stderr = stderr;
        let _ = stderr.read_to_end(&mut data);
        data
    });
    // Never wedge the suite on a hanging CLI subprocess: bounded wait, then kill/reap it.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let status = loop {
        match child.try_wait().expect("poll tracepatrol") {
            Some(status) => break status,
            None if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                break child.wait().expect("reap tracepatrol");
            }
            None => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    };
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    Output {
        status,
        stdout,
        stderr,
    }
}

pub fn run_ok(args: &[&str], stdin: &[u8]) -> String {
    let output = run_bin(args, stdin);
    assert!(
        output.status.success(),
        "command failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("utf8 stdout")
}

pub fn error_code(output: &Output) -> String {
    assert!(!output.status.success(), "expected command failure");
    let stderr = String::from_utf8_lossy(&output.stderr);
    let value: Value = serde_json::from_str(stderr.trim()).expect("json error");
    value["error"]["code"].as_str().unwrap_or("").to_string()
}

pub fn json_line(output: &[u8]) -> Value {
    serde_json::from_slice(output).expect("json line")
}

pub fn json_lines(output: &str) -> Vec<Value> {
    output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("json line"))
        .collect()
}

pub fn map_fields(value: &Value) -> BTreeMap<String, Value> {
    value
        .as_object()
        .expect("object")
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[derive(Clone)]
pub struct Canary {
    pub name: &'static str,
    pub raw: Vec<u8>,
    pub variants: Vec<(&'static str, Vec<u8>)>,
}

impl Canary {
    pub fn new(name: &'static str, raw: Vec<u8>, hmac_key: &[u8]) -> Self {
        let mut variants = Vec::new();
        let mut push = |label: &'static str, bytes: Vec<u8>| {
            if !variants.iter().any(|(_, existing)| existing == &bytes) {
                variants.push((label, bytes));
            }
        };
        push("raw", raw.clone());
        let hexed = hex::encode(&raw);
        push("hex_lower", hexed.as_bytes().to_vec());
        push("hex_upper", hexed.to_ascii_uppercase().into_bytes());
        push("base64_pad", base64_encode(&raw, false, true).into_bytes());
        push(
            "base64_unpadded",
            base64_encode(&raw, false, false).into_bytes(),
        );
        push(
            "base64url_pad",
            base64_encode(&raw, true, true).into_bytes(),
        );
        push(
            "base64url_unpadded",
            base64_encode(&raw, true, false).into_bytes(),
        );
        push("percent_upper", percent_encode(&raw, true).into_bytes());
        push("percent_lower", percent_encode(&raw, false).into_bytes());
        let sha = sha256_hex(&raw);
        push("sha256_lower", sha.as_bytes().to_vec());
        push("sha256_upper", sha.to_ascii_uppercase().into_bytes());
        let hmac = hmac_sha256_hex(hmac_key, &raw);
        push("hmac_lower", hmac.as_bytes().to_vec());
        push("hmac_upper", hmac.to_ascii_uppercase().into_bytes());
        Self {
            name,
            raw,
            variants,
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn base64_encode(bytes: &[u8], url: bool, pad: bool) -> String {
    const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const URLSAFE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let table = if url { URLSAFE } else { STANDARD };
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(table[((triple >> 18) & 0x3f) as usize] as char);
        out.push(table[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(table[((triple >> 6) & 0x3f) as usize] as char);
        } else if pad {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(table[(triple & 0x3f) as usize] as char);
        } else if pad {
            out.push('=');
        }
    }
    out
}

fn percent_encode(bytes: &[u8], upper: bool) -> String {
    let mut out = String::new();
    for byte in bytes {
        if upper {
            out.push_str(&format!("%{byte:02X}"));
        } else {
            out.push_str(&format!("%{byte:02x}"));
        }
    }
    out
}

fn hmac_sha256_hex(key: &[u8], data: &[u8]) -> String {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    let mut outer = Sha256::new();
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for index in 0..64 {
        ipad[index] = key_block[index] ^ 0x36;
        opad[index] = key_block[index] ^ 0x5c;
    }
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();
    outer.update(opad);
    outer.update(inner_digest);
    hex::encode(outer.finalize())
}

#[must_use]
pub fn scan_bytes(label: &str, bytes: &[u8], canaries: &[Canary]) -> Vec<String> {
    let mut hits = Vec::new();
    for canary in canaries {
        for (kind, variant) in &canary.variants {
            if !variant.is_empty()
                && bytes
                    .windows(variant.len())
                    .any(|window| window == variant.as_slice())
            {
                hits.push(format!("{label}: {}:{kind}", canary.name));
            }
        }
    }
    hits
}

pub fn assert_clean(label: &str, bytes: &[u8], canaries: &[Canary]) {
    let hits = scan_bytes(label, bytes, canaries);
    assert!(
        hits.is_empty(),
        "canary leak detected (labels only): {:?}",
        hits
    );
}

pub fn assert_outputs_clean(label: &str, output: &Output, canaries: &[Canary]) {
    assert_clean(&format!("{label}.stdout"), &output.stdout, canaries);
    assert_clean(&format!("{label}.stderr"), &output.stderr, canaries);
}

pub fn scan_state_dir(label: &str, state: &Path, canaries: &[Canary]) {
    let mut scanned = 0usize;
    if let Ok(entries) = fs::read_dir(state) {
        for entry in entries.flatten() {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).unwrap();
            if meta.is_file() {
                let bytes = fs::read(&path).unwrap();
                assert_clean(
                    &format!("{label}.{}", entry.file_name().to_string_lossy()),
                    &bytes,
                    canaries,
                );
                scanned += 1;
            }
        }
    }
    assert!(scanned >= 1, "{label}: no state files scanned");
}
