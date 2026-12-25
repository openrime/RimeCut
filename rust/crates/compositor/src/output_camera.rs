//! Shared output-camera geometry. Input lens calibration is deliberately independent.
mod legacy;
pub use legacy::migrate_legacy_sphere_distortion;

use std::f64::consts::PI;

/// Output lens with independent framing angle and spherical distortion.
/// `view_fov` controls vertical image-plane scale; it is not a measured HFOV.
/// Input-camera calibration and the AVM virtual eye are separate contracts.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedSphereCamera {
    pub view_fov: f64,
    pub distortion: f64,
    pub aspect: f64,
}

impl UnifiedSphereCamera {
    pub fn validate(self) -> Result<Self, &'static str> {
        if !self.view_fov.is_finite() || self.view_fov <= 0.0 || self.view_fov >= 180.0 {
            return Err(
                "internal sphere viewFov must be finite and strictly between 0 and 180 degrees",
            );
        }
        if !self.distortion.is_finite() || !(0.0..=1.0).contains(&self.distortion) {
            return Err("sphere camera distortion must be finite and within 0..1");
        }
        if !self.aspect.is_finite() || self.aspect <= 0.0 {
            return Err("sphere camera aspect must be finite and positive");
        }
        Ok(self)
    }

    fn scale(self) -> f64 {
        (self.view_fov.to_radians() * 0.5).tan()
    }

    /// Unit ray in the existing +X right, +Y down, +Z forward output basis.
    pub fn direction(self, u: f64, v: f64) -> Option<[f64; 3]> {
        self.validate().ok()?;
        if !u.is_finite() || !v.is_finite() {
            return None;
        }
        let scale = self.scale();
        let x = (2.0 * u - 1.0) * self.aspect * scale;
        let y = (2.0 * v - 1.0) * scale;
        let radius_squared = x * x + y * y;
        if !radius_squared.is_finite() {
            return None;
        }
        let e = self.distortion;
        let lambda = (e + (1.0 + (1.0 - e * e) * radius_squared).sqrt()) / (1.0 + radius_squared);
        Some([lambda * x, lambda * y, lambda - e])
    }

    /// Inverse on the forward projection branch; invisible rays stay invisible.
    pub fn point(self, direction: [f64; 3]) -> Option<[f64; 2]> {
        self.validate().ok()?;
        let norm = direction[0].hypot(direction[1]).hypot(direction[2]);
        if !norm.is_finite() || norm <= 0.0 {
            return None;
        }
        let [x, y, z] = direction.map(|value| value / norm);
        let denominator = z + self.distortion;
        if denominator <= 0.0 {
            return None;
        }
        let scale = self.scale();
        let u = (x / denominator / (self.aspect * scale) + 1.0) * 0.5;
        let v = (y / denominator / scale + 1.0) * 0.5;
        if !u.is_finite()
            || !v.is_finite()
            || !(-1e-9..=1.0 + 1e-9).contains(&u)
            || !(-1e-9..=1.0 + 1e-9).contains(&v)
        {
            return None;
        }
        Some([u, v])
    }

    /// Unfolded coverage in degrees: horizontal, vertical, diagonal.
    /// atan2 retains coverage beyond 180 degrees instead of taking a short arc.
    pub fn coverage(self) -> Result<[f64; 3], &'static str> {
        self.validate()?;
        let angle = |u, v| {
            self.direction(u, v)
                .map(|[x, y, z]| 2.0 * x.hypot(y).atan2(z).to_degrees())
                .ok_or("sphere camera image-plane extent is not finite")
        };
        Ok([angle(1.0, 0.5)?, angle(0.5, 1.0)?, angle(1.0, 1.0)?])
    }
}

/// Horizontal image-plane extent is bounded independently of output aspect.
/// The endpoints give HFOV 1 degree at e=0 and 359 degrees at e=1.
const SPHERE_MIN_PLANE_ANGLE: f64 = 1.0;
const SPHERE_MAX_PLANE_ANGLE: f64 = 179.5;
// Native DJI wheel measurements. These constrain authoring, not saved-camera playback.
const SPHERE_MIN_VIEW_ANGLE: f64 = 20.0;
const SPHERE_MAX_VIEW_ANGLE: f64 = 150.0;

pub fn sphere_from_horizontal(
    fov: f64,
    distortion: f64,
    aspect: f64,
) -> Result<UnifiedSphereCamera, &'static str> {
    if !fov.is_finite()
        || !(1.0 - 1e-9..=359.0 + 1e-9).contains(&fov)
        || !distortion.is_finite()
        || !(0.0..=1.0).contains(&distortion)
        || !aspect.is_finite()
        || aspect <= 0.0
    {
        return Err(
            "sphere camera requires finite HFOV 1..359, distortion 0..1 and positive aspect",
        );
    }
    let theta = fov.to_radians() * 0.5;
    let denominator = theta.cos() + distortion;
    if denominator <= 0.0 {
        return Err("HFOV is unreachable at this distortion; increase distortion or reduce HFOV");
    }
    let extent = theta.sin() / denominator;
    let plane_angle = 2.0 * extent.atan().to_degrees();
    if !(SPHERE_MIN_PLANE_ANGLE - 1e-8..=SPHERE_MAX_PLANE_ANGLE + 1e-8).contains(&plane_angle) {
        return Err("HFOV/distortion exceeds the finite sphere projection domain");
    }
    UnifiedSphereCamera {
        view_fov: 2.0 * (extent / aspect).atan().to_degrees(),
        distortion,
        aspect,
    }
    .validate()
}

/// Coerce finite evaluated `(fov, distortion)` values into the reachable
/// spherical projection domain while preserving already-valid pairs verbatim
/// and prioritizing the authored horizontal field of view.
pub fn clamp_sphere_horizontal(fov: f64, distortion: f64) -> Result<[f64; 2], &'static str> {
    if !fov.is_finite() || !distortion.is_finite() {
        return Err("sphere camera requires finite HFOV and distortion");
    }
    if (1.0..=359.0).contains(&fov)
        && (0.0..=1.0).contains(&distortion)
        && sphere_from_horizontal(fov, distortion, 1.0).is_ok()
    {
        return Ok([fov, distortion]);
    }
    let clamped_fov = fov.clamp(1.0, 359.0);
    let theta = clamped_fov.to_radians() * 0.5;
    let extent_min = (SPHERE_MIN_PLANE_ANGLE.to_radians() * 0.5).tan();
    let extent_max = (SPHERE_MAX_PLANE_ANGLE.to_radians() * 0.5).tan();
    let min_e = (theta.sin() / extent_max - theta.cos()).clamp(0.0, 1.0);
    let max_e = (theta.sin() / extent_min - theta.cos()).clamp(min_e, 1.0);
    let clamped_distortion = distortion.clamp(min_e, max_e);
    Ok([clamped_fov, clamped_distortion])
}

/// Internal V, editable H interval, editable e interval, horizontal plane extent,
/// and fixed H slider interval. An empty e interval has minimum > maximum.
/// Saved cameras outside the authoring interval remain renderable.
pub fn sphere_camera_metrics(
    fov: f64,
    distortion: f64,
    aspect: f64,
) -> Result<[f64; 8], &'static str> {
    let camera = sphere_from_horizontal(fov, distortion, aspect)?;
    let extent_min = (aspect * (SPHERE_MIN_VIEW_ANGLE.to_radians() * 0.5).tan())
        .max((SPHERE_MIN_PLANE_ANGLE.to_radians() * 0.5).tan());
    let extent_max = (aspect * (SPHERE_MAX_VIEW_ANGLE.to_radians() * 0.5).tan())
        .min((SPHERE_MAX_PLANE_ANGLE.to_radians() * 0.5).tan());
    let coverage = |extent: f64, e: f64| {
        UnifiedSphereCamera {
            view_fov: 2.0 * extent.atan().to_degrees(),
            distortion: e,
            aspect: 1.0,
        }
        .coverage()
        .map(|v| v[0].clamp(1.0, 359.0))
    };
    let theta = fov.to_radians() * 0.5;
    let min_e = (theta.sin() / extent_max - theta.cos()).max(0.0);
    let max_e = (theta.sin() / extent_min - theta.cos()).min(1.0);
    // Remove numerical noise at a closed endpoint without inventing a valid
    // interval for old cameras that genuinely have no editable e at this H.
    let min_e = if min_e <= 1.0 + 1e-12 {
        min_e.min(1.0)
    } else {
        min_e
    };
    let max_e = if max_e >= -1e-12 {
        max_e.max(0.0)
    } else {
        max_e
    };
    Ok([
        camera.view_fov,
        coverage(extent_min, distortion)?,
        coverage(extent_max, distortion)?,
        min_e,
        max_e,
        camera.scale() * aspect,
        coverage(extent_min, 0.0)?,
        coverage(extent_max, 1.0)?,
    ])
}

