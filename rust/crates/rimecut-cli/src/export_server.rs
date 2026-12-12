//! CLI export host — the D4 browser-engine worker topology
//! (docs/rimecut-cli-for-agent.md §D4).
//!
//! The CLI orchestrates: it owns the session state (L0/L1, in-process
//! Rust), spawns an offscreen WebView loading the export page bundle
//! (same assets as the product export chain), and bridges the two over
//! a localhost loopback HTTP server:
//!
//! ```text
//! GET  /                        → index.html   (token via query string)
//! GET  /export-bundle.js        → bundle       (static, no secrets)
//! GET  /vendor/…                → wasm vendor  (static, no secrets)
//! GET  /job/:id                 → job spec JSON            (header token)
//! GET  /job/:id/state           → { "cancelled": bool }    (header token)
//! POST /job/:id/progress        → progress updates         (header token)
//! POST /job/:id/output          → exported bytes           (header token)
//! POST /job/:id/failure         → structured failure       (header token)
//! GET  /media/:mediaId          → media bytes              (header token)
//! ```
//!
//! The server binds loopback only, one request per connection, and stops
//! serving once the job reaches a terminal state.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::error::CliError;

// ---------------------------------------------------------------------------
// Job model
// ---------------------------------------------------------------------------

/// Everything the export page needs to run one job.
pub(crate) struct ExportJobSpec {
    /// The full `ProjectDocument` (bare `TScene` payloads inside
    /// `scenes[].payload`, matching what the web chain expects).
    pub document: serde_json::Value,
    /// The `ExportJobRequest`; destination uses the OPFS pool, the page
    /// reads the bytes back and POSTs them to `/job/:id/output`.
    pub request: serde_json::Value,
    /// Media descriptor entries (JSON objects with `mediaId`, `name`,
    /// `mimeType`, `byteLength`, optional dimensions) for the media the
    /// scene references.
    pub media: Vec<serde_json::Value>,
    /// `native-path:` locators per media id, resolved to real paths.
    pub media_paths: HashMap<String, PathBuf>,
}

/// Terminal outcome of one export job.
#[derive(Debug, Clone)]
pub(crate) enum ExportOutcome {
    Succeeded { output_path: PathBuf, bytes: u64 },
    Cancelled,
    Failed { message: String },
}

struct JobState {
    progress: f64,
    outcome: Option<ExportOutcome>,
    output_path: PathBuf,
}

/// Shared mutable state for one in-flight export job.
pub(crate) struct ExportJob {
    pub job_id: String,
    pub spec: ExportJobSpec,
    pub cancelled: Arc<AtomicBool>,
    state: Mutex<JobState>,
}

impl ExportJob {
    pub(crate) fn new(job_id: String, spec: ExportJobSpec, output_path: PathBuf) -> Self {
        ExportJob {
            job_id,
            spec,
            cancelled: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(JobState {
                progress: 0.0,
                outcome: None,
                output_path,
            }),
        }
    }

    pub(crate) fn progress(&self) -> f64 {
        self.state.lock().map(|s| s.progress).unwrap_or(0.0)
    }

    pub(crate) fn outcome(&self) -> Option<ExportOutcome> {
        self.state.lock().ok().and_then(|s| s.outcome.clone())
    }

    fn record_progress(&self, value: f64) {
        if let Ok(mut state) = self.state.lock() {
            state.progress = value.clamp(0.0, 1.0);
        }
    }

