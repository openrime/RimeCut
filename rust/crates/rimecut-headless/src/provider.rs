use crate::engine_error::{EngineError, EngineErrorCode};
use crate::session::BoxedFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderDefinitionDescriptor {
    #[serde(rename = "providerId")]
    pub provider_id: String,
    pub capability: String,
    #[serde(rename = "capabilityVersion")]
    pub capability_version: String,
    pub priority: String,
    pub platforms: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderAcquireContext {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub platform: String,
}

pub trait ProviderLease: Send + Sync {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor;
    fn activate<'a>(&'a self) -> BoxedFuture<'a, ()>;
    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()>;
    fn deactivate<'a>(&'a self) -> BoxedFuture<'a, ()>;
    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()>;
}

pub type ProviderAcquireFn = Arc<
    dyn Fn(ProviderAcquireContext) -> BoxedFuture<'static, Arc<dyn ProviderLease>> + Send + Sync,
>;

struct ProviderFactory {
    descriptor: ProviderDefinitionDescriptor,
    acquire: ProviderAcquireFn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderSetRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub platform: String,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub preferred: HashMap<String, String>,
}

pub struct ProviderSetLease {
    leases: HashMap<String, Arc<dyn ProviderLease>>,
}

impl Clone for ProviderSetLease {
    fn clone(&self) -> Self {
        Self {
            leases: self.leases.clone(),
        }
    }
}

impl ProviderSetLease {
    /// Construct a set from already-acquired provider leases.
    pub fn from_leases(leases: HashMap<String, Arc<dyn ProviderLease>>) -> Self {
        Self { leases }
    }

    pub fn leases(&self) -> &HashMap<String, Arc<dyn ProviderLease>> {
        &self.leases
    }

    pub async fn dispose(&self) -> Result<(), EngineError> {
        dispose_lease_set(&self.leases).await
    }
}

pub struct ProviderCatalog {
    factories: Mutex<HashMap<String, HashMap<String, Arc<ProviderFactory>>>>,
}

impl Default for ProviderCatalog {
    fn default() -> Self {
        Self::new()
    }
}

impl ProviderCatalog {
    pub fn new() -> Self {
        Self {
            factories: Mutex::new(HashMap::new()),
        }
    }

    pub fn register(
        &self,
        descriptor: ProviderDefinitionDescriptor,
        acquire: ProviderAcquireFn,
    ) -> Result<(), EngineError> {
        self.register_batch(vec![(descriptor, acquire)])
    }

    /// Register a complete host batch atomically; a conflict publishes nothing.
    pub fn register_batch(
        &self,
        entries: Vec<(ProviderDefinitionDescriptor, ProviderAcquireFn)>,
    ) -> Result<(), EngineError> {
        let mut factories = self.factories.lock();
        let mut seen = std::collections::HashSet::new();
        for (descriptor, _) in &entries {
            if !seen.insert((
                descriptor.capability.clone(),
                descriptor.provider_id.clone(),
            )) || factories
                .get(&descriptor.capability)
                .is_some_and(|providers| providers.contains_key(&descriptor.provider_id))
            {
                return Err(EngineError::new(
                    EngineErrorCode::ProviderRuntimeError,
                    format!("provider already registered: {}", descriptor.provider_id),
                ));
            }
        }
        for (descriptor, acquire) in entries {
            factories
                .entry(descriptor.capability.clone())
                .or_default()
                .insert(
                    descriptor.provider_id.clone(),
                    Arc::new(ProviderFactory {
                        descriptor,
                        acquire,
                    }),
                );
        }
        Ok(())
    }

    pub fn has(&self, capability: &str) -> bool {
        self.factories
            .lock()
            .get(capability)
            .is_some_and(|providers| !providers.is_empty())
    }

    pub async fn acquire(
        &self,
        request: ProviderSetRequest,
    ) -> Result<ProviderSetLease, EngineError> {
        let lease = self.acquire_unchecked(request).await?;
        // Compatibility validation lives here so every caller (session
        // open, export driver, test harness) enforces the same pairing
        // semantics; a mixed gpuBinding set must never reach activation.
        if let Err(error) = validate_lease_compatibility(lease.leases()) {
            return Err(match dispose_lease_set(lease.leases()).await {
                Ok(()) => error,
                Err(cleanup_error) => cleanup_failure(error, cleanup_error),
            });
        }
        Ok(lease)
    }

