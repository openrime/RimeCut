//! Export orchestration — spawn the offscreen WebView, run the event
//! loop until the export job completes, cancel, or times out
//! (docs/rimecut-cli-for-agent.md §D4).
//!
//! Platform coverage: Windows (WebView2). Linux/macOS WebView spawning
//! needs offscreen window plumbing (`wry` on Linux requires a visible
//! window manager connection; macOS needs an `NSApplication`), so the
//! probe fails with a structured diagnostic instead of pretending —
//! the same "no silent capability faking" rule as every other seam.

use std::sync::Arc;
use std::time::{Duration, Instant};

use std::collections::HashMap;
use std::path::PathBuf;

use crate::error::CliError;
use crate::export_server::{DataServer, ExportJob, ExportJobSpec, ExportOutcome};
use crate::scene_io::{current_scene_ref, load_document};

/// Where `build-export-bundle.mjs` writes the standalone page.
pub(crate) fn default_bundle_dir() -> PathBuf {
    // dist/cli-export relative to the executable's workspace — resolved
    // from the manifest when available, else the current directory.
    if crate::embedded_export_asset("index.html").is_some() {
        PathBuf::new() // Empty path selects the compiled bundle, never cwd.
    } else {
        PathBuf::from("dist").join("cli-export")
    }
}

/// Export `spec` to `output_path` using the browser-engine worker.
///
/// Blocks the calling thread (drives the WebView event loop) until the
/// job is terminal; returns the terminal outcome.
pub(crate) fn run_export(
    bundle_dir: PathBuf,
    spec: ExportJobSpec,
    output_path: PathBuf,
    job_id: String,
    progress_interval: Option<std::sync::mpsc::Sender<f64>>,
) -> Result<ExportOutcome, CliError> {
    if !(bundle_dir.as_os_str().is_empty() && crate::embedded_export_asset("index.html").is_some())
        && !bundle_dir.join("index.html").is_file()
    {
        return Err(CliError::Internal(format!(
            "export bundle missing at {}; run `node scripts/build-export-bundle.mjs` first",
            bundle_dir.display()
        )));
    }

    install_sigint_cancel();

    if let Some(_existing) = RUNNING_EXPORTS.lock().ok().and_then(|r| {
        r.iter()
            .find(|(id, _)| id == &job_id)
            .map(|(_, j)| Arc::clone(j))
    }) {
        return Err(CliError::Internal(format!(
            "export job {job_id} is already running"
        )));
    }
    let job = Arc::new(ExportJob::new(job_id.clone(), spec, output_path));
    register_running(&job_id, Arc::clone(&job));
    let server = DataServer::start(bundle_dir, Arc::clone(&job))?;
    let page_url = server.page_url();

    let result = run_webview_until_terminal(&page_url, &job, progress_interval);

    server.shutdown();
    result
}

/// Ctrl+C cancels the in-flight export instead of orphaning the WebView
/// (design §6 Phase 2: SIGINT → cancelled outcome + non-zero exit). The
/// second interrupt force-exits with the conventional 130 so a stuck
/// worker can never trap the agent.
fn install_sigint_cancel() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static INTERRUPTS: AtomicUsize = AtomicUsize::new(0);
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }
    let installed = ctrlc::set_handler(|| {
        if INTERRUPTS.fetch_add(1, Ordering::SeqCst) > 0 {
            eprintln!("second interrupt — forcing exit");
            std::process::exit(130);
        }
        eprintln!("interrupt received — cancelling export");
        if let Ok(registry) = RUNNING_EXPORTS.lock() {
            for (_, job) in registry.iter() {
                if job.outcome().is_none() {
                    job.cancelled.store(true, Ordering::SeqCst);
                }
            }
        }
    });
    if let Err(error) = installed {
        // Without the handler, Ctrl+C keeps its default kill behavior —
        // degrade loudly rather than silently promising clean cancel.
        eprintln!("signal handler setup failed: {error}");
    }
}

