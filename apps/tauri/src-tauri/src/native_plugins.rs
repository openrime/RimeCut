use std::collections::HashMap;
use std::ffi::c_void;
#[cfg(target_os = "android")]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Component, Path, PathBuf};
#[cfg(target_os = "android")]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use libloading::Library;
#[cfg(target_os = "android")]
use rimecut_plugin_api::AndroidContext;
use rimecut_plugin_api::{
    supports_external_texture_import_abi, supports_native_binary_payload_abi,
    supports_native_plugin_abi, BinaryPayloadV2, ByteSlice, ExternalTextureImportV1,
    GpuResourceHandle, NativeCallResult, NativeHostV2, NativePluginDescriptorV4,
    NativePluginEntryFn, NativePluginFreeFn, NativePluginInvokeAsyncFn, NativePluginInvokeFn,
    EXTERNAL_IMPORT_RETIRED_COMPLETED, EXTERNAL_IMPORT_RETIRED_SUBMITTED,
    EXTERNAL_TEXTURE_HANDLE_AHARDWARE_BUFFER, EXTERNAL_TEXTURE_HANDLE_METAL_TEXTURE,
    GPU_RESOURCE_AHARDWARE_BUFFER, GPU_RESOURCE_D3D11_DEVICE, GPU_RESOURCE_D3D11_ON12_DEVICE,
    GPU_RESOURCE_D3D11_TEXTURE, GPU_RESOURCE_D3D12_DEVICE, GPU_RESOURCE_D3D12_TEXTURE,
    GPU_RESOURCE_EXTERNAL_TEXTURE_IMPORT_V1, GPU_RESOURCE_GL_TEXTURE, GPU_RESOURCE_METAL_DEVICE,
    GPU_RESOURCE_METAL_TEXTURE, GPU_RESOURCE_NONE, GPU_RESOURCE_VULKAN_IMAGE, HOST_CALL_OK,
    NATIVE_BINARY_PAYLOAD_ABI_VERSION, NATIVE_CALL_OK, NATIVE_CALL_PENDING,
    NATIVE_PLUGIN_ABI_VERSION, NATIVE_PLUGIN_ENTRY_SYMBOL,
};
use serde_json::Value;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

use crate::authorized_paths::{plain_display_path, AuthorizedPathRegistry, PathKey};
use crate::plugins::native_plugin_search_paths;
#[cfg(target_os = "windows")]
use crate::rendering::state::RenderRuntime;
use crate::rendering::state::RenderState;
use crate::rendering::texture_bridge;
#[cfg(target_os = "android")]
use gpu::native_codec as native_gpu;
use sha2::{Digest, Sha256};

#[cfg(target_os = "android")]
struct AndroidHostTexture {
    generation: u64,
    version: u64,
    texture: gpu::wgpu::Texture,
    image: native_gpu::AndroidImportedImage,
}

struct HostContext {
    handle: AppHandle,
    in_flight_export_frame: parking_lot::Mutex<Option<(Vec<u8>, compositor::FrameDescriptor)>>,
    #[cfg(target_os = "windows")]
    gpu_generations: parking_lot::Mutex<HashMap<String, u64>>,
    #[cfg(target_os = "android")]
    android_textures: parking_lot::Mutex<HashMap<String, AndroidHostTexture>>,
    #[cfg(target_os = "android")]
    android_export_destination: parking_lot::Mutex<Option<String>>,
    /// Duplicate of the output descriptor kept by the host. The plugin owns
    /// the transferred original; this duplicate lets `export_finish` observe
    /// the finalized byte length before the content URI grant is completed.
    #[cfg(target_os = "android")]
    android_export_length_fd: parking_lot::Mutex<Option<OwnedFd>>,
}

#[cfg(target_os = "android")]
impl Drop for HostContext {
    fn drop(&mut self) {
        let state = self.handle.state::<RenderState>();
        let mut gpu = state.gpu.lock();
        let Some(runtime) = gpu.as_mut() else {
            self.android_textures.lock().clear();
            return;
        };
        for (_, mut texture) in self.android_textures.lock().drain() {
            drop(texture.texture);
            let _ = texture.image.release_to_foreign(&runtime.context);
        }
    }
}

struct LoadedNativePlugin {
    capabilities: Value,
    recording: Option<rimecut_plugin_api::recording::RecordingExtensionV1>,
    descriptor: NativePluginDescriptorV4,
    telemetry: Option<rimecut_plugin_api::telemetry::TelemetryExtensionV1>,
    telemetry_brands: Vec<[u8; 4]>,
    telemetry_signature: String,
    _library: Library,
    plugin_root: Option<PathBuf>,
    #[cfg(target_os = "android")]
    _runtime_libraries: Vec<Library>,
}
pub(crate) struct TelemetryPlugin {
    pub id: String,
    pub signature: String,
}

fn telemetry_brands(capabilities: &Value, has_symbol: bool) -> Result<Vec<[u8; 4]>, String> {
    let Some(parser) = capabilities.get("telemetryParser") else {
        return if has_symbol {
            Err("native telemetry extension is missing telemetryParser capabilities".into())
        } else {
            Ok(Vec::new())
        };
    };
    if !has_symbol {
        return Err("telemetryParser capabilities require rimecut_telemetry_extension_v1".into());
    }
    if parser.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported telemetryParser capabilities version".into());
    }
    let declarations = parser
        .get("brands")
        .and_then(Value::as_array)
        .filter(|brands| !brands.is_empty())
        .ok_or("telemetryParser capabilities require nonempty brands")?;
    let mut brands = Vec::new();
    for declaration in declarations {
        let brand: [u8; 4] = declaration
            .as_str()
            .ok_or("telemetryParser brand must be a string")?
            .as_bytes()
            .try_into()
            .map_err(|_| "telemetryParser brand must contain four printable ASCII bytes")?;
        if !brand.iter().all(|byte| (b' '..=b'~').contains(byte)) || brands.contains(&brand) {
            return Err(
                "telemetryParser capabilities contain an invalid or duplicate brand".into(),
            );
        }
        brands.push(brand);
    }
    Ok(brands)
}

fn validate_telemetry_claims<'a>(
    brands: &[[u8; 4]],
    existing: impl IntoIterator<Item = &'a [[u8; 4]]>,
) -> Result<(), String> {
    if existing
        .into_iter()
        .any(|claimed| brands.iter().any(|brand| claimed.contains(brand)))
    {
        return Err(
            "native telemetryParser capabilities collide with an already loaded brand".into(),
        );
    }
    Ok(())
}

pub struct NativePluginRegistry {
    _host_context: Box<HostContext>,
    host_api: NativeHostV2,
    plugins: HashMap<String, LoadedNativePlugin>,
    load_errors: HashMap<String, String>,
    codec_providers: Vec<(String, String)>,
}

// SAFETY: `host_api.context` points to `host_context`, whose Box allocation is
// stable for the registry lifetime. AppHandle and Library are Send + Sync, and
// plugin implementations serialize their own mutable state.
unsafe impl Send for NativePluginRegistry {}
// SAFETY: same invariant as the Send implementation; callbacks only access
// shell state through its existing synchronization primitives.
unsafe impl Sync for NativePluginRegistry {}

impl NativePluginRegistry {
    pub fn discover(app: &AppHandle) -> Self {
        let mut host_context = Box::new(HostContext {
            handle: app.clone(),
            in_flight_export_frame: parking_lot::Mutex::new(None),
            #[cfg(target_os = "windows")]
            gpu_generations: parking_lot::Mutex::new(HashMap::new()),
            #[cfg(target_os = "android")]
            android_textures: parking_lot::Mutex::new(HashMap::new()),
            #[cfg(target_os = "android")]
            android_export_destination: parking_lot::Mutex::new(None),
            #[cfg(target_os = "android")]
            android_export_length_fd: parking_lot::Mutex::new(None),
        });
        let host_api = NativeHostV2 {
            abi_version: NATIVE_PLUGIN_ABI_VERSION,
            context: std::ptr::from_mut(host_context.as_mut()).cast::<c_void>(),
            gpu_device: Some(host_gpu_device),
            upsert_rgba_texture: Some(host_upsert_rgba_texture),
            upsert_gpu_texture: Some(host_upsert_gpu_texture),
            render_frame_to_gpu: Some(host_render_frame_to_gpu),
            #[cfg(target_os = "android")]
            android_context: Some(host_android_context),
            #[cfg(not(target_os = "android"))]
            android_context: None,
        };

        let mut registry = Self {
            _host_context: host_context,
            host_api,
            plugins: HashMap::new(),
            load_errors: HashMap::new(),
            codec_providers: Vec::new(),
        };
        let e2e_diagnostics = std::env::var_os("RIMECUT_E2E_WEBDRIVER").is_some();
        let current_exe = std::env::current_exe().ok();
        for root in native_plugin_search_paths(app) {
            let candidates = discover_native_plugin_candidates(&root, current_exe.as_deref());
            if e2e_diagnostics {
                eprintln!(
                    "[native-plugins] scanning {}: {} candidate(s)",
                    root.display(),
                    candidates.len()
                );
            }
            for candidate in candidates {
                let library_path = candidate.library_path;
                let manifest_id = candidate
                    .manifest_id
                    .or_else(|| native_plugin_manifest_id(&library_path));
                let declared_plugin_id = candidate.declared_plugin_id;
                let provides_codec = candidate.provides_codec;
                let expected_sha256 = candidate.expected_sha256;
                let plugin_key = manifest_id
                    .clone()
                    .unwrap_or_else(|| library_path.display().to_string());
                let record_load_error = |registry: &mut Self,
                                         key: &str,
                                         declared: Option<&str>,
                                         codec: bool,
                                         err: &str| {
                    registry.load_errors.insert(key.to_owned(), err.to_owned());
                    if let Some(plugin_id) = declared {
                        registry
                            .load_errors
                            .entry(plugin_id.to_owned())
                            .or_insert_with(|| err.to_owned());
                    } else if codec {
                        registry
                            .load_errors
                            .entry("native-codec".to_owned())
                            .or_insert_with(|| err.to_owned());
                    }
                };
                #[cfg(target_os = "android")]
                let plugin_root = match candidate
                    .plugin_root
                    .or_else(|| native_plugin_root(&library_path))
                {
                    Some(root) => Some(root),
                    None => {
                        let error = "Android native plugin package root is missing".to_owned();
                        record_load_error(
                            &mut registry,
                            &plugin_key,
                            declared_plugin_id.as_deref(),
                            provides_codec,
                            &error,
                        );
                        eprintln!("[native-plugins] could not resolve plugin root: {error}");
                        continue;
                    }
                };
                #[cfg(not(target_os = "android"))]
                let plugin_root = candidate.plugin_root;
                #[cfg(target_os = "android")]
                let library_path = match prepare_android_native_library(app, &library_path) {
                    Ok(path) => path,
                    Err(error) => {
                        record_load_error(
                            &mut registry,
                            &plugin_key,
                            declared_plugin_id.as_deref(),
                            provides_codec,
                            &error,
                        );
                        eprintln!("[native-plugins] could not prepare Android library: {error}");
                        continue;
                    }
                };
                if let Err(error) =
                    verify_native_library_sha256(&library_path, expected_sha256.as_deref())
                {
                    record_load_error(
                        &mut registry,
                        &plugin_key,
                        declared_plugin_id.as_deref(),
                        provides_codec,
                        &error,
                    );
                    eprintln!(
                        "[native-plugins] integrity verification failed for {}: {error}",
                        library_path.display()
                    );
                    continue;
                }
                match registry.load(&library_path, plugin_root) {
                    Ok(loaded_plugin_id) => {
                        if provides_codec {
                            let provider_id =
                                manifest_id.unwrap_or_else(|| loaded_plugin_id.clone());
                            if !registry
                                .codec_providers
                                .iter()
                                .any(|(existing, _)| existing == &provider_id)
                            {
                                registry
                                    .codec_providers
                                    .push((provider_id, loaded_plugin_id));
                            }
                        }
                    }
                    Err(error) => {
                        record_load_error(
                            &mut registry,
                            &plugin_key,
                            declared_plugin_id.as_deref(),
                            provides_codec,
                            &error,
                        );
                        eprintln!(
                            "[native-plugins] could not load {}: {error}",
                            library_path.display()
                        );
                    }
                }
            }
        }
        registry
    }

