//! Canonical provider identity migration shared with
//! `packages/api/src/provider-identity.ts`.
//!
//! The exact old → canonical map ships once as JSON under
//! `packages/api/schemas` and is consumed by both TypeScript and Rust.
//! Parsing happens once per process (never per frame or per provider
//! lookup) and every failure is reported as a typed error; the crate
//! never panics on a malformed shared map.
//!
//! Normalization is applied at document/command boundaries only. It
//! never rewrites opaque configuration payloads, feature envelopes or
//! revision/timestamp metadata.

use crate::project_document::{ProjectDocument, ProviderSelection, ProviderSet};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::sync::LazyLock;

const PROVIDER_IDENTITY_MIGRATIONS_JSON: &str =
    include_str!("../../../../packages/api/schemas/provider-identity-migrations.json");

/// Failure to load the shared provider identity map. This is a host
/// packaging error, not a document error, so callers surface it with an
/// actionable message instead of silently leaving legacy identities in
/// place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderIdentityError {
    message: String,
}

impl ProviderIdentityError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for ProviderIdentityError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ProviderIdentityError {}

static MIGRATIONS: LazyLock<Result<HashMap<String, String>, ProviderIdentityError>> =
    LazyLock::new(|| {
        serde_json::from_str::<HashMap<String, String>>(PROVIDER_IDENTITY_MIGRATIONS_JSON).map_err(
            |error| {
                ProviderIdentityError::new(format!(
                    "shared provider identity migrations are invalid JSON: {error}"
                ))
            },
        )
    });

fn migrations() -> Result<&'static HashMap<String, String>, ProviderIdentityError> {
    MIGRATIONS.as_ref().map_err(|error| error.clone())
}

/// Exact lookup of an old provider identity. Unknown identities are
/// returned unchanged; the result is idempotent and never allocates for
/// an unchanged identity.
pub fn normalize_provider_id(provider_id: &str) -> Result<Cow<'_, str>, ProviderIdentityError> {
    let migrations = migrations()?;
    match migrations.get(provider_id) {
        Some(canonical) => Ok(Cow::Borrowed(canonical.as_str())),
        None => Ok(Cow::Borrowed(provider_id)),
    }
}

/// Rewrite only the selection identity; capability version, config and
/// extra fields stay byte-for-byte untouched. Returns whether the
/// selection changed.
pub fn normalize_provider_selection(
    selection: &mut ProviderSelection,
) -> Result<bool, ProviderIdentityError> {
    let canonical = normalize_provider_id(&selection.provider_id)?;
    if canonical.as_ref() == selection.provider_id.as_str() {
        return Ok(false);
    }
    selection.provider_id = canonical.into_owned();
    Ok(true)
}

/// Rewrite every provider selection identity in place. Returns whether
/// any selection changed.
pub fn normalize_provider_set(providers: &mut ProviderSet) -> Result<bool, ProviderIdentityError> {
    let mut changed = false;
    for selection in providers.values_mut() {
        changed |= normalize_provider_selection(selection)?;
    }
    Ok(changed)
}

/// Normalize the authored provider set of a project document without
/// touching revision, metadata, timeline, scenes, media or unknown
/// top-level envelopes. Returns whether any identity changed.
pub fn normalize_project_document(
    document: &mut ProjectDocument,
) -> Result<bool, ProviderIdentityError> {
    normalize_provider_set(&mut document.providers)
}
