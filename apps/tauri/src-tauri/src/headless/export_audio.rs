//! Job-scoped WebView audio PCM transport for native video export.
//!
//! The native-codec ABI accepts host-mixed interleaved `f32` PCM envelopes
//! (`RCA1`) through `export_feed_audio_binary_v1`, while timeline audio
//! decoding, retiming, volume keyframes and mastering run in the shared Web
//! Audio `WindowedAudioMixer` on the owning WebView page. When the frontend
//! binds a host audio source for an export job, scheduled `ExportStep::AudioWindow`
//! intervals request the exact sample window from that WebView and forward the
//! validated `RCA1` envelope into the native encoder. Without a bound host
//! audio source (or when the native encoder advertises `audioMux: false`),
//! export retains the structured `public-web` fallback diagnostic.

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

const RCA1_MAGIC: &[u8; 4] = b"RCA1";
const RCA1_VERSION: u32 = 1;
const RCA1_HEADER_BYTES: usize = 20;
const RCA1_MAX_CHANNELS: u32 = 8;
const RCA1_MAX_SAMPLE_RATE: u32 = 384_000;

pub type ExportAudioDispatch = Arc<
    dyn Fn(
            ExportAudioWindowRequest,
        ) -> Pin<Box<dyn Future<Output = Result<(), EngineError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAudioWindowRequest {
    pub request_id: String,
    pub session_id: String,
    pub job_id: String,
    pub start_sample: u64,
    pub sample_count: u64,
    pub sample_rate: u32,
}

struct RegisteredAudioJob {
    session_id: String,
    channels: u32,
    dispatch: ExportAudioDispatch,
}

struct PendingAudioWindow {
    session_id: String,
    job_id: String,
    expected_sample_count: u32,
    expected_sample_rate: u32,
    tx: oneshot::Sender<Result<Vec<u8>, EngineError>>,
}

#[derive(Default)]
pub struct ExportAudioBridge {
    next_id: AtomicU64,
    jobs: Mutex<HashMap<String, RegisteredAudioJob>>,
    pending: Mutex<HashMap<String, PendingAudioWindow>>,
}

impl ExportAudioBridge {
    pub fn bind(
        &self,
        session_id: impl Into<String>,
        job_id: impl Into<String>,
        channels: u32,
        dispatch: ExportAudioDispatch,
    ) -> Result<(), EngineError> {
        if channels == 0 || channels > RCA1_MAX_CHANNELS {
            return Err(EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                format!("export audio channel count {channels} is outside 1..={RCA1_MAX_CHANNELS}"),
            ));
        }
        let job_id = job_id.into();
        let mut jobs = self.jobs.lock();
        if jobs.contains_key(&job_id) {
            return Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("export audio bridge is already bound for job {job_id}"),
            ));
        }
        jobs.insert(
            job_id,
            RegisteredAudioJob {
                session_id: session_id.into(),
                channels,
                dispatch,
            },
        );
        Ok(())
    }

    pub fn channels_for_job(&self, job_id: &str) -> Option<u32> {
        self.jobs.lock().get(job_id).map(|entry| entry.channels)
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
                    "export audio bridge closed before sample window completed",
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
                    "export audio session closed before sample window completed",
                )));
            }
        }
    }

    pub async fn request_window(
        &self,
        session_id: &str,
        job_id: &str,
        start_sample: u64,
        sample_count: u64,
        sample_rate: u32,
    ) -> Result<Vec<u8>, EngineError> {
        let expected_sample_count = u32::try_from(sample_count).map_err(|_| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                "scheduled audio window sample count exceeds 32-bit RCA1 limit",
            )
        })?;
        let dispatch = {
            let jobs = self.jobs.lock();
            let job = jobs.get(job_id).ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    format!("no host export audio source is bound for job {job_id}"),
                )
            })?;
            if job.session_id != session_id {
                return Err(EngineError::new(
                    EngineErrorCode::SessionInvalid,
                    "export audio request session does not match bound job owner",
                ));
            }
            job.dispatch.clone()
        };
        let id = format!(
            "audio-req-{}",
            self.next_id.fetch_add(1, Ordering::Relaxed) + 1
        );
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(
            id.clone(),
            PendingAudioWindow {
                session_id: session_id.to_owned(),
                job_id: job_id.to_owned(),
                expected_sample_count,
                expected_sample_rate: sample_rate,
                tx,
            },
        );
        let request = ExportAudioWindowRequest {
            request_id: id.clone(),
            session_id: session_id.to_owned(),
            job_id: job_id.to_owned(),
            start_sample,
            sample_count,
            sample_rate,
        };
        if let Err(error) = dispatch(request).await {
            self.pending.lock().remove(&id);
            return Err(error);
        }
        rx.await.map_err(|_| {
            EngineError::new(
                EngineErrorCode::ExportCancelled,
                "export audio completion channel dropped",
            )
        })?
    }

    pub fn complete(
        &self,
        session_id: &str,
        job_id: &str,
        request_id: &str,
        outcome: Result<Vec<u8>, String>,
    ) -> Result<(), EngineError> {
        let mut pending = self.pending.lock();
        let entry = pending.get(request_id).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "unknown export audio window request",
            )
        })?;
        if entry.session_id != session_id || entry.job_id != job_id {
            return Err(EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "export audio completion does not match the owning session or job",
            ));
        }
        let expected_samples = entry.expected_sample_count;
        let expected_rate = entry.expected_sample_rate;
        let validated = match outcome {
            Ok(bytes) => {
                validate_rca1_envelope(&bytes, expected_rate, expected_samples)?;
                Ok(bytes)
            }
            Err(message) => Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("host export audio rendering failed: {message}"),
            )),
        };
        if let Some(entry) = pending.remove(request_id) {
            let _ = entry.tx.send(validated);
        }
        Ok(())
    }
}

