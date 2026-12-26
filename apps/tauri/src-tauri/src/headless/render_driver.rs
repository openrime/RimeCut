use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use parking_lot::Mutex;
use rimecut_headless::{
    BoxedFuture, EngineError, EngineErrorCode, FrameResult, OpaqueFrameHandle, ProjectDocument,
    SessionRenderDriver, SessionRenderRequest,
};
use rimecut_timeline::{build_scene_frame, SceneFrameRequest};
use serde_json::Value;

use super::export_driver::{
    document_scene_media, reject_visual_diagnostics, MaterializeReport, MediaSourceCatalog,
    NativeExportHost, NativeResourceMaterializer,
};
use crate::rendering::state::RenderState;

/// Media time is the canonical timeline tick unit used by the shared scene
/// builder and the export plan.
const TICKS_PER_SECOND: i64 = 120_000;

struct RetainedFrame {
    session_id: String,
    // Retain the allocation until release_frame/dispose_session drops the lease.
    _texture: gpu::wgpu::Texture,
}

/// Per-Session resource ownership. Decoders, image/recipe uploads and the
/// active texture set live as long as the Session and selected codec identity,
/// never per frame.
struct SessionResources {
    media_signature: String,
    provider_id: Option<String>,
    plugin_id: String,
    materializer: NativeResourceMaterializer,
    active: Mutex<HashSet<String>>,
}

impl SessionResources {
    fn finish_frame(&self, report: &MaterializeReport) {
        // Nested scene outputs only exist to produce this composited frame;
        // the submit already retained them internally.
        self.materializer.release_ids(&report.ephemeral);
        let keep: HashSet<String> = report.cacheable.iter().cloned().collect();
        self.materializer.purge_unused(&keep);
        *self.active.lock() = keep;
    }

    fn failed_frame(&self, report: &MaterializeReport) {
        // The trait contract requires a failed render to release everything it
        // did not hand back to the Session. Keep resources that were already
        // cached before this attempt.
        self.materializer.release_ids(&report.ephemeral);
        let previous = self.active.lock().clone();
        let newly_uploaded: Vec<String> = report
            .cacheable
            .iter()
            .filter(|id| !previous.contains(*id))
            .cloned()
            .collect();
        self.materializer.release_ids(&newly_uploaded);
    }

    async fn dispose(&self) {
        // media_close releases every decoder-owned texture for this Session.
        self.materializer.close_open_media().await;
        self.materializer.release_textures();
    }
}

/// Executes the shared descriptor on the shell's existing device. No second GPU
/// context, pixel IPC, or shell-owned timeline evaluation is introduced here.
pub(super) struct NativeSessionRenderDriver {
    host: Arc<NativeExportHost>,
    next_frame: AtomicU64,
    frames: Mutex<HashMap<String, RetainedFrame>>,
    sessions: Mutex<HashMap<String, Arc<SessionResources>>>,
    /// Portable (Worker-authored) texture ids owned by each Session. The
    /// Worker path is not evaluated here; this only bounds the uploads it
    /// asks the shell to cache.
    portable: Mutex<HashMap<String, HashSet<String>>>,
}

impl NativeSessionRenderDriver {
    pub(super) fn new(host: Arc<NativeExportHost>) -> Self {
        Self {
            host,
            next_frame: AtomicU64::new(0),
            frames: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            portable: Mutex::new(HashMap::new()),
        }
    }