#[cfg(target_os = "windows")]
fn run_webview_until_terminal(
    page_url: &str,
    job: &Arc<ExportJob>,
    progress_interval: Option<std::sync::mpsc::Sender<f64>>,
) -> Result<ExportOutcome, CliError> {
    use tao::event::Event;
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::run_return::EventLoopExtRunReturn;
    use tao::window::WindowBuilder;
    use wry::WebViewBuilder;
    #[cfg(target_os = "windows")]
    use wry::WebViewBuilderExtWindows;

    // A hidden window is required to host a WebView2 controller.
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_title("RimeCut export worker")
        .build(&event_loop)
        .map_err(|e| CliError::Internal(format!("create host window: {e}")))?;

    let mut builder = WebViewBuilder::new().with_url(page_url);
    if std::env::var_os("RIMECUT_EXPORT_DEBUG").is_some() {
        builder = builder
            .with_additional_browser_args("--remote-debugging-port=9333")
            .with_devtools(true);
        eprintln!("[export-webview] remote debugging on http://127.0.0.1:9333");
    }
    let _webview = builder
        .with_on_page_load_handler(|event, url| {
            eprintln!(
                "[export-webview] page load: {} {url}",
                matches!(event, wry::PageLoadEvent::Finished)
            );
        })
        .build(&window)
        .map_err(|e| CliError::Internal(format!("create webview: {e}")))?;
    eprintln!("[export-webview] created, serving {page_url}");

    let started = Instant::now();
    let timeout = Duration::from_secs(900); // 15 minutes hard cap
    let progress_sender = progress_interval;

    let proxy = event_loop.create_proxy();
    let watch_job = Arc::clone(job);
    std::thread::Builder::new()
        .name("rimecut-export-watch".into())
        .spawn(move || {
            // Watch for terminal states and wake the event loop so it can
            // exit; without a wake, a hidden window processes no events.
            let mut last_progress = -1.0f64;
            loop {
                std::thread::sleep(Duration::from_millis(200));
                if watch_job
                    .cancelled
                    .load(std::sync::atomic::Ordering::Relaxed)
                {
                    watch_job.record_cancelled();
                }
                if started.elapsed() > timeout {
                    eprintln!("export timed out after {timeout:?}");
                    watch_job.record_failure("export timed out".into());
                }
                if watch_job.outcome().is_some() {
                    let _ = proxy.send_event(UserEvent::Terminal);
                    return;
                }
                let progress = watch_job.progress();
                if progress != last_progress {
                    last_progress = progress;
                    if let Some(sender) = progress_sender.as_ref() {
                        let _ = sender.send(progress);
                    }
                }
            }
        })
        .map_err(|e| CliError::Internal(format!("spawn watch thread: {e}")))?;

    let mut terminal: Option<ExportOutcome> = None;
    let mut event_loop = event_loop;
    event_loop.run_return(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(UserEvent::Terminal) => {
                terminal = job.outcome();
                *control_flow = ControlFlow::Exit;
            }
            Event::LoopDestroyed => {
                if terminal.is_none() {
                    terminal = job.outcome();
                }
            }
            _ => {}
        }
    });

    job.outcome().ok_or_else(|| {
        CliError::RenderFailed("export ended without a result (webview closed)".into())
    })
}

enum UserEvent {
    Terminal,
}

#[cfg(not(target_os = "windows"))]
fn run_webview_until_terminal(
    _page_url: &str,
    _job: &Arc<ExportJob>,
    _progress_interval: Option<std::sync::mpsc::Sender<f64>>,
) -> Result<ExportOutcome, CliError> {
    Err(CliError::GpuUnavailable(
        "browser-engine export host is not yet available on this platform".into(),
    ))
}

// ---------------------------------------------------------------------------
// CLI entry point

/// One-shot `rimecut-cli export` invocation (main.rs).
pub(crate) struct ExportInvocation<'a> {
    pub project_path: &'a str,
    pub output_path: &'a str,
    pub bundle_dir: Option<&'a str>,
    pub job_id: Option<&'a str>,
    /// `mp4` or `mp4-hevc` (the web chain's encoderConfig contract).
    pub format: ExportFormat,
    /// `high`, `balanced`, or `efficient`.
    pub quality: ExportQuality,
}

#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum ExportFormat {
    #[value(name = "mp4")]
    Mp4,
    #[value(name = "mp4-hevc")]
    Mp4Hevc,
}

impl ExportFormat {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Mp4Hevc => "mp4-hevc",
        }
    }
}
#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum ExportQuality {
    #[value(name = "high")]
    High,
    #[value(name = "balanced")]
    Balanced,
    #[value(name = "efficient")]
    Efficient,
}

impl ExportQuality {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::High => "high",
            Self::Balanced => "balanced",
            Self::Efficient => "efficient",
        }
    }
}

