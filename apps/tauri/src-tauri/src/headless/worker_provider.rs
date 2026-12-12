//! Session-scoped forwarding of catalog leases to their owning render Worker.
use parking_lot::Mutex;
use rimecut_headless::{
    EngineError, EngineErrorCode, ProviderAcquireContext, ProviderCatalog,
    ProviderDefinitionDescriptor, ProviderLease,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tokio::sync::oneshot;

pub type Dispatch = Arc<
    dyn Fn(WorkerProviderRequest) -> Pin<Box<dyn Future<Output = Result<(), EngineError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerProviderRequest {
    pub request_id: String,
    pub session_id: String,
    pub lease_id: String,
    pub descriptor: ProviderDefinitionDescriptor,
    pub operation: String,
}
struct Pending {
    session_id: String,
    tx: oneshot::Sender<Option<EngineError>>,
}
type Identity = (String, String);
type SessionIdentity = (String, String, String);
#[derive(Default)]
pub struct WorkerProviderBridge {
    next_id: AtomicU64,
    dispatchers: Mutex<HashMap<String, Dispatch>>,
    pending: Mutex<HashMap<String, Pending>>,
    registered: Mutex<HashMap<Identity, ProviderDefinitionDescriptor>>,
    registrations: Mutex<HashSet<SessionIdentity>>,
}
impl WorkerProviderBridge {
    pub fn bind(&self, session_id: impl Into<String>, dispatch: Dispatch) {
        self.dispatchers.lock().insert(session_id.into(), dispatch);
    }
    pub fn unbind(&self, session_id: &str) {
        let mut dispatchers = self.dispatchers.lock();
        dispatchers.remove(session_id);
        self.registrations
            .lock()
            .retain(|(session, _, _)| session != session_id);
        let mut pending = self.pending.lock();
        let doomed: Vec<_> = pending
            .iter()
            .filter(|(_, p)| p.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in doomed {
            if let Some(p) = pending.remove(&id) {
                let _ = p.tx.send(Some(EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "worker provider disappeared",
                )));
            }
        }
    }
    pub fn complete(
        &self,
        session_id: &str,
        request_id: &str,
        error: Option<EngineError>,
    ) -> Result<(), EngineError> {
        let mut requests = self.pending.lock();
        let pending = requests.get(request_id).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "unknown worker provider request",
            )
        })?;
        if pending.session_id != session_id {
            return Err(EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                "worker provider request belongs to another session",
            ));
        }
        if let Some(pending) = requests.remove(request_id) {
            let _ = pending.tx.send(error);
        }
        Ok(())
    }
    pub fn register_factories(
        self: &Arc<Self>,
        catalog: &ProviderCatalog,
        session_id: &str,
        descriptors: Vec<ProviderDefinitionDescriptor>,
    ) -> Result<(), EngineError> {
        let mut registered = self.registered.lock();
        let mut batch = HashMap::new();
        for descriptor in &descriptors {
            let key = (
                descriptor.capability.clone(),
                descriptor.provider_id.clone(),
            );
            if let Some(old) = registered.get(&key).or_else(|| batch.get(&key)) {
                if old != descriptor {
                    return Err(EngineError::new(
                        EngineErrorCode::HostMessageInvalid,
                        "worker provider descriptor changed",
                    ));
                }
            } else {
                batch.insert(key, descriptor.clone());
            }
        }
        let entries = batch
            .values()
            .filter(|descriptor| {
                descriptor.capability != "runtime.media.codec/v1"
                    && descriptor.capability != "runtime.gpu.device/v1"
            })
            .map(|descriptor| {
                let weak = Arc::downgrade(self);
                let factory_descriptor = descriptor.clone();
                let acquire: rimecut_headless::ProviderAcquireFn =
                    Arc::new(move |ctx: ProviderAcquireContext| {
                        let weak = weak.clone();
                        let descriptor = factory_descriptor.clone();
                        Box::pin(async move {
                            let bridge = weak.upgrade().ok_or_else(|| {
                                EngineError::new(
                                    EngineErrorCode::ProviderUnavailable,
                                    "Worker provider host released",
                                )
                            })?;
                            let session_id = ctx.session_id;
                            let key = (
                                session_id.clone(),
                                descriptor.capability.clone(),
                                descriptor.provider_id.clone(),
                            );
                            if !bridge.registrations.lock().contains(&key) {
                                return Err(EngineError::new(
                                    EngineErrorCode::ProviderUnavailable,
                                    "worker provider is not registered for this session",
                                ));
                            }
                            let lease_id = bridge
                                .request(session_id.clone(), "", descriptor.clone(), "acquire")
                                .await?;
                            Ok(Arc::new(WorkerLease {
                                bridge,
                                session_id,
                                lease_id,
                                descriptor,
                            }) as Arc<dyn ProviderLease>)
                        })
                    });
                (descriptor.clone(), acquire)
            })
            .collect();
        catalog.register_batch(entries)?;
        registered.extend(batch);
        let mut registrations = self.registrations.lock();
        for descriptor in descriptors {
            registrations.insert((
                session_id.to_owned(),
                descriptor.capability,
                descriptor.provider_id,
            ));
        }
        Ok(())
    }
    pub(crate) fn is_bound(&self, session_id: &str) -> bool {
        self.dispatchers.lock().contains_key(session_id)
    }
    pub(crate) async fn request(
        &self,
        session_id: String,
        lease_id: &str,
        descriptor: ProviderDefinitionDescriptor,
        operation: &str,
    ) -> Result<String, EngineError> {
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let lease_id = if lease_id.is_empty() {
            format!("{session_id}-{request_id}")
        } else {
            lease_id.to_owned()
        };
        let request = WorkerProviderRequest {
            request_id: request_id.clone(),
            session_id: session_id.clone(),
            lease_id: lease_id.clone(),
            descriptor,
            operation: operation.into(),
        };
        let (dispatch, rx) = {
            let dispatchers = self.dispatchers.lock();
            let dispatch = dispatchers.get(&session_id).cloned().ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "worker provider dispatcher unavailable",
                )
            })?;
            let (tx, rx) = oneshot::channel();
            self.pending
                .lock()
                .insert(request_id.clone(), Pending { session_id, tx });
            (dispatch, rx)
        };
        let mut guard = PendingGuard {
            bridge: self,
            request: request.clone(),
            dispatch: dispatch.clone(),
            completed: false,
        };
        dispatch(request).await?;
        let result = match rx.await {
            Ok(Some(error)) => {
                guard.completed = true;
                Err(error)
            }
            Ok(None) => {
                guard.completed = true;
                Ok(lease_id)
            }
            Err(_) => Err(EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                "worker provider dispatcher closed",
            )),
        };
        result
    }
}
struct WorkerLease {
    bridge: Arc<WorkerProviderBridge>,
    session_id: String,
    lease_id: String,
    descriptor: ProviderDefinitionDescriptor,
}
impl ProviderLease for WorkerLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        self.call("activate")
    }
    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        self.call("drain")
    }
    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        self.call("deactivate")
    }
    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        self.call("dispose")
    }
}
impl WorkerLease {
    fn call<'a>(&'a self, operation: &'static str) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.bridge
                .request(
                    self.session_id.clone(),
                    &self.lease_id,
                    self.descriptor.clone(),
                    operation,
                )
                .await
                .map(|_| ())
        })
    }
}
struct PendingGuard<'a> {
    bridge: &'a WorkerProviderBridge,
    request: WorkerProviderRequest,
    dispatch: Dispatch,
    completed: bool,
}
impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.bridge.pending.lock().remove(&self.request.request_id);
        // A queued dispose runs after a still-pending acquire on the Worker.
        // It reclaims the lease even if the original acknowledgement arrived late.
        if !self.completed && matches!(self.request.operation.as_str(), "acquire" | "activate") {
            let mut request = self.request.clone();
            request.request_id = format!("cleanup-{}", request.request_id);
            request.operation = "dispose".into();
            let dispatch = self.dispatch.clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = dispatch(request).await;
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn descriptor() -> ProviderDefinitionDescriptor {
        ProviderDefinitionDescriptor {
            provider_id: "org.rimecut.tracking-yolov8n".into(),
            capability: "compute.tracking.track/v1".into(),
            capability_version: "v1".into(),
            priority: "fallback".into(),
            platforms: vec!["windows".into()],
            compatibility: None,
        }
    }
    #[tokio::test]
    async fn foreign_completion_preserves_the_owning_request() {
        let bridge = Arc::new(WorkerProviderBridge::default());
        let weak = Arc::downgrade(&bridge);
        bridge.bind(
            "one",
            Arc::new(move |request| {
                let bridge = weak.upgrade().unwrap();
                Box::pin(async move {
                    assert!(bridge.complete("two", &request.request_id, None).is_err());
                    bridge.complete("one", &request.request_id, None)
                })
            }),
        );
        bridge
            .request("one".into(), "", descriptor(), "acquire")
            .await
            .unwrap();
        assert!(bridge.pending.lock().is_empty());
    }
    #[tokio::test]
    async fn registration_is_session_scoped_and_leases_forward_lifecycle() {
        let bridge = Arc::new(WorkerProviderBridge::default());
        let catalog = ProviderCatalog::new();
        bridge
            .register_factories(&catalog, "one", vec![descriptor()])
            .unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        for session in ["one", "two"] {
            let weak = Arc::downgrade(&bridge);
            let log = log.clone();
            bridge.bind(
                session,
                Arc::new(move |request| {
                    let bridge = weak.upgrade().unwrap();
                    let log = log.clone();
                    Box::pin(async move {
                        log.lock().push((
                            request.session_id.clone(),
                            request.lease_id.clone(),
                            request.operation,
                        ));
                        bridge.complete(&request.session_id, &request.request_id, None)
                    })
                }),
            );
        }
        let acquire = |session: &str| {
            catalog.acquire_one(
                ProviderAcquireContext {
                    session_id: session.into(),
                    platform: "windows".into(),
                },
                "compute.tracking.track/v1",
                "org.rimecut.tracking-yolov8n",
            )
        };
        assert!(acquire("two").await.is_err());
        bridge
            .register_factories(&catalog, "two", vec![descriptor()])
            .unwrap();
        let first = acquire("one").await.unwrap();
        let second = acquire("two").await.unwrap();
        first.activate().await.unwrap();
        first.drain().await.unwrap();
        first.deactivate().await.unwrap();
        first.dispose().await.unwrap();
        bridge.unbind("one");
        assert!(acquire("one").await.is_err());
        second.activate().await.unwrap();
        second.dispose().await.unwrap();
        assert_eq!(
            log.lock()
                .iter()
                .filter(|(session, _, _)| session == "one")
                .map(|(_, _, op)| op.as_str())
                .collect::<Vec<_>>(),
            ["acquire", "activate", "drain", "deactivate", "dispose"]
        );
        assert!(bridge.pending.lock().is_empty());
    }
    #[tokio::test]
    async fn generated_session_identity_prepares_worker_provider_before_open_and_reopen() {
        use rimecut_headless::{
            InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectDocument, SessionOpenOptions,
        };

        fn document(with_pin: bool) -> ProjectDocument {
            serde_json::from_value(serde_json::json!({
                "projectId": "worker-provider-regression",
                "schemaVersion": 2,
                "revision": { "counter": 0, "hash": "0000000000000000000000000000000000000000000000000000000000000000" },
                "metadata": {
                    "title": "Worker provider regression",
                    "createdAtMs": 0,
                    "updatedAtMs": 0,
                    "host": { "platform": "windows", "appVersion": "test" }
                },
                "providers": if with_pin { serde_json::json!({
                    "compute.tracking.track/v1": {
                        "providerId": "org.rimecut.tracking-yolov8n",
                        "capabilityVersion": "v1"
                    }
                }) } else { serde_json::json!({}) },
                "timeline": {
                    "durationMicroseconds": 1,
                    "frameRateNumerator": 30,
                    "frameRateDenominator": 1,
                    "sampleRate": 48000,
                    "channels": 2
                },
                "scenes": []
            })).expect("valid ProjectDocument fixture")
        }

        let provider = descriptor();
        let catalog = Arc::new(ProviderCatalog::new());
        let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
            provider_catalog: Some(catalog.clone()),
            platform: Some("windows".into()),
            ..Default::default()
        });
        let bridge = Arc::new(WorkerProviderBridge::default());
        let lifecycle = Arc::new(Mutex::new(Vec::<(String, String)>::new()));

        async fn open(
            engine: &InMemoryHeadlessEngine,
            bridge: &Arc<WorkerProviderBridge>,
            catalog: &ProviderCatalog,
            provider: &ProviderDefinitionDescriptor,
            lifecycle: &Arc<Mutex<Vec<(String, String)>>>,
            with_pin: bool,
        ) -> Result<Arc<dyn rimecut_headless::HeadlessSession>, EngineError> {
            let bridge = bridge.clone();
            let catalog = catalog;
            let provider = provider.clone();
            let lifecycle = lifecycle.clone();
            engine
                .open_session_with_prepare(
                    SessionOpenOptions {
                        document: document(with_pin),
                        user_providers: Default::default(),
                    },
                    move |session_id| {
                        let log = lifecycle.clone();
                        let bridge_weak = Arc::downgrade(&bridge);
                        bridge.register_factories(&catalog, session_id, vec![provider])?;
                        bridge.bind(
                            session_id,
                            Arc::new(move |request| {
                                let log = log.clone();
                                let bridge =
                                    bridge_weak.upgrade().expect("bridge lives through request");
                                Box::pin(async move {
                                    log.lock().push((
                                        request.session_id.clone(),
                                        request.operation.clone(),
                                    ));
                                    bridge.complete(&request.session_id, &request.request_id, None)
                                })
                            }),
                        );
                        Ok(())
                    },
                )
                .await
        }

        let authored = open(&engine, &bridge, &catalog, &provider, &lifecycle, true)
            .await
            .unwrap();
        let authored_id = authored.describe().session_id;
        assert_eq!(
            authored.describe().providers[&provider.capability].provider_id,
            provider.provider_id
        );
        assert_eq!(
            lifecycle.lock().as_slice(),
            [
                (authored_id.clone(), "acquire".into()),
                (authored_id.clone(), "activate".into()),
            ]
        );
        authored.dispose().await.unwrap();
        bridge.unbind(&authored_id);

        lifecycle.lock().clear();
        let regular = open(&engine, &bridge, &catalog, &provider, &lifecycle, false)
            .await
            .unwrap();
        let regular_id = regular.describe().session_id;
        regular
            .select_provider(rimecut_headless::SelectProviderRequest {
                capability: provider.capability.clone(),
                selection: rimecut_headless::ProviderSelection {
                    provider_id: provider.provider_id.clone(),
                    capability_version: "v1".into(),
                    config: None,
                    extra: Default::default(),
                },
            })
            .await
            .unwrap();
        assert_eq!(
            lifecycle
                .lock()
                .iter()
                .map(|(_, operation)| operation.as_str())
                .collect::<Vec<_>>(),
            ["acquire", "activate"]
        );
        regular.dispose().await.unwrap();
        bridge.unbind(&regular_id);

        lifecycle.lock().clear();
        let reopened_catalog = Arc::new(ProviderCatalog::new());
        let reopened_engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
            provider_catalog: Some(reopened_catalog.clone()),
            platform: Some("windows".into()),
            ..Default::default()
        });
        let reopened_bridge = Arc::new(WorkerProviderBridge::default());
        let reopened = open(
            &reopened_engine,
            &reopened_bridge,
            &reopened_catalog,
            &provider,
            &lifecycle,
            true,
        )
        .await
        .unwrap();
        let reopened_id = reopened.describe().session_id;
        // A new engine may reuse its local sequence; catalog/bridge ownership,
        // not globally unique counters, isolates the reopened session.
        assert_eq!(
            reopened.describe().providers[&provider.capability].provider_id,
            provider.provider_id
        );
        assert_eq!(
            lifecycle
                .lock()
                .iter()
                .map(|(_, operation)| operation.as_str())
                .collect::<Vec<_>>(),
            ["acquire", "activate"]
        );
        reopened.dispose().await.unwrap();
        reopened_bridge.unbind(&reopened_id);
        assert!(reopened_bridge.pending.lock().is_empty());
        assert!(bridge.pending.lock().is_empty());
    }

    #[tokio::test]
    async fn cancelled_acquisition_queues_dispose_and_releases_pending_id() {
        let bridge = WorkerProviderBridge::default();
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        bridge.bind(
            "one",
            Arc::new(move |request| {
                seen.lock().push(request.operation);
                Box::pin(async { Ok(()) })
            }),
        );
        let mut request = Box::pin(bridge.request("one".into(), "", descriptor(), "acquire"));
        std::future::poll_fn(|cx| {
            assert!(request.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        drop(request);
        tokio::task::yield_now().await;
        assert!(bridge.pending.lock().is_empty());
        assert_eq!(*log.lock(), ["acquire", "dispose"]);
    }
}