pub fn validate_rca1_envelope(
    payload: &[u8],
    expected_sample_rate: u32,
    expected_sample_count: u32,
) -> Result<(), EngineError> {
    let invalid = |message: String| EngineError::new(EngineErrorCode::HostMessageInvalid, message);
    if payload.len() < RCA1_HEADER_BYTES {
        return Err(invalid("RCA1 audio payload is too short".into()));
    }
    if &payload[..4] != RCA1_MAGIC {
        return Err(invalid("RCA1 audio payload has invalid magic".into()));
    }
    let read_u32 = |offset: usize| -> Result<u32, EngineError> {
        let bytes: [u8; 4] = payload
            .get(offset..offset + 4)
            .and_then(|slice| slice.try_into().ok())
            .ok_or_else(|| invalid("RCA1 header is truncated".into()))?;
        Ok(u32::from_le_bytes(bytes))
    };
    let version = read_u32(4)?;
    if version != RCA1_VERSION {
        return Err(invalid(format!("unsupported RCA1 version {version}")));
    }
    let sample_rate = read_u32(8)?;
    let channels = read_u32(12)?;
    let sample_count = read_u32(16)?;
    if sample_rate == 0 || sample_rate > RCA1_MAX_SAMPLE_RATE {
        return Err(invalid("RCA1 sample rate is out of bounds".into()));
    }
    if sample_rate != expected_sample_rate {
        return Err(invalid(format!(
            "RCA1 sample rate {sample_rate} does not match scheduled rate {expected_sample_rate}"
        )));
    }
    if channels == 0 || channels > RCA1_MAX_CHANNELS {
        return Err(invalid("RCA1 channel count is out of bounds".into()));
    }
    if sample_count != expected_sample_count {
        return Err(invalid(format!(
            "RCA1 sample count {sample_count} does not match scheduled count {expected_sample_count}"
        )));
    }
    if sample_count > sample_rate {
        return Err(invalid(
            "RCA1 sample count exceeds one-second packet cap".into(),
        ));
    }
    let expected_bytes = (sample_count as usize)
        .checked_mul(channels as usize)
        .and_then(|values| values.checked_mul(std::mem::size_of::<f32>()))
        .and_then(|pcm| pcm.checked_add(RCA1_HEADER_BYTES))
        .ok_or_else(|| invalid("RCA1 byte length overflow".into()))?;
    if payload.len() != expected_bytes {
        return Err(invalid(format!(
            "RCA1 payload length {} does not match header expectation {expected_bytes}",
            payload.len()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_rca1(sample_rate: u32, channels: u32, interleaved: &[f32]) -> Vec<u8> {
        let sample_count = interleaved.len() as u32 / channels.max(1);
        let mut out = Vec::with_capacity(RCA1_HEADER_BYTES + interleaved.len() * 4);
        out.extend_from_slice(RCA1_MAGIC);
        out.extend_from_slice(&RCA1_VERSION.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_count.to_le_bytes());
        for value in interleaved {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out
    }

    #[tokio::test]
    async fn bridge_delivers_validated_rca1_packets_and_rejects_foreign_completions() {
        let bridge = Arc::new(ExportAudioBridge::default());
        let bridge_for_dispatch = bridge.clone();
        bridge
            .bind(
                "sess-1",
                "job-1",
                2,
                Arc::new(move |req| {
                    let bridge = bridge_for_dispatch.clone();
                    Box::pin(async move {
                        let foreign = bridge.complete(
                            "sess-other",
                            &req.job_id,
                            &req.request_id,
                            Ok(build_rca1(req.sample_rate, 2, &[0.1, -0.1, 0.2, -0.2])),
                        );
                        assert!(foreign.is_err(), "foreign session must be rejected");
                        bridge.complete(
                            &req.session_id,
                            &req.job_id,
                            &req.request_id,
                            Ok(build_rca1(req.sample_rate, 2, &[0.1, -0.1, 0.2, -0.2])),
                        )
                    })
                }),
            )
            .expect("bind");
        assert_eq!(bridge.channels_for_job("job-1"), Some(2));
        let packet = bridge
            .request_window("sess-1", "job-1", 0, 2, 44_100)
            .await
            .expect("audio window");
        assert_eq!(packet.len(), RCA1_HEADER_BYTES + 4 * 4);
        bridge.unbind_job("job-1");
        assert_eq!(bridge.channels_for_job("job-1"), None);
    }

    #[test]
    fn rca1_validation_checks_rate_count_and_size() {
        let ok = build_rca1(48_000, 2, &[0.0, 0.5, -0.5, 1.0]);
        assert!(validate_rca1_envelope(&ok, 48_000, 2).is_ok());
        assert!(validate_rca1_envelope(&ok, 44_100, 2).is_err());
        assert!(validate_rca1_envelope(&ok, 48_000, 3).is_err());
        assert!(validate_rca1_envelope(&ok[..ok.len() - 1], 48_000, 2).is_err());
    }
}