    pub async fn invoke(
        self: &Arc<Self>,
        plugin_id: &str,
        command: &str,
        mut payload: Value,
    ) -> Result<Value, String> {
        let resolved_plugin_id = self
            .codec_providers
            .iter()
            .find(|(provider_id, _)| provider_id == plugin_id)
            .map(|(_, id)| id.as_str())
            .unwrap_or(plugin_id);
        if self.should_inject_plugin_root(resolved_plugin_id, command) {
            if let Some(plugin_root) = self
                .plugins
                .get(resolved_plugin_id)
                .and_then(|plugin| plugin.plugin_root.as_deref())
            {
                inject_plugin_root_into_value(&mut payload, plugin_root)?;
            }
        }
        let payload = serde_json::to_vec(&payload).map_err(|error| error.to_string())?;
        let outcome = self
            .invoke_raw_owned(resolved_plugin_id, command, payload)
            .await?;
        if outcome.status != NATIVE_CALL_OK {
            return Err(format_native_error(outcome));
        }
        if outcome.output.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&outcome.output).map_err(|error| {
            format!("native plugin {plugin_id}.{command} returned invalid JSON: {error}")
        })
    }

    pub async fn invoke_export_feed_frame(
        self: &Arc<Self>,
        plugin_id: &str,
        frame: &compositor::FrameDescriptor,
        timestamp_secs: f64,
    ) -> Result<(), String> {
        let frame_bytes = serde_json::to_vec(frame).map_err(|error| error.to_string())?;
        let mut payload = Vec::with_capacity(frame_bytes.len() + 64);
        payload.extend_from_slice(b"{\"frame\":");
        payload.extend_from_slice(&frame_bytes);
        payload.extend_from_slice(b",\"timestampSecs\":");
        serde_json::to_writer(&mut payload, &timestamp_secs).map_err(|error| error.to_string())?;
        payload.push(b'}');

        struct InFlightExportFrameGuard<'a> {
            slot: &'a parking_lot::Mutex<Option<(Vec<u8>, compositor::FrameDescriptor)>>,
        }
        impl Drop for InFlightExportFrameGuard<'_> {
            fn drop(&mut self) {
                *self.slot.lock() = None;
            }
        }
        *self._host_context.in_flight_export_frame.lock() = Some((frame_bytes, frame.clone()));
        let _guard = InFlightExportFrameGuard {
            slot: &self._host_context.in_flight_export_frame,
        };
        let outcome = self
            .invoke_raw_owned(plugin_id, "export_feed_frame", payload)
            .await?;
        if outcome.status != NATIVE_CALL_OK {
            return Err(format_native_error(outcome));
        }
        Ok(())
    }

    pub async fn invoke_binary(
        self: &Arc<Self>,
        plugin_id: &str,
        command: &str,
        abi_version: u32,
        payload: &[u8],
    ) -> Result<Vec<u8>, String> {
        validate_binary_payload_abi(abi_version)?;
        let outcome = self
            .invoke_raw_owned(plugin_id, command, payload.to_vec())
            .await?;
        if outcome.status != NATIVE_CALL_OK {
            return Err(format_native_error(outcome));
        }
        Ok(outcome.output)
    }

    async fn invoke_raw_owned(
        self: &Arc<Self>,
        plugin_id: &str,
        command: &str,
        payload: Vec<u8>,
    ) -> Result<PluginCallOutput, String> {
        let plugin_id = self
            .codec_providers
            .iter()
            .find(|(provider_id, _)| provider_id == plugin_id)
            .map(|(_, id)| id.as_str())
            .unwrap_or(plugin_id);
        let (invoke, invoke_async, free_buffer) = {
            let plugin = self
                .plugins
                .get(plugin_id)
                .ok_or_else(|| format!("native plugin not loaded: {plugin_id}"))?;
            (
                plugin.descriptor.invoke,
                plugin.descriptor.invoke_async,
                plugin.descriptor.free_buffer,
            )
        };
        if command == "export_begin" || command == "export_cancel" {
            let state = self._host_context.handle.state::<RenderState>();
            let mut gpu = state.gpu.lock();
            if let Some(runtime) = gpu.as_mut() {
                if let Err(error) = runtime.wait_export_completion() {
                    eprintln!("[gpu] wait for pending export GPU work before {command}: {error}");
                }
                if command == "export_begin" {
                    runtime.clear_export_targets();
                }
            }
        }
        #[cfg(target_os = "android")]
        let (android_payload, _android_fd, android_destination) =
            self.prepare_android_payload(plugin_id, command, &payload)?;
        #[cfg(target_os = "android")]
        let payload = android_payload.unwrap_or(payload);
        let binary_payload = BinaryPayloadV2::from_slice(&payload);
        if !binary_payload.is_compatible() {
            return Err("native binary payload ABI is incompatible".into());
        }
        // The entry runs on a blocking thread, so it must own its inputs. The
        // command name is only needed for post-call bookkeeping, captured here
        // before the owned copy moves into the blocking call.
        let invoked_command = command.to_owned();
        #[cfg(target_os = "android")]
        let android_command = command.to_owned();
        let command = command.to_owned();
        // The blocking task owns the registry: it may outlive a cancelled async
        // future, and it is what keeps `host_api`, the host context and every
        // loaded dynamic library alive for the entry and its completion.
        let owner = NativeEntryOwner {
            host: std::ptr::from_ref(&self.host_api),
            keepalive: Arc::clone(self),
        };
        let call_result = call_native_entry(
            plugin_id,
            invoke,
            invoke_async,
            owner,
            free_buffer,
            command,
            payload,
        )
        .await;
        {
            let call_succeeded = call_result
                .as_ref()
                .is_ok_and(|guard| guard.result.status == NATIVE_CALL_OK);
            if should_clear_export_targets(&invoked_command, call_succeeded) {
                let state = self._host_context.handle.state::<RenderState>();
                let mut gpu = state.gpu.lock();
                if let Some(runtime) = gpu.as_mut() {
                    if let Err(error) = runtime.wait_export_completion() {
                        eprintln!(
                            "[gpu] wait for pending export GPU work after {invoked_command}: {error}"
                        );
                    }
                    runtime.clear_export_targets();
                    runtime.compositor.trim_transient_pools();
                    runtime.effects.trim_transient_buffers();
                }
            }
        }
        let guard = call_result?;
        let output = copy_plugin_result(plugin_id, guard)?;
        #[cfg(target_os = "android")]
        let output =
            self.finish_android_transaction(&android_command, android_destination, output)?;
        Ok(output)
    }

    pub(crate) fn telemetry_plugin_for_brands(
        &self,
        brands: &[[u8; 4]],
    ) -> Result<Option<TelemetryPlugin>, String> {
        let mut selected = None;
        for (id, plugin) in &self.plugins {
            if !brands
                .iter()
                .any(|brand| plugin.telemetry_brands.contains(brand))
            {
                continue;
            }
            if selected.is_some() {
                return Err("multiple native telemetry parsers claim this media brand".into());
            }
            selected = Some(TelemetryPlugin {
                id: id.clone(),
                signature: plugin.telemetry_signature.clone(),
            });
        }
        Ok(selected)
    }

    /// The borrowed adapters cannot outlive the registry's loaded libraries.
    pub fn telemetry_extensions(
        &self,
        required: Option<&str>,
    ) -> Result<Vec<media_telemetry_parser::NativeTelemetryExtension<'_>>, String> {
        let mut entries: Vec<_> = self.plugins.iter().collect();
        entries.sort_by(|(left, _), (right, _)| left.cmp(right));
        entries
            .into_iter()
            .filter(|(id, _)| required.is_none_or(|required| id.as_str() == required))
            .filter_map(|(id, plugin)| plugin.telemetry.map(|descriptor| (id, descriptor)))
            .map(|(id, descriptor)| {
                // SAFETY: registry owns the libraries. Callers must keep their registry
                // borrow alive until these adapters and all result buffers are dropped.
                unsafe { media_telemetry_parser::NativeTelemetryExtension::new(descriptor, self) }
                    .map(|extension| {
                        if required == Some(id.as_str()) {
                            extension.required()
                        } else {
                            extension
                        }
                    })
                    .map_err(|error| format!("native telemetry extension: {error:?}"))
            })
            .collect()
    }

    pub(crate) fn plan_recordings(
        &self,
        sources: &[rimecut_plugin_api::telemetry::TelemetrySourceV1],
    ) -> Result<Vec<rimecut_plugin_api::recording::RecordingGroupV1>, String> {
        use rimecut_plugin_api::telemetry::{TELEMETRY_PARSE_OK, TELEMETRY_PARSE_UNSUPPORTED};

        let mut planners = self.plugins.values().filter_map(|plugin| plugin.recording);
        let Some(extension) = planners.next() else {
            return Ok(Vec::new());
        };
        if planners.next().is_some() {
            return Err("multiple native plugins supply recording planning".into());
        }
        // SAFETY: host owns these live, exclusive readers until this synchronous
        // invocation returns. The loaded library is retained by the registry.
        let result = unsafe { (extension.plan)(sources.as_ptr(), sources.len()) };
        if !result.output.is_valid() {
            return Err("invalid recording planner buffer".into());
        }
        if result.output.len > crate::recording::MAX_INDEX_BYTES as usize {
            // SAFETY: the validated result still belongs to this extension.
            unsafe { (extension.free_buffer)(result.output) };
            return Err("recording planner output exceeds the supported size".into());
        }
        // SAFETY: a valid result belongs to this extension and remains live
        // until returned to free_buffer below.
        let decoded = unsafe {
            let bytes = if result.output.len == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(result.output.ptr, result.output.len)
            };
            match result.status {
                TELEMETRY_PARSE_OK => {
                    serde_json::from_slice(bytes).map_err(|error| error.to_string())
                }
                TELEMETRY_PARSE_UNSUPPORTED => Ok(Vec::new()),
                _ => Err(String::from_utf8_lossy(bytes).into_owned()),
            }
        };
        // SAFETY: return the result buffer once to the producing library.
        unsafe { (extension.free_buffer)(result.output) };
        decoded
    }

    fn load(&mut self, path: &Path, plugin_root: Option<PathBuf>) -> Result<String, String> {
        #[cfg(target_os = "android")]
        let android_plugin_root = plugin_root
            .as_deref()
            .ok_or_else(|| "Android plugin root is missing".to_owned())?;
        #[cfg(target_os = "android")]
        let plugin_id_hint = native_plugin_id_from_root(android_plugin_root);
        #[cfg(target_os = "android")]
        let runtime_libraries = preload_android_runtime_libraries(
            self._host_context.handle.clone(),
            android_plugin_root,
            plugin_id_hint.as_deref(),
        )?;
        // initializer. RimeCut only scans explicit plugin directories and keeps
        // the Library alive for every function pointer obtained from it.
        let library = unsafe { Library::new(path) }.map_err(|error| error.to_string())?;
        // SAFETY: the symbol name and function signature are the versioned ABI
        // contract defined by rimecut-plugin-api.
        let entry = unsafe { library.get::<NativePluginEntryFn>(NATIVE_PLUGIN_ENTRY_SYMBOL) }
            .map_err(|error| error.to_string())?;
        // SAFETY: calling the validated entry symbol returns the descriptor by
        // value. A panic is contained before it can cross the ABI boundary.
        let descriptor = match catch_unwind(AssertUnwindSafe(|| unsafe { entry() })) {
            Ok(descriptor) => descriptor,
            Err(_) => return Err("native plugin entry panicked".into()),
        };
        if !supports_native_plugin_abi(descriptor.abi_version) {
            return Err(format!(
                "unsupported ABI {}; host requires {}",
                descriptor.abi_version, NATIVE_PLUGIN_ABI_VERSION
            ));
        }
        if !descriptor.id.is_valid() {
            return Err("native plugin ID buffer is malformed".into());
        }
        // SAFETY: plugin IDs point at static storage owned by the loaded library.
        let id = std::str::from_utf8(unsafe { descriptor.id.as_slice() })
            .map_err(|error| error.to_string())?
            .to_owned();
        if id.is_empty() {
            return Err("native plugin ID is empty".into());
        }
        if !descriptor.capabilities_json.is_valid() {
            return Err("native plugin capabilities buffer is malformed".into());
        }
        // SAFETY: the validated slice points into static storage owned by the
        // library, retained here and in LoadedNativePlugin after validation.
        let capabilities =
            serde_json::from_slice::<Value>(unsafe { descriptor.capabilities_json.as_slice() })
                .map_err(|error| format!("native plugin {id} capabilities are invalid: {error}"))?;
        if !capabilities.is_object() {
            return Err(format!("native plugin {id} capabilities must be an object"));
        }
        if self.plugins.contains_key(&id) {
            let err = format!(
                "duplicate native plugin ID \"{id}\" declared by {}",
                path.display()
            );
            self.load_errors.entry(id).or_insert_with(|| err.clone());
            return Err(err);
        }
        // SAFETY: the optional symbol is a separate versioned C descriptor; no
        // existing native/GPU descriptor layout is extended or reinterpreted.
        let telemetry = match unsafe {
            library.get::<rimecut_plugin_api::telemetry::TelemetryExtensionEntryFn>(
                rimecut_plugin_api::telemetry::TELEMETRY_EXTENSION_ENTRY_SYMBOL,
            )
        } {
            Ok(entry) => {
                // SAFETY: the loaded library owns the versioned entry and remains
                // loaded alongside its descriptor for the registry lifetime.
                let extension = unsafe { entry() };
                if extension.abi_version
                    != rimecut_plugin_api::telemetry::TELEMETRY_EXTENSION_ABI_VERSION
                {
                    return Err(format!(
                        "native plugin {id} has incompatible telemetry extension ABI"
                    ));
                }
                Some(extension)
            }
            Err(_) => None,
        };
        use rimecut_plugin_api::recording::{
            RecordingExtensionEntryFn, RECORDING_EXTENSION_ABI_VERSION,
            RECORDING_EXTENSION_ENTRY_SYMBOL,
        };
        // SAFETY: the optional symbol's signature is versioned and the library
        // stays loaded with its descriptor in the registry.
        let recording =
            unsafe { library.get::<RecordingExtensionEntryFn>(RECORDING_EXTENSION_ENTRY_SYMBOL) }
                .ok()
                .map(|entry| unsafe { entry() });
        let recording_version = capabilities
            .get("recordingPlanner")
            .and_then(|value| value.get("version"))
            .and_then(Value::as_u64);
        if recording.map(|ext| u64::from(ext.abi_version)) != recording_version
            || recording_version
                .is_some_and(|version| version != u64::from(RECORDING_EXTENSION_ABI_VERSION))
        {
            return Err(format!(
                "native plugin {id} has incompatible recording planner ABI"
            ));
        }
        let telemetry_brands = telemetry_brands(&capabilities, telemetry.is_some())?;
        validate_telemetry_claims(
            &telemetry_brands,
            self.plugins
                .values()
                .map(|plugin| plugin.telemetry_brands.as_slice()),
        )?;
        let telemetry_signature = if telemetry.is_some() {
            format!(
                "{}:{}:{}",
                id,
                serde_json::to_string(&capabilities).map_err(|error| error.to_string())?,
                crate::telemetry::file_signature(path)?
            )
        } else {
            String::new()
        };
        self.plugins.insert(
            id.clone(),
            LoadedNativePlugin {
                capabilities,
                descriptor,
                recording,
                telemetry,
                telemetry_brands,
                telemetry_signature,
                _library: library,
                plugin_root,
                #[cfg(target_os = "android")]
                _runtime_libraries: runtime_libraries,
            },
        );
        println!("[native-plugins] loaded {id} from {}", path.display());
        Ok(id)
    }

    fn is_codec_plugin(&self, plugin_id: &str) -> bool {
        if plugin_id == "native-codec"
            || self
                .codec_providers
                .iter()
                .any(|(_, registered_plugin)| registered_plugin == plugin_id)
        {
            return true;
        }
        self.plugins.get(plugin_id).is_some_and(|plugin| {
            plugin.capabilities.get("decode").is_some()
                || plugin.capabilities.get("encode").is_some()
                || plugin.capabilities.get("androidContentFd") == Some(&Value::Bool(true))
        })
    }

    fn should_inject_plugin_root(&self, plugin_id: &str, command: &str) -> bool {
        if plugin_id == "tracking" && matches!(command, "tracker_initialize_v2" | "tracker_init") {
            return true;
        }
        self.plugins.get(plugin_id).is_some_and(|plugin| {
            plugin.capabilities.get("injectPluginRoot") == Some(&Value::Bool(true))
        })
    }

    pub fn codec_providers(&self, fallback_provider_id: &str) -> Vec<(String, String)> {
        if !self.codec_providers.is_empty() {
            return self.codec_providers.clone();
        }
        if self.plugins.contains_key("native-codec") {
            return vec![(fallback_provider_id.to_owned(), "native-codec".to_owned())];
        }
        self.plugins
            .iter()
            .filter(|(_, plugin)| {
                plugin.capabilities.get("decode").is_some()
                    || plugin.capabilities.get("encode").is_some()
            })
            .map(|(plugin_id, _)| (plugin_id.clone(), plugin_id.clone()))
            .collect()
    }

    pub fn resolve_codec_target(
        &self,
        provider_or_plugin: Option<&str>,
    ) -> Result<(String, String), String> {
        resolve_codec_target_from_catalog(
            &self.codec_providers,
            &self.load_errors,
            |plugin_id| self.plugins.contains_key(plugin_id) && self.is_codec_plugin(plugin_id),
            || {
                self.plugins
                    .iter()
                    .find(|(_, plugin)| {
                        plugin.capabilities.get("decode").is_some()
                            || plugin.capabilities.get("encode").is_some()
                    })
                    .map(|(plugin_id, _)| plugin_id.clone())
            },
            default_platform_native_codec_provider_id(),
            provider_or_plugin,
        )
    }

    pub fn resolve_codec_plugin_id(
        &self,
        provider_or_plugin: Option<&str>,
    ) -> Result<String, String> {
        self.resolve_codec_target(provider_or_plugin)
            .map(|(_, plugin_id)| plugin_id)
    }

    #[cfg(target_os = "android")]
    fn prepare_android_payload(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &[u8],
    ) -> Result<(Option<Vec<u8>>, Option<OwnedFd>, Option<String>), String> {
        if !self.is_codec_plugin(plugin_id) {
            return Ok((None, None, None));
        }
        if !matches!(command, "media_open" | "export_begin") {
            return Ok((None, None, None));
        }
        let mut value: Value = serde_json::from_slice(payload)
            .map_err(|error| format!("invalid Android native-codec payload: {error}"))?;
        let object = value
            .as_object_mut()
            .ok_or_else(|| "Android native-codec payload must be an object".to_owned())?;
        let mut owned_fd = None;
        let mut destination = None;
        if command == "media_open" {
            if let Some(path) = object.get("path").and_then(Value::as_str) {
                if path.starts_with("content://") {
                    use rimecut_android_activity_plugin::AndroidActivityExt;
                    let descriptor = self
                        ._host_context
                        .handle
                        .android_activity()
                        .open_media_descriptor(path)
                        .map_err(|error| error.to_string())?;
                    let owned = unsafe { OwnedFd::from_raw_fd(descriptor.raw_fd) };
                    let raw_fd = owned.as_raw_fd();
                    let length = if descriptor.length > 0 {
                        descriptor.length
                    } else {
                        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
                        let status = unsafe { libc::fstat(raw_fd, stat.as_mut_ptr()) };
                        if status != 0 {
                            return Err("Android media descriptor length is unavailable".into());
                        }
                        let size = unsafe { stat.assume_init().st_size } as i64;
                        size.checked_sub(descriptor.offset).ok_or_else(|| {
                            "Android media descriptor offset exceeds source length".to_owned()
                        })?
                    };
                    if length <= 0 {
                        return Err("Android media descriptor is empty".into());
                    }
                    owned_fd = Some(owned);
                    object.insert("inputFd".into(), Value::from(raw_fd));
                    object.insert("inputOffset".into(), Value::from(descriptor.offset));
                    object.insert("inputLength".into(), Value::from(length));
                }
            }
        }
        if command == "export_begin" {
            let _ = self._host_context.android_export_length_fd.lock().take();
            let _ = self._host_context.android_export_destination.lock().take();
            if let Some(config) = object.get_mut("config").and_then(Value::as_object_mut) {
                if let Some(path) = config
                    .get("outputPath")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                {
                    if path.starts_with("content://") {
                        use rimecut_android_activity_plugin::AndroidActivityExt;
                        let descriptor = self
                            ._host_context
                            .handle
                            .android_activity()
                            .open_output_descriptor(&path)
                            .map_err(|error| error.to_string())?;
                        let raw_fd = descriptor.raw_fd;
                        owned_fd = Some(unsafe { OwnedFd::from_raw_fd(raw_fd) });
                        let duplicate = unsafe { libc::dup(raw_fd) };
                        if duplicate >= 0 {
                            *self._host_context.android_export_length_fd.lock() =
                                Some(unsafe { OwnedFd::from_raw_fd(duplicate) });
                        }
                        config.insert("outputFd".into(), Value::from(raw_fd));
                        destination = Some(path.to_owned());
                    }
                }
            }
        }
        if owned_fd.is_none() && destination.is_none() {
            return Ok((None, None, None));
        }
        let encoded = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
        Ok((Some(encoded), owned_fd, destination))
    }

    #[cfg(target_os = "android")]
    fn finish_android_transaction(
        &self,
        command: &str,
        begun_destination: Option<String>,
        mut output: PluginCallOutput,
    ) -> Result<PluginCallOutput, String> {
        use rimecut_android_activity_plugin::AndroidActivityExt;
        if command == "export_begin" {
            if let Some(uri) = begun_destination {
                if output.status == NATIVE_CALL_OK {
                    *self._host_context.android_export_destination.lock() = Some(uri);
                } else {
                    let _ = self._host_context.android_export_length_fd.lock().take();
                    if let Err(error) = self
                        ._host_context
                        .handle
                        .android_activity()
                        .complete_output_uri(&uri, true)
                    {
                        return Err(format!(
                            "{}; Android export cleanup failed: {error}",
                            String::from_utf8_lossy(&output.output)
                        ));
                    }
                }
            }
            return Ok(output);
        }
        if matches!(command, "export_finish" | "export_cancel") {
            let length_fd = self._host_context.android_export_length_fd.lock().take();
            let uri = self._host_context.android_export_destination.lock().take();
            if let Some(uri) = uri {
                let delete = output.status != NATIVE_CALL_OK || command != "export_finish";
                if command == "export_finish" && !delete {
                    if let Some(fd) = length_fd {
                        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
                        // SAFETY: fd is a live duplicate kept by the host and
                        // the plugin has completed writing before this point.
                        let status = unsafe { libc::fstat(fd.as_raw_fd(), stat.as_mut_ptr()) };
                        if status == 0 {
                            let stat = unsafe { stat.assume_init() };
                            if stat.st_size > 0 {
                                output.output = serde_json::to_vec(&serde_json::json!({
                                    "byteLength": stat.st_size as u64,
                                }))
                                .map_err(|error| error.to_string())?;
                            }
                        }
                    }
                }
                if let Err(error) = self
                    ._host_context
                    .handle
                    .android_activity()
                    .complete_output_uri(&uri, delete)
                {
                    if output.status == NATIVE_CALL_OK {
                        output.status = rimecut_plugin_api::NATIVE_CALL_ERROR;
                        output.error_code = "output-cleanup-failed".to_owned();
                        output.recoverable = false;
                        output.output =
                            format!("Android export transaction cleanup failed: {error}")
                                .into_bytes();
                    }
                }
            }
        }
        Ok(output)
    }

    pub fn status(&self, plugin_id: &str) -> NativePluginStatus {
        let resolved_id = self
            .codec_providers
            .iter()
            .find(|(provider_id, _)| provider_id == plugin_id)
            .map(|(_, id)| id.as_str())
            .unwrap_or(plugin_id);
        if self.plugins.contains_key(resolved_id) {
            NativePluginStatus {
                loaded: true,
                error: None,
            }
        } else {
            NativePluginStatus {
                loaded: false,
                error: self
                    .load_errors
                    .get(plugin_id)
                    .or_else(|| self.load_errors.get(resolved_id))
                    .map(|error| sanitize_status_detail(error)),
            }
        }
    }

    pub fn static_capabilities(&self, plugin_id: &str) -> Option<&Value> {
        self.plugins
            .get(plugin_id)
            .map(|plugin| &plugin.capabilities)
    }

    pub fn release_texture(&self, texture_id: &str) -> Result<(), String> {
        let state = self._host_context.handle.state::<RenderState>();
        #[cfg(target_os = "windows")]
        state.windows_publications.discard_texture(texture_id);
        let mut guard = state.gpu.lock();
        let runtime = guard.as_mut().ok_or("GPU not initialized")?;
        runtime.release_texture(texture_id);
        Ok(())
    }
}

