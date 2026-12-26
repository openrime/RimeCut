//! Job-scoped WebView scene-frame preparation bridge for native video export.
//!
//! Plain timelines run entirely in Rust (`NativeExportDriver` +
//! `NativeResourceMaterializer`). When an export frame requires host plugin
//! contributions or host-materialized assets (panorama Direct/Adaptive
//! stitching, gyro stabilization, effects, pixel masks, gauges, stickers,
//! background blur), the driver requests that frame from the owning WebView
//! through this bridge.
//!
//! Pixel bytes never cross this IPC boundary: video frames decode directly
//! onto the shared host GPU via `native-codec` (`media_decode_frame`),
//! host-only bitmaps upload through the existing binary texture endpoint, and
//! only the lightweight `PortablePreparedFrame` descriptor crosses JSON IPC.

use parking_lot::Mutex;
use rimecut_headless::{EngineError, EngineErrorCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tokio::sync::oneshot;

pub type ExportFrameDispatch = Arc<
    dyn Fn(ExportFrameRequest) -> Pin<Box<dyn Future<Output = Result<(), EngineError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFrameRequest {
    pub request_id: String,
    pub session_id: String,
    pub job_id: String,
    pub frame_index: i64,
    pub ticks: i64,
    pub pts_us: i64,
    pub width: u32,
    pub height: u32,
    pub position_scale: f64,
}

struct RegisteredFrameJob {
    session_id: String,
    dispatch: ExportFrameDispatch,
}

struct PendingExportFrame<P> {
    session_id: String,
    job_id: String,
    tx: oneshot::Sender<Result<P, EngineError>>,
}

pub struct PendingFrameTicket<P = super::PortablePreparedFrame> {
    rx: oneshot::Receiver<Result<P, EngineError>>,
}

impl<P> PendingFrameTicket<P> {
    pub async fn wait(self) -> Result<P, EngineError> {
        self.rx.await.map_err(|_| {
            EngineError::new(
                EngineErrorCode::ExportCancelled,
                "export frame completion channel dropped",
            )
        })?
    }
}

pub struct ExportFrameBridge<P = super::PortablePreparedFrame> {
    next_id: AtomicU64,
    jobs: Mutex<HashMap<String, RegisteredFrameJob>>,
    pending: Mutex<HashMap<String, PendingExportFrame<P>>>,
}

impl<P> Default for ExportFrameBridge<P> {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            jobs: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
        }
    }
}

