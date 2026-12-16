//! Provider-neutral render/compute program data.
//!
//! These types are the *data* half of the shared host interface: a provider
//! declares shader signatures plus per-frame pass records, and the host owns
//! every GPU object. No provider (Direct or Adaptive) ever receives a
//! `wgpu` handle through this module.

use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

fn default_min_storage_size() -> u64 {
    16
}

/// Which pipeline a registration builds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShaderStage {
    #[default]
    Fragment,
    Compute,
}

impl ShaderStage {
    pub fn is_compute(self) -> bool {
        matches!(self, Self::Compute)
    }
}

/// One declared binding, addressed by the numbers authored in the WGSL.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingDecl {
    pub group: u32,
    pub binding: u32,
    #[serde(flatten)]
    pub kind: BindingKind,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BindingKind {
    /// Host `EffectUniforms` block, written per pass from `packedParams`.
    Uniform,
    /// Sampled 2D texture; the value comes from the pass `textures` list.
    #[serde(rename_all = "camelCase")]
    Texture {
        #[serde(default = "default_true")]
        filterable: bool,
    },
    /// Host linear sampler.
    Sampler,
    /// Read-only f32 storage fed from the pass `packedCalibration`.
    Calibration,
    /// Storage buffer; the value comes from the pass `storage` list.
    #[serde(rename_all = "camelCase")]
    Storage {
        #[serde(default)]
        read_only: bool,
        #[serde(default = "default_min_storage_size")]
        min_size: u64,
    },
}

impl BindingKind {
    pub fn visibility_supports_fragment(&self) -> bool {
        true
    }

    pub fn is_texture(&self) -> bool {
        matches!(self, Self::Texture { .. })
    }

    pub fn is_storage(&self) -> bool {
        matches!(self, Self::Storage { .. })
    }

    pub fn read_only_storage(&self) -> bool {
        matches!(
            self,
            Self::Storage {
                read_only: true,
                ..
            }
        )
    }

    pub fn calibration(&self) -> bool {
        matches!(self, Self::Calibration)
    }

    pub fn uniform(&self) -> bool {
        matches!(self, Self::Uniform)
    }

    pub fn sampler(&self) -> bool {
        matches!(self, Self::Sampler)
    }
}

/// A fully declarative shader registration.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShaderSignature {
    pub id: String,
    pub wgsl_source: String,
    #[serde(default)]
    pub stage: ShaderStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_point: Option<String>,
    #[serde(default)]
    pub bindings: Vec<BindingDecl>,
    /// Legacy Direct flag: adds `group(2)` aux texture + sampler to the layout.
    #[serde(default)]
    pub with_aux: bool,
    /// Legacy Direct flag: the shader needs the read-only calibration storage
    /// binding at `group(1) binding(1)`.
    #[serde(default)]
    pub requires_storage: bool,
}

impl ShaderSignature {
    pub fn fragment(id: impl Into<String>, wgsl_source: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            wgsl_source: wgsl_source.into(),
            stage: ShaderStage::Fragment,
            entry_point: None,
            bindings: Vec::new(),
            with_aux: false,
            requires_storage: false,
        }
    }

    pub fn entry_point(&self) -> &str {
        match (&self.entry_point, self.stage) {
            (Some(entry), _) => entry.as_str(),
            (None, ShaderStage::Fragment) => "fragment_main",
            (None, ShaderStage::Compute) => "main",
        }
    }

    /// True when the layout is derived from declarations rather than the
    /// fixed legacy direct layout.
    pub fn is_declared(&self) -> bool {
        !self.bindings.is_empty()
    }
}