#[derive(Debug, serde::Serialize)]
pub struct NativePluginStatus {
    pub loaded: bool,
    pub error: Option<String>,
}

fn sanitize_status_detail(error: &str) -> String {
    if error.contains("unsupported ABI") || error.contains("capabilities") {
        return error.to_owned();
    }
    if error.contains('/') || error.contains('\\') || error.contains("content://") {
        return "native plugin load failed (details redacted)".to_owned();
    }
    error.to_owned()
}

#[tauri::command]
pub fn native_plugin_status(
    state: State<'_, Arc<NativePluginRegistry>>,
    plugin_id: String,
) -> NativePluginStatus {
    state.status(&plugin_id)
}

/// Owns one plugin result, the single reclaim responsibility for its output
/// buffer, and the value that keeps the plugin library loaded.
///
/// Dropping the guard frees the output exactly once, including cancellation
/// and failures while copying or decoding the plugin result.
struct NativeResultGuard {
    result: NativeCallResult,
    free_buffer: NativePluginFreeFn,
    _keepalive: Box<dyn std::any::Any + Send>,
}

impl Drop for NativeResultGuard {
    fn drop(&mut self) {
        if self.result.output.is_valid() {
            // SAFETY: the guard holds the only reclaim responsibility for this
            // plugin-allocated buffer; `free_buffer` belongs to the library
            // kept loaded by `keepalive`, which drops after this call.
            unsafe { (self.free_buffer)(self.result.output) };
        }
    }
}

struct AsyncCompletionContext {
    sender: oneshot::Sender<NativeResultGuard>,
    free_buffer: NativePluginFreeFn,
    /// Keeps the registry, its host descriptor and every loaded library alive
    /// until the completion handler transfers it into the result guard, even if
    /// the awaiting future was dropped.
    keepalive: Box<dyn std::any::Any + Send>,
}

/// Owns everything a native entry needs while it runs on the blocking thread.
///
/// A blocking task can outlive the async future that started it (cancellation
/// drops the future, not the blocking call), so the entry cannot rely on a
/// caller borrow. `keepalive` owns the host descriptor's storage and every
/// dynamic library referenced by the entry and free pointers: production passes
/// the registry `Arc`; tests pass `()` and own their descriptor in the awaited
/// scope.
struct NativeEntryOwner<K> {
    host: *const NativeHostV2,
    keepalive: K,
}

// SAFETY: `host` points into storage owned by `keepalive` (production: the
// registry that owns `host_api`, the host context and the loaded libraries,
// including the entry and free pointers).
unsafe impl<K: Send> Send for NativeEntryOwner<K> {}

impl<K> NativeEntryOwner<K> {
    /// Splits the owner into the descriptor pointer and the value that keeps it
    /// alive.
    ///
    /// Consuming `self` makes a `move` closure capture the whole owner, so the
    /// `Send` impl above applies; a field-precise capture of the raw pointer
    /// alone would make the closure `!Send`.
    fn split(self) -> (*const NativeHostV2, K) {
        (self.host, self.keepalive)
    }
}

/// Runs a native dynamic-library entry on a blocking thread.
///
/// Both ABI entry points may block for the entire duration of real GPU/CPU
/// work, and some providers implement `invoke_async` by solving synchronously
/// before reporting pending. They never run on a Tokio async worker.
async fn run_native_entry<R, F>(plugin_id: &str, entry: F) -> Result<R, String>
where
    F: FnOnce() -> Result<R, String> + Send + 'static,
    R: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(entry)
        .await
        .map_err(|error| format!("native plugin {plugin_id} entry thread failed: {error}"))?
}

/// Dispatches one native call through the async entry point when the plugin
/// provides one, otherwise through the synchronous entry point. Either entry
/// runs on a blocking thread with owned inputs and an owned keepalive for the
/// host descriptor and every loaded library.
async fn call_native_entry<K>(
    plugin_id: &str,
    invoke: NativePluginInvokeFn,
    invoke_async: Option<NativePluginInvokeAsyncFn>,
    owner: NativeEntryOwner<K>,
    free_buffer: NativePluginFreeFn,
    command: String,
    payload: Vec<u8>,
) -> Result<NativeResultGuard, String>
where
    K: std::any::Any + Send + Sync + 'static,
{
    if let Some(invoke_async) = invoke_async {
        let receiver = start_plugin_async(
            invoke_async,
            owner,
            command,
            payload,
            plugin_id,
            free_buffer,
        )
        .await?;
        return receiver
            .await
            .map_err(|_| format!("native plugin {plugin_id} dropped async completion"));
    }
    let call_plugin_id = plugin_id.to_owned();
    run_native_entry(plugin_id, move || {
        let (host, keepalive) = owner.split();
        let command_slice = ByteSlice {
            ptr: command.as_ptr(),
            len: command.len(),
        };
        let payload_slice = ByteSlice {
            ptr: payload.as_ptr(),
            len: payload.len(),
        };
        // SAFETY: descriptor pointers were validated while the owning Library
        // remains loaded; `keepalive` is moved into the result guard, so the
        // host descriptor and that Library stay alive while the guard owns the
        // result. The owned command/payload buffers stay alive for the entry.
        match catch_unwind(AssertUnwindSafe(|| unsafe {
            invoke(host, command_slice, payload_slice)
        })) {
            Ok(result) => Ok(NativeResultGuard {
                result,
                free_buffer,
                _keepalive: Box::new(keepalive),
            }),
            Err(_) => Err(format!("native plugin {call_plugin_id} panicked")),
        }
    })
    .await
}

async fn start_plugin_async<K>(
    invoke: NativePluginInvokeAsyncFn,
    owner: NativeEntryOwner<K>,
    command: String,
    payload: Vec<u8>,
    plugin_id: &str,
    free_buffer: NativePluginFreeFn,
) -> Result<oneshot::Receiver<NativeResultGuard>, String>
where
    K: std::any::Any + Send + Sync + 'static,
{
    let (sender, receiver) = oneshot::channel();
    let call_plugin_id = plugin_id.to_owned();
    run_native_entry(plugin_id, move || {
        let (host, keepalive) = owner.split();
        // A provider may complete inline before its entry returns. Keep a
        // second owner on this stack so cancellation cannot unload the DLL
        // while the completion callback is returning into it.
        let keepalive = Arc::new(keepalive);
        let completion_context = Box::into_raw(Box::new(AsyncCompletionContext {
            sender,
            free_buffer,
            keepalive: Box::new(Arc::clone(&keepalive)),
        }))
        .cast::<c_void>();
        let command_slice = ByteSlice {
            ptr: command.as_ptr(),
            len: command.len(),
        };
        let payload_slice = ByteSlice {
            ptr: payload.as_ptr(),
            len: payload.len(),
        };
        // SAFETY: the owned buffers stay live until the plugin returns pending,
        // the completion context (which owns the keepalive for the descriptor
        // and libraries) stays live until the provider completes, and the
        // plugin must copy inputs if its work outlives this call.
        let status = match catch_unwind(AssertUnwindSafe(|| unsafe {
            invoke(
                host,
                command_slice,
                payload_slice,
                completion_context,
                host_async_completion,
            )
        })) {
            Ok(status) => status,
            Err(_) => {
                // SAFETY: the plugin unwound before accepting completion ownership.
                drop(unsafe { Box::from_raw(completion_context.cast::<AsyncCompletionContext>()) });
                return Err(format!("native plugin {call_plugin_id} panicked"));
            }
        };
        if status != NATIVE_CALL_PENDING {
            // SAFETY: a non-pending result means the plugin did not take ownership.
            drop(unsafe { Box::from_raw(completion_context.cast::<AsyncCompletionContext>()) });
            return Err(format!(
                "native plugin {call_plugin_id} rejected async invocation with status {status}"
            ));
        }
        Ok(())
    })
    .await?;
    Ok(receiver)
}

unsafe extern "C" fn host_async_completion(context: *mut c_void, result: NativeCallResult) {
    if context.is_null() {
        return;
    }
    // SAFETY: invoke_plugin_async allocated this context and ownership
    // transfers to exactly one completion callback after pending is returned.
    let completion = unsafe { Box::from_raw(context.cast::<AsyncCompletionContext>()) };
    let AsyncCompletionContext {
        sender,
        free_buffer,
        keepalive,
    } = *completion;
    // The guard owns the result and its reclaim responsibility. If the awaiting
    // future is gone, dropping the guard frees the output exactly once; the
    // keepalive keeps the library loaded for that call.
    let guard = NativeResultGuard {
        result,
        free_buffer,
        _keepalive: keepalive,
    };
    if let Err(guard) = sender.send(guard) {
        drop(guard);
    }
}

struct PluginCallOutput {
    status: u32,
    error_code: String,
    recoverable: bool,
    output: Vec<u8>,
}

fn format_native_error(outcome: PluginCallOutput) -> String {
    serde_json::json!({
        "code": outcome.error_code,
        "recoverable": outcome.recoverable,
        "platformDetail": String::from_utf8_lossy(&outcome.output),
    })
    .to_string()
}

fn copy_plugin_result(
    plugin_id: &str,
    guard: NativeResultGuard,
) -> Result<PluginCallOutput, String> {
    let result = guard.result;
    if !result.output.is_valid() || !result.error_code.is_valid() {
        return Err(format!(
            "native plugin {plugin_id} returned malformed ABI data"
        ));
    }
    let output = if result.output.len == 0 {
        Vec::new()
    } else {
        // SAFETY: is_valid checked pointer, length, and capacity; the plugin
        // owns the bytes until the matching free callback below.
        unsafe { std::slice::from_raw_parts(result.output.ptr, result.output.len) }.to_vec()
    };
    let error_code = std::str::from_utf8(unsafe { result.error_code.as_slice() })
        .map_err(|error| format!("native plugin {plugin_id} returned invalid error code: {error}"))?
        .to_owned();
    Ok(PluginCallOutput {
        status: result.status,
        error_code,
        recoverable: result.recoverable != 0,
        output,
    })
}

fn collect_authorized_input_dirs(raw_path: &Path, authorized: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(parent) = authorized.parent() {
        dirs.push(parent.to_path_buf());
    }
    if let Some(raw_parent) = raw_path.parent() {
        if let Ok(normalized_raw_parent) =
            crate::authorized_paths::normalize_absolute_path(raw_parent)
        {
            if !dirs.contains(&normalized_raw_parent) {
                dirs.push(normalized_raw_parent);
            }
        }
    }
    dirs
}

fn inject_plugin_root_into_value(payload: &mut Value, plugin_root: &Path) -> Result<(), String> {
    if payload.is_null() {
        *payload = Value::Object(serde_json::Map::new());
    }
    let object = payload
        .as_object_mut()
        .ok_or_else(|| "plugin initialization payload must be an object".to_owned())?;
    object.insert(
        "_rimecutPluginRoot".to_owned(),
        Value::String(plain_display_path(plugin_root)),
    );
    Ok(())
}

fn resolve_authorized_sibling_output(
    out_raw: &str,
    input_dirs: &[PathBuf],
    auth: &AuthorizedPathRegistry,
) -> Option<PathBuf> {
    let out_path = Path::new(out_raw);
    if std::fs::symlink_metadata(out_path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        return None;
    }
    let out_canonical = std::fs::canonicalize(out_path).ok()?;
    let out_plain = PathBuf::from(plain_display_path(&out_canonical));
    if !out_plain.is_file() || auth.is_sensitive_app_data_path(&out_plain) {
        return None;
    }
    let out_parent = out_plain.parent()?;
    let out_parent_key = PathKey::from_normalized(out_parent);
    if input_dirs
        .iter()
        .any(|dir| PathKey::from_normalized(dir) == out_parent_key)
    {
        Some(out_plain)
    } else {
        None
    }
}

