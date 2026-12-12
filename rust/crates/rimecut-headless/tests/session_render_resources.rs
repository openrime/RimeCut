use parking_lot::Mutex;
use rimecut_headless::{
    BoxedFuture, EngineError, EngineErrorCode, FrameResult, HeadlessEngine, InMemoryEngineOptions,
    InMemoryHeadlessEngine, OpaqueFrameHandle, ProjectDocument, RenderSurfaceDescriptor,
    SessionOpenOptions, SessionRenderDriver, SessionRenderRequest,
};
use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

#[derive(Default)]
struct RasterFrameProvider {
    next: AtomicU64,
    buffers: Mutex<HashMap<String, Vec<u8>>>,
    disposed_sessions: Mutex<HashSet<String>>,
}

impl SessionRenderDriver for RasterFrameProvider {
    fn render<'a>(
        &'a self,
        document: &'a ProjectDocument,
        request: &'a SessionRenderRequest,
    ) -> BoxedFuture<'a, Vec<FrameResult>> {
        Box::pin(async move {
            let color = document
                .render_settings
                .as_ref()
                .and_then(|settings| settings.background["color"].as_str())
                .ok_or_else(|| {
                    EngineError::new(EngineErrorCode::RenderFailed, "background color missing")
                })?;
            let pixels = compositor::rasterizer::TextureRasterizer::rasterize_solid_color(
                request.width,
                request.height,
                color,
            )
            .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))?;
            let id = format!(
                "{}:render:{}",
                request.session_id,
                self.next.fetch_add(1, Ordering::Relaxed)
            );
            self.buffers.lock().insert(id.clone(), pixels);
            Ok(vec![FrameResult {
                handle: OpaqueFrameHandle {
                    frame_id: id.clone(),
                    owner_provider_id: "org.rimecut.test-raster".into(),
                    handle_kind: "in-process-rgba".into(),
                    handle_version: 1,
                    width: request.width,
                    height: request.height,
                    pts_us: request.time_us,
                    sample_index: 0,
                    lifetime_token: id,
                    compatible_capabilities: vec!["render.compositor/v1".into()],
                    gpu_interop: "explicit-cpu-fallback".into(),
                },
                capability: "render.compositor/v1".into(),
                provider_id: "org.rimecut.test-raster".into(),
                diagnostics: None,
            }])
        })
    }

    fn release_frame<'a>(&'a self, _session_id: &'a str, frame_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.buffers.lock().remove(frame_id);
            Ok(())
        })
    }

    fn dispose_session<'a>(&'a self, session_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.disposed_sessions.lock().insert(session_id.into());
            Ok(())
        })
    }
}

fn document() -> ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId":"render-resources", "schemaVersion":2,
        "revision":{"counter":0,"hash":"0".repeat(64)},
        "metadata":{"title":"Render","createdAtMs":0,"updatedAtMs":0,
            "host":{"platform":"rust-consumer","appVersion":"0.5.0"}},
        "providers":{}, "scenes":[],
        "timeline":{"durationMicroseconds":1000000,"frameRateNumerator":30,
            "frameRateDenominator":1,"sampleRate":48000,"channels":2},
        "renderSettings":{"width":2,"height":2,"background":{"type":"color","color":"#2468ac"}}
    }))
    .expect("valid render document")
}

fn request(session_id: &str) -> SessionRenderRequest {
    SessionRenderRequest {
        session_id: session_id.into(),
        surface_id: "preview".into(),
        scene_id: None,
        time_us: 0,
        width: 2,
        height: 2,
        render_payload: None,
        scale: None,
        sources: Vec::new(),
        cancelled: false,
    }
}

#[tokio::test]
async fn session_owns_real_raster_resources_until_release_or_disposal() {
    let provider = Arc::new(RasterFrameProvider::default());
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        render_driver: Some(provider.clone()),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("session");
    let session_id = session.describe().session_id;
    session
        .attach_surface(RenderSurfaceDescriptor {
            surface_id: "preview".into(),
            kind: "headless-texture".into(),
            width: 2,
            height: 2,
            version: 1,
        })
        .await
        .expect("surface");
    let rendered = session
        .render(request(&session_id))
        .await
        .expect("real raster frame");
    assert_eq!(rendered.frames.len(), 1);
    let frame_id = &rendered.frames[0].handle.frame_id;
    assert_eq!(
        provider.buffers.lock().get(frame_id).expect("live pixels"),
        &vec![0x24, 0x68, 0xac, 255].repeat(4)
    );
    assert_eq!(
        rendered.revision,
        session.snapshot().await.expect("snapshot").revision
    );
    session.release_frame(frame_id).await.expect("release");
    assert!(!provider.buffers.lock().contains_key(frame_id));
    session
        .release_frame(frame_id)
        .await
        .expect("idempotent release");
    let retained = session
        .render(request(&session_id))
        .await
        .expect("next frame");
    let retained_id = &retained.frames[0].handle.frame_id;
    assert!(provider.buffers.lock().contains_key(retained_id));
    session
        .dispose()
        .await
        .expect("dispose drains render resources");
    assert!(!provider.buffers.lock().contains_key(retained_id));
    assert!(provider.disposed_sessions.lock().contains(&session_id));
}

#[tokio::test]
async fn session_without_a_render_provider_fails_instead_of_returning_empty_success() {
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("session");
    session
        .attach_surface(RenderSurfaceDescriptor {
            surface_id: "preview".into(),
            kind: "headless-texture".into(),
            width: 2,
            height: 2,
            version: 1,
        })
        .await
        .expect("surface");
    let error = session
        .render(request(&session.describe().session_id))
        .await
        .expect_err("no renderer");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert_eq!(
        session.describe().state,
        rimecut_headless::SessionLifecycleState::Ready
    );
    session.dispose().await.expect("dispose");
}
