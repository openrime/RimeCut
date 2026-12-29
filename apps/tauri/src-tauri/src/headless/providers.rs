use rimecut_headless::{
    BoxedFuture, EngineError, EngineErrorCode, ProviderCatalog, ProviderDefinitionDescriptor,
    ProviderLease,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

static NEXT_LEASE_GENERATION: AtomicU64 = AtomicU64::new(1);

pub trait NativeLeaseResourceHooks: Send + Sync {
    fn drain_native_lease<'a>(
        &'a self,
        session_id: &'a str,
        capability: &'a str,
        provider_id: &'a str,
        lease_generation: u64,
    ) -> BoxedFuture<'a, ()>;
}

pub const WEB_CODEC_PROVIDER_ID: &str = "org.rimecut.web-codec";
pub const NATIVE_ENCODE_CAPABILITY_ID: &str = "runtime.media.encoder.native/v1";
pub const PUBLIC_CODEC_CAPABILITY_ID: &str = "runtime.media.codec/v1";
pub const WEB_GPU_PROVIDER_ID: &str = "org.rimecut.web-gpu";
pub const PUBLIC_GPU_CAPABILITY_ID: &str = "runtime.gpu.device/v1";

#[cfg(test)]
const PUBLIC_PLATFORMS: [&str; 6] = ["web", "windows", "macos", "linux", "ios", "android"];

#[cfg(test)]
fn register_host_managed_public_providers(catalog: &ProviderCatalog) -> Result<(), EngineError> {
    register_host_managed_provider(
        catalog,
        PUBLIC_CODEC_CAPABILITY_ID,
        WEB_CODEC_PROVIDER_ID,
        &PUBLIC_PLATFORMS,
        "web",
        None,
        None,
    )?;
    register_host_managed_provider(
        catalog,
        PUBLIC_GPU_CAPABILITY_ID,
        WEB_GPU_PROVIDER_ID,
        &PUBLIC_PLATFORMS,
        "web",
        None,
        None,
    )
}

#[cfg(test)]
fn register_host_managed_native_providers(
    catalog: &ProviderCatalog,
    provider_id: &str,
    platform: &str,
) -> Result<(), EngineError> {
    let platforms = [platform];
    register_host_managed_provider(
        catalog,
        PUBLIC_CODEC_CAPABILITY_ID,
        provider_id,
        &platforms,
        "native",
        None,
        None,
    )?;
    register_host_managed_provider(
        catalog,
        PUBLIC_GPU_CAPABILITY_ID,
        provider_id,
        &platforms,
        "native",
        None,
        None,
    )
}

fn register_host_managed_provider(
    catalog: &ProviderCatalog,
    capability: &str,
    provider_id: &str,
    platforms: &[&str],
    gpu_binding: &str,
    bridge: Option<Arc<super::worker_provider::WorkerProviderBridge>>,
    native_hooks: Option<Arc<dyn NativeLeaseResourceHooks>>,
) -> Result<(), EngineError> {
    let descriptor = ProviderDefinitionDescriptor {
        provider_id: provider_id.into(),
        capability: capability.into(),
        capability_version: "v1".into(),
        priority: "fallback".into(),
        platforms: platforms
            .iter()
            .map(|platform| (*platform).into())
            .collect(),
        // codec and GPU must pair on the same binding (#16 decision 1.1);
        // a set mixing native and web bindings fails lease validation.
        compatibility: Some(serde_json::json!({ "gpuBinding": gpu_binding })),
    };
    let factory_descriptor = descriptor.clone();
    catalog.register(
        descriptor,
        Arc::new(move |context| {
            let descriptor = factory_descriptor.clone();
            let bridge = bridge.clone();
            let native_hooks = native_hooks.clone();
            Box::pin(async move {
                let lease_generation = NEXT_LEASE_GENERATION.fetch_add(1, Ordering::Relaxed);
                let session_id = context.session_id.clone();
                let lifecycle = if let Some(bridge) =
                    bridge.filter(|bridge| bridge.is_bound(&context.session_id))
                {
                    let lease_id = bridge
                        .request(
                            context.session_id.clone(),
                            "",
                            descriptor.clone(),
                            "acquire",
                        )
                        .await?;
                    Some((bridge, context.session_id, lease_id))
                } else {
                    None
                };
                Ok(Arc::new(HostManagedLease {
                    session_id,
                    lease_generation,
                    lifecycle,
                    native_hooks,
                    descriptor,
                    active: AtomicBool::new(false),
                    drained: AtomicBool::new(false),
                    disposed: AtomicBool::new(false),
                }) as Arc<dyn ProviderLease>)
            })
        }),
    )
}