impl<P: Send + 'static> ExportFrameBridge<P> {
    pub fn bind(
        &self,
        session_id: impl Into<String>,
        job_id: impl Into<String>,
        dispatch: ExportFrameDispatch,
    ) -> Result<(), EngineError> {
        let job_id = job_id.into();
        let mut jobs = self.jobs.lock();
        if jobs.contains_key(&job_id) {
            return Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("export frame bridge is already bound for job {job_id}"),
            ));
        }
        jobs.insert(
            job_id,
            RegisteredFrameJob {
                session_id: session_id.into(),
                dispatch,
            },
        );
        Ok(())
    }

    pub fn is_bound(&self, job_id: &str) -> bool {
        self.jobs.lock().contains_key(job_id)
    }

    pub fn unbind_job(&self, job_id: &str) {
        self.jobs.lock().remove(job_id);
        let mut pending = self.pending.lock();
        let doomed: Vec<String> = pending
            .iter()
            .filter(|(_, entry)| entry.job_id == job_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in doomed {
            if let Some(entry) = pending.remove(&id) {
                let _ = entry.tx.send(Err(EngineError::new(
                    EngineErrorCode::ExportCancelled,
                    "export frame bridge closed before frame preparation completed",
                )));
            }
        }
    }

    pub fn unbind_session(&self, session_id: &str) {
        self.jobs
            .lock()
            .retain(|_, entry| entry.session_id != session_id);
        let mut pending = self.pending.lock();
        let doomed: Vec<String> = pending
            .iter()
            .filter(|(_, entry)| entry.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in doomed {
            if let Some(entry) = pending.remove(&id) {
                let _ = entry.tx.send(Err(EngineError::new(
                    EngineErrorCode::SessionInvalid,
                    "export frame session closed before frame preparation completed",
                )));
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn dispatch_frame(
        &self,
        session_id: &str,
        job_id: &str,
        frame_index: i64,
        ticks: i64,
        pts_us: i64,
        width: u32,
        height: u32,
        position_scale: f64,
    ) -> Result<PendingFrameTicket<P>, EngineError> {
        let dispatch = {
            let jobs = self.jobs.lock();
            let job = jobs.get(job_id).ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    format!("no host export frame bridge is bound for job {job_id}"),
                )
            })?;
            if job.session_id != session_id {
                return Err(EngineError::new(
                    EngineErrorCode::SessionInvalid,
                    "export frame request session does not match bound job owner",
                ));
            }
            job.dispatch.clone()
        };
        let id = format!(
            "frame-req-{}",
            self.next_id.fetch_add(1, Ordering::Relaxed) + 1
        );
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(
            id.clone(),
            PendingExportFrame {
                session_id: session_id.to_owned(),
                job_id: job_id.to_owned(),
                tx,
            },
        );
        let request = ExportFrameRequest {
            request_id: id.clone(),
            session_id: session_id.to_owned(),
            job_id: job_id.to_owned(),
            frame_index,
            ticks,
            pts_us,
            width,
            height,
            position_scale,
        };
        if let Err(error) = dispatch(request).await {
            self.pending.lock().remove(&id);
            return Err(error);
        }
        Ok(PendingFrameTicket { rx })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn request_frame(
        &self,
        session_id: &str,
        job_id: &str,
        frame_index: i64,
        ticks: i64,
        pts_us: i64,
        width: u32,
        height: u32,
        position_scale: f64,
    ) -> Result<P, EngineError> {
        self.dispatch_frame(
            session_id,
            job_id,
            frame_index,
            ticks,
            pts_us,
            width,
            height,
            position_scale,
        )
        .await?
        .wait()
        .await
    }

    pub fn complete(
        &self,
        session_id: &str,
        job_id: &str,
        request_id: &str,
        outcome: Result<P, String>,
    ) -> Result<(), EngineError> {
        let mut pending = self.pending.lock();
        let entry = pending.get(request_id).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "unknown export frame request",
            )
        })?;
        if entry.session_id != session_id || entry.job_id != job_id {
            return Err(EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "export frame completion does not match the owning session or job",
            ));
        }
        let result = match outcome {
            Ok(payload) => Ok(payload),
            Err(message) => Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("host export frame preparation failed: {message}"),
            )),
        };
        if let Some(entry) = pending.remove(request_id) {
            let _ = entry.tx.send(result);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[tokio::test]
    async fn bridge_delivers_prepared_frames_and_rejects_foreign_completions() {
        let bridge = Arc::new(ExportFrameBridge::<Value>::default());
        let bridge_for_dispatch = bridge.clone();
        bridge
            .bind(
                "sess-1",
                "job-1",
                Arc::new(move |req| {
                    let bridge = bridge_for_dispatch.clone();
                    Box::pin(async move {
                        let foreign = bridge.complete(
                            "sess-other",
                            &req.job_id,
                            &req.request_id,
                            Ok(json!({ "frame": {}, "textures": [] })),
                        );
                        assert!(foreign.is_err(), "foreign session must be rejected");
                        bridge.complete(
                            &req.session_id,
                            &req.job_id,
                            &req.request_id,
                            Ok(json!({
                                "frame": { "width": req.width, "height": req.height, "items": [] },
                                "textures": []
                            })),
                        )
                    })
                }),
            )
            .expect("bind");
        assert!(bridge.is_bound("job-1"));
        let payload = bridge
            .request_frame("sess-1", "job-1", 0, 4_000, 33_333, 3840, 1920, 2.0)
            .await
            .expect("prepared frame");
        assert_eq!(payload["frame"]["width"], 3840);
        assert_eq!(payload["frame"]["height"], 1920);
        bridge.unbind_job("job-1");
        assert!(!bridge.is_bound("job-1"));
    }

    #[tokio::test]
    async fn unbind_job_cancels_in_flight_frame_request() {
        let bridge = Arc::new(ExportFrameBridge::<Value>::default());
        let bridge_for_dispatch = bridge.clone();
        bridge
            .bind(
                "sess-1",
                "job-cancel",
                Arc::new(move |req| {
                    let bridge = bridge_for_dispatch.clone();
                    Box::pin(async move {
                        bridge.unbind_job(&req.job_id);
                        Ok(())
                    })
                }),
            )
            .expect("bind");
        let error = bridge
            .request_frame("sess-1", "job-cancel", 0, 0, 0, 1920, 1080, 1.0)
            .await
            .expect_err("unbind cancels pending frame");
        assert_eq!(error.code, EngineErrorCode::ExportCancelled);
    }
}