/// Load the project document, build the job spec (pool destination the
/// page understands), and run the browser-engine worker to completion.
/// On success the MP4 is at `output_path`; a JSON report goes to stdout.
pub(crate) fn run_cli_export(invocation: ExportInvocation) -> Result<(), CliError> {
    let bundle_dir = match invocation.bundle_dir {
        Some(dir) => PathBuf::from(dir),
        None => default_bundle_dir(),
    };
    let document = load_document(invocation.project_path)?;
    let scene_id = &current_scene_ref(&document)?.scene_id;
    let job_id = invocation
        .job_id
        .map(str::to_string)
        .unwrap_or_else(|| format!("job-{}", std::process::id()));

    // The browser export chain consumes bare raw scene payloads. This is
    // transport normalization, not native evaluator capability validation.
    let mut document_value = serde_json::to_value(&document)
        .map_err(|e| CliError::Internal(format!("serialise document: {e}")))?;
    unwrap_scene_payloads(&mut document_value)?;
    let media = media_entries(&document)?;
    let (media_paths, request, output_path) = build_request(
        &document_value,
        &media,
        scene_id,
        invocation.output_path,
        &job_id,
        invocation.format.as_str(),
        invocation.quality.as_str(),
    )?;

    let spec = ExportJobSpec {
        document: document_value,
        request,
        media,
        media_paths,
    };
    let outcome = run_export(bundle_dir, spec, output_path, job_id, None)?;
    match outcome {
        ExportOutcome::Succeeded { output_path, bytes } => {
            println!(
                "{}",
                serde_json::json!({
                    "path": output_path.to_string_lossy(),
                    "bytes": bytes,
                })
            );
            Ok(())
        }
        ExportOutcome::Cancelled => Err(CliError::RenderFailed("export cancelled".into())),
        ExportOutcome::Failed { message } => Err(CliError::RenderFailed(message)),
    }
}

/// Replace adapter wrappers with the bare raw scene payload expected by the
/// browser export chain. The engine's authoritative document stays untouched.
fn unwrap_scene_payloads(document: &mut serde_json::Value) -> Result<(), CliError> {
    let scenes = document
        .get_mut("scenes")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or_else(|| {
            CliError::ProjectInvalid("export document scenes must be an array".into())
        })?;
    for scene in scenes {
        let payload = scene
            .get("payload")
            .ok_or_else(|| CliError::ProjectInvalid("export scene payload is missing".into()))?;
        rimecut_timeline::raw_scene_payload(payload).map_err(crate::scene_io::raw_read_error)?;
        let inner = scene
            .get_mut("payload")
            .and_then(|payload| payload.as_object_mut())
            .and_then(|payload| payload.remove("scenePayload"));
        if let Some(inner) = inner {
            if let Some(payload) = scene.get_mut("payload") {
                *payload = inner;
            }
        }
    }
    Ok(())
}

/// Descriptor entries the page needs per media id.
fn media_entries(
    document: &rimecut_headless::ProjectDocument,
) -> Result<Vec<serde_json::Value>, CliError> {
    let mut entries = Vec::new();
    for entry in &document.media {
        let path = crate::scene_io::require_native_media_path(entry)?.to_string();
        let name = std::path::Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| entry.media_id.clone());
        let byte_length = std::fs::metadata(&path).map(|m| m.len()).map_err(|error| {
            CliError::ProjectIo(format!(
                "{}: {error}",
                crate::scene_io::media_source_context(entry)
            ))
        })?;
        entries.push(serde_json::json!({
            "mediaId": entry.media_id,
            "name": name,
            "mimeType": guess_mime_type(&path),
            "byteLength": byte_length,
        }));
    }
    Ok(entries)
}

fn guess_mime_type(path: &str) -> &'static str {
    let lowered = path.to_ascii_lowercase();
    let extension = lowered.rsplit('.').next().unwrap_or("");
    match extension {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        _ => "application/octet-stream",
    }
}