/// Reversible automatic-zoom path. The anchor belongs to the editor interaction,
/// never to rendering or movement playback. Returns H, e and the retained anchor.
pub fn zoom_sphere_horizontal(
    fov: f64,
    distortion: f64,
    aspect: f64,
    delta: f64,
    anchor: Option<[f64; 2]>,
) -> Result<[f64; 4], &'static str> {
    sphere_from_horizontal(fov, distortion, aspect)?;
    if !delta.is_finite() {
        return Err("sphere camera zoom delta must be finite");
    }
    let anchor = anchor
        .filter(|a| sphere_from_horizontal(a[0], a[1], aspect).is_ok())
        .unwrap_or([fov, distortion]);
    let origin = sphere_from_horizontal(anchor[0], anchor[1], aspect)?;
    let span = SPHERE_MAX_VIEW_ANGLE - SPHERE_MIN_VIEW_ANGLE;
    // Include a saved out-of-range origin so the first inward step is continuous
    // and reversing can recover it. Do not allow further outward travel there.
    let minimum = SPHERE_MIN_VIEW_ANGLE.min(origin.view_fov);
    let maximum = SPHERE_MAX_VIEW_ANGLE.max(origin.view_fov);
    let lower = if origin.view_fov < SPHERE_MIN_VIEW_ANGLE {
        0.0
    } else {
        ((minimum - origin.view_fov) / span).min(-origin.distortion)
    };
    let upper = if origin.view_fov > SPHERE_MAX_VIEW_ANGLE {
        0.0
    } else {
        ((maximum - origin.view_fov) / span).max(1.0 - origin.distortion)
    };
    let sample = |position: f64| -> Result<[f64; 2], &'static str> {
        let lens = UnifiedSphereCamera {
            view_fov: (origin.view_fov + span * position).clamp(minimum, maximum),
            distortion: (origin.distortion + position).clamp(0.0, 1.0),
            aspect,
        };
        Ok([lens.coverage()?[0].clamp(1.0, 359.0), lens.distortion])
    };
    // H increases strictly along the path until the complete endpoint, even
    // while one channel is saturated. Thus it also identifies the return path.
    let (mut lo, mut hi) = (lower, upper);
    for _ in 0..56 {
        let mid = (lo + hi) * 0.5;
        if sample(mid)?[0] < fov {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let position = (lo + hi) * 0.5;
    if (sample(position)?[1] - distortion).abs() > 1e-8 {
        // An external/manual change selects a new path instead of snapping back.
        return zoom_sphere_horizontal(fov, distortion, aspect, delta, None);
    }
    let next = sample((position + delta).clamp(lower, upper))?;
    Ok([next[0], next[1], anchor[0], anchor[1]])
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct OutputCamera {
    pub erp: bool,
    #[serde(default)]
    pub avm: bool,
    #[serde(rename = "avmDistance", default = "default_avm_distance")]
    pub avm_distance: f64,
    /// Authored horizontal field of view (AVM retains its bowl framing convention).
    #[serde(default)]
    pub fov: f64,
    #[serde(default)]
    pub distortion: f64,
    pub aspect: f64,
}

pub fn default_avm_distance() -> f64 {
    4.0
}

const AVM_SOURCE: [f64; 3] = [0.0, -1.5, 0.0];
const AVM_MAX_DISTANCE: f64 = 4096.0;
const MAT3_IDENTITY: [f64; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];

fn normalize_vector(v: [f64; 3]) -> Option<[f64; 3]> {
    let norm = v[0].hypot(v[1]).hypot(v[2]);
    if !norm.is_finite() || norm <= 1e-12 {
        return None;
    }
    Some(v.map(|component| component / norm))
}

/// First forward hit on y = -0.08 * max(length(xz) - 4, 0)^2.
/// Both supported eyes start above this concave surface, so the residual is
/// convex and has at most one positive crossing. Near-upward rays may miss
/// the finite 4096m domain; those are invalid rather than an invented horizon.
fn bowl_intersection(eye: [f64; 3], ray: [f64; 3]) -> Option<[f64; 3]> {
    let ray = normalize_vector(ray)?;
    let residual = |t: f64| {
        let x = eye[0] + t * ray[0];
        let y = eye[1] + t * ray[1];
        let z = eye[2] + t * ray[2];
        y + 0.08 * (x.hypot(z) - 4.0).max(0.0).powi(2)
    };
    if !residual(0.0).is_finite() || residual(0.0) >= 0.0 {
        return None;
    }
    let mut high = 1.0;
    while high < AVM_MAX_DISTANCE && residual(high) < 0.0 {
        high *= 2.0;
    }
    if !residual(high).is_finite() || residual(high) < 0.0 {
        return None;
    }
    let mut low = 0.0;
    for _ in 0..40 {
        let mid = (low + high) * 0.5;
        if residual(mid) < 0.0 {
            low = mid;
        } else {
            high = mid;
        }
    }
    let t = (low + high) * 0.5;
    Some(std::array::from_fn(|i| eye[i] + t * ray[i]))
}

impl OutputCamera {
    pub fn validate(self) -> Result<Self, &'static str> {
        if !self.aspect.is_finite() || self.aspect <= 0.0 {
            return Err("output camera aspect must be finite and positive");
        }
        if self.erp && self.avm {
            return Err("output camera cannot be both ERP and AVM");
        }
        if self.avm && (!self.avm_distance.is_finite() || !(1.0..=8.0).contains(&self.avm_distance))
        {
            return Err("AVM camera distance must be within 1..8 metres");
        }
        if self.avm && (!self.fov.is_finite() || !(1.0..=180.0).contains(&self.fov)) {
            return Err("AVM camera requires HFOV 1..180");
        }
        if !self.erp && !self.avm {
            self.sphere()?;
        }
        Ok(self)
    }

    fn sphere(self) -> Result<UnifiedSphereCamera, &'static str> {
        sphere_from_horizontal(self.fov, self.distortion, self.aspect)
    }

    pub fn coverage(self) -> Result<[f64; 3], &'static str> {
        self.validate()?;
        if self.erp {
            return Ok([360.0, 180.0, 360.0]);
        }
        if !self.avm {
            return self.sphere()?.coverage();
        }
        let scale = (self.effective_fov().to_radians() * 0.5).tan();
        Ok([
            self.effective_fov(),
            2.0 * (scale / self.aspect).atan().to_degrees(),
            2.0 * (scale * 1.0_f64.hypot(1.0 / self.aspect))
                .atan()
                .to_degrees(),
        ])
    }

    fn effective_fov(self) -> f64 {
        if self.fov <= 150.0 {
            self.fov
        } else {
            150.0 + (self.fov - 150.0) * (2.0 / 3.0)
        }
    }

    /// Local output ray, before world pose and any AVM surface reprojection.
    fn view_ray(self, u: f64, v: f64) -> Option<[f64; 3]> {
        self.validate().ok()?;
        if !u.is_finite() || !v.is_finite() {
            return None;
        }
        if self.erp {
            let lon = (u - 0.5) * 2.0 * PI;
            let lat = (v - 0.5) * PI;
            return Some([lon.sin() * lat.cos(), lat.sin(), lon.cos() * lat.cos()]);
        }
        let x = 2.0 * u - 1.0;
        let y = (2.0 * v - 1.0) / self.aspect;
        if self.avm {
            let scale = (self.effective_fov().to_radians() / 2.0).tan();
            return normalize_vector([x * scale, y * scale, 1.0]);
        }
        self.sphere().ok()?.direction(u, v)
    }

    pub fn direction(self, u: f64, v: f64) -> Option<[f64; 3]> {
        if !self.avm {
            return self.view_ray(u, v);
        }
        self.direction_with_view(u, v, &MAT3_IDENTITY, 1.0)
    }

    /// `view` includes pose and preView. Stabilization/source adapters act on
    /// this resulting common-optical-center source direction, not on the eye.
    /// `pan_direction` signs the world eye Z so the rider stays behind in
    /// canonical tracking space, including the double-sphere 180-degree basis.
    pub fn direction_with_view(
        self,
        u: f64,
        v: f64,
        view: &[f64; 9],
        pan_direction: f64,
    ) -> Option<[f64; 3]> {
        let ray = mat3_vec(view, self.view_ray(u, v)?);
        if !self.avm {
            return normalize_vector(ray);
        }
        if pan_direction != 1.0 && pan_direction != -1.0 {
            return None;
        }
        let point = bowl_intersection([0.0, -2.5, -self.avm_distance * pan_direction], ray)?;
        normalize_vector(std::array::from_fn(|i| point[i] - AVM_SOURCE[i]))
    }

    /// Inverse source sampling ray to a world-space virtual-eye ray, without
    /// imposing the current output frustum (used for target centering).
    pub fn avm_view_direction(self, direction: [f64; 3], pan_direction: f64) -> Option<[f64; 3]> {
        self.validate().ok()?;
        if !self.avm || (pan_direction != 1.0 && pan_direction != -1.0) {
            return None;
        }
        let point = bowl_intersection(AVM_SOURCE, direction)?;
        let eye = [0.0, -2.5, -self.avm_distance * pan_direction];
        let ray = normalize_vector(std::array::from_fn(|i| point[i] - eye[i]))?;
        // Only the first visible bowl hit is invertible, including the finite
        // range cutoff. Never project an occluded/far point as a valid pixel.
        let visible = bowl_intersection(eye, ray)?;
        let error = (visible[0] - point[0])
            .hypot(visible[1] - point[1])
            .hypot(visible[2] - point[2]);
        if error > 1e-7 * (1.0 + point[0].hypot(point[1]).hypot(point[2])) {
            return None;
        }
        Some(ray)
    }

    pub fn point_with_view(
        self,
        direction: [f64; 3],
        view: &[f64; 9],
        pan_direction: f64,
    ) -> Option<[f64; 2]> {
        if !self.avm {
            return self.point(mat3_vec(&mat3_transpose(view), direction));
        }
        let ray = self.avm_view_direction(direction, pan_direction)?;
        let [x, y, z] = mat3_vec(&mat3_transpose(view), ray);
        if !z.is_finite() || z <= 1e-12 {
            return None;
        }
        let scale = (self.effective_fov().to_radians() / 2.0).tan();
        let u = (x / z / scale + 1.0) / 2.0;
        let v = (y / z / scale * self.aspect + 1.0) / 2.0;
        if !(-1e-9..=1.0 + 1e-9).contains(&u) || !(-1e-9..=1.0 + 1e-9).contains(&v) {
            return None;
        }
        Some([u, v])
    }

    pub fn point(self, d: [f64; 3]) -> Option<[f64; 2]> {
        if self.avm {
            return self.point_with_view(d, &MAT3_IDENTITY, 1.0);
        }
        self.validate().ok()?;
        let norm = d[0].hypot(d[1]).hypot(d[2]);
        if !norm.is_finite() || norm == 0.0 {
            return None;
        }
        let [x, y, z] = d.map(|n| n / norm);
        if self.erp {
            if x.hypot(z) < 1e-14 {
                return None;
            }
            return Some([
                (x.atan2(z) / (2.0 * PI) + 0.5).rem_euclid(1.0),
                y.clamp(-1.0, 1.0).asin() / PI + 0.5,
            ]);
        }
        self.sphere().ok()?.point([x, y, z])
    }
}