/// Where a pass reads a texture or buffer from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResourceRefKind {
    /// Host-owned named resource (program resource or texture store entry).
    Named,
    /// Output tap published by an earlier `captureId`.
    Tap,
    /// The layer's source texture.
    FrameSource,
    /// The layer's secondary (rear) texture.
    FrameAux,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRef {
    pub kind: ResourceRefKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl ResourceRef {
    pub fn named(id: impl Into<String>) -> Self {
        Self {
            kind: ResourceRefKind::Named,
            id: Some(id.into()),
        }
    }

    pub fn tap(id: impl Into<String>) -> Self {
        Self {
            kind: ResourceRefKind::Tap,
            id: Some(id.into()),
        }
    }

    pub fn frame_source() -> Self {
        Self {
            kind: ResourceRefKind::FrameSource,
            id: None,
        }
    }

    pub fn id(&self) -> Option<&str> {
        self.id.as_deref()
    }
}

/// Pixel format for a provider-declared intermediate texture.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgramTextureFormat {
    #[default]
    #[serde(rename = "rgba16float")]
    Rgba16Float,
    #[serde(rename = "rgba8unorm")]
    Rgba8Unorm,
    #[serde(rename = "r8unorm")]
    R8Unorm,
    #[serde(rename = "r32float")]
    R32Float,
}

impl ProgramTextureFormat {
    pub fn bytes_per_pixel(self) -> u32 {
        match self {
            Self::Rgba16Float | Self::Rgba8Unorm | Self::R32Float => 4,
            Self::R8Unorm => 1,
        }
    }

    /// Bytes per pixel used for row-copy accounting. `Rgba16Float` is 8 bytes.
    pub fn row_bytes_per_pixel(self) -> u32 {
        match self {
            Self::Rgba16Float => 8,
            Self::Rgba8Unorm | Self::R32Float => 4,
            Self::R8Unorm => 1,
        }
    }
}

/// A named GPU resource a pass needs to exist before it runs.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PassResourceDecl {
    #[serde(rename_all = "camelCase")]
    Texture {
        id: String,
        width: u32,
        height: u32,
        #[serde(default)]
        format: ProgramTextureFormat,
        /// Keep across frames until reset/dispose. Default: frame lifetime.
        #[serde(default)]
        persistent: bool,
    },
    #[serde(rename_all = "camelCase")]
    Buffer {
        id: String,
        size_bytes: u64,
        #[serde(default)]
        persistent: bool,
        #[serde(default)]
        zero_initialize: bool,
        /// Allocate for native plugin access. Set on the first declaration.
        #[serde(default)]
        native_interop: bool,
    },
}

impl PassResourceDecl {
    pub fn id(&self) -> &str {
        match self {
            Self::Texture { id, .. } | Self::Buffer { id, .. } => id,
        }
    }

    pub fn persistent(&self) -> bool {
        match self {
            Self::Texture { persistent, .. } | Self::Buffer { persistent, .. } => *persistent,
        }
    }
}

/// Execution kind of a submitted pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PassOp {
    /// Fragment pass (fullscreen quad) on the shared registry.
    #[default]
    Render,
    /// Compute dispatch on the shared registry.
    Compute,
    /// GPU copy between named resources.
    Copy,
    /// Clear a named texture or zero a named buffer.
    Clear,
    /// Read a resource back to the caller (no draw/dispatch).
    Readback,
}

/// A named output resource.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PassTarget {
    #[serde(rename_all = "camelCase")]
    Texture { id: String },
    #[serde(rename_all = "camelCase")]
    Buffer { id: String },
}

impl PassTarget {
    pub fn id(&self) -> &str {
        match self {
            Self::Texture { id } | Self::Buffer { id } => id,
        }
    }

    pub fn is_texture(&self) -> bool {
        matches!(self, Self::Texture { .. })
    }
}

