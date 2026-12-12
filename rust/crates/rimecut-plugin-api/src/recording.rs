//! Versioned source planning boundary for virtual recordings. Media payload
//! always remains in the imported files.
use crate::NativePluginFreeFn;
use crate::telemetry::{TelemetryParseResultV1, TelemetrySourceV1};
use serde::{Deserialize, Serialize};

pub const RECORDING_EXTENSION_ABI_VERSION: u32 = 1;
pub const RECORDING_EXTENSION_ENTRY_SYMBOL: &[u8] = b"rimecut_recording_extension_v1\0";
pub const MAX_RECORDING_INPUTS: usize = 256;

/// Synchronously plans from read-only, host-owned sources. The output is JSON
/// encoded RecordingGroupV1 records referencing source indices. No reader,
/// descriptor, or pointer may survive the call. The caller frees the result
/// using the extension's allocator.
pub type RecordingPlanFn =
    unsafe extern "C" fn(sources: *const TelemetrySourceV1, count: usize) -> TelemetryParseResultV1;

pub type RecordingExtensionEntryFn = unsafe extern "C" fn() -> RecordingExtensionV1;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct RecordingExtensionV1 {
    pub abi_version: u32,
    pub plan: RecordingPlanFn,
    pub free_buffer: NativePluginFreeFn,
}

/// The virtual input is prefix, complete source windows in order, and index.
/// All offsets in the index refer to that logical byte stream.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordingGroupV1 {
    pub prefix: Vec<u8>,
    pub sources: Vec<RecordingSourceV1>,
    pub index: Vec<u8>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordingSourceV1 {
    pub input_index: usize,
    pub length: u64,
    pub patches: Vec<RecordingPatchV1>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordingPatchV1 {
    pub offset: u64,
    pub bytes: [u8; 8],
}