/// Panorama view angles are stored in the project document and evaluated by Rust.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PanoramaPose {
    pub pan: f64,
    pub tilt: f64,
    pub roll: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PanoramaAdapter {
    #[serde(rename = "panDirection")]
    pub pan_direction: f64,
    #[serde(rename = "preView")]
    pub pre_view: Option<[f64; 9]>,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PanoramaStatus {
    Pose,
    NoChange,
    Reset,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PanoramaDragOutput {
    pub status: PanoramaStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pose: Option<PanoramaPose>,
    #[serde(rename = "resetAnchor", skip_serializing_if = "Option::is_none")]
    pub reset_anchor: Option<bool>,
}

impl PanoramaDragOutput {
    fn pose(pose: PanoramaPose) -> Self {
        Self {
            status: PanoramaStatus::Pose,
            pose: Some(pose),
            reset_anchor: None,
        }
    }
    fn no_change(pose: PanoramaPose) -> Self {
        Self {
            status: PanoramaStatus::NoChange,
            pose: Some(pose),
            reset_anchor: None,
        }
    }
    fn reset() -> Self {
        Self {
            status: PanoramaStatus::Reset,
            pose: None,
            reset_anchor: Some(true),
        }
    }
}

pub fn pose_to_matrix(pose: PanoramaPose, pan_direction: f64) -> [f64; 9] {
    let sign = if pan_direction < 0.0 { -1.0 } else { 1.0 };
    let yaw = pose.pan.to_radians() * sign + if sign < 0.0 { PI } else { 0.0 };
    let pitch = pose.tilt.to_radians();
    let roll = pose.roll.to_radians();
    let (sy, cy) = yaw.sin_cos();
    let (sp, cp) = pitch.sin_cos();
    let (sr, cr) = roll.sin_cos();
    [
        cy * cr - sy * sp * sr,
        cy * sr + sy * sp * cr,
        -sy * cp,
        -cp * sr,
        cp * cr,
        sp,
        sy * cr + cy * sp * sr,
        sy * sr - cy * sp * cr,
        cy * cp,
    ]
}

pub fn mat3_mul(a: &[f64; 9], b: &[f64; 9]) -> [f64; 9] {
    let mut out = [0.0; 9];
    for row in 0..3 {
        for col in 0..3 {
            out[row * 3 + col] = (0..3).map(|k| a[row * 3 + k] * b[k * 3 + col]).sum();
        }
    }
    out
}

pub fn mat3_vec(m: &[f64; 9], v: [f64; 3]) -> [f64; 3] {
    [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ]
}

pub fn mat3_transpose(m: &[f64; 9]) -> [f64; 9] {
    [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
}

fn mat3_det(m: &[f64; 9]) -> f64 {
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6])
        + m[2] * (m[3] * m[7] - m[4] * m[6])
}

pub fn validate_view_adapter(adapter: &PanoramaAdapter) -> Result<[f64; 9], &'static str> {
    if adapter.pan_direction != 1.0 && adapter.pan_direction != -1.0 {
        return Err("panDirection must be 1 or -1");
    }
    let basis = adapter
        .pre_view
        .unwrap_or([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]);
    if basis.iter().any(|v| !v.is_finite()) {
        return Err("preView matrix must be finite");
    }
    let product = mat3_mul(&mat3_transpose(&basis), &basis);
    for row in 0..3 {
        for col in 0..3 {
            let expected = if row == col { 1.0 } else { 0.0 };
            if (product[row * 3 + col] - expected).abs() > 1e-4 {
                return Err("preView matrix must be orthogonal");
            }
        }
    }
    if (mat3_det(&basis).abs() - 1.0).abs() > 1e-4 {
        return Err("preView determinant must be ±1");
    }
    Ok(basis)
}

fn unwrap_angle(value: f64, reference: f64) -> f64 {
    let difference = value - reference;
    let mut wrapped = (difference + 180.0).rem_euclid(360.0) - 180.0;
    if wrapped == -180.0 && difference > 0.0 {
        wrapped = 180.0;
    }
    reference + wrapped
}