struct HostManagedLease {
    session_id: String,
    lease_generation: u64,
    lifecycle: Option<(
        Arc<super::worker_provider::WorkerProviderBridge>,
        String,
        String,
    )>,
    native_hooks: Option<Arc<dyn NativeLeaseResourceHooks>>,
    descriptor: ProviderDefinitionDescriptor,
    active: AtomicBool,
    drained: AtomicBool,
    disposed: AtomicBool,
}

impl HostManagedLease {
    async fn call(&self, operation: &str) -> Result<(), EngineError> {
        if let Some((bridge, session, lease)) = &self.lifecycle {
            // Document unload already terminated its Worker. Native session teardown
            // still runs; never await a dispatcher that no longer exists.
            if !bridge.is_bound(session) && matches!(operation, "drain" | "deactivate" | "dispose")
            {
                return Ok(());
            }
            bridge
                .request(session.clone(), lease, self.descriptor.clone(), operation)
                .await?;
        }
        Ok(())
    }
}

pub fn register_host_runtime_providers(
    catalog: &ProviderCatalog,
    bridge: Arc<super::worker_provider::WorkerProviderBridge>,
    provider_id: &str,
    platform: &str,
    binding: &str,
) -> Result<(), EngineError> {
    register_host_runtime_providers_with_hooks(
        catalog,
        bridge,
        provider_id,
        platform,
        binding,
        None,
    )
}

pub fn register_host_runtime_providers_with_hooks(
    catalog: &ProviderCatalog,
    bridge: Arc<super::worker_provider::WorkerProviderBridge>,
    provider_id: &str,
    platform: &str,
    binding: &str,
    native_hooks: Option<Arc<dyn NativeLeaseResourceHooks>>,
) -> Result<(), EngineError> {
    let platforms = [platform];
    register_host_managed_provider(
        catalog,
        PUBLIC_CODEC_CAPABILITY_ID,
        provider_id,
        &platforms,
        binding,
        Some(bridge.clone()),
        native_hooks.clone(),
    )?;
    let gpu_id = if binding == "web" {
        WEB_GPU_PROVIDER_ID
    } else {
        provider_id
    };
    register_host_managed_provider(
        catalog,
        PUBLIC_GPU_CAPABILITY_ID,
        gpu_id,
        &platforms,
        binding,
        Some(bridge),
        native_hooks,
    )
}

impl ProviderLease for HostManagedLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }

    fn activate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            if self.disposed.load(Ordering::Acquire) {
                return Err(EngineError::new(
                    EngineErrorCode::ProviderDisposed,
                    "host-managed provider is disposed",
                ));
            }
            self.call("activate").await?;
            self.drained.store(false, Ordering::Release);
            self.active.store(true, Ordering::Release);
            Ok(())
        })
    }

    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.call("drain").await?;
            if let Some(hooks) = &self.native_hooks {
                hooks
                    .drain_native_lease(
                        &self.session_id,
                        &self.descriptor.capability,
                        &self.descriptor.provider_id,
                        self.lease_generation,
                    )
                    .await?;
            }
            self.drained.store(true, Ordering::Release);
            Ok(())
        })
    }

    fn deactivate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            // Ordinary Session disposal also deactivates leases. Drain the
            // Worker before the main-thread callback releases its host textures.
            if self.active.load(Ordering::Acquire) && !self.drained.load(Ordering::Acquire) {
                self.drain().await?;
            }
            self.call("deactivate").await?;
            self.active.store(false, Ordering::Release);
            Ok(())
        })
    }

    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            if self.disposed.load(Ordering::Acquire) {
                return Ok(());
            }
            if self.active.load(Ordering::Acquire) && !self.drained.load(Ordering::Acquire) {
                self.drain().await?;
            }
            self.call("dispose").await?;
            self.active.store(false, Ordering::Release);
            self.disposed.store(true, Ordering::Release);
            Ok(())
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeEncodeAvailability {
    pub provider_id: String,
    pub available: bool,
}

#[derive(Default)]
pub struct PlatformProviderResolver;