    fn record_output(&self, bytes: Vec<u8>) -> Result<PathBuf, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "job state poisoned".to_string())?;
        if let Some(parent) = state.output_path.parent() {
            // The caller may target a not-yet-existing directory
            // (`--output out/foo.mp4`); create it rather than failing
            // the finished export at the last write.
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|error| format!("create {}: {error}", parent.display()))?;
            }
        }
        std::fs::write(&state.output_path, &bytes)
            .map_err(|error| format!("write {}: {error}", state.output_path.display()))?;
        state.outcome = Some(ExportOutcome::Succeeded {
            bytes: bytes.len() as u64,
            output_path: state.output_path.clone(),
        });
        Ok(state.output_path.clone())
    }

    pub(crate) fn record_failure(&self, message: String) {
        if let Ok(mut state) = self.state.lock() {
            if state.outcome.is_none() {
                state.outcome = Some(ExportOutcome::Failed { message });
            }
        }
    }
    pub(crate) fn record_cancelled(&self) {
        if let Ok(mut state) = self.state.lock() {
            if state.outcome.is_none() {
                state.outcome = Some(ExportOutcome::Cancelled);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

/// Random-ish token: enough to keep foreign localhost pages from poking
/// the job endpoints. Not a cryptographic boundary — the server binds
/// loopback only and dies with the job.
fn random_token() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let mixed = nanos ^ (pid << 64) ^ 0x9e37_79b9_7f4a_7c15;
    format!("{mixed:032x}")
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

pub(crate) struct DataServer {
    address: SocketAddrV4,
    token: String,
    job_id: String,
    shutdown: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl DataServer {
    pub(crate) fn start(bundle_dir: PathBuf, job: Arc<ExportJob>) -> Result<Self, CliError> {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| CliError::Internal(format!("bind loopback: {e}")))?;
        let address = match listener
            .local_addr()
            .map_err(|e| CliError::Internal(format!("local addr: {e}")))?
        {
            std::net::SocketAddr::V4(v4) => v4,
            std::net::SocketAddr::V6(_) => {
                return Err(CliError::Internal("loopback listener bound ipv6".into()))
            }
        };
        let token = random_token();
        let job_id = job.job_id.clone();
        let shutdown = Arc::new(AtomicBool::new(false));
        let server_token = token.clone();

        let thread = std::thread::Builder::new()
            .name("rimecut-export-http".into())
            .spawn({
                let shutdown = Arc::clone(&shutdown);
                move || serve_loop(listener, bundle_dir, job, server_token, shutdown)
            })
            .map_err(|e| CliError::Internal(format!("spawn http thread: {e}")))?;

        Ok(DataServer {
            address,
            token,
            job_id,
            shutdown,
            thread: Some(thread),
        })
    }

    /// URL the offscreen WebView loads. The token travels once in the
    /// query string; the page moves it into the `x-rimecut-token` header
    /// for every data endpoint.
    pub(crate) fn page_url(&self) -> String {
        format!(
            "http://{}/?baseUrl=http%3A%2F%2F{}&token={}&jobId={}",
            self.address, self.address, self.token, self.job_id
        )
    }

    pub(crate) fn shutdown(self) {
        self.shutdown.store(true, Ordering::Relaxed);
        // Unblock the accept loop with one final connection.
        let _ = std::net::TcpStream::connect(self.address);
        if let Some(thread) = self.thread {
            let _ = thread.join();
        }
    }
}

fn serve_loop(
    listener: TcpListener,
    bundle_dir: PathBuf,
    job: Arc<ExportJob>,
    token: String,
    shutdown: Arc<AtomicBool>,
) {
    for stream in listener.incoming() {
        if shutdown.load(Ordering::Relaxed) {
            break;
        }
        let Ok(stream) = stream else { continue };
        // One thread per connection: Chromium speculatively opens
        // preconnect sockets that send no bytes, and a serial accept
        // loop would block a full read-timeout behind each of them.
        let outcome_probe = job.outcome();
        let bundle_dir = bundle_dir.clone();
        let job = Arc::clone(&job);
        let token = token.clone();
        let _ = std::thread::Builder::new()
            .name("rimecut-export-conn".into())
            .spawn(move || handle_connection(stream, &bundle_dir, &job, &token));
        // Stop serving once the job is terminal — the orchestrator tears
        // the WebView down next.
        if outcome_probe.is_some() {
            break;
        }
    }
}

fn handle_connection(mut stream: TcpStream, bundle_dir: &Path, job: &ExportJob, token: &str) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(60)));
    // Loopback only — other machines must never reach the job.
    match stream.peer_addr() {
        Ok(addr) if addr.ip().is_loopback() => {}
        _ => return,
    }

    let Ok(request) = read_request(&mut stream) else {
        return;
    };

    // Static assets carry no secrets and are page-load subresources
    // (no headers of their own): index.html is guarded by the query
    // token; bundle/vendor files are served plainly on loopback.
    if request.method == "GET" {
        match request.path.as_str() {
            "/" | "/index.html" => {
                if query_token(&request.query, token) {
                    serve_static(&mut stream, bundle_dir, "index.html");
                } else {
                    respond_error(&mut stream, 403, "forbidden");
                }
                return;
            }
            "/export-bundle.js" => {
                serve_static(&mut stream, bundle_dir, "export-bundle.js");
                return;
            }
            path if path.starts_with("/vendor/") => {
                // Keep the bundle-relative vendor prefix for both embedded
                // lookup and filesystem containment checks.
                serve_static(&mut stream, bundle_dir, &path[1..]);
                return;
            }
            _ => {}
        }
    }

    // Every data endpoint requires the header token.
    if request.token_header.as_deref() != Some(token) {
        respond_error(&mut stream, 401, "unauthorized");
        return;
    }

    let segments: Vec<&str> = request
        .path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();

    match (request.method.as_str(), segments.as_slice()) {
        ("GET", ["job", job_id]) if *job_id == job.job_id => {
            respond_json(&mut stream, 200, &job_spec_value(job));
        }
        ("GET", ["job", job_id, "state"]) if *job_id == job.job_id => {
            respond_json(
                &mut stream,
                200,
                &serde_json::json!({ "cancelled": job.cancelled.load(Ordering::Relaxed) }),
            );
        }
        ("POST", ["job", job_id, "progress"]) if *job_id == job.job_id => {
            if let Some(update) = request.json_body.as_ref() {
                let ratio = update
                    .get("completedMicroseconds")
                    .and_then(|v| v.as_f64())
                    .zip(update.get("totalMicroseconds").and_then(|v| v.as_f64()))
                    .map(|(done, total)| if total > 0.0 { done / total } else { 0.0 });
                if let Some(ratio) = ratio {
                    job.record_progress(ratio);
                }
            }
            respond_json(&mut stream, 200, &serde_json::json!({ "ok": true }));
        }
        ("POST", ["job", job_id, "output"]) if *job_id == job.job_id => {
            match job.record_output(request.body) {
                Ok(path) => respond_json(
                    &mut stream,
                    200,
                    &serde_json::json!({ "written": path.to_string_lossy() }),
                ),
                Err(message) => respond_error(&mut stream, 500, &message),
            }
        }
        ("POST", ["job", job_id, "failure"]) if *job_id == job.job_id => {
            eprintln!(
                "[export-server] failure body: {}",
                String::from_utf8_lossy(&request.body)
            );
            let message = request
                .json_body
                .as_ref()
                .and_then(|body| body.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("export failed")
                .to_string();
            job.record_failure(message);
            respond_json(&mut stream, 200, &serde_json::json!({ "ok": true }));
        }
        ("GET", ["media", media_id]) => match job.spec.media_paths.get(*media_id) {
            Some(path) => serve_media_file(&mut stream, media_id, path),
            None => respond_error(&mut stream, 404, "unknown media id"),
        },
        _ => respond_error(&mut stream, 404, "not found"),
    }
}

fn job_spec_value(job: &ExportJob) -> serde_json::Value {
    serde_json::json!({
        "document": job.spec.document,
        "request": job.spec.request,
        "media": job.spec.media,
    })
}

/// Extract `token=` from a raw query string (already without '?').
fn query_token(query: &str, expected: &str) -> bool {
    query.split('&').any(|pair| match pair.split_once('=') {
        Some((key, value)) => key == "token" && percent_decode(value) == expected,
        None => false,
    })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let Ok(byte) = u8::from_str_radix(&input[i + 1..i + 3], 16) {
                    out.push(byte);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

struct Request {
    method: String,
    /// Percent-decoded path without the query string.
    path: String,
    /// Raw query string without the leading '?'.
    query: String,
    token_header: Option<String>,
    json_body: Option<serde_json::Value>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Result<Request, String> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
    let mut request_line = String::new();
    reader
        .read_line(&mut request_line)
        .map_err(|e| e.to_string())?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?.to_string();
    let target = parts.next().ok_or("missing target")?.to_string();

    let mut token_header = None;
    let mut content_length = 0usize;
    let mut content_type = String::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).map_err(|e| e.to_string())?;
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break;
        }
        let lower = trimmed.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("x-rimecut-token:") {
            token_header = Some(value.trim().to_string());
        } else if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse().unwrap_or(0);
        } else if let Some(value) = lower.strip_prefix("content-type:") {
            content_type = value.trim().to_string();
        }
    }

    let (path_raw, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };

    // Bound the body: export output can be large, but a misbehaving page
    // must not be able to OOM the CLI through the failure/progress
    // endpoints. 2 GiB covers any real export.
    if content_length > 2 * 1024 * 1024 * 1024 {
        return Err("request body too large".into());
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    }
    let json_body = if content_type.contains("json") && content_length > 0 {
        serde_json::from_slice(&body).ok()
    } else {
        None
    };

    Ok(Request {
        method,
        path: percent_decode(&path_raw),
        query,
        token_header,
        json_body,
        body,
    })
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        _ => "Error",
    }
}