    async fn acquire_unchecked(
        &self,
        request: ProviderSetRequest,
    ) -> Result<ProviderSetLease, EngineError> {
        let selected = self.resolve(&request)?;
        let mut selected: Vec<_> = selected.into_iter().collect();
        selected.sort_by(|left, right| left.0.cmp(&right.0));
        let mut leases = HashMap::new();
        for (capability, factory) in selected {
            let lease = match (factory.acquire)(ProviderAcquireContext {
                session_id: request.session_id.clone(),
                platform: request.platform.clone(),
            })
            .await
            {
                Ok(lease) => lease,
                Err(error) => {
                    return Err(match dispose_lease_set(&leases).await {
                        Ok(()) => error,
                        Err(cleanup_error) => cleanup_failure(error, cleanup_error),
                    });
                }
            };
            leases.insert(capability, lease);
        }
        Ok(ProviderSetLease { leases })
    }

    pub async fn acquire_one(
        &self,
        context: ProviderAcquireContext,
        capability: &str,
        provider_id: &str,
    ) -> Result<Arc<dyn ProviderLease>, EngineError> {
        let factory = self
            .factories
            .lock()
            .get(capability)
            .and_then(|providers| providers.get(provider_id))
            .filter(|factory| factory.descriptor.platforms.contains(&context.platform))
            .cloned()
            .ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    format!("preferred provider unavailable: {capability}={provider_id}"),
                )
            })?;
        (factory.acquire)(context).await
    }

    fn resolve(
        &self,
        request: &ProviderSetRequest,
    ) -> Result<HashMap<String, Arc<ProviderFactory>>, EngineError> {
        let factories = self.factories.lock();
        let mut selected = HashMap::new();
        for capability in &request.capabilities {
            let providers = factories.get(capability).ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    format!("provider capability unavailable: {capability}"),
                )
            })?;
            let mut candidates: Vec<_> = providers
                .values()
                .filter(|factory| factory.descriptor.platforms.contains(&request.platform))
                .cloned()
                .collect();
            candidates.sort_by(|left, right| {
                let left_primary = left.descriptor.priority == "primary";
                let right_primary = right.descriptor.priority == "primary";
                right_primary.cmp(&left_primary).then_with(|| {
                    left.descriptor
                        .provider_id
                        .cmp(&right.descriptor.provider_id)
                })
            });
            let factory = if let Some(preferred) = request.preferred.get(capability) {
                candidates
                    .iter()
                    .find(|factory| factory.descriptor.provider_id == *preferred)
                    .cloned()
                    .ok_or_else(|| {
                        EngineError::new(
                            EngineErrorCode::ProviderUnavailable,
                            format!("preferred provider unavailable: {capability}={preferred}"),
                        )
                    })?
            } else {
                candidates.into_iter().next().ok_or_else(|| {
                    EngineError::new(
                        EngineErrorCode::ProviderUnavailable,
                        format!("provider unavailable for platform: {capability}"),
                    )
                })?
            };
            selected.insert(capability.clone(), factory);
        }
        Ok(selected)
    }
}

/// Reject a lease set whose compatibility tags disagree on any key.
/// `gpuBinding` is the pairing contract between codec and GPU providers:
/// a set mixing native and web bindings must fail before activation.
pub(crate) fn validate_lease_compatibility(
    leases: &HashMap<String, Arc<dyn ProviderLease>>,
) -> Result<(), EngineError> {
    let mut tags: HashMap<String, Value> = HashMap::new();
    for lease in leases.values() {
        let Some(Value::Object(compatibility)) = lease.descriptor().compatibility.as_ref() else {
            continue;
        };
        for (key, value) in compatibility {
            match tags.get(key) {
                Some(existing) if existing != value => {
                    return Err(EngineError::new(
                        EngineErrorCode::ProviderUnavailable,
                        format!("provider compatibility mismatch: {key}"),
                    )
                    .with_detail("reason", "incompatible"));
                }
                Some(_) => {}
                None => {
                    tags.insert(key.clone(), value.clone());
                }
            }
        }
    }
    Ok(())
}

fn cleanup_failure(primary: EngineError, cleanup: EngineError) -> EngineError {
    EngineError::new(
        EngineErrorCode::ProviderRuntimeError,
        format!(
            "provider acquisition failed and cleanup failed: {}; cleanup: {}",
            primary.message, cleanup.message
        ),
    )
    .with_detail("cause", primary.message)
    .with_detail("cleanupFailure", true)
    .with_detail("cleanupCause", cleanup.message)
}

async fn dispose_lease_set(
    leases: &HashMap<String, Arc<dyn ProviderLease>>,
) -> Result<(), EngineError> {
    let mut capabilities: Vec<_> = leases.keys().collect();
    capabilities.sort();
    let mut first_error = None;
    for capability in capabilities {
        if let Some(lease) = leases.get(capability) {
            if let Err(error) = lease.dispose().await {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

impl Clone for ProviderFactory {
    fn clone(&self) -> Self {
        Self {
            descriptor: self.descriptor.clone(),
            acquire: self.acquire.clone(),
        }
    }
}