impl PlatformProviderResolver {
    pub fn native_encode_availability(
        &self,
        native_loaded: bool,
        platform_supports_native_encode: bool,
        provider_id: &str,
    ) -> NativeEncodeAvailability {
        NativeEncodeAvailability {
            provider_id: provider_id.to_string(),
            available: native_loaded && platform_supports_native_encode,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn public_runtime_leases_activate_and_dispose_per_session() {
        let catalog = ProviderCatalog::new();
        register_host_managed_public_providers(&catalog).expect("register public providers");
        let lease = catalog
            .acquire(rimecut_headless::ProviderSetRequest {
                session_id: "session-1".into(),
                platform: "windows".into(),
                capabilities: vec![
                    PUBLIC_CODEC_CAPABILITY_ID.into(),
                    PUBLIC_GPU_CAPABILITY_ID.into(),
                ],
                preferred: [
                    (
                        PUBLIC_CODEC_CAPABILITY_ID.into(),
                        WEB_CODEC_PROVIDER_ID.into(),
                    ),
                    (PUBLIC_GPU_CAPABILITY_ID.into(), WEB_GPU_PROVIDER_ID.into()),
                ]
                .into(),
            })
            .await
            .expect("acquire public provider set");
        assert_eq!(lease.leases().len(), 2);
        for provider in lease.leases().values() {
            provider.activate().await.expect("activate provider");
            provider.deactivate().await.expect("deactivate provider");
        }
        lease.dispose().await.expect("dispose provider set");
    }

    #[tokio::test]
    async fn ordinary_deactivation_drains_the_worker_before_host_resource_release() {
        let catalog = ProviderCatalog::new();
        let bridge = Arc::new(super::super::worker_provider::WorkerProviderBridge::default());
        let events = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let weak = Arc::downgrade(&bridge);
        let observed = events.clone();
        bridge.bind(
            "owner",
            Arc::new(move |request| {
                let bridge = weak.upgrade();
                let observed = observed.clone();
                Box::pin(async move {
                    observed.lock().push(request.operation.clone());
                    bridge
                        .ok_or_else(|| {
                            EngineError::new(EngineErrorCode::ProviderDisposed, "bridge dropped")
                        })?
                        .complete(&request.session_id, &request.request_id, None)
                })
            }),
        );
        register_host_runtime_providers(&catalog, bridge, "org.test.native", "windows", "native")
            .expect("register");
        let lease = catalog
            .acquire_one(
                rimecut_headless::ProviderAcquireContext {
                    session_id: "owner".into(),
                    platform: "windows".into(),
                },
                PUBLIC_CODEC_CAPABILITY_ID,
                "org.test.native",
            )
            .await
            .expect("lease");
        lease.activate().await.expect("activate");
        lease.deactivate().await.expect("deactivate");
        lease.dispose().await.expect("dispose");
        assert_eq!(
            *events.lock(),
            vec!["acquire", "activate", "drain", "deactivate", "dispose"]
        );
    }

    #[test]
    fn native_encode_requires_loaded_provider_and_platform_support() {
        let resolver = PlatformProviderResolver;
        assert_eq!(
            resolver.native_encode_availability(true, false, "org.rimecut.native-windows"),
            NativeEncodeAvailability {
                provider_id: "org.rimecut.native-windows".into(),
                available: false,
            },
        );
        assert_eq!(
            resolver.native_encode_availability(false, true, "org.rimecut.native-apple"),
            NativeEncodeAvailability {
                provider_id: "org.rimecut.native-apple".into(),
                available: false,
            },
        );
        assert_eq!(
            resolver.native_encode_availability(false, false, "org.rimecut.native-windows"),
            NativeEncodeAvailability {
                provider_id: "org.rimecut.native-windows".into(),
                available: false,
            },
        );
        assert_eq!(
            resolver.native_encode_availability(true, true, "org.rimecut.native-apple"),
            NativeEncodeAvailability {
                provider_id: "org.rimecut.native-apple".into(),
                available: true,
            },
        );
    }

    #[tokio::test]
    async fn mixed_gpu_binding_pair_fails_lease_validation() {
        let catalog = ProviderCatalog::new();
        register_host_managed_public_providers(&catalog).expect("register public providers");
        register_host_managed_native_providers(&catalog, "org.rimecut.native-windows", "windows")
            .expect("register native providers");

        let result = catalog
            .acquire(rimecut_headless::ProviderSetRequest {
                session_id: "session-mixed".into(),
                platform: "windows".into(),
                capabilities: vec![
                    PUBLIC_CODEC_CAPABILITY_ID.into(),
                    PUBLIC_GPU_CAPABILITY_ID.into(),
                ],
                // Codec pinned native while GPU stays on the web pair: the
                // gpuBinding tags disagree and lease validation must reject
                // the set instead of activating a half-native pipeline.
                preferred: [
                    (
                        PUBLIC_CODEC_CAPABILITY_ID.into(),
                        "org.rimecut.native-windows".into(),
                    ),
                    (PUBLIC_GPU_CAPABILITY_ID.into(), WEB_GPU_PROVIDER_ID.into()),
                ]
                .into(),
            })
            .await;
        let error = match result {
            Ok(lease) => {
                lease.dispose().await.expect("dispose mixed pair lease");
                panic!("mixed gpuBinding pair must fail, but acquired a lease");
            }
            Err(error) => error,
        };
        assert!(
            error
                .to_string()
                .contains("provider compatibility mismatch"),
            "unexpected error: {error}"
        );
    }

    #[tokio::test]
    async fn native_pair_shares_the_native_gpu_binding_tag() {
        let catalog = ProviderCatalog::new();
        register_host_managed_native_providers(&catalog, "org.rimecut.native-windows", "windows")
            .expect("register native providers");
        let lease = catalog
            .acquire(rimecut_headless::ProviderSetRequest {
                session_id: "session-native".into(),
                platform: "windows".into(),
                capabilities: vec![
                    PUBLIC_CODEC_CAPABILITY_ID.into(),
                    PUBLIC_GPU_CAPABILITY_ID.into(),
                ],
                preferred: [
                    (
                        PUBLIC_CODEC_CAPABILITY_ID.into(),
                        "org.rimecut.native-windows".into(),
                    ),
                    (
                        PUBLIC_GPU_CAPABILITY_ID.into(),
                        "org.rimecut.native-windows".into(),
                    ),
                ]
                .into(),
            })
            .await
            .expect("native codec/gpu pair acquires");
        for provider in lease.leases().values() {
            assert_eq!(
                provider.descriptor().compatibility,
                Some(serde_json::json!({ "gpuBinding": "native" }))
            );
        }
        lease.dispose().await.expect("dispose provider set");
    }

    #[tokio::test]
    async fn native_lease_drain_hooks_run_with_monotonic_generation_and_before_dispose() {
        struct RecordingHooks {
            events: Arc<parking_lot::Mutex<Vec<(String, String, String, u64)>>>,
        }
        impl NativeLeaseResourceHooks for RecordingHooks {
            fn drain_native_lease<'a>(
                &'a self,
                session_id: &'a str,
                capability: &'a str,
                provider_id: &'a str,
                lease_generation: u64,
            ) -> BoxedFuture<'a, ()> {
                Box::pin(async move {
                    self.events.lock().push((
                        session_id.to_owned(),
                        capability.to_owned(),
                        provider_id.to_owned(),
                        lease_generation,
                    ));
                    Ok(())
                })
            }
        }

        let catalog = ProviderCatalog::new();
        let bridge = Arc::new(super::super::worker_provider::WorkerProviderBridge::default());
        let events = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hooks = Arc::new(RecordingHooks {
            events: events.clone(),
        });
        register_host_runtime_providers_with_hooks(
            &catalog,
            bridge,
            "org.test.native",
            "windows",
            "native",
            Some(hooks),
        )
        .expect("register");
        let first = catalog
            .acquire_one(
                rimecut_headless::ProviderAcquireContext {
                    session_id: "session-hook".into(),
                    platform: "windows".into(),
                },
                PUBLIC_CODEC_CAPABILITY_ID,
                "org.test.native",
            )
            .await
            .expect("first lease");
        let second = catalog
            .acquire_one(
                rimecut_headless::ProviderAcquireContext {
                    session_id: "session-hook".into(),
                    platform: "windows".into(),
                },
                PUBLIC_CODEC_CAPABILITY_ID,
                "org.test.native",
            )
            .await
            .expect("second lease");
        first.activate().await.expect("activate first");
        // Calling dispose directly on an active lease must still drain native hooks first.
        first.dispose().await.expect("dispose first");
        second.activate().await.expect("activate second");
        second.drain().await.expect("drain second");
        second.deactivate().await.expect("deactivate second");
        second.dispose().await.expect("dispose second");

        let recorded = events.lock().clone();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].0, "session-hook");
        assert_eq!(recorded[0].1, PUBLIC_CODEC_CAPABILITY_ID);
        assert_eq!(recorded[0].2, "org.test.native");
        assert!(recorded[1].3 > recorded[0].3);
    }
}
