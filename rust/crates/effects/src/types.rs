use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::program::{
    PassClear, PassCopy, PassOp, PassResourceDecl, PassStorageBinding, PassTarget,
    PassTextureBinding, ReadbackSpec,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EffectBindingData {
    F32Storage { data: Vec<f32> },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectPass {
    /// Empty for `op` values that do not run a shader (copy/clear/readback).
    #[serde(default)]
    pub shader: String,
    #[serde(default)]
    pub uniforms: HashMap<String, UniformValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packed_params: Option<Vec<f32>>,
    /// RGB coefficient offsets for primary and rear analysis inputs.
    /// Resolved only for offscreen preparation with exact frame textures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_luma_weights: Option<[usize; 2]>,
    /// Read-only f32 calibration block bound to every declared `calibration`
    /// slot. Opacity is provider-owned; the host only normalizes the empty
    /// payload to "no calibration supplied".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packed_calibration: Option<Vec<f32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aux_texture_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lut3d_asset_id: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub bindings: HashMap<String, EffectBindingData>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_id: Option<String>,
    #[serde(default)]
    pub capture_only: bool,
    /// Execution kind; defaults to a fragment render pass.
    #[serde(default)]
    pub op: PassOp,
    /// Resource namespace for every id this pass declares or references.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// Compute workgroup counts; required when `op` is `Compute`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<[u32; 3]>,
    /// Values for declared `Texture` bindings.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub textures: Vec<PassTextureBinding>,
    /// Values for declared `Storage` bindings.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub storage: Vec<PassStorageBinding>,
    /// Named resources created/updated before this pass runs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resources: Vec<PassResourceDecl>,
    /// Named output for this pass (`Render`/`Compute`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<PassTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy: Option<PassCopy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear: Option<PassClear>,
    /// Read this pass's product back to the caller on the next prepare.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readback: Option<ReadbackSpec>,
}

impl EffectPass {
    pub fn namespace(&self) -> &str {
        self.namespace.as_deref().unwrap_or("default")
    }

    /// True when this pass uses the extended program surface and therefore
    /// must run through the declared-layout executor.
    pub fn is_program_pass(&self) -> bool {
        self.op != PassOp::Render
            || self.target.is_some()
            || self.copy.is_some()
            || self.clear.is_some()
            || self.readback.is_some()
            || !self.textures.is_empty()
            || !self.storage.is_empty()
            || !self.resources.is_empty()
    }

    /// Calibration payload for declared `Calibration` bindings.
    ///
    /// The shared wire field is `packedCalibration`; Direct-era passes carry
    /// the same f32 block in `bindings.calibration`. The payload is opaque,
    /// but an empty one means "none supplied": it must not mask a legacy
    /// block, and it must not be mistaken for a real calibration of length 0.
    pub fn calibration_data(&self) -> Option<&[f32]> {
        if let Some(data) = self.packed_calibration.as_deref() {
            if !data.is_empty() {
                return Some(data);
            }
        }
        match self.bindings.get("calibration") {
            Some(EffectBindingData::F32Storage { data }) if !data.is_empty() => {
                Some(data.as_slice())
            }
            _ => None,
        }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum UniformValue {
    Number(f32),
    Vector(Vec<f32>),
}

impl<'de> Deserialize<'de> for UniformValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniformValueVisitor)
    }
}

struct UniformValueVisitor;

impl<'de> serde::de::Visitor<'de> for UniformValueVisitor {
    type Value = UniformValue;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a number or array of numbers")
    }

    fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
        Ok(UniformValue::Number(v as f32))
    }

    fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
        Ok(UniformValue::Number(v as f32))
    }

    fn visit_f32<E: serde::de::Error>(self, v: f32) -> Result<Self::Value, E> {
        Ok(UniformValue::Number(v))
    }

    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
        Ok(UniformValue::Number(v as f32))
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut vec = Vec::with_capacity(seq.size_hint().unwrap_or(4));
        while let Some(v) = seq.next_element::<f32>()? {
            vec.push(v);
        }
        Ok(UniformValue::Vector(vec))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pass_round_trip_keeps_storage_binding_and_program_fields() {
        let pass = EffectPass {
            shader: "generic-pass".into(),
            uniforms: HashMap::new(),
            packed_params: None,
            aux_texture_id: None,
            lut3d_asset_id: None,
            bindings: HashMap::from([(
                "weights".into(),
                EffectBindingData::F32Storage {
                    data: vec![1.0, 2.0, 3.0],
                },
            )]),
            capture_id: Some("test/intermediate".into()),
            capture_only: false,
            dispatch: Some([8, 4, 1]),
            ..Default::default()
        };
        let encoded = serde_json::to_value(&pass).unwrap();
        let decoded: EffectPass = serde_json::from_value(encoded).unwrap();
        assert_eq!(
            decoded.bindings["weights"].clone().data(),
            vec![1.0, 2.0, 3.0]
        );
        assert_eq!(decoded.dispatch, Some([8, 4, 1]));
        assert_eq!(decoded.capture_id.as_deref(), Some("test/intermediate"));
        assert!(!decoded.capture_only);
        assert_eq!(decoded.op, crate::PassOp::Render);
    }

    #[test]
    fn packed_calibration_is_the_shared_wire_payload() {
        let decoded: EffectPass = serde_json::from_value(serde_json::json!({
            "shader": "panorama-three-input",
            "packedCalibration": [0.5, 2.0, 4.0],
        }))
        .unwrap();
        assert_eq!(decoded.calibration_data(), Some(&[0.5, 2.0, 4.0][..]));
        let encoded = serde_json::to_value(&decoded).unwrap();
        assert_eq!(
            encoded["packedCalibration"],
            serde_json::json!([0.5, 2.0, 4.0])
        );
    }

    #[test]
    fn empty_packed_calibration_does_not_mask_a_legacy_block() {
        let pass = EffectPass {
            packed_calibration: Some(Vec::new()),
            bindings: HashMap::from([(
                "calibration".into(),
                EffectBindingData::F32Storage {
                    data: vec![7.0, 8.0],
                },
            )]),
            ..Default::default()
        };
        assert_eq!(pass.calibration_data(), Some(&[7.0, 8.0][..]));

        let bare = EffectPass {
            packed_calibration: Some(Vec::new()),
            ..Default::default()
        };
        assert_eq!(bare.calibration_data(), None);
    }
}

impl EffectBindingData {
    #[cfg(test)]
    fn data(&self) -> Vec<f32> {
        match self {
            Self::F32Storage { data } => data.clone(),
        }
    }
}