    fn render_state(&self) -> Result<RenderState, EngineError> {
        self.host.render_state().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                "native render state is not attached to the Session provider",
            )
        })
    }

    fn native_registry(
        &self,
    ) -> Result<Arc<crate::native_plugins::NativePluginRegistry>, EngineError> {
        self.host.registry().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                "native render requires the loaded native-codec plugin registry",
            )
        })
    }

    async fn session_resources(
        &self,
        document: &ProjectDocument,
        media_signature: &str,
        media_is_video: HashMap<String, bool>,
        session_id: &str,
    ) -> Result<Arc<SessionResources>, EngineError> {
        let render_state = self.render_state()?;
        let registry = self.native_registry()?;
        let provider_id = document
            .providers
            .get("runtime.media.codec/v1")
            .map(|selection| selection.provider_id.as_str());
        let plugin_id = registry
            .resolve_codec_plugin_id(provider_id)
            .map_err(|reason| EngineError::new(EngineErrorCode::ProviderUnavailable, reason))?;
        let host = self.host.clone();
        self.session_resources_with_builder(
            media_signature,
            provider_id,
            &plugin_id,
            session_id,
            move |resolved_plugin_id| {
                NativeResourceMaterializer::new(
                    MediaSourceCatalog::Live(host),
                    registry,
                    resolved_plugin_id,
                    render_state,
                    session_id.to_owned(),
                    media_is_video,
                    format!("render:{session_id}"),
                    "render",
                )
            },
        )
        .await
    }

    async fn session_resources_with_builder(
        &self,
        media_signature: &str,
        provider_id: Option<&str>,
        plugin_id: &str,
        session_id: &str,
        build_materializer: impl FnOnce(String) -> NativeResourceMaterializer,
    ) -> Result<Arc<SessionResources>, EngineError> {
        let existing = { self.sessions.lock().get(session_id).cloned() };
        if let Some(existing) = existing {
            if existing.media_signature == media_signature
                && existing.plugin_id == plugin_id
                && existing.provider_id.as_deref() == provider_id
            {
                return Ok(existing);
            }
            self.sessions.lock().remove(session_id);
            existing.dispose().await;
        }
        let resources = Arc::new(SessionResources {
            media_signature: media_signature.to_owned(),
            provider_id: provider_id.map(str::to_owned),
            plugin_id: plugin_id.to_owned(),
            materializer: build_materializer(plugin_id.to_owned()),
            active: Mutex::new(HashSet::new()),
        });
        self.sessions
            .lock()
            .insert(session_id.to_owned(), resources.clone());
        Ok(resources)
    }

    pub(super) fn render_texture(
        state: &RenderState,
        frame: &compositor::FrameDescriptor,
    ) -> Result<gpu::wgpu::Texture, EngineError> {
        let mut guard = state.gpu.lock();
        let runtime = guard.as_mut().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                "native GPU has not been initialized",
            )
        })?;
        #[cfg(target_os = "windows")]
        crate::rendering::commands::drain_windows_publications(state, runtime)
            .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))?;
        let texture = runtime
            .compositor
            .render_frame_to_texture(&runtime.context, frame)
            .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error.to_string()))?;
        // The Session retains this frame's output for a consumer that may read
        // it after this call. Leave the transient pool so a later frame cannot
        // recycle and overwrite it.
        runtime.compositor.take_texture_ownership(&texture);
        #[cfg(target_os = "windows")]
        if let Some(overlay) = runtime.overlay.as_ref() {
            let format = runtime
                .context
                .configure_surface(overlay.surface(), frame.width, frame.height)
                .map_err(|error| {
                    EngineError::new(EngineErrorCode::RenderFailed, error.to_string())
                })?;
            runtime
                .context
                .render_texture_to_surface(&texture, overlay.surface(), format)
                .map_err(|error| {
                    EngineError::new(EngineErrorCode::RenderFailed, error.to_string())
                })?;
        }
        Ok(texture)
    }

    fn retain(
        &self,
        session_id: &str,
        request: &SessionRenderRequest,
        policy: time::NativeFramePolicy,
        document: &ProjectDocument,
        texture: gpu::wgpu::Texture,
    ) -> FrameResult {
        let frame_id = format!(
            "{}:composited:{}",
            session_id,
            self.next_frame.fetch_add(1, Ordering::Relaxed)
        );
        self.frames.lock().insert(
            frame_id.clone(),
            RetainedFrame {
                session_id: session_id.to_owned(),
                _texture: texture,
            },
        );
        let provider_id = document
            .providers
            .get(super::providers::PUBLIC_GPU_CAPABILITY_ID)
            .map(|provider| provider.provider_id.clone())
            .unwrap_or_else(|| super::providers::WEB_GPU_PROVIDER_ID.to_owned());
        FrameResult {
            handle: OpaqueFrameHandle {
                frame_id: frame_id.clone(),
                owner_provider_id: provider_id.clone(),
                handle_kind: "wgpu-texture".into(),
                handle_version: 1,
                width: request.width,
                height: request.height,
                pts_us: request.time_us,
                sample_index: policy.sample_index,
                lifetime_token: frame_id,
                compatible_capabilities: vec!["render.compositor/v1".into()],
                gpu_interop: "session-wgpu-device".into(),
            },
            capability: "render.compositor/v1".into(),
            provider_id,
            diagnostics: None,
        }
    }

    /// Release texture-store ids that this Session uploaded through the
    /// portable Worker path. Decoder-owned textures are excluded by the
    /// caller; they follow the codec's media lifecycle.
    fn portable_finish(&self, state: &RenderState, session_id: &str, ids: Vec<String>) {
        let previous = self
            .portable
            .lock()
            .insert(session_id.to_owned(), ids.iter().cloned().collect())
            .unwrap_or_default();
        let stale: Vec<String> = previous
            .into_iter()
            .filter(|id| !ids.contains(id))
            .collect();
        release_textures(state, &stale);
    }

    fn portable_failed(&self, state: &RenderState, session_id: &str, ids: &[String]) {
        let previous = self
            .portable
            .lock()
            .get(session_id)
            .cloned()
            .unwrap_or_default();
        let newly_uploaded: Vec<String> = ids
            .iter()
            .filter(|id| !previous.contains(*id))
            .cloned()
            .collect();
        release_textures(state, &newly_uploaded);
    }

    fn portable_dispose(&self, state: &RenderState, session_id: &str) {
        let ids: Vec<String> = self
            .portable
            .lock()
            .remove(session_id)
            .map(|ids| ids.into_iter().collect())
            .unwrap_or_default();
        release_textures(state, &ids);
    }
}

