use std::collections::HashMap;

use effects::{EffectPass, UniformValue};
use serde::{Deserialize, Serialize};

use crate::BlendMode;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameDescriptor {
    pub width: u32,
    pub height: u32,
    pub clear: CanvasClearDescriptor,
    pub items: Vec<FrameItemDescriptor>,
    #[serde(default)]
    pub time: f32,
    /// Host submission index that produced this frame. Readbacks encoded
    /// while executing it are stamped with this identity, never with an
    /// internal render/resource counter (frames a caller never observed must
    /// not move the identity of a provider submission).
    #[serde(default)]
    pub frame_index: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasClearDescriptor {
    pub color: [f32; 4],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FrameItemDescriptor {
    Layer(LayerDescriptor),
    #[serde(rename_all = "camelCase")]
    SceneEffect {
        effect_pass_groups: Vec<Vec<EffectPass>>,
        #[serde(default)]
        masks: Vec<LayerMaskDescriptor>,
    },
    Transition(TransitionDescriptor),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionDescriptor {
    pub layer_a: LayerDescriptor,
    pub layer_b: LayerDescriptor,
    pub shader: String,
    pub progress: f32,
    pub uniforms: HashMap<String, UniformValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerDescriptor {
    pub texture_id: String,
    pub transform: QuadTransformDescriptor,
    pub opacity: f32,
    pub blend_mode: BlendMode,
    #[serde(default)]
    pub effect_pass_groups: Vec<Vec<EffectPass>>,
    #[serde(default)]
    pub masks: Vec<LayerMaskDescriptor>,
    #[serde(default)]
    pub pre_transform_passes: Vec<EffectPass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub globe: Option<GlobeDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<MotionGaugeDescriptor>,
}

/// Explicit producer-frame conversion. WXYZ, right handed; heading may be relative.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceOrientationFrame {
    pub reference_to_ned: [f32; 4],
    pub body_from_frd: [f32; 4],
}

/// Procedural source-attitude gauge. Quaternions are right-handed `[w, x, y, z]`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionGaugeDescriptor {
    pub orientation: [f32; 4],
    pub source_frame: SourceOrientationFrame,
    pub observer_quaternion: [f32; 4],
    pub zoom: f32,
    pub show_axes: [bool; 3],
    pub axis_colors: [[f32; 4]; 3],
    pub show_labels: bool,
    pub center_shape: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_direction: Option<[f32; 3]>,
    pub size: u32,
}

// Scale first so every finite nonzero quaternion, including very large/small
// source samples, can be normalized without overflow or underflow.
fn normalize<const N: usize>(value: [f32; N]) -> Option<[f32; N]> {
    if !value.iter().all(|component| component.is_finite()) {
        return None;
    }
    let scale = value
        .iter()
        .fold(0.0_f32, |max, component| max.max(component.abs()));
    if scale == 0.0 {
        return None;
    }
    let scaled = value.map(|component| component / scale);
    let length = scaled
        .iter()
        .map(|component| component * component)
        .sum::<f32>()
        .sqrt();
    Some(scaled.map(|component| component / length))
}

fn rotate_vector([w, x, y, z]: [f32; 4], [vx, vy, vz]: [f32; 3]) -> [f32; 3] {
    let [tx, ty, tz] = [
        2.0 * (y * vz - z * vy),
        2.0 * (z * vx - x * vz),
        2.0 * (x * vy - y * vx),
    ];
    [
        vx + w * tx + y * tz - z * ty,
        vy + w * ty + z * tx - x * tz,
        vz + w * tz + x * ty - y * tx,
    ]
}

fn multiply_quaternion([aw, ax, ay, az]: [f32; 4], [bw, bx, by, bz]: [f32; 4]) -> [f32; 4] {
    [
        aw * bw - ax * bx - ay * by - az * bz,
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
    ]
}

impl MotionGaugeDescriptor {
    #[must_use]
    pub fn is_valid(&self) -> bool {
        self.rotation().is_some()
            && self.zoom.is_finite()
            && self.zoom > 0.0
            && matches!(self.center_shape.as_str(), "sphere" | "cube" | "helmet")
            && self
                .axis_colors
                .iter()
                .flatten()
                .all(|value| value.is_finite() && (0.0..=1.0).contains(value))
            && self
                .output_direction
                .is_none_or(|direction| normalize(direction).is_some())
    }

    /// FRD body in the NED observer frame: inverse(observer) × refToNed × source × bodyFromFrd.
    #[must_use]
    pub fn rotation(&self) -> Option<[f32; 4]> {
        let [w, x, y, z] = normalize(self.observer_quaternion)?;
        let reference = normalize(self.source_frame.reference_to_ned)?;
        let body = normalize(self.source_frame.body_from_frd)?;
        let source = normalize(self.orientation)?;
        normalize(multiply_quaternion(
            multiply_quaternion([w, -x, -y, -z], reference),
            multiply_quaternion(source, body),
        ))
    }

    #[must_use]
    pub fn zoom(&self) -> f32 {
        self.zoom.clamp(0.5, 3.0)
    }

    #[must_use]
    pub fn size(&self) -> u32 {
        self.size.clamp(64, 2048)
    }

    /// World reference in the observer frame; deliberately independent of source attitude.
    #[must_use]
    pub fn output_direction(&self) -> Option<[f32; 3]> {
        let direction = rotate_vector(
            normalize(self.source_frame.reference_to_ned)?,
            normalize(self.output_direction?)?,
        );
        let [w, x, y, z] = normalize(self.observer_quaternion)?;
        Some(rotate_vector([w, -x, -y, -z], direction))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobeDescriptor {
    pub source: Box<LayerDescriptor>,
    pub source_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_scope: Option<String>,
    pub observer_quaternion: [f32; 4],
    pub view_rotation: [f32; 9],
    pub fov: f32,
    pub distortion: f32,
    pub aspect: f32,
    pub zoom: f32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub avm: bool,
    /// Signed canonical Z of the AVM virtual eye (metres).
    #[serde(default = "default_avm_eye_z")]
    pub avm_eye_z: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inspector: Option<GlobeInspectorDescriptor>,
}

fn default_avm_eye_z() -> f32 {
    -4.0
}

impl GlobeDescriptor {
    #[must_use]
    pub fn is_valid(&self) -> bool {
        self.source.globe.is_none()
            && (!self.avm
                || (self.avm_eye_z.is_finite() && (1.0..=8.0).contains(&self.avm_eye_z.abs())))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobeInspectorDescriptor {
    pub distance: f32,
    #[serde(default = "default_inspector_vertical_fov")]
    pub vertical_fov: f32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub full_coverage: bool,
}

fn default_inspector_vertical_fov() -> f32 {
    45.0
}

impl GlobeInspectorDescriptor {
    #[must_use]
    pub fn distance(&self) -> f32 {
        if self.distance.is_finite() {
            self.distance.clamp(1.2, 8.0)
        } else {
            3.0
        }
    }

    #[must_use]
    pub fn vertical_fov(&self) -> f32 {
        if self.vertical_fov.is_finite() {
            self.vertical_fov.clamp(15.0, 100.0)
        } else {
            default_inspector_vertical_fov()
        }
    }

    #[must_use]
    pub fn dimensions(&self) -> (u32, u32) {
        (self.width.clamp(1, 2048), self.height.clamp(1, 2048))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuadTransformDescriptor {
    pub center_x: f32,
    pub center_y: f32,
    pub width: f32,
    pub height: f32,
    pub rotation_degrees: f32,
    pub flip_x: bool,
    pub flip_y: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerMaskDescriptor {
    pub texture_id: String,
    pub feather: f32,
    pub inverted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasTextureDescriptor {
    pub id: String,
    pub width: u32,
    pub height: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn motion() -> MotionGaugeDescriptor {
        MotionGaugeDescriptor {
            orientation: [1.0, 0.0, 0.0, 0.0],
            source_frame: SourceOrientationFrame {
                reference_to_ned: [1.0, 0.0, 0.0, 0.0],
                body_from_frd: [1.0, 0.0, 0.0, 0.0],
            },
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            zoom: 1.0,
            show_axes: [true; 3],
            axis_colors: [
                [1.0, 0.0, 0.0, 1.0],
                [0.0, 1.0, 0.0, 1.0],
                [0.0, 0.0, 1.0, 1.0],
            ],
            show_labels: true,
            center_shape: "sphere".into(),
            output_direction: None,
            size: 256,
        }
    }

    fn assert_vector(actual: [f32; 3], expected: [f32; 3]) {
        for (actual, expected) in actual.into_iter().zip(expected) {
            assert!((actual - expected).abs() < 1e-5, "{actual} != {expected}");
        }
    }

    #[test]
    fn motion_wxyz_quarter_turns_and_observer_inverse() {
        let s = std::f32::consts::FRAC_1_SQRT_2;
        let mut gauge = motion();
        for (q, axis, expected) in [
            ([s, s, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]),
            ([s, 0.0, s, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]),
            ([s, 0.0, 0.0, s], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ] {
            gauge.orientation = q.map(|v| v * 7.0);
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), expected);
            gauge.orientation = q.map(|v| -v);
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), expected);
            gauge.observer_quaternion = q;
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), axis);
            gauge.observer_quaternion = [1.0, 0.0, 0.0, 0.0];
        }
        // Noncommuting source and observer rotations catch reversed multiplication.
        gauge.orientation = [s, s, 0.0, 0.0];
        gauge.observer_quaternion = [s, 0.0, 0.0, s];
        assert_vector(
            rotate_vector(gauge.rotation().unwrap(), [1.0, 0.0, 0.0]),
            [0.0, -1.0, 0.0],
        );
        assert_vector(
            rotate_vector(gauge.rotation().unwrap(), [0.0, 1.0, 0.0]),
            [0.0, 0.0, 1.0],
        );
    }

    #[test]
    fn motion_converts_body_and_reference_independently_to_frd_ned() {
        let s = std::f32::consts::FRAC_1_SQRT_2;
        let mut gauge = motion();
        gauge.source_frame = SourceOrientationFrame {
            reference_to_ned: [0.0, s, s, 0.0],
            body_from_frd: [-0.5, -0.5, -0.5, 0.5],
        };
        let upright = [s, s, 0.0, 0.0];
        gauge.orientation = upright;
        for axis in [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]] {
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), axis);
        }
        // Positive FRD roll, pitch, yaw are about engine -Z, +X, -Y respectively.
        for (delta, axis, expected) in [
            ([s, 0.0, 0.0, -s], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]),
            ([s, s, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, -1.0]),
            ([s, 0.0, -s, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ] {
            gauge.orientation = multiply_quaternion(upright, delta);
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), expected);
            gauge.orientation = gauge.orientation.map(|component| -component * 5.0);
            assert_vector(rotate_vector(gauge.rotation().unwrap(), axis), expected);
        }
        gauge.output_direction = Some([0.0, 1.0, 0.0]);
        assert_vector(gauge.output_direction().unwrap(), [1.0, 0.0, 0.0]);
        gauge.source_frame.body_from_frd = [0.0; 4];
        assert!(!gauge.is_valid());
    }

    #[test]
    fn motion_world_reference_never_follows_source_attitude() {
        let mut gauge = motion();
        gauge.output_direction = Some([3.0, 0.0, 0.0]);
        let s = std::f32::consts::FRAC_1_SQRT_2;
        gauge.observer_quaternion = [s, 0.0, 0.0, s];
        assert_vector(gauge.output_direction().unwrap(), [0.0, -1.0, 0.0]);
        gauge.orientation = [s, 0.0, s, 0.0];
        assert_vector(gauge.output_direction().unwrap(), [0.0, -1.0, 0.0]);
    }

    #[test]
    fn motion_validation_clamps_and_wire_roundtrip() {
        let mut gauge = motion();
        gauge.orientation = [f32::MAX, f32::MAX, 0.0, 0.0];
        gauge.observer_quaternion = [f32::MIN_POSITIVE, 0.0, 0.0, 0.0];
        gauge.zoom = 100.0;
        gauge.size = u32::MAX;
        assert!(gauge.is_valid());
        assert_eq!(gauge.zoom(), 3.0);
        assert_eq!(gauge.size(), 2048);
        gauge.zoom = 0.01;
        gauge.size = 0;
        assert_eq!(gauge.zoom(), 0.5);
        assert_eq!(gauge.size(), 64);
        let encoded = serde_json::to_value(&gauge).unwrap();
        assert!(encoded.get("observerQuaternion").is_some());
        assert!(encoded.get("axisColors").is_some());
        assert!(encoded.get("outputDirection").is_none());
        assert!(
            serde_json::from_value::<MotionGaugeDescriptor>(encoded)
                .unwrap()
                .is_valid()
        );

        for q in [
            [0.0; 4],
            [f32::NAN, 0.0, 0.0, 0.0],
            [f32::INFINITY, 0.0, 0.0, 0.0],
        ] {
            let mut invalid = motion();
            invalid.orientation = q;
            assert!(!invalid.is_valid());
            invalid = motion();
            invalid.observer_quaternion = q;
            assert!(!invalid.is_valid());
            invalid = motion();
            invalid.source_frame.reference_to_ned = q;
            assert!(!invalid.is_valid());
            invalid = motion();
            invalid.source_frame.body_from_frd = q;
            assert!(!invalid.is_valid());
        }
        for zoom in [0.0, -1.0, f32::NAN, f32::INFINITY] {
            let mut invalid = motion();
            invalid.zoom = zoom;
            assert!(!invalid.is_valid());
        }
        for direction in [[0.0; 3], [f32::NAN, 1.0, 0.0]] {
            let mut invalid = motion();
            invalid.output_direction = Some(direction);
            assert!(!invalid.is_valid());
        }
        let mut invalid = motion();
        invalid.axis_colors[0][0] = f32::NAN;
        assert!(!invalid.is_valid());
        invalid.axis_colors[0][0] = 1.1;
        assert!(!invalid.is_valid());
        invalid = motion();
        invalid.center_shape = "pyramid".into();
        assert!(!invalid.is_valid());
        let mut helmet = motion();
        helmet.center_shape = "helmet".into();
        assert!(helmet.is_valid());
    }

    #[test]
    fn deserialize_layer_without_pre_transforms() {
        let json = r#"{
            "textureId": "tex-1",
            "transform": {
                "centerX": 960.0,
                "centerY": 540.0,
                "width": 1920.0,
                "height": 1080.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false
            },
            "opacity": 1.0,
            "blendMode": "normal",
            "mask": null
        }"#;
        let layer: LayerDescriptor = serde_json::from_str(json).unwrap();
        assert!(layer.pre_transform_passes.is_empty());
        assert!(layer.motion.is_none());
        assert_eq!(layer.texture_id, "tex-1");
    }

    #[test]
    fn deserialize_layer_with_pre_transforms() {
        let json = r#"{
            "textureId": "tex-1",
            "transform": {
                "centerX": 960.0,
                "centerY": 540.0,
                "width": 1920.0,
                "height": 1080.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false
            },
            "opacity": 1.0,
            "blendMode": "normal",
            "mask": null,
            "preTransformPasses": [
                {
                    "shader": "panorama-projection",
                    "packedParams": [1.047, 0.5, 0.0, 0.0, 0.0, 2.0, 1.0]
                }
            ]
        }"#;
        let layer: LayerDescriptor = serde_json::from_str(json).unwrap();
        assert_eq!(layer.pre_transform_passes.len(), 1);
        assert_eq!(layer.pre_transform_passes[0].shader, "panorama-projection");
    }

    #[test]
    fn deserialize_layer_ignores_unknown_fields() {
        let json = r#"{
            "textureId": "tex-1",
            "transform": {
                "centerX": 960.0,
                "centerY": 540.0,
                "width": 1920.0,
                "height": 1080.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false
            },
            "opacity": 1.0,
            "blendMode": "normal",
            "mask": null,
            "panorama": {
                "mode": "little-planet",
                "fov": 100.0,
                "distortion": 0.0,
                "pan": 0.0,
                "tilt": 0.0,
                "roll": 0.0
            }
        }"#;
        let layer: LayerDescriptor = serde_json::from_str(json).unwrap();
        assert_eq!(layer.texture_id, "tex-1");
    }

    #[test]
    fn deserialize_and_serialize_globe_layer() {
        let json = r#"{
            "textureId": "globe-tex",
            "transform": {
                "centerX": 200.0,
                "centerY": 200.0,
                "width": 256.0,
                "height": 256.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false
            },
            "opacity": 1.0,
            "blendMode": "normal",
            "mask": null,
            "globe": {
                "source": {
                    "textureId": "video-source",
                    "transform": {
                        "centerX": 256.0,
                        "centerY": 128.0,
                        "width": 512.0,
                        "height": 256.0,
                        "rotationDegrees": 0.0,
                        "flipX": false,
                        "flipY": false
                    },
                    "opacity": 1.0,
                    "blendMode": "normal",
                    "mask": null
                },
                "sourceKey": "clip1:pts1000",
                "observerQuaternion": [1.0, 0.0, 0.0, 0.0],
                "viewRotation": [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                "fov": 120.0,
                "distortion": 0.5,
                "aspect": 1.777,
                "zoom": 1.0
            }
        }"#;
        let layer: LayerDescriptor = serde_json::from_str(json).unwrap();
        assert!(layer.globe.is_some());
        let globe = layer.globe.as_ref().unwrap();
        assert_eq!(globe.source_key, "clip1:pts1000");
        assert_eq!(globe.observer_quaternion, [1.0, 0.0, 0.0, 0.0]);
        assert_eq!(globe.fov, 120.0);
        assert_eq!(globe.distortion, 0.5);
        assert_eq!(globe.aspect, 1.777);
        assert_eq!(globe.zoom, 1.0);
        assert!(globe.inspector.is_none());
        assert!(globe.is_valid());
        assert!(globe.source.globe.is_none());

        // Roundtrip serialization
        let serialized = serde_json::to_string(&layer).unwrap();
        assert!(!serialized.contains("\"inspector\""));
        let roundtrip: LayerDescriptor = serde_json::from_str(&serialized).unwrap();
        let rt_globe = roundtrip.globe.as_ref().unwrap();
        assert_eq!(rt_globe.source_key, globe.source_key);
        assert_eq!(rt_globe.fov, globe.fov);
        assert_eq!(rt_globe.distortion, globe.distortion);

        let mut inspector_layer = roundtrip;
        inspector_layer.globe.as_mut().unwrap().inspector = Some(GlobeInspectorDescriptor {
            distance: 2.5,
            vertical_fov: 55.0,
            width: 960,
            height: 540,
            full_coverage: true,
        });
        let inspector_json = serde_json::to_value(&inspector_layer).unwrap();
        assert_eq!(inspector_json["globe"]["inspector"]["verticalFov"], 55.0);
        assert_eq!(inspector_json["globe"]["inspector"]["fullCoverage"], true);
        let inspector_roundtrip: LayerDescriptor = serde_json::from_value(inspector_json).unwrap();
        let inspector = inspector_roundtrip.globe.unwrap().inspector.unwrap();
        assert_eq!(inspector.distance(), 2.5);
        assert_eq!(inspector.dimensions(), (960, 540));
    }
    #[test]
    fn inspector_defaults_and_bounds() {
        let inspector: GlobeInspectorDescriptor =
            serde_json::from_str(r#"{"distance":3.0,"width":640,"height":360}"#).unwrap();
        assert_eq!(inspector.vertical_fov, 45.0);
        assert!(!inspector.full_coverage);
        assert_eq!(inspector.dimensions(), (640, 360));
        let roundtrip: GlobeInspectorDescriptor =
            serde_json::from_str(&serde_json::to_string(&inspector).unwrap()).unwrap();
        assert_eq!(roundtrip.distance(), 3.0);
        assert_eq!(roundtrip.vertical_fov(), 45.0);

        let mut bounded = inspector;
        bounded.distance = 0.0;
        bounded.vertical_fov = 360.0;
        bounded.width = 0;
        bounded.height = u32::MAX;
        assert_eq!(bounded.distance(), 1.2);
        assert_eq!(bounded.vertical_fov(), 100.0);
        assert_eq!(bounded.dimensions(), (1, 2048));
        bounded.distance = 100.0;
        assert_eq!(bounded.distance(), 8.0);
        bounded.distance = f32::NAN;
        bounded.vertical_fov = f32::INFINITY;
        assert_eq!(bounded.distance(), 3.0);
        assert_eq!(bounded.vertical_fov(), 45.0);
    }

    #[test]
    fn globe_validation_detects_nested_globe() {
        let inner = LayerDescriptor {
            texture_id: "inner".into(),
            transform: QuadTransformDescriptor {
                center_x: 0.0,
                center_y: 0.0,
                width: 100.0,
                height: 100.0,
                rotation_degrees: 0.0,
                flip_x: false,
                flip_y: false,
            },
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            effect_pass_groups: vec![],
            masks: Vec::new(),
            pre_transform_passes: vec![],
            globe: None,
            motion: None,
        };
        let valid_globe = GlobeDescriptor {
            source: Box::new(inner.clone()),
            source_key: "k1".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 90.0,
            distortion: 0.0,
            aspect: 1.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: None,
        };
        assert!(valid_globe.is_valid());

        let mut inner_with_globe = inner;
        inner_with_globe.globe = Some(valid_globe.clone());
        let invalid_globe = GlobeDescriptor {
            source: Box::new(inner_with_globe),
            source_key: "k2".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 90.0,
            distortion: 0.0,
            aspect: 1.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: None,
        };
        assert!(!invalid_globe.is_valid());
    }
}