fn respond_error(stream: &mut TcpStream, status: u16, message: &str) {
    respond_json(stream, status, &serde_json::json!({ "error": message }));
}

fn respond_json(stream: &mut TcpStream, status: u16, value: &serde_json::Value) {
    let body = serde_json::to_vec(value).unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status_reason(status),
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

fn respond_bytes(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status_reason(status),
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("json") => "application/json",
        Some("wasm") => "application/wasm",
        Some("css") => "text/css",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// Serve a file from the bundle directory. `relative` is the URL path
/// with any leading `/vendor/` already stripped; traversal is rejected
/// by canonicalising and requiring containment.
fn serve_static(stream: &mut TcpStream, bundle_dir: &Path, relative: &str) {
    let relative = relative.replace('\\', "/");
    if Path::new(&relative)
        .components()
        .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        respond_error(stream, 403, "forbidden");
        return;
    }
    if bundle_dir.as_os_str().is_empty() {
        match crate::embedded_export_asset(&relative) {
            Some(bytes) => {
                respond_bytes(stream, 200, content_type_for(Path::new(&relative)), bytes)
            }
            None => respond_error(stream, 404, "not found"),
        }
        return;
    }
    let target = bundle_dir.join(&relative);
    let canonical = match target.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            respond_error(stream, 404, "not found");
            return;
        }
    };
    let root = match bundle_dir.canonicalize() {
        Ok(root) => root,
        Err(_) => {
            respond_error(stream, 500, "bundle directory missing");
            return;
        }
    };
    if !canonical.starts_with(&root) {
        respond_error(stream, 403, "forbidden");
        return;
    }
    match std::fs::read(&canonical) {
        Ok(bytes) => {
            respond_bytes(stream, 200, content_type_for(&canonical), &bytes);
        }
        Err(_) => {
            respond_error(stream, 404, "not found");
        }
    }
}

