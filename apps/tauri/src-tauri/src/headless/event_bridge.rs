//! Session event bridge. Pushes SessionEvents into a per-session queue for
//! drain fallback and emits them through Tauri's global event bus so the
//! Web adapter can consume them via `@tauri-apps/api/event::listen`.
use parking_lot::Mutex;
use rimecut_headless::SessionEvent;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Runtime};

const FALLBACK_QUEUE_CAPACITY: usize = 256;

pub struct EventBridge {
    queues: Mutex<HashMap<String, VecDeque<SessionEvent>>>,
    emitter: Mutex<Option<Box<dyn EventEmitter>>>,
}

impl EventBridge {
    pub fn new() -> Self {
        Self {
            queues: Mutex::new(HashMap::new()),
            emitter: Mutex::new(None),
        }
    }

    pub fn attach<R: Runtime>(&self, app: AppHandle<R>) {
        *self.emitter.lock() = Some(Box::new(app));
    }

    pub fn create(&self, session_id: &str) {
        self.queues
            .lock()
            .insert(session_id.to_string(), VecDeque::new());
    }

    pub fn push(&self, session_id: &str, event: SessionEvent) {
        if let Some(emitter) = self.emitter.lock().as_ref() {
            if emitter
                .emit(
                    session_id,
                    SessionEventEnvelope {
                        session_id: session_id.into(),
                        event: event.clone(),
                    },
                )
                .is_ok()
            {
                return;
            }
        }
        if let Some(queue) = self.queues.lock().get_mut(session_id) {
            if queue.len() == FALLBACK_QUEUE_CAPACITY {
                queue.pop_front();
            }
            queue.push_back(event);
        }
    }

    pub fn drain(&self, session_id: &str) -> Vec<SessionEvent> {
        self.queues
            .lock()
            .get_mut(session_id)
            .map(|q| q.drain(..).collect())
            .unwrap_or_default()
    }

    pub fn remove(&self, session_id: &str) {
        self.queues.lock().remove(session_id);
    }
}

impl Default for EventBridge {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize, Clone)]
pub struct SessionEventEnvelope {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub event: SessionEvent,
}

trait EventEmitter: Send + Sync {
    fn emit(&self, session_id: &str, envelope: SessionEventEnvelope) -> Result<(), String>;
}

impl<R: Runtime> EventEmitter for AppHandle<R> {
    fn emit(&self, session_id: &str, envelope: SessionEventEnvelope) -> Result<(), String> {
        Emitter::emit(self, &event_name(session_id), envelope).map_err(|error| error.to_string())
    }
}

pub fn event_name(session_id: &str) -> String {
    format!("rimecut:headless:session:{session_id}")
}

pub fn listener_for(
    bridge: Arc<EventBridge>,
    session_id: String,
) -> rimecut_headless::SessionListener {
    Arc::new(move |event| bridge.push(&session_id, event))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_headless::SessionLifecycleState;

    #[test]
    fn fallback_queue_is_bounded_and_keeps_newest_events() {
        let bridge = EventBridge::new();
        bridge.create("s");
        for _ in 0..(FALLBACK_QUEUE_CAPACITY + 10) {
            bridge.push(
                "s",
                SessionEvent::StateChanged {
                    next: SessionLifecycleState::Ready,
                },
            );
        }
        assert_eq!(bridge.drain("s").len(), FALLBACK_QUEUE_CAPACITY);
    }
}