pub fn matrix_to_pose(m: &[f64; 9], previous: PanoramaPose, pan_direction: f64) -> PanoramaPose {
    let sign = if pan_direction < 0.0 { -1.0 } else { 1.0 };
    let offset = if sign < 0.0 { PI } else { 0.0 };
    let pitch_sin = m[5].clamp(-1.0, 1.0);
    let pitch_cos = m[2].hypot(m[8]);
    if pitch_cos < 1e-10 {
        let yaw = previous.pan.to_radians() * sign + offset;
        let (pitch, roll) = if pitch_sin > 0.0 {
            (PI / 2.0, m[1].atan2(m[0]) - yaw)
        } else {
            (-PI / 2.0, yaw - (-m[1]).atan2(m[0]))
        };
        return PanoramaPose {
            pan: previous.pan,
            tilt: unwrap_angle(pitch.to_degrees(), previous.tilt),
            roll: unwrap_angle(roll.to_degrees(), previous.roll),
        };
    }
    let pitch = pitch_sin.atan2(pitch_cos);
    let yaw = (-m[2]).atan2(m[8]);
    let roll = (-m[3]).atan2(m[4]);
    let candidate = PanoramaPose {
        pan: unwrap_angle(((yaw - offset) * sign).to_degrees(), previous.pan),
        tilt: unwrap_angle(pitch.to_degrees(), previous.tilt),
        roll: unwrap_angle(roll.to_degrees(), previous.roll),
    };
    let alternate_pitch = if pitch >= 0.0 {
        PI - pitch
    } else {
        -PI - pitch
    };
    let alternate = PanoramaPose {
        pan: unwrap_angle(
            (((m[2]).atan2(-m[8]) - offset) * sign).to_degrees(),
            previous.pan,
        ),
        tilt: unwrap_angle(alternate_pitch.to_degrees(), previous.tilt),
        roll: unwrap_angle(m[3].atan2(-m[4]).to_degrees(), previous.roll),
    };
    let score = |p: PanoramaPose| {
        (p.pan - previous.pan).powi(2)
            + (p.tilt - previous.tilt).powi(2)
            + (p.roll - previous.roll).powi(2)
    };
    if score(candidate) <= score(alternate) {
        candidate
    } else {
        alternate
    }
}

#[cfg(test)]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// A decomposed pose is only usable when it re-encodes to the exact target
/// basis; otherwise the branch choice near a pole would silently rotate the
/// rendered view.
fn verify_pose_and_matrix(
    candidate: PanoramaPose,
    target_matrix: &[f64; 9],
    pan_direction: f64,
) -> bool {
    if !candidate.pan.is_finite() || !candidate.tilt.is_finite() || !candidate.roll.is_finite() {
        return false;
    }
    let re_encoded = pose_to_matrix(candidate, pan_direction);
    for index in 0..9 {
        if (re_encoded[index] - target_matrix[index]).abs() > 1e-9 {
            return false;
        }
    }
    true
}

pub fn validate_pose(pose: PanoramaPose) -> Result<PanoramaPose, &'static str> {
    if !pose.pan.is_finite() || !pose.tilt.is_finite() || !pose.roll.is_finite() {
        return Err("panorama pose angles must be finite");
    }
    Ok(pose)
}
/// Resolve one gesture segment from its captured pose/UV to the current UV.
/// The two center-section angle rulers express input intent, not a fixed-point
/// ray fit. Never feed an intermediate result back as this gesture's pose.
pub fn panorama_drag_pose(
    camera: OutputCamera,
    pose: PanoramaPose,
    adapter: &PanoramaAdapter,
    from_uv: [f64; 2],
    to_uv: [f64; 2],
) -> Result<PanoramaDragOutput, &'static str> {
    camera.validate()?;
    validate_pose(pose)?;
    let basis = validate_view_adapter(adapter)?;
    if from_uv.iter().chain(to_uv.iter()).any(|v| !v.is_finite()) {
        return Err("UV coordinates must be finite");
    }
    if from_uv == to_uv {
        return Ok(PanoramaDragOutput::no_change(pose));
    }
    if camera.avm {
        let view = mat3_mul(&pose_to_matrix(pose, adapter.pan_direction), &basis);
        if camera
            .direction_with_view(from_uv[0], from_uv[1], &view, adapter.pan_direction)
            .is_none()
        {
            return Ok(PanoramaDragOutput::reset());
        }
    }
    let angles = |uv: [f64; 2]| -> Result<[f64; 2], &'static str> {
        if camera.erp {
            return Ok([(uv[0] - 0.5) * 2.0 * PI, (uv[1] - 0.5) * PI]);
        }
        let h = camera
            .view_ray(uv[0], 0.5)
            .ok_or("horizontal drag ruler is not finite")?;
        let v = camera
            .view_ray(0.5, uv[1])
            .ok_or("vertical drag ruler is not finite")?;
        Ok([h[0].atan2(h[2]), v[1].atan2(v[2])])
    };
    let from = angles(from_uv)?;
    let to = angles(to_uv)?;
    let intent = mat3_vec(&basis, [to[0] - from[0], to[1] - from[1], 0.0]);
    let (sr, cr) = pose.roll.to_radians().sin_cos();
    let horizontal = cr * intent[0] + sr * intent[1];
    let vertical = -sr * intent[0] + cr * intent[1];
    // Fixed for this segment. Pitch input must not reopen yaw compensation
    // as an intermediate preview moves out of the pole neighborhood.
    let inner = 5.0_f64.to_radians().sin();
    let outer = 15.0_f64.to_radians().sin();
    let progress = ((pose.tilt.to_radians().cos().abs() - inner) / (outer - inner)).clamp(0.0, 1.0);
    let yaw_gain = progress * progress * (3.0 - 2.0 * progress);
    let next = PanoramaPose {
        pan: pose.pan + horizontal.to_degrees() * yaw_gain * adapter.pan_direction,
        tilt: pose.tilt - vertical.to_degrees(),
        roll: pose.roll,
    };
    validate_pose(next)?;
    if camera.avm {
        let view = mat3_mul(&pose_to_matrix(next, adapter.pan_direction), &basis);
        if camera
            .direction_with_view(to_uv[0], to_uv[1], &view, adapter.pan_direction)
            .is_none()
        {
            return Ok(PanoramaDragOutput::reset());
        }
    }
    if next == pose {
        return Ok(PanoramaDragOutput::no_change(pose));
    }
    Ok(PanoramaDragOutput::pose(next))
}

pub fn panorama_align_pose(
    target: PanoramaPose,
    reference: PanoramaPose,
    adapter: &PanoramaAdapter,
) -> Result<PanoramaPose, &'static str> {
    let target = validate_pose(target)?;
    let reference = validate_pose(reference)?;
    validate_view_adapter(adapter)?;
    // Align on the matrix, not per angle: choosing the decomposition branch
    // nearest the reference is what keeps a pan sweep continuous across 180°.
    let target_matrix = pose_to_matrix(target, adapter.pan_direction);
    let aligned = matrix_to_pose(&target_matrix, reference, adapter.pan_direction);
    if !verify_pose_and_matrix(aligned, &target_matrix, adapter.pan_direction) {
        return Ok(target);
    }
    Ok(aligned)
}

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputViewDirectionInput {
    pub pose: PanoramaPose,
    pub adapter: PanoramaAdapter,
    pub source_orientation: [f64; 4],
    pub correction: Option<[f64; 4]>,
    pub view_basis: Option<[f64; 4]>,
    #[serde(default)]
    pub camera: Option<OutputCamera>,
}

fn rotate_quaternion(
    q: [f64; 4],
    vector: [f64; 3],
    inverse: bool,
) -> Result<[f64; 3], &'static str> {
    let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
    if !norm.is_finite() || norm < 1e-12 {
        return Err("invalid orientation quaternion");
    }
    let sign = if inverse { -1.0 } else { 1.0 };
    let [w, x, y, z] = [
        q[0] / norm,
        q[1] * sign / norm,
        q[2] * sign / norm,
        q[3] * sign / norm,
    ];
    let t = [
        2.0 * (y * vector[2] - z * vector[1]),
        2.0 * (z * vector[0] - x * vector[2]),
        2.0 * (x * vector[1] - y * vector[0]),
    ];
    Ok([
        vector[0] + w * t[0] + y * t[2] - z * t[1],
        vector[1] + w * t[1] + z * t[0] - x * t[2],
        vector[2] + w * t[2] + x * t[1] - y * t[0],
    ])
}

pub fn output_view_direction(input: &OutputViewDirectionInput) -> Result<[f64; 3], &'static str> {
    if [input.pose.pan, input.pose.tilt, input.pose.roll]
        .iter()
        .any(|v| !v.is_finite())
    {
        return Err("panorama pose angles must be finite");
    }
    let basis = validate_view_adapter(&input.adapter)?;
    let view = pose_to_matrix(input.pose, input.adapter.pan_direction);
    let mut direction = if let Some(camera) = input.camera.filter(|camera| camera.avm) {
        camera.validate()?;
        camera
            .direction_with_view(
                0.5,
                0.5,
                &mat3_mul(&view, &basis),
                input.adapter.pan_direction,
            )
            .ok_or("AVM view center does not intersect the bowl")?
    } else {
        mat3_vec(&view, mat3_vec(&basis, [0.0, 0.0, 1.0]))
    };
    if let Some(q) = input.view_basis {
        direction = rotate_quaternion(q, direction, true)?;
    }
    if let Some(q) = input.correction {
        direction = rotate_quaternion(q, direction, true)?;
    }
    direction = rotate_quaternion(input.source_orientation, direction, false)?;
    let norm = direction.iter().map(|v| v * v).sum::<f64>().sqrt();
    if !norm.is_finite() || norm == 0.0 {
        return Err("invalid panorama view direction");
    }
    Ok(direction.map(|v| v / norm))
}
#[cfg(test)]
mod tests {
    use super::*;
    const FLIP_X: [f64; 9] = [-1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];

