//! Pixel readback contract — `runtime.frame.readback/v1`
//! (docs/rimecut-refactor.md §14.3.5).
//!
//! Mirrors `packages/api/src/headless/readback.ts`. Every
//! serde-serialisable struct here is wire-compatible with its TS
//! counterpart so a `SharedFrameBuffer` descriptor authored on the
//! Rust side round-trips through Tauri IPC unchanged.
//!
//! IPC BOUNDARY CONSTRAINT: this module NEVER carries pixel bytes.
//! `SharedFrameBuffer` is a small (<< 1 KiB) JSON descriptor that
//! points at OS-level shared memory (`posix-shm`,
//! `windows-file-mapping`) or in-process handles (`webgpu-buffer`,
//! `in-process-arraybuffer`). The reader maps the region on its
//! own side using the transport descriptor; pixel bytes never
//! cross `invoke`, `postMessage` or `structuredClone`.

use crate::session::OpaqueFrameHandle;
use serde::{Deserialize, Serialize};

pub const READBACK_CAPABILITY_ID: &str = "runtime.frame.readback/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReadbackPixelFormat {
    Rgba8unorm,
    Bgra8unorm,
    Rgba16float,
    Rgba32float,
    Nv12,
    Yuv420p,
    Y8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SharedMemoryTransportKind {
    PosixShm,
    WindowsFileMapping,
    WebgpuBuffer,
    InProcessArraybuffer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadbackProviderCapabilities {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u8,
    pub formats: Vec<ReadbackPixelFormat>,
    pub transports: Vec<SharedMemoryTransportKind>,
    /// Hard limit on bytes any single request may return.
    #[serde(rename = "maxBytesPerRequest")]
    pub max_bytes_per_request: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadbackCrop {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadbackRequest {
    pub handle: OpaqueFrameHandle,
    pub format: ReadbackPixelFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop: Option<ReadbackCrop>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "rowAlignment"
    )]
    pub row_alignment: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SharedMemoryTransport {
    #[serde(rename = "posix-shm")]
    PosixShm { name: String, offset: u64 },
    #[serde(rename = "windows-file-mapping")]
    WindowsFileMapping {
        #[serde(rename = "handleId")]
        handle_id: String,
        offset: u64,
    },
    #[serde(rename = "webgpu-buffer")]
    WebgpuBuffer {
        #[serde(rename = "bufferKey")]
        buffer_key: String,
    },
    #[serde(rename = "in-process-arraybuffer")]
    InProcessArraybuffer {
        #[serde(rename = "bufferKey")]
        buffer_key: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedFrameBuffer {
    #[serde(rename = "bufferId")]
    pub buffer_id: String,
    pub format: ReadbackPixelFormat,
    pub width: u32,
    pub height: u32,
    #[serde(rename = "strideBytes")]
    pub stride_bytes: u32,
    #[serde(rename = "byteLength")]
    pub byte_length: u64,
    pub transport: SharedMemoryTransport,
}