fn serve_media_file(stream: &mut TcpStream, media_id: &str, path: &Path) {
    match std::fs::read(path) {
        Ok(bytes) => respond_bytes(stream, 200, "application/octet-stream", &bytes),
        Err(error) => respond_error(
            stream,
            500,
            &format!(
                "mediaId={media_id} locator={}: media read: {error}",
                path.display()
            ),
        ),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_assets_are_served_over_http_without_extraction() {
        let Some(expected) = crate::embedded_export_asset("index.html") else {
            return;
        };
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            serve_static(&mut stream, Path::new(""), "index.html");
        });
        let mut client = TcpStream::connect(address).expect("connect");
        let mut response = Vec::new();
        std::io::Read::read_to_end(&mut client, &mut response).expect("response");
        server.join().expect("server");
        assert!(response.starts_with(b"HTTP/1.1 200"));
        assert!(response.ends_with(expected));
    }

    #[test]
    fn percent_decode_handles_query_encoding() {
        assert_eq!(percent_decode("a%2Fb"), "a/b");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("a+b"), "a b");
        assert_eq!(percent_decode("bad%zz"), "bad%zz");
        assert_eq!(percent_decode("%e4%b8%ad"), "中");
    }

    #[test]
    fn query_token_matches_only_the_token_pair() {
        assert!(query_token("baseUrl=x&token=abc&jobId=j", "abc"));
        assert!(!query_token("baseUrl=x&token=abc&jobId=j", "x"));
        assert!(!query_token("tokenx=abc", "abc"));
        assert!(!query_token("", "abc"));
    }

    fn test_job(name: &str) -> Arc<ExportJob> {
        let mut media_paths = HashMap::new();
        media_paths.insert("m1".to_string(), PathBuf::from("nonexistent.bin"));
        Arc::new(ExportJob::new(
            "job-1".into(),
            ExportJobSpec {
                document: serde_json::json!({ "projectId": "p" }),
                request: serde_json::json!({
                    "jobId": "job-1",
                    "destination": { "kind": "pool", "locator": "cli-export/out.mp4" },
                }),
                media: vec![serde_json::json!({
                    "mediaId": "m1", "name": "m1.bin", "mimeType": "image/png",
                    "byteLength": 4,
                })],
                media_paths,
            },
            std::env::temp_dir().join(format!("rimecut-export-test-{name}.mp4")),
        ))
    }

    #[test]
    fn output_endpoint_writes_file_and_sets_outcome() {
        let job = test_job("out");
        let path = std::env::temp_dir().join("rimecut-export-test-out.mp4");
        let _ = std::fs::remove_file(&path);
        let written = job.record_output(vec![1, 2, 3, 4]);
        assert!(written.is_ok());
        assert_eq!(std::fs::read(&path).unwrap(), vec![1, 2, 3, 4]);
        match job.outcome() {
            Some(ExportOutcome::Succeeded { bytes, .. }) => assert_eq!(bytes, 4),
            other => panic!("expected success outcome, got {other:?}"),
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn failure_after_success_does_not_overwrite() {
        let job = test_job("late-failure");
        let path = std::env::temp_dir().join("rimecut-export-test-late-failure.mp4");
        let _ = std::fs::remove_file(&path);
        let _ = job.record_output(vec![9]);
        job.record_failure("late failure".into());
        assert!(matches!(
            job.outcome(),
            Some(ExportOutcome::Succeeded { .. })
        ));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn progress_is_clamped() {
        let job = test_job("progress");
        job.record_progress(2.0);
        assert_eq!(job.progress(), 1.0);
        job.record_progress(-1.0);
        assert_eq!(job.progress(), 0.0);
    }
}