    #[test]
    fn avm_center_samples_ground_before_basis_and_stabilization() {
        let camera = OutputCamera {
            erp: false,
            avm: true,
            avm_distance: 4.0,
            fov: 100.0,
            distortion: 0.0,
            aspect: 1.0,
        };
        let angle = 0.3_f64;
        let basis = [angle.cos(), 0.0, 0.0, angle.sin()];
        let orientation = [angle.cos(), angle.sin(), 0.0, 0.0];
        let ground_z = -4.0 + 2.5 / 30.0_f64.to_radians().tan();
        for pan_direction in [1.0, -1.0] {
            let mut input = OutputViewDirectionInput {
                pose: PanoramaPose {
                    pan: 0.0,
                    tilt: 30.0,
                    roll: 0.0,
                },
                adapter: PanoramaAdapter {
                    pan_direction,
                    pre_view: Some(FLIP_X),
                },
                source_orientation: orientation,
                correction: Some(orientation),
                view_basis: Some(basis),
                camera: Some(camera),
            };
            let source = normalize_vector([0.0, 1.5, pan_direction * ground_z]).unwrap();
            let expected = rotate_quaternion(basis, source, true).unwrap();
            let actual = output_view_direction(&input).unwrap();
            for i in 0..3 {
                assert!((actual[i] - expected[i]).abs() < 1e-10);
            }
            input.pose.tilt = -90.0;
            assert!(output_view_direction(&input).is_err());
            input.pose.tilt = 30.0;
            input.camera = Some(OutputCamera {
                avm_distance: 9.0,
                ..camera
            });
            assert!(output_view_direction(&input).is_err());
        }
    }
    #[test]
    fn camera_roundtrip_and_horizontal_fov() {
        for aspect in [0.5, 1.0, 16.0 / 9.0, 2.0] {
            for fov in [20.0, 30.0, 40.0, 60.0, 90.0, 120.0, 138.0, 150.0] {
                for distortion in [0.0, 0.25, 0.5, 1.0] {
                    let camera = OutputCamera {
                        erp: false,
                        avm: false,
                        avm_distance: 4.0,
                        fov,
                        distortion,
                        aspect,
                    };
                    assert!(camera.coverage().is_ok());
                    for [u, v] in [[0.0, 0.0], [1.0, 1.0], [0.5, 0.5], [0.2, 0.8], [1.0, 0.5]] {
                        let d = camera.direction(u, v).unwrap();
                        let p = camera.point(d).unwrap();
                        assert!((p[0] - u).abs() < 1e-6 && (p[1] - v).abs() < 1e-6);
                    }
                }
            }
        }
    }
    #[test]
    fn avm_bowl_roundtrip_with_world_pose_and_pre_view() {
        for distance in [1.0, 4.0, 8.0] {
            for aspect in [0.5, 1.0, 16.0 / 9.0, 2.0] {
                for fov in [1.0, 100.0, 150.0, 170.0, 180.0] {
                    let camera = OutputCamera {
                        erp: false,
                        avm: true,
                        avm_distance: distance,
                        fov,
                        distortion: 0.0,
                        aspect,
                    };
                    let effective_fov = if fov <= 150.0 {
                        fov
                    } else {
                        150.0 + (fov - 150.0) * (2.0 / 3.0)
                    };
                    assert!((camera.coverage().unwrap()[0] - effective_fov).abs() < 1e-12);
                    for pan_direction in [1.0, -1.0] {
                        for pre_view in [MAT3_IDENTITY, FLIP_X] {
                            let pose = PanoramaPose {
                                pan: 35.0,
                                tilt: 30.0,
                                roll: -12.0,
                            };
                            let view = mat3_mul(&pose_to_matrix(pose, pan_direction), &pre_view);
                            for [u, v] in
                                [[0.0, 0.0], [1.0, 1.0], [0.5, 0.5], [0.2, 0.8], [1.0, 0.5]]
                            {
                                let Some(direction) =
                                    camera.direction_with_view(u, v, &view, pan_direction)
                                else {
                                    continue;
                                };
                                let point = camera
                                    .point_with_view(direction, &view, pan_direction)
                                    .expect("visible bowl hit must invert");
                                assert!(
                                    (point[0] - u).abs() < 1e-7 && (point[1] - v).abs() < 1e-7,
                                    "roundtrip {point:?} != [{u}, {v}], camera {camera:?}"
                                );
                                assert_eq!(
                                    Some(direction),
                                    OutputCamera {
                                        distortion: 1.0,
                                        ..camera
                                    }
                                    .direction_with_view(
                                        u,
                                        v,
                                        &view,
                                        pan_direction
                                    )
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn avm_pose_intersects_ground_and_curved_bowl_before_sampling() {
        let camera = OutputCamera {
            erp: false,
            avm: true,
            avm_distance: 4.0,
            fov: 100.0,
            distortion: 0.0,
            aspect: 16.0 / 9.0,
        };
        let default_view = pose_to_matrix(
            PanoramaPose {
                pan: 0.0,
                tilt: 30.0,
                roll: 0.0,
            },
            1.0,
        );
        let ground_z = -4.0 + 2.5 / 30.0_f64.to_radians().tan();
        let expected = normalize_vector([0.0, 1.5, ground_z]).unwrap();
        let actual = camera
            .direction_with_view(0.5, 0.5, &default_view, 1.0)
            .unwrap();
        for i in 0..3 {
            assert!((actual[i] - expected[i]).abs() < 1e-10);
        }
        // Actual flat and bent surface points, not a second projection model.
        for point in [[1.0, 0.0, 0.0], [5.0, -0.08, 0.0]] {
            let ray: [f64; 3] = [point[0], point[1] + 2.5, point[2] + 4.0];
            let pose = PanoramaPose {
                pan: -ray[0].atan2(ray[2]).to_degrees(),
                tilt: ray[1].atan2(ray[0].hypot(ray[2])).to_degrees(),
                roll: 0.0,
            };
            let view = pose_to_matrix(pose, 1.0);
            let source = normalize_vector([point[0], point[1] + 1.5, point[2]]).unwrap();
            let sampled = camera.direction_with_view(0.5, 0.5, &view, 1.0).unwrap();
            for i in 0..3 {
                assert!((sampled[i] - source[i]).abs() < 1e-10);
            }
            let restored = camera.point_with_view(source, &view, 1.0).unwrap();
            assert!((restored[0] - 0.5).abs() < 1e-10 && (restored[1] - 0.5).abs() < 1e-10);
        }
        let near = OutputCamera {
            avm_distance: 1.0,
            ..camera
        }
        .direction_with_view(0.5, 0.5, &default_view, 1.0)
        .unwrap();
        let far = OutputCamera {
            avm_distance: 8.0,
            ..camera
        }
        .direction_with_view(0.5, 0.5, &default_view, 1.0)
        .unwrap();
        assert!(
            near[2] > 0.0 && far[2] < 0.0,
            "distance must move the fixed virtual eye"
        );
    }

    #[test]
    fn avm_validation_and_invisible_geometry() {
        let camera = OutputCamera {
            erp: false,
            avm: true,
            avm_distance: 4.0,
            fov: 100.0,
            distortion: 0.0,
            aspect: 1.0,
        };
        assert!(
            OutputCamera {
                erp: true,
                ..camera
            }
            .validate()
            .is_err()
        );
        assert!(
            OutputCamera {
                fov: 180.1,
                ..camera
            }
            .validate()
            .is_err()
        );
        for avm_distance in [f64::NAN, f64::INFINITY, 0.99, 8.01] {
            assert!(
                OutputCamera {
                    avm_distance,
                    ..camera
                }
                .validate()
                .is_err()
            );
        }
        for avm_distance in [1.0, 4.0, 8.0] {
            assert!(
                OutputCamera {
                    avm_distance,
                    ..camera
                }
                .validate()
                .is_ok()
            );
        }
        let decoded: OutputCamera =
            serde_json::from_str(r#"{"erp":false,"avm":true,"fov":100,"correction":0,"aspect":1}"#)
                .unwrap();
        assert_eq!(decoded.avm_distance, 4.0);
        assert!(bowl_intersection(AVM_SOURCE, [0.0, -1.0, 0.0]).is_none());
        assert!(bowl_intersection(AVM_SOURCE, [0.0, -1.0, 1e-8]).is_none());
        assert!(camera.point([0.0, -1.0, 0.0]).is_none());
        assert!(camera.point([0.0, 0.0, -1.0]).is_none());
        assert!(camera.point([0.0, 0.0, 0.0]).is_none());
        assert!(camera.direction(f64::NAN, 0.5).is_none());
        let up_view = pose_to_matrix(
            PanoramaPose {
                pan: 0.0,
                tilt: -90.0,
                roll: 0.0,
            },
            1.0,
        );
        assert!(
            camera
                .direction_with_view(0.5, 0.5, &up_view, 1.0)
                .is_none()
        );
        let outside = camera.direction(1.01, 0.5).unwrap();
        assert!(camera.point(outside).is_none());
    }

    #[test]
    fn avm_drag_respects_visible_geometry_and_resets_blank_points() {
        for distance in [1.0, 4.0, 8.0] {
            let camera = OutputCamera {
                erp: false,
                avm: true,
                avm_distance: distance,
                fov: 100.0,
                distortion: 0.0,
                aspect: 16.0 / 9.0,
            };
            for adapter in [
                PanoramaAdapter {
                    pan_direction: 1.0,
                    pre_view: Some(FLIP_X),
                },
                PanoramaAdapter {
                    pan_direction: -1.0,
                    pre_view: None,
                },
            ] {
                let pose = PanoramaPose {
                    pan: 15.0,
                    tilt: 30.0,
                    roll: 12.0,
                };
                let from = [0.4, 0.55];
                let to = [0.55, 0.45];
                let pre_view = adapter.pre_view.unwrap_or(MAT3_IDENTITY);
                let view = mat3_mul(&pose_to_matrix(pose, adapter.pan_direction), &pre_view);
                assert!(
                    camera
                        .direction_with_view(from[0], from[1], &view, adapter.pan_direction)
                        .is_some()
                );
                let result = panorama_drag_pose(camera, pose, &adapter, from, to).unwrap();
                assert_eq!(result.status, PanoramaStatus::Pose);
                let next = result.pose.unwrap();
                // Axis intent keeps visibility, not the original bowl grab point.
                assert_eq!(next.roll, pose.roll);
                let next_view = mat3_mul(&pose_to_matrix(next, adapter.pan_direction), &pre_view);
                let moved = camera
                    .direction_with_view(to[0], to[1], &next_view, adapter.pan_direction)
                    .unwrap();
                let restored = camera
                    .point_with_view(moved, &next_view, adapter.pan_direction)
                    .unwrap();
                assert!((restored[0] - to[0]).abs() < 1e-8 && (restored[1] - to[1]).abs() < 1e-8);
            }
            let adapter = PanoramaAdapter {
                pan_direction: 1.0,
                pre_view: None,
            };
            let up = PanoramaPose {
                pan: 0.0,
                tilt: -90.0,
                roll: 0.0,
            };
            assert_eq!(
                panorama_drag_pose(camera, up, &adapter, [0.5, 0.5], [0.55, 0.5])
                    .unwrap()
                    .status,
                PanoramaStatus::Reset
            );
        }
    }
}

#[cfg(test)]
mod panorama_gesture_tests {
    use super::*;
    const FLIP_X: [f64; 9] = [-1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    const IDENTITY: [f64; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];

    fn little_planet(fov: f64, correction: f64, aspect: f64) -> OutputCamera {
        OutputCamera {
            erp: false,
            avm: false,
            avm_distance: 4.0,
            fov,
            distortion: correction,
            aspect,
        }
    }

    fn erp(aspect: f64) -> OutputCamera {
        OutputCamera {
            erp: true,
            avm: false,
            avm_distance: 4.0,
            fov: 60.0,
            distortion: 0.0,
            aspect,
        }
    }

    #[test]
    fn vertical_intent_keeps_heading_and_direction_across_wide_lens() {
        let camera = little_planet(311.26221411633003, 1.0, 16.0 / 9.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        let anchor = PanoramaPose {
            pan: 23.0,
            tilt: 90.0,
            roll: 0.0,
        };
        for u in [0.1, 0.5, 0.65, 0.9] {
            let next = panorama_drag_pose(camera, anchor, &adapter, [u, 0.5], [u, 0.38])
                .expect("vertical intent")
                .pose
                .expect("pose");
            assert_eq!(next.pan, anchor.pan);
            assert_eq!(next.roll, anchor.roll);
            assert!(
                next.tilt > anchor.tilt,
                "upward pitch reversed at u={u}: {next:?}"
            );
        }
    }

    #[test]
    fn shader_sequential_rotations_reference_match() {
        for pan in [-180.0, -90.0, -45.0, 0.0, 30.0, 90.0, 180.0, 270.0, 720.0] {
            for tilt in [-85.0, -45.0, 0.0, 30.0, 60.0, 85.0] {
                for roll in [-170.0, -60.0, 0.0, 45.0, 120.0, 180.0] {
                    for pan_direction in [1.0, -1.0] {
                        let pose = PanoramaPose { pan, tilt, roll };
                        let matrix = pose_to_matrix(pose, pan_direction);

                        let sign = if pan_direction < 0.0 { -1.0 } else { 1.0 };
                        let offset = if pan_direction < 0.0 { PI } else { 0.0 };
                        let yaw = pan.to_radians() * sign + offset;
                        let pitch = tilt.to_radians();
                        let roll_rad = roll.to_radians();

                        let (sy, cy) = yaw.sin_cos();
                        let (sp, cp) = pitch.sin_cos();
                        let (sr, cr) = roll_rad.sin_cos();

                        // WGSL: ry = mat3x3f(vec3f(cy, 0.0, sy), vec3f(0.0, 1.0, 0.0), vec3f(-sy, 0.0, cy))
                        let ry = [cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy];
                        // WGSL: rx = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, cp, -sp), vec3f(0.0, sp, cp))
                        let rx = [1.0, 0.0, 0.0, 0.0, cp, sp, 0.0, -sp, cp];
                        // WGSL: rz = mat3x3f(vec3f(cr, -sr, 0.0), vec3f(sr, cr, 0.0), vec3f(0.0, 0.0, 1.0))
                        let rz = [cr, sr, 0.0, -sr, cr, 0.0, 0.0, 0.0, 1.0];

                        let expected = mat3_mul(&ry, &mat3_mul(&rx, &rz));
                        for index in 0..9 {
                            assert!(
                                (matrix[index] - expected[index]).abs() < 1e-12,
                                "pose {pose:?} pan_dir {pan_direction} index {index}: {} != {}",
                                matrix[index],
                                expected[index]
                            );
                        }

                        let recovered = matrix_to_pose(&matrix, pose, pan_direction);
                        let re_encoded = pose_to_matrix(recovered, pan_direction);
                        for index in 0..9 {
                            assert!(
                                (re_encoded[index] - expected[index]).abs() < 1e-10,
                                "decomposition mismatch at {index} for {pose:?}, recovered {recovered:?}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn axis_rulers_preserve_coverage_handedness_and_vertical_independence() {
        for camera in [
            erp(2.0),
            erp(1.0),
            little_planet(20.0, 0.0, 1.0),
            little_planet(311.26221411633003, 1.0, 16.0 / 9.0),
            little_planet(158.92128505387845, 0.5, 16.0 / 9.0),
            little_planet(131.45258319794377, 0.2, 16.0 / 9.0),
            little_planet(132.0, 0.5, 0.5),
        ] {
            let coverage = camera.coverage().expect("coverage");
            for sign in [-1.0, 1.0] {
                for basis in [IDENTITY, FLIP_X] {
                    let adapter = PanoramaAdapter {
                        pan_direction: sign,
                        pre_view: Some(basis),
                    };
                    let anchor = PanoramaPose {
                        pan: 743.0,
                        tilt: 0.0,
                        roll: 0.0,
                    };
                    let h = panorama_drag_pose(camera, anchor, &adapter, [0.0, 0.5], [1.0, 0.5])
                        .expect("horizontal ruler")
                        .pose
                        .expect("pose");
                    assert!((h.pan - anchor.pan - coverage[0] * basis[0] * sign).abs() < 1e-9);
                    assert_eq!(h.tilt, anchor.tilt);
                    assert_eq!(h.roll, anchor.roll);
                    for tilt in [-810.0, -90.0, 25.0, 80.0, 90.0, 100.0, 150.0, 809.0] {
                        let initial = PanoramaPose { tilt, ..anchor };
                        for u in [0.05, 0.5, 0.65, 0.95] {
                            let v =
                                panorama_drag_pose(camera, initial, &adapter, [u, 0.0], [u, 1.0])
                                    .expect("vertical ruler")
                                    .pose
                                    .expect("pose");
                            assert_eq!(v.pan, anchor.pan);
                            assert_eq!(v.roll, anchor.roll);
                            assert!((v.tilt - tilt + coverage[1]).abs() < 1e-9);
                            let reset =
                                panorama_drag_pose(camera, initial, &adapter, [u, 0.0], [u, 0.0])
                                    .expect("return to anchor");
                            assert_eq!(reset.status, PanoramaStatus::NoChange);
                            assert_eq!(reset.pose, Some(initial));
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn pole_drag_must_not_turn_yaw_into_visible_roll() {
        let camera = little_planet(120.0, 0.5, 16.0 / 9.0);
        for tilt in [
            -91.0, -90.001, -90.0, -89.0, 85.0, 89.0, 89.999, 90.0, 90.001, 91.0, 95.0, 269.0,
            809.0,
        ] {
            for pan_direction in [-1.0, 1.0] {
                for basis in [IDENTITY, FLIP_X] {
                    let adapter = PanoramaAdapter {
                        pan_direction,
                        pre_view: Some(basis),
                    };
                    for roll in [0.0, 45.0, 90.0, 180.0, 720.123456] {
                        let pose = PanoramaPose {
                            pan: 743.0,
                            tilt,
                            roll,
                        };
                        for from in [[0.5, 0.5], [0.500001, 0.5], [0.65, 0.55]] {
                            for delta in [[0.01, 0.0], [0.0, -0.01], [0.01, -0.01]] {
                                let to = [from[0] + delta[0], from[1] + delta[1]];
                                let next = panorama_drag_pose(camera, pose, &adapter, from, to)
                                    .expect("pole drag")
                                    .pose
                                    .expect("pose");
                                assert_eq!(next.roll, pose.roll);
                                assert!(
                                    (next.pan - pose.pan).abs() < 1e-9,
                                    "near-pole yaw jump: {pose:?} -> {next:?}"
                                );
                                let old_view =
                                    mat3_mul(&pose_to_matrix(pose, pan_direction), &basis);
                                let new_view =
                                    mat3_mul(&pose_to_matrix(next, pan_direction), &basis);
                                let relative = mat3_mul(&mat3_transpose(&old_view), &new_view);
                                let twist =
                                    (relative[1] - relative[3]).atan2(relative[0] + relative[4]);
                                assert!(twist.abs() < 1e-9, "visible twist {twist} at {pose:?}");
                                assert!((next.tilt - pose.tilt).abs() < 5.0);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn align_panorama_pose_continuity() {
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        let reference = PanoramaPose {
            pan: -179.0,
            tilt: 0.0,
            roll: 0.0,
        };
        let target = PanoramaPose {
            pan: 179.0,
            tilt: 0.0,
            roll: 0.0,
        };
        let aligned = panorama_align_pose(target, reference, &adapter).expect("valid align");
        assert!((aligned.pan - (-181.0)).abs() < 1e-5);
        assert!(aligned.tilt.abs() < 1e-5);
        assert!(aligned.roll.abs() < 1e-5);
    }

    #[test]
    fn align_positive_half_turn_keeps_forward_branch() {
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        for (target_pan, reference_pan, expected_pan) in [
            (180.0, 0.0, 180.0),
            (-180.0, 0.0, -180.0),
            (0.0, 540.0, 360.0),
            (0.0, -540.0, -360.0),
        ] {
            let target = PanoramaPose {
                pan: target_pan,
                tilt: 0.0,
                roll: 0.0,
            };
            let reference = PanoramaPose {
                pan: reference_pan,
                tilt: 0.0,
                roll: 0.0,
            };
            let aligned = panorama_align_pose(target, reference, &adapter).expect("valid align");
            assert!(
                (aligned.pan - expected_pan).abs() < 1e-9,
                "target {target_pan} from {reference_pan}: {} != {expected_pan}",
                aligned.pan
            );
            let expected_matrix = pose_to_matrix(target, adapter.pan_direction);
            assert!(verify_pose_and_matrix(
                aligned,
                &expected_matrix,
                adapter.pan_direction
            ));
        }
    }

    #[test]
    fn align_uses_matrix_branch_equivalence_not_per_angle_wrapping() {
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: Some(IDENTITY),
        };
        let reference = PanoramaPose {
            pan: 10.0,
            tilt: 30.0,
            roll: 10.0,
        };
        // Same rotation as the reference expressed through the opposite
        // branch: per-angle wrapping would keep (190, 150, 190) and the
        // playback handoff would sweep the long way around.
        let target = PanoramaPose {
            pan: 190.0,
            tilt: 150.0,
            roll: 190.0,
        };
        let target_matrix = pose_to_matrix(target, adapter.pan_direction);
        let reference_matrix = pose_to_matrix(reference, adapter.pan_direction);
        for index in 0..9 {
            assert!((target_matrix[index] - reference_matrix[index]).abs() < 1e-12);
        }

        let aligned = panorama_align_pose(target, reference, &adapter).expect("valid align");
        assert!(verify_pose_and_matrix(
            aligned,
            &target_matrix,
            adapter.pan_direction
        ));
        assert!(
            (aligned.pan - reference.pan).abs() < 1e-6,
            "pan {}",
            aligned.pan
        );
        assert!(
            (aligned.tilt - reference.tilt).abs() < 1e-6,
            "tilt {}",
            aligned.tilt
        );
        assert!(
            (aligned.roll - reference.roll).abs() < 1e-6,
            "roll {}",
            aligned.roll
        );
    }

    #[test]
    fn pole_and_two_family_continuity() {
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: Some(IDENTITY),
        };
        let previous = PanoramaPose {
            pan: 10.0,
            tilt: 89.0,
            roll: 5.0,
        };
        let target = PanoramaPose {
            pan: 10.0,
            tilt: 91.0,
            roll: 5.0,
        };
        let matrix = pose_to_matrix(target, adapter.pan_direction);
        let continuous = matrix_to_pose(&matrix, previous, adapter.pan_direction);
        assert!((continuous.tilt - 91.0).abs() < 1e-5);
        assert!((continuous.pan - 10.0).abs() < 1e-5);
        assert!((continuous.roll - 5.0).abs() < 1e-5);
    }

    #[test]
    fn erp_drag_preserves_unfolded_half_turn() {
        let camera = erp(2.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: Some(IDENTITY),
        };
        let pose = PanoramaPose {
            pan: 0.0,
            tilt: 0.0,
            roll: 0.0,
        };
        // The authored half turn must not fold to a short/ambiguous ray arc.
        let result = panorama_drag_pose(camera, pose, &adapter, [0.0, 0.5], [0.5, 0.5])
            .expect("unfolded drag");
        assert!((result.pose.expect("pose").pan - 180.0).abs() < 1e-9);
        assert_eq!(result.status, PanoramaStatus::Pose);
    }

    #[test]
    fn unbounded_cumulative_turns() {
        let camera = erp(2.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: Some(IDENTITY),
        };
        let pose = PanoramaPose {
            pan: 725.0,
            tilt: 10.0,
            roll: -5.0,
        };
        let result = panorama_drag_pose(camera, pose, &adapter, [0.5, 0.5], [0.51, 0.5])
            .expect("valid drag");
        let next_pose = result.pose.expect("drag changes pose");
        assert!(
            next_pose.pan > 700.0,
            "cumulative turns lost: pan={}",
            next_pose.pan
        );
    }

    #[test]
    fn identical_rays_preserve_authored_angles() {
        let camera = little_planet(90.0, 0.0, 1.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        let pose = PanoramaPose {
            pan: 725.0,
            tilt: -720.0,
            roll: 370.0,
        };
        let result =
            panorama_drag_pose(camera, pose, &adapter, [0.5, 0.5], [0.5, 0.5]).expect("zero drag");
        assert_eq!(result.status, PanoramaStatus::NoChange);
        assert_eq!(result.pose, Some(pose));
    }

    #[test]
    fn unreachable_pole_grab_keeps_roll_and_underdetermined_pan() {
        let camera = little_planet(120.0, 0.5, 16.0 / 9.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        for tilt in [-90.0, 90.0, 810.0] {
            let initial = PanoramaPose {
                pan: 743.0,
                tilt,
                roll: 720.0,
            };
            let next = panorama_drag_pose(camera, initial, &adapter, [0.5, 0.5], [0.6, 0.5])
                .expect("unreachable drag")
                .pose
                .expect("closest pose");
            assert_eq!(next.roll, initial.roll);
            assert!((next.pan - initial.pan).abs() < 1e-8);
            assert!((next.tilt - initial.tilt).abs() < 1e-8);

            let anchor = mat3_vec(&pose_to_matrix(initial, 1.0), [0.0, 0.0, 1.0]);
            let to = camera.direction(0.6, 0.5).expect("target ray");
            let best = dot(anchor, mat3_vec(&pose_to_matrix(next, 1.0), to));
            // No fixed-roll pose, including either pole branch, can make
            // this grabbed world pole follow a horizontal pointer move.
            for pan_delta in [-180.0, -30.0, 0.0, 30.0, 180.0] {
                for tilt_delta in [-180.0, -10.0, -0.01, 0.0, 0.01, 10.0, 180.0] {
                    let alternative = PanoramaPose {
                        pan: initial.pan + pan_delta,
                        tilt: initial.tilt + tilt_delta,
                        roll: initial.roll,
                    };
                    let error = dot(anchor, mat3_vec(&pose_to_matrix(alternative, 1.0), to));
                    assert!(best + 1e-12 >= error);
                }
            }
        }
    }

    #[test]
    fn large_near_pole_path_continuous() {
        let camera = erp(2.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: Some(IDENTITY),
        };
        let pose = PanoramaPose {
            pan: 10.0,
            tilt: 88.0,
            roll: 0.0,
        };
        let result = panorama_drag_pose(camera, pose, &adapter, [0.5, 0.98], [0.5, 0.60])
            .expect("valid drag");
        let next_pose = result.pose.expect("drag changes pose");
        assert!(next_pose.pan.is_finite());
        assert!(next_pose.tilt.is_finite());
        assert!(next_pose.roll.is_finite());
    }

    #[test]
    fn validation_failures() {
        let camera = little_planet(90.0, 0.0, 1.0);
        let pose = PanoramaPose {
            pan: 0.0,
            tilt: 0.0,
            roll: 0.0,
        };
        for adapter in [
            PanoramaAdapter {
                pan_direction: 0.0,
                pre_view: None,
            },
            PanoramaAdapter {
                pan_direction: 2.0,
                pre_view: None,
            },
            PanoramaAdapter {
                pan_direction: 1.0,
                pre_view: Some([2.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]),
            },
        ] {
            assert!(
                panorama_drag_pose(camera, pose, &adapter, [0.5, 0.5], [0.6, 0.5]).is_err(),
                "invalid adapter accepted: {adapter:?}"
            );
        }
        let valid = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        let nan_pose = PanoramaPose {
            pan: f64::NAN,
            tilt: 0.0,
            roll: 0.0,
        };
        assert!(panorama_drag_pose(camera, nan_pose, &valid, [0.5, 0.5], [0.6, 0.5]).is_err());
        assert!(panorama_align_pose(nan_pose, pose, &valid).is_err());
    }

    #[test]
    fn center_drag_crosses_poles_and_preserves_cumulative_pitch() {
        let camera = little_planet(120.0, 0.5, 16.0 / 9.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        for (initial_tilt, direction) in [(89.0, -1.0), (-89.0, 1.0), (809.0, -1.0)] {
            let initial = PanoramaPose {
                pan: 23.0,
                tilt: initial_tilt,
                roll: 0.0,
            };
            let mut pose = initial;
            let from = [0.5, 0.5];
            let to = [0.5, 0.5 + direction * 0.02];
            for _ in 0..6 {
                let previous = pose;
                pose = panorama_drag_pose(camera, pose, &adapter, from, to)
                    .expect("crossing drag")
                    .pose
                    .expect("crossing pose");
                assert!((pose.pan - initial.pan).abs() < 1e-8);
                assert!((pose.roll - initial.roll).abs() < 1e-8);
                assert!((pose.tilt - previous.tilt) * direction < 0.0);
            }
            assert!((pose.tilt - initial_tilt).abs() > 5.0);
            for _ in 0..6 {
                pose = panorama_drag_pose(camera, pose, &adapter, to, from)
                    .expect("reverse crossing")
                    .pose
                    .expect("reverse pose");
            }
            assert!((pose.pan - initial.pan).abs() < 1e-8);
            assert!((pose.tilt - initial.tilt).abs() < 1e-8);
            assert!((pose.roll - initial.roll).abs() < 1e-8);
        }
    }

    #[test]
    fn anchored_wide_paths_keep_heading_after_leaving_pole_region() {
        let camera = little_planet(311.26221411633003, 1.0, 16.0 / 9.0);
        let adapter = PanoramaAdapter {
            pan_direction: -1.0,
            pre_view: Some(FLIP_X),
        };
        for tilt in [-90.0, -89.0, 89.0, 90.0, 269.0, 809.0] {
            for roll in [0.0, 45.0, 90.0, 180.0] {
                let anchor = PanoramaPose {
                    pan: 743.0,
                    tilt,
                    roll,
                };
                {
                    let count = 64;
                    let mut previous = anchor;
                    for step in 1..=count {
                        let to = [0.65, 0.5 - 0.12 * step as f64 / count as f64];
                        let next = panorama_drag_pose(camera, anchor, &adapter, [0.65, 0.5], to)
                            .expect("anchored gesture")
                            .pose
                            .expect("pose");
                        assert_eq!(next.pan, anchor.pan);
                        assert_eq!(next.roll, anchor.roll);
                        let old = mat3_mul(&pose_to_matrix(previous, -1.0), &FLIP_X);
                        let new = mat3_mul(&pose_to_matrix(next, -1.0), &FLIP_X);
                        let q = mat3_mul(&mat3_transpose(&old), &new);
                        let twist = (q[1] - q[3]).atan2(q[0] + q[4]);
                        assert!(twist.abs() < 1e-9);
                        previous = next;
                    }
                    let returned =
                        panorama_drag_pose(camera, anchor, &adapter, [0.65, 0.5], [0.65, 0.5])
                            .expect("return")
                            .pose
                            .expect("anchor");
                    assert_eq!(returned, anchor);
                }
            }
        }
    }

    #[test]
    fn pole_protection_has_continuous_boundaries_and_finite_gain() {
        let camera = little_planet(120.0, 0.5, 16.0 / 9.0);
        let adapter = PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        };
        let drag = |tilt| {
            panorama_drag_pose(
                camera,
                PanoramaPose {
                    pan: 23.0,
                    tilt,
                    roll: 0.0,
                },
                &adapter,
                [0.5, 0.5],
                [0.5001, 0.5],
            )
            .expect("drag")
            .pose
            .expect("pose")
        };
        for tilt in [
            75.0, 85.0, 95.0, 105.0, -75.0, -85.0, -95.0, -105.0, 795.0, 805.0, 815.0, 825.0,
        ] {
            let a = drag(tilt - 0.00001);
            let b = drag(tilt + 0.00001);
            assert!(
                (a.pan - b.pan).abs() < 0.0001,
                "boundary jump at {tilt}: {a:?} {b:?}"
            );
            assert!((a.tilt - b.tilt).abs() < 0.0001);
        }
        for step in 0..=3000 {
            let tilt = 75.0 + step as f64 * 0.01;
            let next = drag(tilt);
            let relative = mat3_mul(
                &mat3_transpose(&pose_to_matrix(
                    PanoramaPose {
                        pan: 23.0,
                        tilt,
                        roll: 0.0,
                    },
                    1.0,
                )),
                &pose_to_matrix(next, 1.0),
            );
            let twist = (relative[1] - relative[3])
                .atan2(relative[0] + relative[4])
                .to_degrees();
            assert!(
                twist.abs() < 0.1,
                "small pointer move caused {twist} degrees of spin at {tilt}"
            );
            assert!((next.tilt - tilt).abs() < 0.1);
        }
    }
}