fn release_textures(state: &RenderState, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    state.release_textures(ids.iter().map(String::as_str));
}

fn is_portable_frame(payload: &Value) -> bool {
    payload.get("frame").is_some_and(Value::is_object)
        && payload.get("textures").is_some_and(Value::is_array)
}

fn portable_upload_ids(payload: &Value) -> Vec<String> {
    payload
        .get("textures")
        .and_then(Value::as_array)
        .map(|textures| {
            textures
                .iter()
                .filter(|texture| {
                    texture.get("kind").and_then(Value::as_str) != Some("native-texture")
                })
                .filter_map(|texture| texture.get("id").and_then(Value::as_str))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn scene_id_for(
    document: &ProjectDocument,
    request: &SessionRenderRequest,
) -> Result<String, EngineError> {
    request
        .scene_id
        .clone()
        .or_else(|| {
            request
                .render_payload
                .as_ref()
                .and_then(|payload| payload.get("sceneId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .or_else(|| document.current_scene_id.clone())
        .ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::RenderFailed,
                "document has no current scene to render and the request did not select one",
            )
        })
}

fn render_ticks(request: &SessionRenderRequest) -> Result<i64, EngineError> {
    if let Some(ticks) = request
        .render_payload
        .as_ref()
        .and_then(|payload| payload.get("timeTicks"))
        .and_then(Value::as_i64)
    {
        return Ok(ticks);
    }
    if request.time_us < 0 {
        return Err(EngineError::new(
            EngineErrorCode::RenderFailed,
            "render time must be non-negative microseconds",
        ));
    }
    let ticks = (i128::from(request.time_us) * i128::from(TICKS_PER_SECOND) + 500_000) / 1_000_000;
    i64::try_from(ticks).map_err(|_| {
        EngineError::new(
            EngineErrorCode::RenderFailed,
            "render time exceeds the media-time range",
        )
    })
}

fn media_signature(document: &ProjectDocument) -> String {
    serde_json::to_string(&document.media).unwrap_or_default()
}

impl SessionRenderDriver for NativeSessionRenderDriver {
    fn render<'a>(
        &'a self,
        document: &'a ProjectDocument,
        request: &'a SessionRenderRequest,
    ) -> BoxedFuture<'a, Vec<FrameResult>> {
        Box::pin(async move {
            if request.cancelled {
                return Err(EngineError::new(
                    EngineErrorCode::RenderCancelled,
                    "render was cancelled before frame materialization",
                ));
            }
            let fps = time::FrameRate::new(
                document.timeline.frame_rate_numerator,
                document.timeline.frame_rate_denominator,
            );
            let policy =
                time::native_frame_policy(request.time_us as f64 / 1_000_000.0, fps, None, None)
                    .ok_or_else(|| {
                        EngineError::new(
                            EngineErrorCode::RenderFailed,
                            "invalid render timestamp or frame rate",
                        )
                    })?;
            let state = self.render_state()?;

            // Worker-authored portable descriptor: the shared TS evaluator
            // already produced the final frame and texture recipes. Keep this
            // fast path; it is not a second business evaluator.
            if let Some(payload) = request
                .render_payload
                .as_ref()
                .filter(|payload| is_portable_frame(payload))
            {
                let uploaded = portable_upload_ids(payload);
                let frame = match super::materialize_portable_frame(&state, payload) {
                    Ok(frame) => frame,
                    Err(error) => {
                        self.portable_failed(&state, &request.session_id, &uploaded);
                        return Err(error);
                    }
                };
                if frame.width != request.width || frame.height != request.height {
                    self.portable_failed(&state, &request.session_id, &uploaded);
                    return Err(EngineError::new(
                        EngineErrorCode::RenderFailed,
                        "descriptor dimensions do not match the render request",
                    ));
                }
                let texture = match Self::render_texture(&state, &frame) {
                    Ok(texture) => texture,
                    Err(error) => {
                        self.portable_failed(&state, &request.session_id, &uploaded);
                        return Err(error);
                    }
                };
                self.portable_finish(&state, &request.session_id, uploaded);
                return Ok(vec![self.retain(
                    &request.session_id,
                    request,
                    policy,
                    document,
                    texture,
                )]);
            }

            // Direct native production path: Rust owns scene evaluation and
            // resource dependencies; the host only materializes them on the
            // already-attached device. A provider payload may carry scene/time
            // hints, but anything else is malformed rather than silently
            // ignored.
            if let Some(payload) = request.render_payload.as_ref() {
                if payload.get("sceneId").is_none() && payload.get("timeTicks").is_none() {
                    return Err(EngineError::new(
                        EngineErrorCode::HostMessageInvalid,
                        "renderPayload is neither a portable frame nor scene/time evaluation hints",
                    ));
                }
            }
            let scene_id = scene_id_for(document, request)?;
            let scene = document
                .scenes
                .iter()
                .find(|scene| scene.scene_id == scene_id)
                .ok_or_else(|| {
                    EngineError::new(
                        EngineErrorCode::RenderFailed,
                        format!("scene {scene_id} is not present in the bound document"),
                    )
                })?;
            let ticks = render_ticks(request)?;
            let base_width = document
                .render_settings
                .as_ref()
                .map(|settings| settings.width)
                .filter(|width| *width > 0)
                .unwrap_or(request.width);
            let base_height = document
                .render_settings
                .as_ref()
                .map(|settings| settings.height)
                .filter(|height| *height > 0)
                .unwrap_or(request.height);
            let (media, media_is_video) = document_scene_media(document, base_width, base_height);
            let position_scale = if base_width > 0 {
                f64::from(request.width) / f64::from(base_width)
            } else {
                1.0
            };
            let frame_request = SceneFrameRequest {
                payload: scene.payload.clone(),
                time: ticks,
                width: request.width,
                height: request.height,
                position_scale,
                background: document
                    .render_settings
                    .as_ref()
                    .map(|settings| settings.background.clone()),
                media,
                contributions: serde_json::json!({}),
            };
            let output = build_scene_frame(&frame_request).map_err(|error| {
                EngineError::new(
                    EngineErrorCode::RenderFailed,
                    format!("Rust scene frame evaluation failed: {error}"),
                )
            })?;
            reject_visual_diagnostics(&output.diagnostics)?;
            let mut frame = output.frame;
            if frame.width != request.width || frame.height != request.height {
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    "scene frame dimensions do not match the render request",
                ));
            }
            let resources = self
                .session_resources(
                    document,
                    &media_signature(document),
                    media_is_video,
                    &request.session_id,
                )
                .await?;
            let mut report = MaterializeReport::default();
            if let Err(error) = resources
                .materializer
                .materialize_into(&output.textures, &mut frame, &mut report)
                .await
            {
                resources.failed_frame(&report);
                return Err(error);
            }
            let texture = match Self::render_texture(&state, &frame) {
                Ok(texture) => texture,
                Err(error) => {
                    resources.failed_frame(&report);
                    return Err(error);
                }
            };
            resources.finish_frame(&report);
            Ok(vec![self.retain(
                &request.session_id,
                request,
                policy,
                document,
                texture,
            )])
        })
    }

    fn release_frame<'a>(&'a self, session_id: &'a str, frame_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let mut frames = self.frames.lock();
            if frames
                .get(frame_id)
                .is_some_and(|frame| frame.session_id != session_id)
            {
                return Err(EngineError::new(
                    EngineErrorCode::SessionInvalid,
                    "frame lease belongs to another Session",
                ));
            }
            // Dropping the retained wgpu texture frees its GPU allocation.
            frames.remove(frame_id);
            Ok(())
        })
    }

    fn dispose_session<'a>(&'a self, session_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            {
                let mut frames = self.frames.lock();
                frames.retain(|_, frame| frame.session_id != session_id);
            }
            let resources = self.sessions.lock().remove(session_id);
            if let Some(resources) = resources {
                resources.dispose().await;
            }
            if let Ok(state) = self.render_state() {
                self.portable_dispose(&state, session_id);
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_headless::{ProjectDocument, SessionRenderRequest};

    fn document() -> ProjectDocument {
        serde_json::from_value(serde_json::json!({
            "projectId": "render-driver-test",
            "schemaVersion": 2,
            "revision": { "counter": 0, "hash": "0".repeat(64) },
            "metadata": {
                "title": "render-driver",
                "createdAtMs": 0,
                "updatedAtMs": 0,
                "host": { "platform": "windows", "appVersion": "test" }
            },
            "providers": {},
            "media": [{
                "mediaId": "clip",
                "descriptorVersion": 1,
                "kind": "native-path",
                "locator": "clip.mp4",
                "metadata": { "type": "video", "width": 1920, "height": 1080, "rotation": 90 }
            }],
            "renderSettings": { "width": 640, "height": 360, "background": { "color": "#000000" } },
            "scenes": [
                { "sceneId": "scene-a", "ownerFeatureId": "rimecut.timeline",
                  "payloadSchemaVersion": 1, "payloadHash": "0".repeat(64), "payload": { "id": "scene-a" } },
                { "sceneId": "scene-b", "ownerFeatureId": "rimecut.timeline",
                  "payloadSchemaVersion": 1, "payloadHash": "0".repeat(64), "payload": { "id": "scene-b" } }
            ],
            "currentSceneId": "scene-a",
            "timeline": { "durationMicroseconds": 1000000, "frameRateNumerator": 30,
                "frameRateDenominator": 1, "sampleRate": 48000, "channels": 2 }
        }))
        .expect("valid render document")
    }

    fn request() -> SessionRenderRequest {
        SessionRenderRequest {
            session_id: "session".into(),
            surface_id: "preview".into(),
            scene_id: None,
            time_us: 0,
            width: 640,
            height: 360,
            render_payload: None,
            scale: None,
            sources: Vec::new(),
            cancelled: false,
        }
    }

    #[test]
    fn request_scene_is_authoritative_and_falls_back_to_the_bound_document() {
        let document = document();
        let mut request = request();
        assert_eq!(
            scene_id_for(&document, &request).expect("current scene"),
            "scene-a"
        );
        request.scene_id = Some("scene-b".into());
        assert_eq!(
            scene_id_for(&document, &request).expect("requested scene"),
            "scene-b"
        );
        request.scene_id = None;
        request.render_payload = Some(serde_json::json!({ "sceneId": "scene-b" }));
        assert_eq!(
            scene_id_for(&document, &request).expect("payload scene"),
            "scene-b"
        );
    }

    #[test]
    fn request_time_is_converted_to_canonical_media_ticks() {
        let mut request = request();
        request.time_us = 1_000_000;
        assert_eq!(render_ticks(&request).expect("ticks"), 120_000);
        request.time_us = 500_000;
        assert_eq!(render_ticks(&request).expect("half second"), 60_000);
        request.time_us = 1;
        assert_eq!(render_ticks(&request).expect("rounds down"), 0);
        request.time_us = -1;
        let error = render_ticks(&request).expect_err("negative time");
        assert_eq!(error.code, EngineErrorCode::RenderFailed);
        request.time_us = 0;
        request.render_payload = Some(serde_json::json!({ "timeTicks": 240_000 }));
        assert_eq!(render_ticks(&request).expect("explicit ticks"), 240_000);
    }

    #[test]
    fn portable_worker_payload_is_distinct_from_a_scene_request() {
        assert!(is_portable_frame(&serde_json::json!({
            "frame": { "width": 2, "height": 2, "clear": { "color": [0, 0, 0, 1] }, "items": [] },
            "textures": []
        })));
        assert!(!is_portable_frame(
            &serde_json::json!({ "sceneId": "scene-a" })
        ));
        assert!(!is_portable_frame(&serde_json::json!({})));
    }

    #[tokio::test]
    async fn same_session_provider_switch_disposes_previous_codec_materializer_and_routes_subsequent_renders_to_new_provider(
    ) {
        use super::super::export_driver::NativeCodecClient;
        use rimecut_headless::{MediaSourceDescriptor, MediaSourceKind};

        let host = Arc::new(NativeExportHost::new());
        host.remember_media(
            "session-switch:clip".into(),
            MediaSourceDescriptor {
                media_id: "clip".into(),
                kind: MediaSourceKind::NativePath,
                locator: "/media/clip.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: None,
            },
        );
        let render_state = RenderState::new();
        let driver = NativeSessionRenderDriver::new(host.clone());
        let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let codec_providers = vec![
            ("com.acme.provider-a".to_owned(), "plugin-a".to_owned()),
            ("com.acme.provider-b".to_owned(), "plugin-b".to_owned()),
        ];
        let load_errors = HashMap::new();
        let resolve_plugin = |requested: Option<&str>| {
            crate::native_plugins::resolve_codec_plugin_id_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| matches!(plugin_id, "plugin-a" | "plugin-b"),
                || Some("plugin-a".to_owned()),
                "org.rimecut.native-windows",
                requested,
            )
        };

        let make_builder = |events: Arc<Mutex<Vec<String>>>,
                            host: Arc<NativeExportHost>,
                            state: RenderState,
                            media_is_video: HashMap<String, bool>| {
            move |resolved_plugin_id: String| {
                let tag = resolved_plugin_id.clone();
                let log = events.clone();
                let codec = NativeCodecClient::Test(Arc::new(move |command, payload| {
                    let media_id = payload["mediaId"].as_str().unwrap_or_default();
                    log.lock().push(format!("{tag}:{command}:{media_id}"));
                    match command {
                        "media_open" => Ok(serde_json::json!({
                            "width": 640,
                            "height": 360,
                            "durationSecs": 2.0,
                            "frameRate": 30.0,
                            "videoTrackCount": 1
                        })),
                        "media_decode_frame" => Ok(serde_json::json!({
                            "textureId": format!("video:{tag}:{media_id}:frame:0"),
                            "timestampSecs": 0.0,
                            "durationSecs": 0.033333,
                            "sampleIndex": 0
                        })),
                        "media_close" => Ok(Value::Null),
                        other => Err(format!("unexpected command {other}")),
                    }
                }));
                NativeResourceMaterializer::with_codec(
                    MediaSourceCatalog::Live(host),
                    codec,
                    state,
                    "session-switch",
                    media_is_video,
                    "render:session-switch",
                    "render",
                )
            }
        };

        let build_video_doc = |provider_id: &str| -> ProjectDocument {
            let mut raw = serde_json::to_value(document()).expect("serialize base doc");
            raw["providers"] = serde_json::json!({
                "runtime.media.codec/v1": {
                    "providerId": provider_id,
                    "capabilityVersion": "v1"
                },
                "runtime.gpu.device/v1": {
                    "providerId": provider_id,
                    "capabilityVersion": "v1"
                }
            });
            serde_json::from_value(raw).expect("deserialize provider-bound video doc")
        };

        let sample_textures = vec![rimecut_timeline::SceneFrameTexture {
            id: "source:el-1".into(),
            kind: "video".into(),
            occurrence_id: "main/el-1".into(),
            media_id: Some("clip".into()),
            source_time: Some(serde_json::json!(0.0)),
            local_time: 0,
            width: 640,
            height: 360,
            params: serde_json::Map::new(),
            recipe: None,
            scene: None,
        }];
        let sample_frame = compositor::FrameDescriptor {
            width: 640,
            height: 360,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: Vec::new(),
            time: 0.0,
            frame_index: 0,
        };

        // 1. Render frame 0 through Provider A.
        let doc_a = build_video_doc("com.acme.provider-a");
        let sig_a = media_signature(&doc_a);
        let (_, media_is_video_a) = document_scene_media(&doc_a, 640, 360);

        let provider_a = doc_a
            .providers
            .get("runtime.media.codec/v1")
            .map(|s| s.provider_id.as_str());
        let plugin_a = resolve_plugin(provider_a).expect("resolve provider A");
        assert_eq!(plugin_a, "plugin-a");

        let resources_a = driver
            .session_resources_with_builder(
                &sig_a,
                provider_a,
                &plugin_a,
                "session-switch",
                make_builder(
                    events.clone(),
                    host.clone(),
                    render_state.clone(),
                    media_is_video_a.clone(),
                ),
            )
            .await
            .expect("resources A");
        let mut frame_a = sample_frame.clone();
        let mut report_a = MaterializeReport::default();
        resources_a
            .materializer
            .materialize_into(&sample_textures, &mut frame_a, &mut report_a)
            .await
            .expect("materialize on A");
        resources_a.finish_frame(&report_a);

        // Same provider + same media reuses the cached materializer without closing A.
        let resources_a_reused = driver
            .session_resources_with_builder(
                &sig_a,
                provider_a,
                &plugin_a,
                "session-switch",
                make_builder(
                    events.clone(),
                    host.clone(),
                    render_state.clone(),
                    media_is_video_a,
                ),
            )
            .await
            .expect("reuse A");
        assert!(Arc::ptr_eq(&resources_a, &resources_a_reused));
        drop(resources_a);
        drop(resources_a_reused);

        // 2. Switch the SAME session to Provider B without changing `document.media`.
        let doc_b = build_video_doc("com.acme.provider-b");
        let sig_b = media_signature(&doc_b);
        assert_eq!(
            sig_a, sig_b,
            "media_signature stays identical across provider switches"
        );
        let (_, media_is_video_b) = document_scene_media(&doc_b, 640, 360);
        let provider_b = doc_b
            .providers
            .get("runtime.media.codec/v1")
            .map(|s| s.provider_id.as_str());
        let plugin_b = resolve_plugin(provider_b).expect("resolve provider B");
        assert_eq!(plugin_b, "plugin-b");

        let resources_b = driver
            .session_resources_with_builder(
                &sig_b,
                provider_b,
                &plugin_b,
                "session-switch",
                make_builder(
                    events.clone(),
                    host.clone(),
                    render_state.clone(),
                    media_is_video_b,
                ),
            )
            .await
            .expect("resources B");
        let mut frame_b = sample_frame;
        let mut report_b = MaterializeReport::default();
        resources_b
            .materializer
            .materialize_into(&sample_textures, &mut frame_b, &mut report_b)
            .await
            .expect("materialize on B");
        resources_b.finish_frame(&report_b);

        let recorded = events.lock().clone();
        let close_a_idx = recorded
            .iter()
            .position(|entry| entry.starts_with("plugin-a:media_close:"))
            .expect("Provider A's open media must be closed on provider switch");
        let open_b_idx = recorded
            .iter()
            .position(|entry| entry.starts_with("plugin-b:media_open:"))
            .expect("subsequent render must open media on Provider B");
        assert!(
            close_a_idx < open_b_idx,
            "Provider A must be disposed before Provider B opens media: {recorded:?}"
        );
        assert!(
            recorded
                .iter()
                .any(|entry| entry.starts_with("plugin-b:media_decode_frame:")),
            "subsequent render must decode on Provider B: {recorded:?}"
        );
        assert!(
            recorded[open_b_idx..]
                .iter()
                .all(|entry| !entry.starts_with("plugin-a:")),
            "Provider A must receive zero calls after switching to Provider B: {recorded:?}"
        );

        driver
            .dispose_session("session-switch")
            .await
            .expect("dispose session");
    }
}