/// Build the `ExportJobRequest`-shaped JSON the page expects (pool
/// destination; duration from the timeline contract).
fn build_request(
    document_value: &serde_json::Value,
    media: &[serde_json::Value],
    scene_id: &str,
    output_path: &str,
    job_id: &str,
    format: &str,
    quality: &str,
) -> Result<(HashMap<String, PathBuf>, serde_json::Value, PathBuf), CliError> {
    // Media path map keyed by media id.
    let mut media_paths = HashMap::new();
    for entry in media {
        let media_id = entry
            .get("mediaId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let locator = document_value
            .pointer("/media")
            .and_then(|m| m.as_array())
            .and_then(|items| {
                items.iter().find(|item| {
                    item.get("mediaId").and_then(|v| v.as_str()) == Some(media_id.as_str())
                })
            })
            .and_then(|item| {
                if item.pointer("/source/kind").and_then(|v| v.as_str()) == Some("native-path") {
                    item.pointer("/source/locator").and_then(|v| v.as_str())
                } else if item.get("source").is_some() {
                    None
                } else {
                    item.pointer("/metadata/locator")
                        .and_then(|v| v.as_str())
                        .and_then(|locator| locator.strip_prefix("native-path:"))
                }
            })
            .map(str::to_string);
        if let Some(path) = locator {
            media_paths.insert(media_id, PathBuf::from(path));
        }
    }

    let end_microseconds = document_value
        .pointer("/timeline/durationMicroseconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(1_000_000);
    let numerator = document_value
        .pointer("/timeline/frameRateNumerator")
        .and_then(|v| v.as_u64())
        .unwrap_or(30);
    let denominator = document_value
        .pointer("/timeline/frameRateDenominator")
        .and_then(|v| v.as_u64())
        .unwrap_or(1);

    let key = std::path::Path::new(output_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "out.mp4".into());
    let request = serde_json::json!({
        "sessionId": "cli",
        "jobId": job_id,
        "sceneId": scene_id,
        "destination": {
            "mediaId": "cli-export",
            "kind": "pool",
            "locator": format!("cli-export/{key}"),
            "mimeType": "video/mp4",
        },
        "startMicroseconds": 0,
        "endMicroseconds": end_microseconds,
        "encoderConfig": {
            "format": format,
            "quality": quality,
            "fps": { "numerator": numerator, "denominator": denominator },
            "resolutionHeight": document_value
                .pointer("/renderSettings/height")
                .and_then(|v| v.as_u64()),
        },
    });
    Ok((media_paths, request, PathBuf::from(output_path)))
}

// ---------------------------------------------------------------------------
// Serve-session export (export.start / export.cancel)
// ---------------------------------------------------------------------------

/// Running jobs by id — `export.cancel` flips the cancel flag; the watch
/// loop tears the WebView down when the page reports or the flag is set.
static RUNNING_EXPORTS: std::sync::Mutex<Vec<(String, Arc<ExportJob>)>> =
    std::sync::Mutex::new(Vec::new());

fn register_running(job_id: &str, job: Arc<ExportJob>) -> Option<Arc<ExportJob>> {
    match RUNNING_EXPORTS.lock() {
        Ok(mut registry) => {
            registry.retain(|(_, j)| j.outcome().is_none());
            let existing = registry
                .iter()
                .find(|(id, _)| id == job_id)
                .map(|(_, j)| Arc::clone(j));
            if existing.is_none() {
                registry.push((job_id.to_string(), Arc::clone(&job)));
            }
            existing
        }
        Err(_) => None,
    }
}

/// Build a job spec from the live serve session and run the export
/// synchronously (the serve loop is strictly sequential — one job at a
/// time; `export.cancel` arrives on a separate process or a second
/// request cannot interleave).
pub(crate) fn run_session_export(
    document: &rimecut_headless::ProjectDocument,
    scene_id: &str,
    output_path: &str,
    job_id: &str,
    format: &str,
    quality: &str,
    bundle_dir: Option<&str>,
) -> Result<serde_json::Value, CliError> {
    let bundle_dir = match bundle_dir {
        Some(dir) => PathBuf::from(dir),
        None => default_bundle_dir(),
    };
    let mut document_value = serde_json::to_value(document)
        .map_err(|e| CliError::Internal(format!("serialise document: {e}")))?;
    unwrap_scene_payloads(&mut document_value)?;
    let media = media_entries(document)?;
    let (media_paths, request, output_path) = build_request(
        &document_value,
        &media,
        scene_id,
        output_path,
        job_id,
        format,
        quality,
    )?;
    let spec = ExportJobSpec {
        document: document_value,
        request,
        media,
        media_paths,
    };
    let outcome = run_export(bundle_dir, spec, output_path, job_id.to_string(), None)?;
    match outcome {
        ExportOutcome::Succeeded { output_path, bytes } => Ok(serde_json::json!({
            "jobId": job_id,
            "status": "succeeded",
            "path": output_path.to_string_lossy(),
            "bytes": bytes,
        })),
        ExportOutcome::Cancelled => Ok(serde_json::json!({
            "jobId": job_id,
            "status": "cancelled",
        })),
        ExportOutcome::Failed { message } => Ok(serde_json::json!({
            "jobId": job_id,
            "status": "failed",
            "error": message,
        })),
    }
}

/// Cancel a running export by job id. Unknown ids are an error (agents
/// get a structured response, not a silent no-op).
pub(crate) fn cancel_export(job_id: &str) -> Result<(), CliError> {
    let job = match RUNNING_EXPORTS.lock() {
        Ok(registry) => registry
            .iter()
            .find(|(id, _)| id == job_id)
            .map(|(_, j)| Arc::clone(j)),
        Err(_) => None,
    };
    match job {
        Some(job) => {
            job.cancelled
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        None => Err(CliError::Internal(format!(
            "unknown or finished export job {job_id}"
        ))),
    }
}