#[tauri::command]
pub async fn native_plugin_invoke(
    app: AppHandle,
    auth: State<'_, AuthorizedPathRegistry>,
    state: State<'_, Arc<NativePluginRegistry>>,
    plugin_id: String,
    command: String,
    payload: Value,
) -> Result<Value, String> {
    let mut authorized_input_dirs: Vec<PathBuf> = Vec::new();
    if command == "export_begin" {
        let out_path = payload
            .get("config")
            .and_then(|cfg| cfg.get("outputPath"))
            .and_then(Value::as_str)
            .or_else(|| payload.get("outputPath").and_then(Value::as_str));
        if let Some(raw_path) = out_path {
            if !raw_path.starts_with("content://") {
                auth.require_write(Path::new(raw_path))?;
            }
        }
    } else if let Some(raw_path) = payload.get("path").and_then(Value::as_str) {
        if !raw_path.starts_with("content://")
            && !raw_path.starts_with(crate::recording::RECORDING_PREFIX)
        {
            let input_path = Path::new(raw_path);
            let authorized = auth.require_read(&app, input_path)?;
            authorized_input_dirs = collect_authorized_input_dirs(input_path, &authorized);
        }
    }
    let result = state.invoke(&plugin_id, &command, payload).await?;
    if !authorized_input_dirs.is_empty() {
        if let Some(out_raw) = result.get("path").and_then(Value::as_str) {
            if let Some(out_plain) =
                resolve_authorized_sibling_output(out_raw, &authorized_input_dirs, &auth)
            {
                let _ = auth.grant_read(Some(&app), &out_plain, true);
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn native_plugin_invoke_d3d12_program(
    registry: State<'_, Arc<NativePluginRegistry>>,
    render: State<'_, RenderState>,
    plugin_id: String,
    operation: String,
    namespace: String,
    buffers: Vec<String>,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (registry, render, plugin_id, operation, namespace, buffers);
        Err("D3D12 program interop requires Windows".into())
    }
    #[cfg(target_os = "windows")]
    {
        let registry = Arc::clone(registry.inner());
        let render = render.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            invoke_d3d12_program(
                &registry, &render, &plugin_id, &operation, &namespace, &buffers,
            )
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[cfg(target_os = "windows")]
fn invoke_d3d12_program(
    registry: &Arc<NativePluginRegistry>,
    render: &RenderState,
    plugin_id: &str,
    operation: &str,
    namespace: &str,
    ids: &[String],
) -> Result<(), String> {
    let runtime = render.gpu.lock();
    let generation = render.runtime_epoch_unchecked();
    let runtime = runtime.as_ref().ok_or("native compositor is unavailable")?;
    let program = prepare_d3d12_program_locked(registry, runtime, plugin_id, namespace, ids)?;
    invoke_d3d12_program_locked(program, runtime, generation, operation)
}

#[cfg(target_os = "windows")]
pub(crate) struct PreparedD3d12Program<'a> {
    registry: &'a Arc<NativePluginRegistry>,
    plugin_id: &'a str,
    namespace: &'a str,
    ids: &'a [String],
    entry: libloading::Symbol<'a, rimecut_plugin_api::D3d12ProgramFn>,
    free_buffer: NativePluginFreeFn,
    device: windows::Win32::Graphics::Direct3D12::ID3D12Device,
    queue: windows::Win32::Graphics::Direct3D12::ID3D12CommandQueue,
}

#[cfg(target_os = "windows")]
pub(crate) fn prepare_d3d12_program_locked<'a>(
    registry: &'a Arc<NativePluginRegistry>,
    runtime: &RenderRuntime,
    plugin_id: &'a str,
    namespace: &'a str,
    ids: &'a [String],
) -> Result<PreparedD3d12Program<'a>, String> {
    use gpu::wgpu::hal::dx12::Api;
    use rimecut_plugin_api::{D3d12ProgramFn, D3D12_PROGRAM_EXTENSION_V1};

    if namespace.is_empty() || namespace == "default" || ids.len() > 32 {
        return Err("invalid D3D12 program buffer request".into());
    }
    let plugin = registry
        .plugins
        .get(plugin_id)
        .ok_or("native plugin is unavailable")?;
    // SAFETY: only use the documented versioned extension of this loaded plugin.
    let entry = unsafe {
        plugin
            ._library
            .get::<D3d12ProgramFn>(D3D12_PROGRAM_EXTENSION_V1)
    }
    .map_err(|_| "native plugin does not expose the D3D12 program extension")?;
    // SAFETY: the caller holds the runtime lock through preparation and invocation.
    // Clone the device and queue while the HAL guard is held.
    let (device, queue) = unsafe {
        let hal = runtime
            .context
            .device()
            .as_hal::<Api>()
            .ok_or("native compositor has no D3D12 device")?;
        (hal.raw_device().clone(), hal.raw_queue().clone())
    };
    Ok(PreparedD3d12Program {
        registry,
        plugin_id,
        namespace,
        ids,
        entry,
        free_buffer: plugin.descriptor.free_buffer,
        device,
        queue,
    })
}

#[cfg(target_os = "windows")]
pub(crate) fn invoke_d3d12_program_locked(
    program: PreparedD3d12Program<'_>,
    runtime: &RenderRuntime,
    generation: u64,
    operation: &str,
) -> Result<(), String> {
    use gpu::wgpu;
    use windows::core::Interface;

    // The leading passes can allocate these buffers after the backend and
    // plugin checks, so resolve their handles only when invoking the extension.
    let buffers: Vec<_> = program
        .ids
        .iter()
        .map(|id| {
            runtime
                .compositor
                .program_d3d12_buffer(program.namespace, id)
                .ok_or_else(|| format!("missing program buffer {id} declared with nativeInterop"))
        })
        .collect::<Result<_, _>>()?;

    // Place all tensors in UAV state and order any earlier writes on the
    // same native queue before the extension records its commands.
    if !buffers.is_empty() {
        let mut encoder = runtime
            .context
            .device()
            .create_command_encoder(&Default::default());
        encoder.transition_resources(
            buffers.iter().map(|&(buffer, _)| wgpu::BufferTransition {
                buffer,
                state: wgpu::BufferUses::STORAGE_READ_WRITE,
            }),
            std::iter::empty(),
        );
        runtime.context.queue().submit([encoder.finish()]);
    }
    let handles: Vec<_> = buffers.iter().map(|&(_, handle)| handle).collect();
    // SAFETY: the extension may borrow the pointers during the callback. It
    // must retain its own references for any queued work that outlives it.
    let result = unsafe {
        (program.entry)(
            program.device.as_raw(),
            program.queue.as_raw(),
            generation,
            ByteSlice {
                ptr: operation.as_ptr(),
                len: operation.len(),
            },
            handles.as_ptr(),
            handles.len(),
        )
    };
    let output = copy_plugin_result(
        program.plugin_id,
        NativeResultGuard {
            result,
            free_buffer: program.free_buffer,
            _keepalive: Box::new(Arc::clone(program.registry)),
        },
    )?;
    if output.status != NATIVE_CALL_OK {
        return Err(format_native_error(output));
    }
    if !buffers.is_empty() {
        // The plugin writes outside wgpu's tracker and leaves the buffers in
        // UAV state. Force a transition before any wgpu consumer runs.
        let mut encoder = runtime
            .context
            .device()
            .create_command_encoder(&Default::default());
        encoder.transition_resources(
            buffers.iter().map(|&(buffer, _)| wgpu::BufferTransition {
                buffer,
                state: wgpu::BufferUses::STORAGE_READ_ONLY,
            }),
            std::iter::empty(),
        );
        runtime.context.queue().submit([encoder.finish()]);
    }
    Ok(())
}

#[tauri::command]
pub async fn native_plugin_invoke_binary(
    request: Request<'_>,
    state: State<'_, Arc<NativePluginRegistry>>,
) -> Result<Response, String> {
    let (plugin_id, command, abi_version) = binary_request_metadata(request.headers())?;
    let payload = raw_binary_body(request.body())?;
    let output = state
        .invoke_binary(&plugin_id, &command, abi_version, payload)
        .await?;
    Ok(Response::new(output))
}

#[tauri::command]
pub async fn native_plugin_invoke_binary_base64(
    request: Request<'_>,
    state: State<'_, Arc<NativePluginRegistry>>,
) -> Result<String, String> {
    let (plugin_id, command, abi_version) = binary_request_metadata(request.headers())?;
    let encoded = base64_binary_body(request.body())?;
    let payload = BASE64_STANDARD
        .decode(encoded)
        .map_err(|error| format!("invalid base64 binary payload: {error}"))?;
    if BASE64_STANDARD.encode(&payload) != encoded {
        return Err("invalid base64 binary payload: non-canonical encoding".into());
    }
    let output = state
        .invoke_binary(&plugin_id, &command, abi_version, &payload)
        .await?;
    Ok(BASE64_STANDARD.encode(output))
}

fn binary_request_metadata(
    headers: &tauri::http::HeaderMap,
) -> Result<(String, String, u32), String> {
    let plugin_id = required_header(headers, "x-rimecut-plugin-id")?;
    let command = required_header(headers, "x-rimecut-plugin-command")?;
    let abi_version = required_header(headers, "x-rimecut-binary-abi")?
        .parse::<u32>()
        .map_err(|error| format!("invalid x-rimecut-binary-abi header: {error}"))?;
    Ok((plugin_id, command, abi_version))
}

fn base64_binary_body(body: &InvokeBody) -> Result<&str, String> {
    let InvokeBody::Json(Value::Object(envelope)) = body else {
        return Err("expected base64 binary envelope with payloadBase64 string".into());
    };
    if envelope.len() != 1 {
        return Err("expected base64 binary envelope with payloadBase64 string".into());
    }
    envelope
        .get("payloadBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| "expected base64 binary envelope with payloadBase64 string".into())
}

fn required_header(headers: &tauri::http::HeaderMap, name: &str) -> Result<String, String> {
    headers
        .get(name)
        .ok_or_else(|| format!("missing {name} header"))?
        .to_str()
        .map(str::to_owned)
        .map_err(|error| format!("invalid {name} header: {error}"))
}

fn raw_binary_body(body: &InvokeBody) -> Result<&[u8], String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err("expected raw binary body".into()),
    }
}

fn validate_binary_payload_abi(abi_version: u32) -> Result<(), String> {
    if supports_native_binary_payload_abi(abi_version) {
        return Ok(());
    }
    Err(format!(
        "unsupported binary payload ABI {abi_version}; host requires {NATIVE_BINARY_PAYLOAD_ABI_VERSION}"
    ))
}

#[derive(Debug, Clone)]
struct DiscoveredNativeCandidate {
    library_path: PathBuf,
    manifest_id: Option<String>,
    declared_plugin_id: Option<String>,
    provides_codec: bool,
    expected_sha256: Option<String>,
    plugin_root: Option<PathBuf>,
}

const REQUIRE_NATIVE_PLUGIN_SHA256_ENV: &str = "RIMECUT_NATIVE_PLUGIN_REQUIRE_SHA256";

fn extract_manifest_sha256(native_section: &Value) -> Option<String> {
    let field = native_section
        .get("sha256")
        .or_else(|| native_section.get("artifactSha256"))?;
    if let Some(hex) = field.as_str() {
        return Some(hex.trim().to_ascii_lowercase());
    }
    let map = field.as_object()?;
    let target_key = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    map.get(&target_key)
        .or_else(|| map.get(std::env::consts::OS))
        .and_then(Value::as_str)
        .map(|hex| hex.trim().to_ascii_lowercase())
}

fn verify_native_library_sha256(path: &Path, expected_sha256: Option<&str>) -> Result<(), String> {
    let require_hash = std::env::var(REQUIRE_NATIVE_PLUGIN_SHA256_ENV).as_deref() == Ok("1");
    let Some(expected) = expected_sha256 else {
        if require_hash {
            return Err(format!(
                "native plugin {} is missing a manifest sha256 digest",
                path.display()
            ));
        }
        return Ok(());
    };
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "native plugin {} has malformed manifest sha256 digest",
            path.display()
        ));
    }
    let bytes = std::fs::read(path)
        .map_err(|error| format!("read native plugin artifact for sha256 verification: {error}"))?;
    let digest = Sha256::digest(&bytes);
    let actual: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    if actual != expected.to_ascii_lowercase() {
        return Err(format!(
            "native plugin {} sha256 mismatch: expected {}, got {}",
            path.display(),
            expected.to_ascii_lowercase(),
            actual
        ));
    }
    Ok(())
}

fn discover_native_plugin_candidates(
    root: &Path,
    current_exe: Option<&Path>,
) -> Vec<DiscoveredNativeCandidate> {
    let Ok(plugin_directories) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut candidates = plugin_directories
        .flatten()
        .filter_map(|plugin_directory| {
            resolve_native_plugin_candidate(
                &plugin_directory.path(),
                current_exe,
                cfg!(target_os = "ios"),
            )
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| left.library_path.cmp(&right.library_path));
    candidates
}

#[cfg(test)]
fn native_library_paths(root: &Path) -> Vec<PathBuf> {
    discover_native_plugin_candidates(root, None)
        .into_iter()
        .map(|candidate| candidate.library_path)
        .collect()
}

fn resolve_native_plugin_candidate(
    plugin_directory: &Path,
    current_exe: Option<&Path>,
    prefer_ios_framework: bool,
) -> Option<DiscoveredNativeCandidate> {
    let package = std::fs::read(plugin_directory.join("package.json")).ok()?;
    let package: Value = serde_json::from_slice(&package).ok()?;
    let plugin_manifest = package.get("rimecut-plugin");
    let manifest_id = plugin_manifest
        .and_then(|manifest| manifest.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let provides_codec = plugin_manifest
        .and_then(|manifest| manifest.get("provides"))
        .and_then(Value::as_array)
        .is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry.get("capability").and_then(Value::as_str) == Some("runtime.media.codec/v1")
            })
        });
    let native_section = package.get("rimecut-native")?;
    let declared_plugin_id = native_section
        .get("pluginId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let artifact = native_section
        .get("artifact")?
        .as_str()
        .map(expand_native_artifact)?;
    if artifact.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return None;
    }
    let expected_sha256 = extract_manifest_sha256(native_section);
    if prefer_ios_framework {
        if let Some(executable) = current_exe {
            if let Some(framework_binary) =
                resolve_ios_embedded_framework_binary(executable, &artifact)
            {
                let resolved_root = plugin_directory
                    .canonicalize()
                    .ok()
                    .map(|canonical| PathBuf::from(plain_display_path(&canonical)))
                    .unwrap_or_else(|| plugin_directory.to_path_buf());
                return Some(DiscoveredNativeCandidate {
                    library_path: framework_binary,
                    manifest_id,
                    declared_plugin_id,
                    provides_codec,
                    expected_sha256,
                    plugin_root: Some(resolved_root),
                });
            }
        }
    }
    let canonical_dir = plugin_directory.canonicalize().ok()?;
    let raw_path = plugin_directory.join(artifact);
    let canonical_path = raw_path.canonicalize().ok()?;
    if !canonical_path.starts_with(&canonical_dir)
        || !canonical_path.is_file()
        || !is_native_library(&canonical_path)
    {
        return None;
    }
    Some(DiscoveredNativeCandidate {
        library_path: PathBuf::from(plain_display_path(&canonical_path)),
        manifest_id,
        declared_plugin_id,
        provides_codec,
        expected_sha256,
        plugin_root: Some(PathBuf::from(plain_display_path(&canonical_dir))),
    })
}

/// On signed iOS device/App Store bundles, `dlopen` is permitted on embedded
/// signed `.framework` binaries under `<App>.app/Frameworks/<Name>.framework/<Name>`,
/// whereas loose `.dylib` files in bundle resource directories are rejected by
/// the iOS sandbox. Check `<exe_dir>/Frameworks/<stem>.framework/<stem>` first.
fn resolve_ios_embedded_framework_binary(executable: &Path, artifact: &Path) -> Option<PathBuf> {
    let exe_dir = executable.parent()?;
    let frameworks_dir = exe_dir.join("Frameworks");
    let canonical_frameworks = frameworks_dir.canonicalize().ok()?;
    let raw_stem = artifact.file_stem()?.to_str()?;
    if raw_stem.is_empty()
        || raw_stem.contains(['/', '\\', '.'])
        || raw_stem.contains(char::is_control)
    {
        return None;
    }
    let stripped = raw_stem.strip_prefix("lib").filter(|s| !s.is_empty());
    for candidate_name in stripped.into_iter().chain(std::iter::once(raw_stem)) {
        let binary = frameworks_dir
            .join(format!("{candidate_name}.framework"))
            .join(candidate_name);
        if let Ok(canonical_binary) = binary.canonicalize() {
            if canonical_binary.starts_with(&canonical_frameworks) && canonical_binary.is_file() {
                return Some(PathBuf::from(plain_display_path(&canonical_binary)));
            }
        }
    }
    None
}

#[cfg(any(target_os = "android", test))]
fn mark_staged_library_readonly(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o444))
            .map_err(|error| format!("mark staged library read-only {}: {error}", path.display()))
    }
    #[cfg(not(unix))]
    {
        let mut permissions = std::fs::metadata(path)
            .map_err(|error| format!("stat staged library {}: {error}", path.display()))?
            .permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(path, permissions)
            .map_err(|error| format!("mark staged library read-only {}: {error}", path.display()))
    }
}

#[cfg(any(target_os = "android", test))]
fn remove_possibly_readonly_file(path: &Path) {
    if let Ok(metadata) = std::fs::metadata(path) {
        let mut permissions = metadata.permissions();
        if permissions.readonly() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
            }
            #[cfg(not(unix))]
            {
                permissions.set_readonly(false);
                let _ = std::fs::set_permissions(path, permissions);
            }
        }
    }
    let _ = std::fs::remove_file(path);
}

#[cfg(target_os = "android")]
fn prepare_android_native_library(app: &AppHandle, source: &Path) -> Result<PathBuf, String> {
    use std::fs::OpenOptions;
    use std::io::Write;

    let bytes = std::fs::read(source)
        .map_err(|error| format!("read Android native plugin artifact: {error}"))?;
    if bytes.len() < 4 || &bytes[..4] != b"\x7fELF" {
        return Err("Android native plugin artifact is not an ELF shared library".into());
    }
    let digest = Sha256::digest(&bytes);
    let digest_hex = format!("{digest:x}");
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("resolve Android native plugin cache: {error}"))?;
    std::fs::create_dir_all(&cache)
        .map_err(|error| format!("create Android native plugin cache: {error}"))?;
    let destination = cache.join(format!("native-codec-{digest_hex}.so"));
    if let Ok(existing) = std::fs::read(&destination) {
        if Sha256::digest(&existing).as_slice() == digest.as_slice() {
            mark_staged_library_readonly(&destination)?;
            return Ok(destination);
        }
        remove_possibly_readonly_file(&destination);
    }
    let temporary = cache.join(format!(
        ".native-codec-{digest_hex}-{}.tmp",
        std::process::id()
    ));
    remove_possibly_readonly_file(&temporary);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("create Android native plugin staging file: {error}"))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("sync Android native plugin staging file: {error}"))?;
    drop(file);
    // Android 14+ (targetSdk >= 34) enforces W^X read-only permissions on
    // dynamically loaded code files inside app-writable directories.
    mark_staged_library_readonly(&temporary)?;
    std::fs::rename(&temporary, &destination)
        .map_err(|error| format!("publish Android native plugin artifact: {error}"))?;
    Ok(destination)
}
#[cfg(target_os = "android")]
fn preload_android_runtime_libraries(
    app: AppHandle,
    plugin_root: &Path,
    _plugin_id: Option<&str>,
) -> Result<Vec<Library>, String> {
    use std::os::unix::ffi::OsStrExt;

    let package: Value = serde_json::from_slice(
        &std::fs::read(plugin_root.join("package.json"))
            .map_err(|error| format!("read Android plugin package manifest: {error}"))?,
    )
    .map_err(|error| format!("parse Android plugin package manifest: {error}"))?;
    let Some(definition) = package
        .get("rimecut-native")
        .and_then(|value| value.get("androidLiteRtV2"))
    else {
        return Ok(Vec::new());
    };
    let expected_abi = if cfg!(target_arch = "x86_64") {
        "x86_64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64-v8a"
    } else {
        return Err("Android tracking LiteRT supports only aarch64 or x86_64".to_owned());
    };
    let contract = definition
        .get("targets")
        .and_then(Value::as_object)
        .map(|targets| {
            targets
                .get(expected_abi)
                .or_else(|| {
                    (expected_abi == "arm64-v8a")
                        .then(|| targets.get("arm64"))
                        .flatten()
                })
                .ok_or_else(|| {
                    format!("Android tracking LiteRT contract has no target for {expected_abi}")
                })
        })
        .transpose()?
        .unwrap_or(definition);
    if contract.get("abi").and_then(Value::as_str) != Some(expected_abi) {
        return Err(format!(
            "Android tracking LiteRT contract ABI does not match {expected_abi}"
        ));
    }
    let libraries = contract
        .get("runtimeLibraries")
        .and_then(Value::as_array)
        .ok_or_else(|| "Android tracking LiteRT runtimeLibraries contract is missing".to_owned())?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("resolve Android LiteRT runtime cache: {error}"))?
        .join("rimecut-litert-runtime");
    std::fs::create_dir_all(&cache)
        .map_err(|error| format!("create Android LiteRT runtime cache: {error}"))?;
    let mut loaded = Vec::with_capacity(libraries.len());
    for (index, declaration) in libraries.iter().enumerate() {
        let destination = declaration
            .get("destination")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Android runtimeLibraries[{index}] destination is missing"))?;
        let relative = Path::new(destination);
        if destination.is_empty()
            || relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(format!(
                "Android runtimeLibraries[{index}] destination is unsafe"
            ));
        }
        let source = plugin_root.join(relative);
        let bytes = std::fs::read(&source).map_err(|error| {
            format!(
                "read staged Android LiteRT runtime {}: {error}",
                source.display()
            )
        })?;
        let expected_bytes = declaration
            .get("bytes")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("Android runtimeLibraries[{index}] bytes is missing"))?;
        if bytes.len() as u64 != expected_bytes {
            return Err(format!(
                "Android LiteRT runtime {} has {} bytes, expected {}",
                source.display(),
                bytes.len(),
                expected_bytes
            ));
        }
        let expected_sha = declaration
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Android runtimeLibraries[{index}] sha256 is missing"))?;
        let actual_sha = format!("{:x}", Sha256::digest(&bytes));
        if actual_sha != expected_sha {
            return Err(format!(
                "Android LiteRT runtime {} has digest {}, expected {}",
                source.display(),
                actual_sha,
                expected_sha
            ));
        }
        let filename = source
            .file_name()
            .filter(|name| !name.as_bytes().is_empty())
            .ok_or_else(|| format!("Android runtimeLibraries[{index}] filename is missing"))?;
        let destination = cache.join(format!("{}-{}", actual_sha, filename.to_string_lossy()));
        let needs_stage = match std::fs::read(&destination) {
            Ok(existing) if format!("{:x}", Sha256::digest(&existing)) == actual_sha => false,
            Ok(_) => {
                remove_possibly_readonly_file(&destination);
                true
            }
            Err(_) => true,
        };
        if needs_stage {
            let temporary = cache.join(format!(
                ".{}-{}-{}.tmp",
                actual_sha,
                filename.to_string_lossy(),
                std::process::id()
            ));
            remove_possibly_readonly_file(&temporary);
            std::fs::write(&temporary, &bytes).map_err(|error| {
                format!(
                    "stage Android LiteRT runtime {}: {error}",
                    destination.display()
                )
            })?;
            mark_staged_library_readonly(&temporary)?;
            std::fs::rename(&temporary, &destination).map_err(|error| {
                format!(
                    "publish Android LiteRT runtime {}: {error}",
                    destination.display()
                )
            })?;
        } else {
            mark_staged_library_readonly(&destination)?;
        }
        // SAFETY: the staged runtime was digest-verified and is loaded with
        // global visibility so the tracking plugin's LiteRT symbols resolve.
        let runtime = unsafe {
            libloading::os::unix::Library::open(
                Some(&destination),
                libc::RTLD_NOW | libc::RTLD_GLOBAL,
            )
        }
        .map_err(|error| format!("load Android LiteRT runtime: {error}"))?;
        println!(
            "[native-plugins] loaded Android LiteRT runtime abi={expected_abi} sha256={actual_sha} from {}",
            destination.display()
        );
        loaded.push(runtime.into());
    }
    Ok(loaded)
}
#[cfg(target_os = "android")]
fn native_plugin_root(library_path: &Path) -> Option<PathBuf> {
    library_path
        .parent()?
        .ancestors()
        .find(|directory| directory.join("package.json").is_file())
        .map(Path::to_path_buf)
}

