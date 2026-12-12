//! Host execution boundary for a Session's evaluated frames.
//!
//! Implementations materialize public Rust descriptors with their existing GPU
//! or explicit fallback device. A returned handle owns a real retained resource;
//! the Session releases it before the driver/provider is disposed. Pixel storage
//! and device objects never enter the serializable handle contract.

use crate::{BoxedFuture, FrameResult, ProjectDocument, SessionRenderRequest};

pub trait SessionRenderDriver: Send + Sync {
    /// Evaluate/materialize from this immutable document revision. Handles must
    /// be fresh, session-qualified, and valid until release_frame is acknowledged.
    /// A failed operation must release resources it has not returned to Session.
    fn render<'a>(
        &'a self,
        document: &'a ProjectDocument,
        request: &'a SessionRenderRequest,
    ) -> BoxedFuture<'a, Vec<FrameResult>>;

    fn release_frame<'a>(&'a self, session_id: &'a str, frame_id: &'a str) -> BoxedFuture<'a, ()>;

    /// Called after all owned frames have been released and before provider
    /// leases are disposed. The driver may be shared by multiple Sessions.
    fn dispose_session<'a>(&'a self, session_id: &'a str) -> BoxedFuture<'a, ()>;
}