/// A texture/buffer value supplied by the pass for a declared binding.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassTextureBinding {
    pub group: u32,
    pub binding: u32,
    pub texture: ResourceRef,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StorageValue {
    /// f32 payload uploaded into the host's per-pass storage window.
    #[serde(rename_all = "camelCase")]
    Inline { data: Vec<f32> },
    /// Named buffer resource.
    Named { id: String },
    /// Buffer published as a tap.
    Tap { id: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassStorageBinding {
    pub group: u32,
    pub binding: u32,
    pub buffer: StorageValue,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadbackFormat {
    #[default]
    Raw,
    R8,
    F32,
}

/// Explicit caller-declared readback extent. The host never assumes a
/// plane/padding/`extra` layout: `offset`, `size` and `bytesPerRow` are
/// taken literally.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadbackSpec {
    pub id: String,
    pub source: ResourceRef,
    #[serde(default)]
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Unpadded row length in bytes for texture sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_per_row: Option<u32>,
    #[serde(default)]
    pub format: ReadbackFormat,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassCopy {
    pub source: ResourceRef,
    pub target: PassTarget,
    /// Byte offset inside a buffer source or target.
    #[serde(default)]
    pub offset: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassClear {
    pub target: PassTarget,
    #[serde(default)]
    pub color: Option<[f64; 4]>,
    #[serde(default)]
    pub value: Option<u32>,
}

/// One readback result delivered to the next provider prepare.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadbackResult {
    pub id: String,
    pub bytes: Vec<u8>,
    pub frame_index: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declared_compute_signature_round_trips_with_authored_groups() {
        let json = serde_json::json!({
            "id": "controlpts-surf",
            "wgslSource": "@compute @workgroup_size(8,8) fn main() {}",
            "stage": "compute",
            "bindings": [
                { "group": 0, "binding": 0, "kind": "uniform" },
                { "group": 0, "binding": 1, "kind": "texture", "filterable": false },
                { "group": 0, "binding": 2, "kind": "storage", "readOnly": false, "minSize": 64 },
            ],
        });
        let signature: ShaderSignature = serde_json::from_value(json).unwrap();
        assert_eq!(signature.stage, ShaderStage::Compute);
        assert_eq!(signature.entry_point(), "main");
        assert!(signature.is_declared());
        assert_eq!(signature.bindings.len(), 3);
        assert!(signature.bindings[2].kind.is_storage());
        assert!(!signature.bindings[2].kind.read_only_storage());
        let encoded = serde_json::to_value(&signature).unwrap();
        assert_eq!(encoded["bindings"][2]["kind"], "storage");
        assert_eq!(encoded["bindings"][2]["minSize"], 64);
    }

    #[test]
    fn legacy_signature_keeps_direct_defaults() {
        let json = serde_json::json!({
            "id": "panorama-core",
            "wgslSource": "x",
            "withAux": true,
            "requiresStorage": true,
        });
        let signature: ShaderSignature = serde_json::from_value(json).unwrap();
        assert_eq!(signature.stage, ShaderStage::Fragment);
        assert_eq!(signature.entry_point(), "fragment_main");
        assert!(!signature.is_declared());
        assert!(signature.with_aux);
    }

    #[test]
    fn texture_formats_use_published_wire_names() {
        for (format, name) in [
            (ProgramTextureFormat::Rgba16Float, "rgba16float"),
            (ProgramTextureFormat::Rgba8Unorm, "rgba8unorm"),
            (ProgramTextureFormat::R8Unorm, "r8unorm"),
            (ProgramTextureFormat::R32Float, "r32float"),
        ] {
            let wire = serde_json::Value::String(name.into());
            assert_eq!(serde_json::to_value(format).unwrap(), wire);
            assert_eq!(
                serde_json::from_value::<ProgramTextureFormat>(wire).unwrap(),
                format
            );
        }
    }

    #[test]
    fn readback_spec_carries_caller_declared_span() {
        let json = serde_json::json!({
            "id": "controlpts-gray",
            "source": { "kind": "tap", "id": "controlpts-gray" },
            "offset": 0,
            "size": 4096,
            "bytesPerRow": 1824,
            "format": "r8",
        });
        let spec: ReadbackSpec = serde_json::from_value(json).unwrap();
        assert_eq!(spec.source.kind, ResourceRefKind::Tap);
        assert_eq!(spec.bytes_per_row, Some(1824));
        assert_eq!(spec.size, Some(4096));
        assert_eq!(spec.format, ReadbackFormat::R8);
    }
}