#[cfg(target_os = "android")]
fn native_plugin_id_from_root(plugin_root: &Path) -> Option<String> {
    let package: Value =
        serde_json::from_slice(&std::fs::read(plugin_root.join("package.json")).ok()?).ok()?;
    package
        .get("rimecut-plugin")?
        .get("id")?
        .as_str()
        .map(str::to_owned)
}
fn native_plugin_manifest_id(library_path: &Path) -> Option<String> {
    let package_path = library_path
        .parent()?
        .ancestors()
        .find(|directory| directory.join("package.json").is_file())?
        .join("package.json");
    let package: Value = serde_json::from_slice(&std::fs::read(package_path).ok()?).ok()?;
    package
        .get("rimecut-plugin")?
        .get("id")?
        .as_str()
        .map(str::to_owned)
}

fn expand_native_artifact(artifact: &str) -> PathBuf {
    let prefix = if cfg!(target_os = "windows") {
        ""
    } else {
        "lib"
    };
    let extension = if cfg!(target_os = "windows") {
        "dll"
    } else if cfg!(target_os = "macos") || cfg!(target_os = "ios") {
        "dylib"
    } else {
        "so"
    };
    PathBuf::from(
        artifact
            .replace("{prefix}", prefix)
            .replace("{ext}", extension),
    )
}

fn is_native_library(path: &Path) -> bool {
    let extension = path.extension().and_then(|value| value.to_str());
    if cfg!(target_os = "windows") {
        extension == Some("dll")
    } else if cfg!(target_os = "macos") || cfg!(target_os = "ios") {
        extension == Some("dylib")
    } else {
        extension == Some("so")
    }
}

unsafe extern "C" fn host_gpu_device(context: *mut c_void) -> GpuResourceHandle {
    catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: context is created from a live HostContext in discover().
        let context = unsafe { &*(context.cast::<HostContext>()) };
        let state = context.handle.state::<RenderState>();
        let guard = state.gpu.lock();
        #[cfg(target_vendor = "apple")]
        {
            guard
                .as_ref()
                .map(|runtime| {
                    GpuResourceHandle::from_ptr(
                        GPU_RESOURCE_METAL_DEVICE,
                        runtime.context.metal_device_ptr(),
                        0,
                    )
                })
                .unwrap_or_else(GpuResourceHandle::none)
        }
        #[cfg(target_os = "windows")]
        {
            use windows::core::Interface;
            return guard
                .as_ref()
                .and_then(|runtime| runtime.video_device.as_ref())
                .map(|device| GpuResourceHandle {
                    kind: GPU_RESOURCE_D3D11_ON12_DEVICE,
                    reserved: 0,
                    generation: state.runtime_epoch_unchecked(),
                    primary: device.device().as_raw() as usize as u64,
                    secondary: device.queue().as_raw() as usize as u64,
                })
                .unwrap_or_else(GpuResourceHandle::none);
        }
        #[cfg(target_os = "android")]
        {
            let _ = guard;
            GpuResourceHandle::none()
        }
        #[cfg(not(any(target_vendor = "apple", target_os = "windows", target_os = "android")))]
        {
            let _ = guard;
            GpuResourceHandle::none()
        }
    }))
    .unwrap_or_else(|_| GpuResourceHandle::none())
}

#[cfg(target_os = "android")]
unsafe extern "C" fn host_android_context(_context: *mut c_void) -> AndroidContext {
    std::panic::catch_unwind(|| {
        let context = ndk_context::android_context();
        AndroidContext {
            vm: context.vm(),
            context: context.context(),
        }
    })
    .unwrap_or(AndroidContext {
        vm: std::ptr::null_mut(),
        context: std::ptr::null_mut(),
    })
}

unsafe extern "C" fn host_upsert_rgba_texture(
    context: *mut c_void,
    texture_id: ByteSlice,
    rgba: ByteSlice,
    width: u32,
    height: u32,
) -> u32 {
    host_call(|| {
        // SAFETY: context and byte slices are valid for this callback invocation.
        let context = unsafe { &*(context.cast::<HostContext>()) };
        let texture_id = std::str::from_utf8(unsafe { texture_id.as_slice() })
            .map_err(|error| error.to_string())?;
        let rgba = unsafe { rgba.as_slice() };
        let state = context.handle.state::<RenderState>();
        let mut guard = state.gpu.lock();
        let runtime = guard
            .as_mut()
            .ok_or_else(|| state.missing_runtime("host_upsert_rgba_texture"))?;
        #[cfg(target_os = "android")]
        if let Some(mut old) = context.android_textures.lock().remove(texture_id) {
            drop(old.texture);
            let _ = old.image.release_to_foreign(&runtime.context);
        }
        let texture = texture_bridge::upload_rgba(&runtime.context, rgba, width, height);
        runtime
            .compositor
            .upsert_texture(texture_id.to_owned(), texture, width, height);
        Ok(())
    })
}

unsafe extern "C" fn host_upsert_gpu_texture(
    context: *mut c_void,
    texture_id: ByteSlice,
    resource: GpuResourceHandle,
    width: u32,
    height: u32,
) -> u32 {
    host_call(|| match resource.kind {
        GPU_RESOURCE_METAL_TEXTURE => {
            #[cfg(target_vendor = "apple")]
            {
                // SAFETY: context, ID, and resource are valid for this callback.
                let context = unsafe { &*(context.cast::<HostContext>()) };
                let texture_id = std::str::from_utf8(unsafe { texture_id.as_slice() })
                    .map_err(|error| error.to_string())?;
                let state = context.handle.state::<RenderState>();
                let mut guard = state.gpu.lock();
                let runtime = guard
                    .as_mut()
                    .ok_or_else(|| "GPU not initialized".to_owned())?;
                // SAFETY: the plugin created this texture on host_gpu_device
                // and retains it for the imported texture lifetime.
                let texture = unsafe {
                    runtime
                        .context
                        .import_metal_texture(resource.as_ptr(), width, height)
                };
                runtime
                    .compositor
                    .upsert_texture(texture_id.to_owned(), texture, width, height);
                Ok(())
            }
            #[cfg(not(target_vendor = "apple"))]
            {
                Err("Metal texture import is unavailable".to_owned())
            }
        }
        GPU_RESOURCE_EXTERNAL_TEXTURE_IMPORT_V1 => {
            if resource.primary == 0 {
                return Err("external texture import descriptor is missing".into());
            }
            // SAFETY: plugin borrows its repr(C) `ExternalTextureImportV1` for the duration
            // of this synchronous callback. Ownership of `release_ctx` transfers only on `Ok(())`.
            let desc = unsafe { *(resource.primary as usize as *const ExternalTextureImportV1) };
            if !supports_external_texture_import_abi(desc.abi_version) {
                return Err(format!(
                    "unsupported external texture import ABI {}",
                    desc.abi_version
                ));
            }
            match desc.handle_kind {
                EXTERNAL_TEXTURE_HANDLE_METAL_TEXTURE => {
                    #[cfg(target_vendor = "apple")]
                    {
                        if desc.primary_handle == 0 {
                            return Err(
                                "Metal external texture import is missing texture pointer".into()
                            );
                        }
                        let context = unsafe { &*(context.cast::<HostContext>()) };
                        let texture_id = std::str::from_utf8(unsafe { texture_id.as_slice() })
                            .map_err(|error| error.to_string())?;
                        let state = context.handle.state::<RenderState>();
                        let mut guard = state.gpu.lock();
                        let runtime = guard
                            .as_mut()
                            .ok_or_else(|| "GPU not initialized".to_owned())?;
                        // SAFETY: plugin created this MTLTexture on `host_gpu_device`; `import_metal_texture` retains it.
                        let texture = unsafe {
                            runtime.context.import_metal_texture(
                                desc.primary_handle as usize as *mut c_void,
                                width,
                                height,
                            )
                        };
                        runtime.compositor.upsert_texture(
                            texture_id.to_owned(),
                            texture,
                            width,
                            height,
                        );
                        if let Some(release) = desc.release_fn {
                            // SAFETY: Metal texture retention is complete; notify plugin callback once.
                            unsafe {
                                release(
                                    desc.release_ctx,
                                    std::ptr::null_mut(),
                                    EXTERNAL_IMPORT_RETIRED_SUBMITTED,
                                );
                            }
                        }
                        Ok(())
                    }
                    #[cfg(not(target_vendor = "apple"))]
                    {
                        Err("Metal external texture import is unavailable on this platform".into())
                    }
                }
                EXTERNAL_TEXTURE_HANDLE_AHARDWARE_BUFFER => {
                    #[cfg(target_os = "android")]
                    {
                        let ahb_handle = GpuResourceHandle {
                            kind: GPU_RESOURCE_AHARDWARE_BUFFER,
                            reserved: 0,
                            generation: desc.generation,
                            primary: desc.primary_handle,
                            secondary: desc.secondary_handle,
                        };
                        upsert_android_ahardware_buffer_texture(
                            context, texture_id, ahb_handle, width, height,
                        )?;
                        if let Some(release) = desc.release_fn {
                            // SAFETY: host acquired its own AHardwareBuffer reference above.
                            unsafe {
                                release(
                                    desc.release_ctx,
                                    std::ptr::null_mut(),
                                    EXTERNAL_IMPORT_RETIRED_COMPLETED,
                                );
                            }
                        }
                        Ok(())
                    }
                    #[cfg(not(target_os = "android"))]
                    {
                        let _ = EXTERNAL_IMPORT_RETIRED_COMPLETED;
                        let _ = EXTERNAL_IMPORT_RETIRED_SUBMITTED;
                        Err("Android AHardwareBuffer external import is unavailable on this platform".into())
                    }
                }
                _ => {
                    #[cfg(target_os = "windows")]
                    {
                        let _ = EXTERNAL_IMPORT_RETIRED_COMPLETED;
                        let _ = EXTERNAL_IMPORT_RETIRED_SUBMITTED;
                        // SAFETY: callback borrows live `HostContext` and `texture_id` slice.
                        let context = unsafe { &*(context.cast::<HostContext>()) };
                        let texture_id = std::str::from_utf8(unsafe { texture_id.as_slice() })
                            .map_err(|e| e.to_string())?;
                        context
                            .handle
                            .state::<RenderState>()
                            .windows_publications
                            .enqueue_external(texture_id.to_owned(), desc, width, height)
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = EXTERNAL_IMPORT_RETIRED_COMPLETED;
                        let _ = EXTERNAL_IMPORT_RETIRED_SUBMITTED;
                        Err("D3D12 external texture import is unavailable on this platform".into())
                    }
                }
            }
        }
        GPU_RESOURCE_D3D12_TEXTURE => {
            #[cfg(target_os = "windows")]
            {
                // The DXVA D3D11 producer publishes two NT handles that the
                // D3D12 host opens as Y/UV textures. reserved bit 0 is P010.
                if resource.primary == 0 || resource.secondary == 0 {
                    return Err("D3D12 texture resource is missing a shared plane handle".into());
                }
                if resource.generation == 0 {
                    return Err("D3D12 texture resource is missing its ABI generation".into());
                }

                let context = unsafe { &*(context.cast::<HostContext>()) };
                let texture_id = std::str::from_utf8(unsafe { texture_id.as_slice() })
                    .map_err(|error| error.to_string())?;
                let mut generations = context.gpu_generations.lock();
                if generations
                    .get(texture_id)
                    .is_some_and(|current| resource.generation <= *current)
                {
                    return Err(format!(
                        "stale D3D12 texture generation {}",
                        resource.generation
                    ));
                }
                let state = context.handle.state::<RenderState>();
                let mut guard = state.gpu.lock();
                let runtime = guard
                    .as_mut()
                    .ok_or_else(|| "GPU not initialized".to_owned())?;
                if runtime.context.backend() != gpu::wgpu::Backend::Dx12 {
                    return Err("D3D12 shared textures require the D3D12 renderer".into());
                }
                let (y_format, uv_format) = if resource.reserved & 1 != 0 {
                    (
                        gpu::wgpu::TextureFormat::R16Unorm,
                        gpu::wgpu::TextureFormat::Rg16Unorm,
                    )
                } else {
                    (
                        gpu::wgpu::TextureFormat::R8Unorm,
                        gpu::wgpu::TextureFormat::Rg8Unorm,
                    )
                };
                let y_texture = unsafe {
                    runtime.context.import_d3d12_shared_texture_with_format(
                        resource.primary as usize as *mut c_void,
                        width,
                        height,
                        y_format,
                    )
                }?;
                let uv_texture = unsafe {
                    runtime.context.import_d3d12_shared_texture_with_format(
                        resource.secondary as usize as *mut c_void,
                        width / 2,
                        height / 2,
                        uv_format,
                    )
                }?;
                if let Some(output) = runtime
                    .compositor
                    .reusable_texture(texture_id, width, height)
                {
                    runtime.yuv_converter.convert_into(
                        &runtime.context,
                        &y_texture,
                        &uv_texture,
                        &output,
                    );
                } else {
                    let output = runtime.yuv_converter.convert(
                        &runtime.context,
                        &y_texture,
                        &uv_texture,
                        width,
                        height,
                    );
                    runtime
                        .compositor
                        .upsert_texture(texture_id.to_owned(), output, width, height);
                }
                generations.insert(texture_id.to_owned(), resource.generation);
                Ok(())
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("D3D12 texture import is unavailable".to_owned())
            }
        }
        GPU_RESOURCE_AHARDWARE_BUFFER => {
            #[cfg(target_os = "android")]
            {
                upsert_android_ahardware_buffer_texture(
                    context, texture_id, resource, width, height,
                )
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = validate_android_ahb_import_generation;
                Err("Android AHardwareBuffer import is unavailable".to_owned())
            }
        }
        GPU_RESOURCE_VULKAN_IMAGE | GPU_RESOURCE_GL_TEXTURE => Err(format!(
            "GPU resource kind {} is not supported by this host build",
            resource.kind
        )),
        GPU_RESOURCE_NONE
        | GPU_RESOURCE_METAL_DEVICE
        | GPU_RESOURCE_D3D11_DEVICE
        | GPU_RESOURCE_D3D12_DEVICE
        | GPU_RESOURCE_D3D11_TEXTURE => {
            Err(format!("invalid texture resource kind {}", resource.kind))
        }
        unknown => Err(format!("unknown GPU resource kind {unknown}")),
    })
}

