//! `rimecut-cli` — L2 transport for agents
//! (docs/rimecut-cli-for-agent.md §2, L2).
//!
//! One-shot subcommands over the `rimecut-timeline` SDK. stdout carries
//! JSON only; diagnostics go to stderr; exit codes map stably onto the
//! `EngineError` closed set (§8.1). No session state: every invocation
//! loads the project document, performs its work, writes output, exits.

mod error;
mod export_host;
mod export_server;
mod methods;
mod probe;
mod render;
mod scene_io;
mod serve;

use clap::{Parser, Subcommand};

pub use error::CliError;
pub use methods::{METHOD_TABLE, METHOD_TABLE_VERSION};

// Generated solely from an explicitly selected build-time bundle. No runtime
// extraction or workspace-relative files are required in embedded builds.
include!(concat!(env!("OUT_DIR"), "/export_assets.rs"));

#[derive(Debug, Parser)]
#[command(
    name = "rimecut-cli",
    version,
    about = "Agent-facing video editing transport (one-shot commands)",
    disable_help_subcommand = true
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Print the versioned method table (machine-readable, for agents).
    Methods,
    /// Probe a media file: kind, dimensions, frame rate (JSON on stdout).
    Probe {
        /// Path to the media file (image or video container).
        #[arg(long)]
        file: String,
    },
    /// Inspect a project document: scenes, tracks, elements, media refs.
    Inspect {
        /// Path to the project document (JSON, HeadlessSession contract).
        #[arg(long)]
        project: String,
    },
    /// Render one frame of the current scene to a PNG file.
    Render {
        /// Path to the project document (JSON, HeadlessSession contract).
        #[arg(long)]
        project: String,
        /// Frame time in seconds (fractional allowed).
        #[arg(long)]
        time: f64,
        /// Output PNG path.
        #[arg(long)]
        output: String,
        /// Output width in pixels (defaults to the project render settings).
        #[arg(long)]
        width: Option<u32>,
        /// Output height in pixels (defaults to the project render settings).
        #[arg(long)]
        height: Option<u32>,
    },
    /// Serve an interactive NDJSON session on stdin/stdout (agents).
    Serve {
        /// Optional project document to pre-load into the session.
        #[arg(long)]
        project: Option<String>,
    },
    /// Export the current scene to a video file via the browser-engine
    /// worker (offscreen WebView, D4 topology).
    Export {
        /// Path to the project document (JSON, HeadlessSession contract).
        #[arg(long)]
        project: String,
        /// Output file path (e.g. out.mp4).
        #[arg(long)]
        output: String,
        /// Container/codec family: h264 in mp4 (default) or hevc in mp4.
        #[arg(long, default_value = "mp4")]
        format: export_host::ExportFormat,
        /// Encoder quality tier: high (default), balanced, or efficient.
        #[arg(long, default_value = "high")]
        quality: export_host::ExportQuality,
        /// Bundle directory override (defaults to dist/cli-export).
        #[arg(long)]
        bundle: Option<String>,
        /// Job id (defaults to a generated one).
        #[arg(long)]
        job_id: Option<String>,
    },
}

/// Execute a parsed public command in this process. Downstream CLI hosts can
/// flatten `Command` into their own parser without duplicating public behavior.
pub fn run(command: Command) -> Result<(), CliError> {
    match command {
        Command::Methods => methods::print_methods(),
        Command::Probe { file } => probe::probe_file(&file).map(|report| {
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_default()
            );
        }),
        Command::Inspect { project } => scene_io::inspect(&project).map(|report| {
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_default()
            );
        }),
        Command::Render {
            project,
            time,
            output,
            width,
            height,
        } => render::render_frame(&project, time, &output, width, height),
        Command::Serve { project } => {
            serve::serve(project.as_deref(), std::io::stdout()).map(|_| ())
        }
        Command::Export {
            project,
            output,
            format,
            quality,
            bundle,
            job_id,
        } => export_host::run_cli_export(export_host::ExportInvocation {
            project_path: &project,
            output_path: &output,
            bundle_dir: bundle.as_deref(),
            job_id: job_id.as_deref(),
            format,
            quality,
        }),
    }
}