fn validate_android_ahb_import_generation(
    primary: u64,
    generation: u64,
    secondary: u64,
    current: Option<(u64, u64)>,
) -> Result<(), String> {
    if primary == 0 || generation == 0 {
        return Err("Android AHardwareBuffer resource is missing handle generation".into());
    }
    if current.is_some_and(|(cur_gen, cur_ver)| (generation, secondary) <= (cur_gen, cur_ver)) {
        return Err("stale Android AHardwareBuffer generation".into());
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn upsert_android_ahardware_buffer_texture(
    context: *mut c_void,
    texture_id: ByteSlice,
    resource: GpuResourceHandle,
    width: u32,
    height: u32,
) -> Result<(), String> {
    // SAFETY: context and texture_id slice are valid for the duration of this synchronous host callback.
    let context = unsafe { &*(context.cast::<HostContext>()) };
    let texture_id =
        std::str::from_utf8(unsafe { texture_id.as_slice() }).map_err(|error| error.to_string())?;
    let mut generations = context.android_textures.lock();
    validate_android_ahb_import_generation(
        resource.primary,
        resource.generation,
        resource.secondary,
        generations
            .get(texture_id)
            .map(|current| (current.generation, current.version)),
    )?;
    let state = context.handle.state::<RenderState>();
    let mut guard = state.gpu.lock();
    let runtime = guard
        .as_mut()
        .ok_or_else(|| "GPU not initialized".to_owned())?;
    let descriptor = native_gpu::AndroidAhbDescriptor::rgba_sampled_color_output(width, height);
    // SAFETY: plugin owns a valid `AHardwareBuffer*` in `resource.primary` across this callback;
    // `acquire_from_raw` retains the host's own reference before returning.
    let buffer = unsafe {
        native_gpu::AndroidHardwareBuffer::acquire_from_raw(resource.as_ptr(), descriptor)
    }
    .map_err(|error| error.to_string())?;
    let mut image = native_gpu::AndroidImportedImage::import(&runtime.context, buffer)
        .map_err(|error| error.to_string())?;
    image
        .acquire_for_vulkan(&runtime.context)
        .map_err(|error| error.to_string())?;
    let texture = image
        .create_wgpu_texture(&runtime.context)
        .map_err(|error| error.to_string())?;
    runtime
        .compositor
        .upsert_texture(texture_id.to_owned(), texture.clone(), width, height);
    if let Some(mut previous) = generations.insert(
        texture_id.to_owned(),
        AndroidHostTexture {
            generation: resource.generation,
            version: resource.secondary,
            texture,
            image,
        },
    ) {
        drop(previous.texture);
        let _ = previous.image.release_to_foreign(&runtime.context);
    }
    Ok(())
}

fn take_matching_in_flight_frame(
    slot: &parking_lot::Mutex<Option<(Vec<u8>, compositor::FrameDescriptor)>>,
    raw_frame_json: &[u8],
) -> Result<compositor::FrameDescriptor, String> {
    {
        let mut guard = slot.lock();
        if guard
            .as_ref()
            .is_some_and(|(cached_bytes, _)| cached_bytes.as_slice() == raw_frame_json)
        {
            if let Some((_, cached_frame)) = guard.take() {
                return Ok(cached_frame);
            }
        }
    }
    serde_json::from_slice(raw_frame_json).map_err(|error| error.to_string())
}

fn decode_host_frame(
    context: &HostContext,
    raw_frame_json: &[u8],
) -> Result<compositor::FrameDescriptor, String> {
    take_matching_in_flight_frame(&context.in_flight_export_frame, raw_frame_json)
}

unsafe extern "C" fn host_render_frame_to_gpu(
    _context: *mut c_void,
    _frame_json: ByteSlice,
    target_resource: GpuResourceHandle,
    _width: u32,
    _height: u32,
) -> u32 {
    host_call(|| {
        if target_resource.reserved & rimecut_plugin_api::EXPORT_RENDER_FLAG_WAIT_PENDING != 0 {
            // SAFETY: `_context` borrows a live `HostContext` for this callback.
            let context = unsafe { &*(_context.cast::<HostContext>()) };
            let state = context.handle.state::<RenderState>();
            let mut guard = state.gpu.lock();
            if let Some(runtime) = guard.as_mut() {
                runtime.wait_export_completion()?;
            }
            return Ok(());
        }
        match target_resource.kind {
            GPU_RESOURCE_METAL_TEXTURE => {
                #[cfg(target_vendor = "apple")]
                {
                    // SAFETY: context, JSON bytes, and target are valid for this call.
                    let context = unsafe { &*(_context.cast::<HostContext>()) };
                    let frame = decode_host_frame(context, unsafe { _frame_json.as_slice() })?;
                    let state = context.handle.state::<RenderState>();
                    let mut guard = state.gpu.lock();
                    let runtime = guard
                        .as_mut()
                        .ok_or_else(|| "GPU not initialized".to_owned())?;
                    runtime.wait_export_completion()?;
                    let _ = runtime.context.device().poll(gpu::wgpu::PollType::Poll);
                    // SAFETY: target belongs to the shared Metal device and is
                    // retained by the encoder session until GPU work completes.
                    let target = unsafe {
                        runtime.context.import_metal_texture(
                            target_resource.as_ptr(),
                            _width,
                            _height,
                        )
                    };
                    let submission = if target.format() == runtime.context.texture_format() {
                        let commands = runtime
                            .compositor
                            .encode_frame_into_texture(&runtime.context, &frame, &target)
                            .map_err(|error| error.to_string())?;
                        runtime.context.queue().submit([commands])
                    } else {
                        let source = runtime
                            .compositor
                            .render_frame_to_texture(&runtime.context, &frame)
                            .map_err(|error| error.to_string())?;
                        texture_bridge::blit_to_texture_submit(
                            &runtime.context,
                            &source,
                            &target,
                            _width,
                            _height,
                        )?
                    };
                    let async_export = (target_resource.reserved
                        & rimecut_plugin_api::EXPORT_RENDER_FLAG_ASYNC)
                        != 0
                        && !native_sync_export_enabled();
                    if async_export {
                        runtime.pending_export_submission = Some(submission);
                    } else {
                        runtime
                            .context
                            .device()
                            .poll(gpu::wgpu::PollType::Wait {
                                submission_index: Some(submission),
                                timeout: Some(std::time::Duration::from_secs(5)),
                            })
                            .map_err(|error| {
                                format!("wait for Metal export render completion: {error:?}")
                            })?;
                    }
                    Ok(())
                }
                #[cfg(not(target_vendor = "apple"))]
                {
                    Err("Metal render target is unavailable".to_owned())
                }
            }
            GPU_RESOURCE_AHARDWARE_BUFFER => {
                #[cfg(target_os = "android")]
                {
                    if target_resource.primary == 0 || target_resource.generation == 0 {
                        return Err("Android render target is missing its handle generation".into());
                    }
                    let context = unsafe { &*(_context.cast::<HostContext>()) };
                    let frame = decode_host_frame(context, unsafe { _frame_json.as_slice() })?;
                    let state = context.handle.state::<RenderState>();
                    let mut guard = state.gpu.lock();
                    let runtime = guard
                        .as_mut()
                        .ok_or_else(|| "GPU not initialized".to_owned())?;
                    runtime.wait_export_completion()?;
                    let _ = runtime.context.device().poll(gpu::wgpu::PollType::Poll);
                    let handle = target_resource.primary;
                    let cached_index = runtime.android_export_targets.iter().position(
                        |(cached_handle, dims, _)| {
                            *cached_handle == handle && *dims == (_width, _height)
                        },
                    );
                    let slot_index = match cached_index {
                        Some(index) => index,
                        None => {
                            runtime
                                .android_export_targets
                                .retain(|(cached_handle, _, _)| *cached_handle != handle);
                            if runtime.android_export_targets.len() >= 3 {
                                runtime.android_export_targets.clear();
                            }
                            let descriptor =
                                native_gpu::AndroidAhbDescriptor::rgba_sampled_color_output(
                                    _width, _height,
                                );
                            let buffer = unsafe {
                                native_gpu::AndroidHardwareBuffer::acquire_from_raw(
                                    target_resource.as_ptr(),
                                    descriptor,
                                )
                            }
                            .map_err(|error| error.to_string())?;
                            let image = native_gpu::AndroidImportedImage::import_render_target(
                                &runtime.context,
                                buffer,
                            )
                            .map_err(|error| error.to_string())?;
                            runtime
                                .android_export_targets
                                .push((handle, (_width, _height), image));
                            runtime.android_export_targets.len() - 1
                        }
                    };
                    runtime.android_export_targets[slot_index]
                        .2
                        .acquire_for_vulkan_async(&runtime.context)
                        .map_err(|error| error.to_string())?;
                    let render_and_blit = (|| -> Result<(), String> {
                        let target = runtime.android_export_targets[slot_index]
                            .2
                            .create_wgpu_render_target(&runtime.context)
                            .map_err(|error| error.to_string())?;
                        let source = runtime
                            .compositor
                            .render_frame_to_texture(&runtime.context, &frame)
                            .map_err(|error| error.to_string())?;
                        let blit_result = texture_bridge::blit_to_texture_submit(
                            &runtime.context,
                            &source,
                            &target,
                            _width,
                            _height,
                        );
                        drop(target);
                        blit_result.map(|_| ())
                    })();
                    if let Err(error) = render_and_blit {
                        let (_, _, mut evicted) =
                            runtime.android_export_targets.swap_remove(slot_index);
                        let _ = evicted.release_to_foreign(&runtime.context);
                        return Err(error);
                    }
                    let release_submission = match runtime.android_export_targets[slot_index]
                        .2
                        .release_to_foreign_async(&runtime.context)
                    {
                        Ok(submission) => submission,
                        Err(error) => {
                            runtime.android_export_targets.swap_remove(slot_index);
                            return Err(error.to_string());
                        }
                    };
                    let async_export = (target_resource.reserved
                        & rimecut_plugin_api::EXPORT_RENDER_FLAG_ASYNC)
                        != 0
                        && !native_sync_export_enabled();
                    if async_export {
                        runtime.pending_export_submission = Some(release_submission);
                    } else {
                        runtime
                            .context
                            .device()
                            .poll(gpu::wgpu::PollType::Wait {
                                submission_index: Some(release_submission),
                                timeout: Some(std::time::Duration::from_secs(5)),
                            })
                            .map_err(|error| {
                                format!("wait for Android export render completion: {error:?}")
                            })?;
                    }
                    Ok(())
                }
                #[cfg(not(target_os = "android"))]
                {
                    Err("Android AHardwareBuffer render target is unavailable".to_owned())
                }
            }
            GPU_RESOURCE_D3D11_TEXTURE => {
                #[cfg(target_os = "windows")]
                {
                    if target_resource.primary == 0 {
                        return Err("D3D11 render target is missing its shared handle".into());
                    }
                    // SAFETY: _context is created from a live HostContext in discover().
                    let context = unsafe { &*(_context.cast::<HostContext>()) };
                    let frame = decode_host_frame(context, unsafe { _frame_json.as_slice() })?;
                    let state = context.handle.state::<RenderState>();
                    let mut guard = state.gpu.lock();
                    let runtime = guard
                        .as_mut()
                        .ok_or_else(|| "GPU not initialized".to_owned())?;
                    let timing = native_timing_enabled();
                    let t0 = std::time::Instant::now();
                    crate::rendering::commands::drain_windows_publications(&state, runtime)?;
                    let t_drain = t0.elapsed();
                    // Retain every target in the rotating ring. The cache is cleared
                    // at export boundaries so recycled NT handles cannot alias a
                    // texture imported by an earlier session.
                    let handle = target_resource.primary;
                    let target =
                        match runtime
                            .export_targets
                            .iter()
                            .find(|(cached_handle, texture)| {
                                *cached_handle == handle
                                    && texture.width() == _width
                                    && texture.height() == _height
                            }) {
                            Some((_, texture)) => texture.clone(),
                            None => {
                                // SAFETY: primary is an NT shared handle owned by the
                                // plugin session (`D3D11_BIND_RENDER_TARGET`) and
                                // remains open until export ends.
                                let texture = unsafe {
                                    runtime
                                        .context
                                        .import_d3d12_shared_render_target_with_format(
                                            handle as *mut std::ffi::c_void,
                                            _width,
                                            _height,
                                            gpu::wgpu::TextureFormat::Bgra8Unorm,
                                        )
                                }?;
                                runtime
                                    .export_targets
                                    .retain(|(cached_handle, _)| *cached_handle != handle);
                                // The native export ring has at most three targets; keep
                                // the host cache bounded even for a different caller.
                                if runtime.export_targets.len() == 3 {
                                    runtime.export_targets.clear();
                                }
                                runtime.export_targets.push((handle, texture.clone()));
                                texture
                            }
                        };
                    let t_import = t0.elapsed();
                    // Non-blocking poll recycles completed command allocators from
                    // prior async frames without stalling the CPU.
                    let _ = runtime.context.device().poll(gpu::wgpu::PollType::Poll);
                    // Render directly into the shared D3D11 target and return it to
                    // `COMMON`/`PRESENT` state in the same command encoder before
                    // D3D11 `VideoProcessorBlt` reads it on the sibling queue.
                    let render_commands = runtime
                        .compositor
                        .encode_frame_into_present_texture(&runtime.context, &frame, &target)
                        .map_err(|error| error.to_string())?;
                    let t_encode = t0.elapsed();
                    let submission = runtime.context.queue().submit([render_commands]);
                    let sync_export = native_sync_export_enabled();
                    let signaled_async = if !sync_export && target_resource.secondary != 0 {
                        if let Some(fence) = runtime.export_fence.as_mut() {
                            // SAFETY: `target_resource.secondary` is owned by the
                            // active `WindowsExportSession`, and host boundaries
                            // (`export_cancel`, `export_finish`, failed feeds) plus
                            // session teardown wait on the fence before closing it.
                            unsafe {
                                fence.signal_and_notify(
                                    target_resource.secondary as usize as *mut std::ffi::c_void,
                                )
                            }
                            .map_err(|error| format!("signal async export completion: {error}"))?;
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if !signaled_async {
                        // Fallback synchronous barrier (used when `RIMECUT_NATIVE_SYNC_EXPORT`
                        // is set, when no completion event handle was provided, or
                        // when the D3D12 export fence is unavailable).
                        runtime
                            .context
                            .device()
                            .poll(gpu::wgpu::PollType::Wait {
                                submission_index: Some(submission),
                                timeout: Some(std::time::Duration::from_secs(5)),
                            })
                            .map_err(|error| format!("wait for export render: {error}"))?;
                        if target_resource.secondary != 0 {
                            // SAFETY: synchronous callback borrows the plugin-owned
                            // event until return; successful poll completed the render.
                            let signaled = unsafe {
                                windows_sys::Win32::System::Threading::SetEvent(
                                    target_resource.secondary as usize as *mut std::ffi::c_void,
                                )
                            };
                            if signaled == 0 {
                                return Err(format!(
                                    "signal export completion: {}",
                                    std::io::Error::last_os_error()
                                ));
                            }
                        }
                    }
                    if timing {
                        eprintln!(
                            "[win-timing] drain={:.1}ms import={:.1}ms encode={:.1}ms submit={:.1}ms async={signaled_async}",
                            t_drain.as_secs_f64() * 1000.0,
                            (t_import - t_drain).as_secs_f64() * 1000.0,
                            (t_encode - t_import).as_secs_f64() * 1000.0,
                            (t0.elapsed() - t_encode).as_secs_f64() * 1000.0,
                        );
                    }
                    Ok(())
                }
                #[cfg(not(target_os = "windows"))]
                {
                    Err("D3D11 render target is unavailable".to_owned())
                }
            }
            GPU_RESOURCE_D3D12_TEXTURE | GPU_RESOURCE_VULKAN_IMAGE | GPU_RESOURCE_GL_TEXTURE => {
                Err(format!(
                    "render target kind {} is not supported by this host build",
                    target_resource.kind
                ))
            }
            GPU_RESOURCE_NONE
            | GPU_RESOURCE_METAL_DEVICE
            | GPU_RESOURCE_D3D11_DEVICE
            | GPU_RESOURCE_D3D12_DEVICE => Err(format!(
                "invalid render target kind {}",
                target_resource.kind
            )),
            unknown => Err(format!("unknown GPU resource kind {unknown}")),
        }
    })
}

/// Per-frame timing is opt-in: `RIMECUT_NATIVE_TIMING=1`.
fn native_timing_enabled() -> bool {
    static ENABLED: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| std::env::var_os("RIMECUT_NATIVE_TIMING").is_some());
    *ENABLED
}

fn host_call(operation: impl FnOnce() -> Result<(), String>) -> u32 {
    match catch_unwind(AssertUnwindSafe(operation)) {
        Ok(Ok(())) => HOST_CALL_OK,
        Ok(Err(error)) => {
            eprintln!("[native-plugins] host callback failed: {error}");
            1
        }
        Err(_) => {
            eprintln!("[native-plugins] host callback panicked");
            1
        }
    }
}

#[tauri::command]
pub fn persist_codec_diagnostics(app: AppHandle, mut report: Value) -> Result<String, String> {
    sanitize_diagnostics(&mut report, None);
    let directory = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_secs();
    let path = directory.join(format!("codec-diagnostics-{timestamp}.json"));
    let bytes = serde_json::to_vec_pretty(&report).map_err(|error| error.to_string())?;
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn sanitize_diagnostics(value: &mut Value, key: Option<&str>) {
    match value {
        Value::Object(object) => {
            for (child_key, child) in object {
                sanitize_diagnostics(child, Some(child_key));
            }
        }
        Value::Array(values) => {
            for child in values {
                sanitize_diagnostics(child, key);
            }
        }
        Value::String(text) => {
            let key = key.unwrap_or_default().to_ascii_lowercase();
            let secret_key = key.contains("token")
                || key.contains("secret")
                || key.contains("apikey")
                || key.contains("api_key");
            let path_like = text.starts_with('/')
                || text.starts_with("content://")
                || text.starts_with("file://")
                || text.as_bytes().get(1) == Some(&b':')
                || text.contains("\\Users\\")
                || text.contains("/Users/")
                || text.contains("/home/");
            if secret_key || path_like {
                *text = "[redacted]".to_owned();
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn diagnostics_redact_paths_uris_and_secrets_but_keep_path_labels() {
        let mut report = serde_json::json!({
            "pathLabels": { "decode": ["mediacodec-oes-ahb-gles-vulkan"] },
            "sourcePath": "/Users/example/clip.mp4",
            "contentUri": "content://provider/item",
            "token": "secret-token",
            "codec": "h264"
        });
        sanitize_diagnostics(&mut report, None);
        assert_eq!(
            report["pathLabels"]["decode"][0],
            "mediacodec-oes-ahb-gles-vulkan"
        );
        assert_eq!(report["sourcePath"], "[redacted]");
        assert_eq!(report["contentUri"], "[redacted]");
        assert_eq!(report["token"], "[redacted]");
        assert_eq!(report["codec"], "h264");
    }
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn binary_ipc_rejects_json_and_preserves_opaque_bytes() {
        let bytes = vec![0, 255, 128, 1];
        assert_eq!(
            raw_binary_body(&InvokeBody::Raw(bytes.clone())).unwrap(),
            bytes
        );
        assert_eq!(
            raw_binary_body(&InvokeBody::Json(serde_json::json!({"bytes": [0, 255]}))).unwrap_err(),
            "expected raw binary body"
        );
        assert!(validate_binary_payload_abi(NATIVE_BINARY_PAYLOAD_ABI_VERSION).is_ok());
        assert!(validate_binary_payload_abi(NATIVE_BINARY_PAYLOAD_ABI_VERSION + 1).is_err());
    }

    fn accepted_library_name() -> &'static str {
        if cfg!(target_os = "windows") {
            "plugin.dll"
        } else if cfg!(target_os = "macos") || cfg!(target_os = "ios") {
            "libplugin.dylib"
        } else {
            "libplugin.so"
        }
    }

    fn dependency_library_name() -> &'static str {
        if cfg!(target_os = "windows") {
            "dependency.dll"
        } else if cfg!(target_os = "macos") || cfg!(target_os = "ios") {
            "libdependency.dylib"
        } else {
            "libdependency.so"
        }
    }

    fn test_directory() -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        std::env::temp_dir().join(format!("rimecut-native-layout-{nonce}"))
    }

    #[test]
    fn native_library_filter_matches_current_platform() {
        let accepted = accepted_library_name();
        assert!(is_native_library(Path::new(accepted)));
        assert!(!is_native_library(Path::new("plugin.txt")));
    }

    #[test]
    fn discovers_only_the_manifest_declared_native_library() {
        let root = test_directory();
        let plugin = root.join("example");
        let canonical = plugin.join("dist").join("native");
        let obsolete = plugin.join("native");
        fs::create_dir_all(&canonical).expect("create canonical native directory");
        fs::create_dir_all(&obsolete).expect("create obsolete native directory");
        fs::write(
            plugin.join("package.json"),
            format!(
                r#"{{"rimecut-native":{{"artifact":"./dist/native/{}"}}}}"#,
                accepted_library_name()
            ),
        )
        .expect("write package manifest");
        fs::write(canonical.join(accepted_library_name()), b"canonical")
            .expect("write canonical library");
        fs::write(canonical.join(dependency_library_name()), b"dependency")
            .expect("write dependency library");
        fs::write(obsolete.join(accepted_library_name()), b"duplicate")
            .expect("write duplicate library");

        let discovered = native_library_paths(&root);
        let expected = PathBuf::from(plain_display_path(
            &canonical
                .join(accepted_library_name())
                .canonicalize()
                .expect("canonical expected"),
        ));
        assert_eq!(discovered, vec![expected]);
        fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn expands_platform_placeholders_in_manifest_artifact() {
        let root = test_directory();
        let plugin = root.join("example");
        let native = plugin.join("dist").join("native");
        fs::create_dir_all(&native).expect("create native directory");
        fs::write(
            plugin.join("package.json"),
            r#"{"rimecut-native":{"artifact":"./dist/native/{prefix}plugin.{ext}"}}"#,
        )
        .expect("write package manifest");
        fs::write(native.join(accepted_library_name()), b"plugin").expect("write native library");

        let discovered = native_library_paths(&root);
        let expected = PathBuf::from(plain_display_path(
            &native
                .join(accepted_library_name())
                .canonicalize()
                .expect("canonical expected"),
        ));
        assert_eq!(discovered, vec![expected]);
        fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn rejects_native_artifacts_outside_the_plugin_directory() {
        let root = test_directory();
        let plugin = root.join("example");
        fs::create_dir_all(&plugin).expect("create plugin directory");
        fs::write(
            plugin.join("package.json"),
            format!(
                r#"{{"rimecut-native":{{"artifact":"../{}"}}}}"#,
                accepted_library_name()
            ),
        )
        .expect("write package manifest");
        fs::write(root.join(accepted_library_name()), b"outside").expect("write outside library");

        assert!(native_library_paths(&root).is_empty());
        fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn rejects_symlink_escape_and_sha256_mismatch_before_loading() {
        let root = test_directory();
        let plugin = root.join("example");
        let native = plugin.join("dist").join("native");
        fs::create_dir_all(&native).expect("create native directory");
        let outside = root.join(accepted_library_name());
        fs::write(&outside, b"outside-payload").expect("write outside payload");

        let symlink_path = native.join(accepted_library_name());
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&outside, &symlink_path).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&outside, &symlink_path).is_ok();
        #[cfg(not(any(unix, windows)))]
        let symlink_created = false;

        if symlink_created {
            fs::write(
                plugin.join("package.json"),
                format!(
                    r#"{{"rimecut-native":{{"artifact":"./dist/native/{}"}}}}"#,
                    accepted_library_name()
                ),
            )
            .expect("write package manifest");
            assert!(
                native_library_paths(&root).is_empty(),
                "symlink pointing outside plugin directory must be rejected"
            );
            let _ = fs::remove_file(&symlink_path);
        }

        // Verify manifest SHA-256 enforcement.
        let artifact = native.join(accepted_library_name());
        let payload = b"authentic-native-bytes";
        fs::write(&artifact, payload).expect("write artifact");
        let expected_hash: String = Sha256::digest(payload)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        fs::write(
            plugin.join("package.json"),
            format!(
                r#"{{"rimecut-native":{{"artifact":"./dist/native/{}","sha256":"{}"}}}}"#,
                accepted_library_name(),
                expected_hash
            ),
        )
        .expect("write manifest with sha256");

        let candidate =
            resolve_native_plugin_candidate(&plugin, None, false).expect("resolve with hash");
        assert_eq!(
            candidate.expected_sha256.as_deref(),
            Some(expected_hash.as_str())
        );
        assert!(verify_native_library_sha256(
            &candidate.library_path,
            candidate.expected_sha256.as_deref()
        )
        .is_ok());
        assert!(
            verify_native_library_sha256(&candidate.library_path, Some(&"0".repeat(64))).is_err()
        );
        assert!(verify_native_library_sha256(&candidate.library_path, Some("not-hex")).is_err());

        fs::remove_dir_all(root).expect("remove test directory");
    }

    use std::sync::mpsc;
    use std::sync::Mutex;
    use std::time::Duration;

    /// Deterministic two-phase handshake with a deliberately blocking native
    /// entry.
    ///
    /// The entry records its calling thread and inputs, reports that it has
    /// entered, then waits for the release message. The async task first waits
    /// for the entry report and only then releases it. A stalled runtime cannot
    /// run that task, so the entry times out with an explicit failure instead
    /// of a timing-based assertion.
    struct EntryProbe {
        entered: Option<tokio::sync::oneshot::Sender<()>>,
        release: Mutex<Option<mpsc::Receiver<()>>>,
        recorded: Option<RecordedEntry>,
    }

    struct RecordedEntry {
        thread: std::thread::ThreadId,
        command: Vec<u8>,
        payload: Vec<u8>,
    }

    static SYNC_ENTRY_PROBE: Mutex<Option<EntryProbe>> = Mutex::new(None);
    static ASYNC_ENTRY_PROBE: Mutex<Option<EntryProbe>> = Mutex::new(None);
    static CANCEL_ENTRY_PROBE: Mutex<Option<EntryProbe>> = Mutex::new(None);
    static PENDING_COMPLETION: Mutex<
        Option<(usize, rimecut_plugin_api::NativePluginCompletionFn)>,
    > = Mutex::new(None);

    /// Keepalive that reports when the blocking side releases it.
    struct DropProbe {
        dropped: mpsc::Sender<()>,
    }

    impl Drop for DropProbe {
        fn drop(&mut self) {
            let _ = self.dropped.send(());
        }
    }

    fn install_entry_probe(
        slot: &'static Mutex<Option<EntryProbe>>,
    ) -> (tokio::sync::oneshot::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *slot.lock().expect("probe slot") = Some(EntryProbe {
            entered: Some(entered_tx),
            release: Mutex::new(Some(release_rx)),
            recorded: None,
        });
        (entered_rx, release_tx)
    }

    fn take_entry_probe(slot: &'static Mutex<Option<EntryProbe>>) -> EntryProbe {
        slot.lock()
            .expect("probe slot")
            .take()
            .expect("probe installed")
    }

    fn copy_slice(slice: ByteSlice) -> Vec<u8> {
        if slice.len == 0 {
            return Vec::new();
        }
        // SAFETY: the entry receives live host-owned input buffers.
        unsafe { std::slice::from_raw_parts(slice.ptr, slice.len) }.to_vec()
    }

    fn record_entry(
        slot: &'static Mutex<Option<EntryProbe>>,
        command: ByteSlice,
        payload: ByteSlice,
    ) {
        let mut guard = slot.lock().expect("probe slot");
        let probe = guard.as_mut().expect("probe installed");
        let entered = probe.entered.take().expect("entered sender installed");
        let release = probe
            .release
            .lock()
            .expect("release slot")
            .take()
            .expect("release receiver installed");
        probe.recorded = Some(RecordedEntry {
            thread: std::thread::current().id(),
            command: copy_slice(command),
            payload: copy_slice(payload),
        });
        drop(guard);
        entered.send(()).expect("test observes entry start");
        release
            .recv_timeout(Duration::from_secs(10))
            .expect("async runtime thread stayed responsive while the native entry blocked");
    }

    fn test_host() -> NativeHostV2 {
        NativeHostV2 {
            abi_version: NATIVE_PLUGIN_ABI_VERSION,
            context: std::ptr::null_mut(),
            gpu_device: None,
            upsert_rgba_texture: None,
            upsert_gpu_texture: None,
            render_frame_to_gpu: None,
            android_context: None,
        }
    }

    unsafe extern "C" fn sync_test_entry(
        host: *const NativeHostV2,
        command: ByteSlice,
        payload: ByteSlice,
    ) -> NativeCallResult {
        assert!(!host.is_null(), "host descriptor must stay live");
        record_entry(&SYNC_ENTRY_PROBE, command, payload);
        NativeCallResult::ok(b"sync-ok".to_vec())
    }

    unsafe extern "C" fn unexpected_sync_entry(
        _host: *const NativeHostV2,
        _command: ByteSlice,
        _payload: ByteSlice,
    ) -> NativeCallResult {
        panic!("synchronous entry used although invoke_async is provided");
    }

    unsafe extern "C" fn async_test_entry(
        host: *const NativeHostV2,
        command: ByteSlice,
        payload: ByteSlice,
        completion_context: *mut c_void,
        completion: rimecut_plugin_api::NativePluginCompletionFn,
    ) -> u32 {
        assert!(!host.is_null(), "host descriptor must stay live");
        record_entry(&ASYNC_ENTRY_PROBE, command, payload);
        // Providers may solve synchronously inside the entry and complete
        // before returning pending; that completion must be accepted from the
        // entry thread.
        // SAFETY: the host passes the completion callback and its context for
        // exactly one completion.
        unsafe {
            completion(
                completion_context,
                NativeCallResult::ok(b"async-ok".to_vec()),
            )
        };
        NATIVE_CALL_PENDING
    }

    unsafe extern "C" fn test_free_buffer(buffer: rimecut_plugin_api::OwnedBytes) {
        // SAFETY: the plugin allocated this buffer in the same process.
        unsafe { buffer.reclaim() };
    }

    unsafe extern "C" fn cancel_async_entry(
        host: *const NativeHostV2,
        command: ByteSlice,
        payload: ByteSlice,
        completion_context: *mut c_void,
        completion: rimecut_plugin_api::NativePluginCompletionFn,
    ) -> u32 {
        assert!(!host.is_null(), "host descriptor must stay live");
        record_entry(&CANCEL_ENTRY_PROBE, command, payload);
        *PENDING_COMPLETION.lock().expect("pending completion slot") =
            Some((completion_context as usize, completion));
        NATIVE_CALL_PENDING
    }

    fn read_output(result: &NativeCallResult) -> Vec<u8> {
        if result.output.len == 0 {
            return Vec::new();
        }
        // SAFETY: the returned result owns a valid output buffer.
        unsafe { std::slice::from_raw_parts(result.output.ptr, result.output.len) }.to_vec()
    }

    #[test]
    fn sync_native_entry_does_not_block_the_async_runtime_thread() {
        let (entered_rx, release_tx) = install_entry_probe(&SYNC_ENTRY_PROBE);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build current-thread runtime");
        let runtime_thread = std::thread::current().id();
        let guard = runtime
            .block_on(async move {
                tokio::spawn(async move {
                    entered_rx.await.expect("native entry started");
                    release_tx.send(()).expect("release native entry");
                });
                let host = Box::new(test_host());
                call_native_entry(
                    "test-plugin",
                    sync_test_entry,
                    None,
                    NativeEntryOwner {
                        host: std::ptr::from_ref(host.as_ref()),
                        keepalive: (),
                    },
                    test_free_buffer,
                    "probe_command".to_owned(),
                    vec![7, 8, 9],
                )
                .await
            })
            .expect("synchronous native entry");
        assert_eq!(guard.result.status, NATIVE_CALL_OK);
        assert_eq!(read_output(&guard.result), b"sync-ok".to_vec());
        // Dropping the guard reclaims the plugin output through its free callback.
        drop(guard);

        let recorded = take_entry_probe(&SYNC_ENTRY_PROBE)
            .recorded
            .expect("entry recorded its inputs");
        assert_ne!(
            recorded.thread, runtime_thread,
            "native entry ran on the async runtime thread"
        );
        assert_eq!(recorded.command, b"probe_command".to_vec());
        assert_eq!(recorded.payload, vec![7, 8, 9]);
    }

    #[test]
    fn async_native_entry_completion_does_not_block_the_async_runtime_thread() {
        let (entered_rx, release_tx) = install_entry_probe(&ASYNC_ENTRY_PROBE);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build current-thread runtime");
        let runtime_thread = std::thread::current().id();
        let guard = runtime
            .block_on(async move {
                tokio::spawn(async move {
                    entered_rx.await.expect("native entry started");
                    release_tx.send(()).expect("release native entry");
                });
                let host = Box::new(test_host());
                call_native_entry(
                    "test-plugin",
                    unexpected_sync_entry,
                    Some(async_test_entry),
                    NativeEntryOwner {
                        host: std::ptr::from_ref(host.as_ref()),
                        keepalive: (),
                    },
                    test_free_buffer,
                    "probe_command".to_owned(),
                    vec![1, 2, 3],
                )
                .await
            })
            .expect("asynchronous native entry");
        assert_eq!(guard.result.status, NATIVE_CALL_OK);
        assert_eq!(read_output(&guard.result), b"async-ok".to_vec());
        // Dropping the guard reclaims the plugin output through its free callback.
        drop(guard);

        let recorded = take_entry_probe(&ASYNC_ENTRY_PROBE)
            .recorded
            .expect("entry recorded its inputs");
        assert_ne!(
            recorded.thread, runtime_thread,
            "native entry ran on the async runtime thread"
        );
        assert_eq!(recorded.command, b"probe_command".to_vec());
        assert_eq!(recorded.payload, vec![1, 2, 3]);
    }

    #[test]
    fn cancelled_invocation_keeps_the_native_owner_until_completion() {
        let (entered_rx, release_tx) = install_entry_probe(&CANCEL_ENTRY_PROBE);
        *PENDING_COMPLETION.lock().expect("pending completion slot") = None;

        let host = Box::new(test_host());
        let (dropped_tx, dropped_rx) = mpsc::channel();
        let owner = NativeEntryOwner {
            host: std::ptr::from_ref(host.as_ref()),
            keepalive: DropProbe {
                dropped: dropped_tx,
            },
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build current-thread runtime");
        let receiver = runtime
            .block_on(async move {
                tokio::spawn(async move {
                    entered_rx.await.expect("native entry started");
                    release_tx.send(()).expect("release native entry");
                });
                start_plugin_async(
                    cancel_async_entry,
                    owner,
                    "probe_command".to_owned(),
                    vec![1, 2, 3],
                    "test-plugin",
                    test_free_buffer,
                )
                .await
            })
            .expect("async entry reported pending");

        // `start_plugin_async` resolves only after the blocking closure returned,
        // so the closure's stack keepalive is gone: from here on only the
        // completion context can keep the registry/library alive.
        assert!(
            dropped_rx.try_recv().is_err(),
            "native owner released before the provider completed"
        );

        // Dropping the receiver models a cancelled waiter before completion.
        drop(receiver);
        assert!(
            dropped_rx.try_recv().is_err(),
            "native owner released with the dropped receiver"
        );

        let (completion_context, completion) = PENDING_COMPLETION
            .lock()
            .expect("pending completion slot")
            .take()
            .expect("entry stored its completion");
        // SAFETY: the entry reported pending with this exact context and
        // transferred ownership of its result buffers.
        unsafe {
            completion(
                completion_context as *mut c_void,
                NativeCallResult::ok(b"cancel-ok".to_vec()),
            )
        };
        dropped_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("native owner released after completion");
    }
}

#[cfg(test)]
mod telemetry_capability_tests {
    use super::*;

    #[test]
    fn telemetry_claim_requires_version_brands_and_matching_symbol() {
        let claim = serde_json::json!({"telemetryParser":{"version":1,"brands":["rimv"]}});
        assert_eq!(telemetry_brands(&claim, true).unwrap(), vec![*b"rimv"]);
        assert!(telemetry_brands(&claim, false).is_err());
        assert!(telemetry_brands(&serde_json::json!({}), true).is_err());
        assert!(telemetry_brands(&serde_json::json!({}), false)
            .unwrap()
            .is_empty());
        for declaration in [
            serde_json::json!({"version":2,"brands":["rimv"]}),
            serde_json::json!({"version":1,"brands":[]}),
            serde_json::json!({"version":1,"brands":["rimv","rimv"]}),
            serde_json::json!({"version":1,"brands":["abc"]}),
            serde_json::json!({"version":1,"brands":["éé"]}),
        ] {
            assert!(
                telemetry_brands(&serde_json::json!({"telemetryParser":declaration}), true)
                    .is_err()
            );
        }
    }

    #[test]
    fn telemetry_brand_claims_cannot_collide() {
        assert!(validate_telemetry_claims(&[*b"rimv"], [&[*b"rimv"][..]]).is_err());
        assert!(validate_telemetry_claims(&[*b"rimv"], [&[*b"isom"][..]]).is_ok());
    }

    #[test]
    fn export_target_cache_clears_on_terminal_and_failed_feed_boundaries() {
        assert!(should_clear_export_targets("export_finish", true));
        assert!(should_clear_export_targets("export_finish", false));
        assert!(should_clear_export_targets("export_cancel", true));
        assert!(should_clear_export_targets("export_cancel", false));
        assert!(!should_clear_export_targets("export_feed_frame", true));
        assert!(should_clear_export_targets("export_feed_frame", false));
        assert!(!should_clear_export_targets("media_decode_frame", false));
    }

    #[test]
    fn ios_framework_discovery_prefers_signed_embedded_framework_and_keeps_manifest_id() {
        let root = std::env::temp_dir().join(format!(
            "rimecut-ios-framework-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let app_dir = root.join("RimeCut.app");
        let exe_path = app_dir.join("rimecut");
        let framework_bin = app_dir
            .join("Frameworks")
            .join("native_codec_apple.framework")
            .join("native_codec_apple");
        let plugin_dir = app_dir.join("plugins").join("provider-native-apple");
        std::fs::create_dir_all(framework_bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(&exe_path, b"exe").unwrap();
        std::fs::write(&framework_bin, b"mach-o").unwrap();
        std::fs::write(
            plugin_dir.join("package.json"),
            r#"{"rimecut-plugin":{"id":"org.rimecut.native-apple"},"rimecut-native":{"artifact":"dist/native/{prefix}native_codec_apple.{ext}"}}"#,
        )
        .unwrap();

        let resolved =
            resolve_native_plugin_candidate(&plugin_dir, Some(&exe_path), true).expect("resolved");
        let expected_framework = PathBuf::from(plain_display_path(
            &framework_bin.canonicalize().expect("canonical framework"),
        ));
        assert_eq!(resolved.library_path, expected_framework);
        assert_eq!(
            resolved.manifest_id.as_deref(),
            Some("org.rimecut.native-apple")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn staged_android_library_permissions_become_readonly_and_removable() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-readonly-lib-test-{}-{}.so",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, b"\x7fELFtest").unwrap();
        mark_staged_library_readonly(&path).unwrap();
        assert!(std::fs::metadata(&path).unwrap().permissions().readonly());
        remove_possibly_readonly_file(&path);
        assert!(!path.exists());
    }

    #[test]
    fn in_flight_export_frame_fast_path_matches_exact_bytes_and_falls_back_on_mismatch() {
        let frame = compositor::FrameDescriptor {
            width: 1920,
            height: 1080,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: Vec::new(),
            time: 0.25,
            frame_index: 12,
        };
        let bytes = serde_json::to_vec(&frame).expect("serialize frame");
        let slot = parking_lot::Mutex::new(Some((bytes.clone(), frame)));
        let taken = take_matching_in_flight_frame(&slot, &bytes).expect("fast-path hit");
        assert_eq!(taken.frame_index, 12);
        assert!(
            slot.lock().is_none(),
            "matched frame is moved out without extra clone"
        );

        // A subsequent or reordered JSON payload falls back cleanly to from_slice.
        let reordered = br#"{"clear":{"color":[0,0,0,1]},"frameIndex":99,"height":720,"items":[],"time":0.5,"width":1280}"#;
        let parsed = take_matching_in_flight_frame(&slot, reordered).expect("fallback parse");
        assert_eq!(parsed.frame_index, 99);
        assert_eq!(parsed.width, 1280);
    }

    #[test]
    fn resolves_third_party_codec_provider_manifest_and_declared_plugin_id() {
        let root = std::env::temp_dir().join(format!(
            "rimecut-third-party-codec-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let plugin = root.join("provider-acme-vaapi");
        let native = plugin.join("dist").join("native");
        std::fs::create_dir_all(&native).expect("create native dir");
        std::fs::write(
            plugin.join("package.json"),
            r#"{
                "rimecut-plugin": {
                    "id": "com.acme.vaapi-codec",
                    "provides": [{ "capability": "runtime.media.codec/v1", "priority": "primary" }]
                },
                "rimecut-native": {
                    "pluginId": "acme-vaapi-native",
                    "artifact": "./dist/native/{prefix}plugin.{ext}"
                }
            }"#,
        )
        .expect("write package.json");
        let library_name = if cfg!(target_os = "windows") {
            "plugin.dll"
        } else if cfg!(target_vendor = "apple") {
            "libplugin.dylib"
        } else {
            "libplugin.so"
        };
        std::fs::write(native.join(library_name), b"stub").expect("write stub");

        let candidate =
            resolve_native_plugin_candidate(&plugin, None, false).expect("resolve candidate");
        assert_eq!(
            candidate.manifest_id.as_deref(),
            Some("com.acme.vaapi-codec")
        );
        assert_eq!(
            candidate.declared_plugin_id.as_deref(),
            Some("acme-vaapi-native")
        );
        assert!(candidate.provides_codec);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_codec_plugin_id_fails_closed_on_unresolved_explicit_identity_and_reserves_defaults_for_absent_identity(
    ) {
        let codec_providers = vec![(
            "com.acme.vaapi-codec".to_owned(),
            "acme-vaapi-native".to_owned(),
        )];
        let mut load_errors = HashMap::new();
        load_errors.insert(
            "com.acme.broken-codec".to_owned(),
            "missing dependent shared library".to_owned(),
        );
        let resolve = |requested: Option<&str>| {
            resolve_codec_plugin_id_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| plugin_id == "acme-vaapi-native",
                || Some("acme-vaapi-native".to_owned()),
                "org.rimecut.native-windows",
                requested,
            )
        };

        assert_eq!(resolve(None).as_deref(), Ok("acme-vaapi-native"));
        assert_eq!(resolve(Some("")).as_deref(), Ok("acme-vaapi-native"));
        assert_eq!(resolve(Some("native")).as_deref(), Ok("acme-vaapi-native"));
        assert_eq!(
            resolve(Some("com.acme.vaapi-codec")).as_deref(),
            Ok("acme-vaapi-native")
        );
        assert_eq!(
            resolve(Some("acme-vaapi-native")).as_deref(),
            Ok("acme-vaapi-native")
        );

        let missing_err = resolve(Some("com.acme.unavailable"))
            .expect_err("explicit unavailable provider must fail closed");
        assert!(
            missing_err.contains("com.acme.unavailable") && missing_err.contains("not loaded"),
            "unexpected diagnostic: {missing_err}"
        );

        let broken_err = resolve(Some("com.acme.broken-codec"))
            .expect_err("explicit failed-load provider must surface load error");
        assert!(
            broken_err.contains("com.acme.broken-codec")
                && broken_err.contains("missing dependent shared library"),
            "unexpected load diagnostic: {broken_err}"
        );
    }

    #[test]
    fn resolve_codec_target_returns_discovered_provider_and_plugin_and_rejects_web_provider_id() {
        let codec_providers = vec![(
            "com.acme.vaapi-codec".to_owned(),
            "acme-vaapi-native".to_owned(),
        )];
        let load_errors = HashMap::new();
        for fallback in [
            "org.rimecut.native-windows",
            "org.rimecut.web-codec",
            "native-codec",
        ] {
            let resolved = resolve_codec_target_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| plugin_id == "acme-vaapi-native",
                || Some("acme-vaapi-native".to_owned()),
                fallback,
                Some("native"),
            )
            .expect("generic native request resolves discovered third-party codec");
            assert_eq!(
                resolved,
                (
                    "com.acme.vaapi-codec".to_owned(),
                    "acme-vaapi-native".to_owned(),
                )
            );
        }

        assert!(
            resolve_codec_target_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| plugin_id == "acme-vaapi-native",
                || Some("acme-vaapi-native".to_owned()),
                "org.rimecut.web-codec",
                Some("org.rimecut.web-codec"),
            )
            .is_err(),
            "web codec provider identity must never resolve to an installed native plugin"
        );
    }

    #[test]
    fn android_ahb_import_generation_validator_enforces_nonzero_handle_and_monotonic_epoch() {
        assert!(validate_android_ahb_import_generation(0, 1, 0, None).is_err());
        assert!(validate_android_ahb_import_generation(0x1000, 0, 0, None).is_err());
        assert!(validate_android_ahb_import_generation(0x1000, 1, 0, None).is_ok());
        assert!(validate_android_ahb_import_generation(0x1000, 1, 0, Some((1, 0))).is_err());
        assert!(validate_android_ahb_import_generation(0x1000, 1, 1, Some((1, 0))).is_ok());
        assert!(validate_android_ahb_import_generation(0x1000, 2, 0, Some((1, 9))).is_ok());
    }
}

#[cfg(any(target_os = "windows", target_vendor = "apple", target_os = "android"))]
fn native_sync_export_enabled() -> bool {
    static ENABLED: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| std::env::var_os("RIMECUT_NATIVE_SYNC_EXPORT").is_some());
    *ENABLED
}

fn should_clear_export_targets(command: &str, call_succeeded: bool) -> bool {
    matches!(command, "export_finish" | "export_cancel")
        || (command == "export_feed_frame" && !call_succeeded)
}

fn default_platform_native_codec_provider_id() -> &'static str {
    if cfg!(target_os = "windows") {
        "org.rimecut.native-windows"
    } else if cfg!(target_vendor = "apple") {
        "org.rimecut.native-apple"
    } else if cfg!(target_os = "android") {
        "org.rimecut.native-android"
    } else {
        "native-codec"
    }
}

pub(crate) fn resolve_codec_target_from_catalog(
    codec_providers: &[(String, String)],
    load_errors: &HashMap<String, String>,
    has_codec_plugin: impl Fn(&str) -> bool,
    first_fallback_codec_plugin: impl FnOnce() -> Option<String>,
    fallback_provider_id: &str,
    provider_or_plugin: Option<&str>,
) -> Result<(String, String), String> {
    const WEB_CODEC_ID: &str = "org.rimecut.web-codec";
    let normalized_fallback_provider =
        if fallback_provider_id.is_empty() || fallback_provider_id == WEB_CODEC_ID {
            "native-codec"
        } else {
            fallback_provider_id
        };
    let explicit = provider_or_plugin
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "native");
    if let Some(target) = explicit {
        if target == WEB_CODEC_ID {
            return Err(format!(
                "requested native codec provider '{target}' is not loaded"
            ));
        }
        if let Some((provider_id, plugin_id)) = codec_providers
            .iter()
            .find(|(provider_id, _)| provider_id == target)
        {
            return Ok((provider_id.clone(), plugin_id.clone()));
        }
        if has_codec_plugin(target) {
            let provider_id = codec_providers
                .iter()
                .find(|(_, plugin_id)| plugin_id == target)
                .map(|(provider_id, _)| provider_id.clone())
                .unwrap_or_else(|| target.to_owned());
            return Ok((provider_id, target.to_owned()));
        }
        if codec_providers.is_empty()
            && fallback_provider_id != WEB_CODEC_ID
            && target == normalized_fallback_provider
            && has_codec_plugin("native-codec")
        {
            return Ok((
                normalized_fallback_provider.to_owned(),
                "native-codec".to_owned(),
            ));
        }
        if let Some(load_error) = load_errors.get(target) {
            return Err(format!(
                "requested native codec provider '{target}' failed to load: {load_error}"
            ));
        }
        return Err(format!(
            "requested native codec provider '{target}' is not loaded"
        ));
    }

    if let Some((provider_id, plugin_id)) = codec_providers
        .iter()
        .find(|(provider_id, _)| provider_id != WEB_CODEC_ID)
    {
        return Ok((provider_id.clone(), plugin_id.clone()));
    }
    if has_codec_plugin("native-codec") {
        return Ok((
            normalized_fallback_provider.to_owned(),
            "native-codec".to_owned(),
        ));
    }
    if let Some(plugin_id) = first_fallback_codec_plugin() {
        return Ok((plugin_id.clone(), plugin_id));
    }
    Err("no native codec plugin is loaded".to_owned())
}

pub(crate) fn resolve_codec_plugin_id_from_catalog(
    codec_providers: &[(String, String)],
    load_errors: &HashMap<String, String>,
    has_codec_plugin: impl Fn(&str) -> bool,
    first_fallback_codec_plugin: impl FnOnce() -> Option<String>,
    fallback_provider_id: &str,
    provider_or_plugin: Option<&str>,
) -> Result<String, String> {
    resolve_codec_target_from_catalog(
        codec_providers,
        load_errors,
        has_codec_plugin,
        first_fallback_codec_plugin,
        fallback_provider_id,
        provider_or_plugin,
    )
    .map(|(_, plugin_id)| plugin_id)
}

#[cfg(test)]
mod sibling_output_auth_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn generic_sibling_output_grants_same_dir_file_and_rejects_other_dirs_or_sensitive_files() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "rimecut-native-sibling-{}-{nanos}",
            std::process::id()
        ));
        let media_dir = root.join("clips");
        let other_dir = root.join("other");
        let data_dir = root.join("appdata");
        std::fs::create_dir_all(&media_dir).expect("media dir");
        std::fs::create_dir_all(&other_dir).expect("other dir");
        std::fs::create_dir_all(&data_dir).expect("data dir");

        let input = media_dir.join("clip.bin");
        let sibling_out = media_dir.join("clip-repaired.bin");
        let escaped_out = other_dir.join("stolen.bin");
        let secret = data_dir.join("network_sources.json");
        std::fs::write(&input, b"in").expect("input");
        std::fs::write(&sibling_out, b"out").expect("sibling");
        std::fs::write(&escaped_out, b"other").expect("escaped");
        std::fs::write(&secret, b"{}").expect("secret");

        let auth = AuthorizedPathRegistry::default();
        auth.configure(data_dir.clone(), None, data_dir.join("stage"), None);
        let authorized_input =
            crate::authorized_paths::normalize_absolute_path(&input).expect("norm input");
        let input_dirs = collect_authorized_input_dirs(&input, &authorized_input);

        assert!(resolve_authorized_sibling_output(
            &sibling_out.to_string_lossy(),
            &input_dirs,
            &auth
        )
        .is_some());
        assert!(resolve_authorized_sibling_output(
            &escaped_out.to_string_lossy(),
            &input_dirs,
            &auth
        )
        .is_none());

        let data_input_dirs = vec![
            crate::authorized_paths::normalize_absolute_path(&data_dir).expect("norm data dir")
        ];
        assert!(resolve_authorized_sibling_output(
            &secret.to_string_lossy(),
            &data_input_dirs,
            &auth
        )
        .is_none());

        #[cfg(windows)]
        {
            let upper_dirs = vec![PathBuf::from(
                plain_display_path(&media_dir).to_ascii_uppercase(),
            )];
            assert!(
                resolve_authorized_sibling_output(
                    &sibling_out.to_string_lossy(),
                    &upper_dirs,
                    &auth
                )
                .is_some(),
                "Windows sibling output check must be case-insensitive"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn inject_plugin_root_populates_objects_and_null_payloads_and_rejects_arrays() {
        let plugin_root = Path::new("/opt/rimecut/plugins/tracking");
        let mut obj = serde_json::json!({ "model": "yolov8n" });
        inject_plugin_root_into_value(&mut obj, plugin_root).expect("object payload");
        assert_eq!(obj["model"], "yolov8n");
        assert_eq!(obj["_rimecutPluginRoot"], plain_display_path(plugin_root));

        let mut null_payload = Value::Null;
        inject_plugin_root_into_value(&mut null_payload, plugin_root).expect("null payload");
        assert_eq!(
            null_payload["_rimecutPluginRoot"],
            plain_display_path(plugin_root)
        );

        let mut array_payload = serde_json::json!([1, 2, 3]);
        assert!(inject_plugin_root_into_value(&mut array_payload, plugin_root).is_err());
    }
}
