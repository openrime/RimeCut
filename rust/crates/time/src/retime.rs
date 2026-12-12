use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use bridge::export;
use serde::{Deserialize, Serialize};

pub const MIN_RETIME_RATE: f64 = 0.01;
pub const MAX_RETIME_RATE: f64 = 5.0;
const MAX_REGISTRY_SIZE: usize = 256;
const MAX_INDEX_CELLS: usize = 65_536;
const QUADRATURE_DEPTH: usize = 24;
const GAUSS_NODES: [f64; 8] = [
    -0.9602898564975363,
    -0.7966664774136267,
    -0.525532409916329,
    -0.1834346424956498,
    0.1834346424956498,
    0.525532409916329,
    0.7966664774136267,
    0.9602898564975363,
];
const GAUSS_WEIGHTS: [f64; 8] = [
    0.1012285362903763,
    0.2223810344533745,
    0.3137066458778873,
    0.3626837833783620,
    0.3626837833783620,
    0.3137066458778873,
    0.2223810344533745,
    0.1012285362903763,
];

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetimeCurveHandle {
    pub dt: f64,
    pub dv: f64,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetimeSegmentKind {
    Step,
    Linear,
    Bezier,
}

impl Default for RetimeSegmentKind {
    fn default() -> Self {
        Self::Linear
    }
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetimeTangentMode {
    Auto,
    Aligned,
    Broken,
    Flat,
}

impl Default for RetimeTangentMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetimeSpeedPoint {
    pub id: String,
    pub source_time: f64,
    pub rate: f64,
    #[serde(default)]
    pub segment_to_next: RetimeSegmentKind,
    #[serde(default)]
    pub tangent_mode: RetimeTangentMode,
    #[serde(default)]
    pub left_handle: Option<RetimeCurveHandle>,
    #[serde(default)]
    pub right_handle: Option<RetimeCurveHandle>,
}

#[derive(Clone, Debug)]
struct IntegralCell {
    u_start: f64,
    u_end: f64,
    clip_start: f64,
    clip_end: f64,
}

#[derive(Clone, Debug)]
struct BezierSegment {
    span: f64,
    x1: f64,
    x2: f64,
    rates: [f64; 4],
    cells: Vec<IntegralCell>,
}

#[derive(Clone, Debug)]
enum SegmentKind {
    Step,
    Linear,
    Bezier(BezierSegment),
}

#[derive(Clone, Debug)]
struct Segment {
    source_start: f64,
    source_end: f64,
    rate_start: f64,
    rate_end: f64,
    clip_start: f64,
    clip_end: f64,
    kind: SegmentKind,
}

/// Native/headless callers own this value directly; only WASM uses the handle registry.
#[derive(Clone, Debug)]
pub struct CompiledRetime {
    constant_rate: Option<f64>,
    points: Vec<RetimeSpeedPoint>,
    segments: Vec<Segment>,
}

fn clamp_rate(rate: f64) -> f64 {
    if !rate.is_finite() || rate <= 0.0 {
        1.0
    } else {
        rate.clamp(MIN_RETIME_RATE, MAX_RETIME_RATE)
    }
}

fn cubic(values: [f64; 4], u: f64) -> f64 {
    let m = 1.0 - u;
    m * m * m * values[0]
        + 3.0 * m * m * u * values[1]
        + 3.0 * m * u * u * values[2]
        + u * u * u * values[3]
}

fn derivative(values: [f64; 4], u: f64) -> f64 {
    let m = 1.0 - u;
    3.0 * m * m * (values[1] - values[0])
        + 6.0 * m * u * (values[2] - values[1])
        + 3.0 * u * u * (values[3] - values[2])
}

fn normalize_points(mut points: Vec<RetimeSpeedPoint>) -> Result<Vec<RetimeSpeedPoint>, String> {
    let mut ids = HashSet::with_capacity(points.len());
    for point in &mut points {
        if point.id.is_empty() || !point.source_time.is_finite() || !point.rate.is_finite() {
            return Err("retime points require a non-empty id and finite sourceTime/rate".into());
        }
        if !ids.insert(point.id.clone()) {
            return Err(format!("duplicate retime point id {}", point.id));
        }
        for handle in [point.left_handle.as_ref(), point.right_handle.as_ref()]
            .into_iter()
            .flatten()
        {
            if !handle.dt.is_finite() || !handle.dv.is_finite() {
                return Err("retime handles require finite dt and dv".into());
            }
        }
        point.rate = point.rate.clamp(MIN_RETIME_RATE, MAX_RETIME_RATE);
    }
    // Stable sorting ensures the last point in document order wins a source collision.
    points.sort_by(|a, b| a.source_time.total_cmp(&b.source_time));
    let mut normalized: Vec<RetimeSpeedPoint> = Vec::with_capacity(points.len());
    for point in points {
        if let Some(previous) = normalized.last_mut() {
            if previous.source_time == point.source_time {
                *previous = point;
                continue;
            }
        }
        normalized.push(point);
    }
    Ok(normalized)
}

impl BezierSegment {
    fn compile_index(&mut self, tolerance: f64) -> Result<(), String> {
        // Split the rate polynomial at extrema and clamp intersections so
        // adaptive quadrature never has to integrate across a derivative kink.
        let [p0, p1, p2, p3] = self.rates;
        let a = -p0 + 3.0 * p1 - 3.0 * p2 + p3;
        let b = 2.0 * (p0 - 2.0 * p1 + p2);
        let c = p1 - p0;
        let mut extrema = vec![0.0, 1.0];
        if a.abs() < f64::EPSILON {
            if b.abs() > f64::EPSILON {
                let root = -c / b;
                if root > 0.0 && root < 1.0 {
                    extrema.push(root);
                }
            }
        } else {
            let discriminant = b * b - 4.0 * a * c;
            if discriminant >= 0.0 {
                for root in [
                    (-b - discriminant.sqrt()) / (2.0 * a),
                    (-b + discriminant.sqrt()) / (2.0 * a),
                ] {
                    if root > 0.0 && root < 1.0 {
                        extrema.push(root);
                    }
                }
            }
        }
        extrema.sort_by(f64::total_cmp);
        let mut boundaries = extrema.clone();
        for pair in extrema.windows(2) {
            for limit in [MIN_RETIME_RATE, MAX_RETIME_RATE] {
                let start = cubic(self.rates, pair[0]) - limit;
                let end = cubic(self.rates, pair[1]) - limit;
                if start == 0.0 || end == 0.0 || start.signum() == end.signum() {
                    continue;
                }
                let mut low = pair[0];
                let mut high = pair[1];
                for _ in 0..60 {
                    let middle = (low + high) * 0.5;
                    if (cubic(self.rates, middle) - limit).signum() == start.signum() {
                        low = middle;
                    } else {
                        high = middle;
                    }
                }
                boundaries.push((low + high) * 0.5);
            }
        }
        boundaries.sort_by(f64::total_cmp);
        boundaries.dedup();
        let mut cumulative = 0.0;
        for pair in boundaries.windows(2) {
            self.compile_cells(
                pair[0],
                pair[1],
                tolerance * (pair[1] - pair[0]),
                0,
                &mut cumulative,
            )?;
        }
        Ok(())
    }

    fn source_at(&self, u: f64) -> f64 {
        cubic([0.0, self.x1, self.x2, 1.0], u) * self.span
    }

    fn integrand(&self, u: f64) -> f64 {
        let rate = cubic(self.rates, u).clamp(MIN_RETIME_RATE, MAX_RETIME_RATE);
        derivative([0.0, self.x1, self.x2, 1.0], u).max(0.0) * self.span / rate
    }

    fn quadrature(&self, a: f64, b: f64) -> f64 {
        let half = (b - a) * 0.5;
        let middle = (a + b) * 0.5;
        GAUSS_NODES
            .iter()
            .zip(GAUSS_WEIGHTS)
            .map(|(node, weight)| weight * self.integrand(middle + half * node))
            .sum::<f64>()
            * half
    }
    fn compile_cells(
        &mut self,
        a: f64,
        b: f64,
        tolerance: f64,
        depth: usize,
        cumulative: &mut f64,
    ) -> Result<(), String> {
        let middle = (a + b) * 0.5;
        let coarse = self.quadrature(a, b);
        let left = self.quadrature(a, middle);
        let right = self.quadrature(middle, b);
        let fine = left + right;
        // A small parameter cell also bounds partial-query quadrature; overshooting
        // rate clamps create kinks and are refined by the same deterministic rule.
        if (fine - coarse).abs() <= tolerance.max(1e-12 * fine.abs().max(1.0))
            && b - a <= 1.0 / 128.0
        {
            if !fine.is_finite() || fine <= 0.0 {
                return Err("non-monotonic retime integral".into());
            }
            if self.cells.len() >= MAX_INDEX_CELLS {
                return Err("retime quadrature index exceeds deterministic limit".into());
            }
            let clip_start = *cumulative;
            *cumulative += fine;
            self.cells.push(IntegralCell {
                u_start: a,
                u_end: middle,
                clip_start,
                clip_end: clip_start + left,
            });
            self.cells.push(IntegralCell {
                u_start: middle,
                u_end: b,
                clip_start: clip_start + left,
                clip_end: *cumulative,
            });
            return Ok(());
        }
        if depth >= QUADRATURE_DEPTH {
            return Err("retime quadrature did not converge within tick tolerance".into());
        }
        self.compile_cells(a, middle, tolerance * 0.5, depth + 1, cumulative)?;
        self.compile_cells(middle, b, tolerance * 0.5, depth + 1, cumulative)
    }

    fn parameter_at_source(&self, source: f64) -> f64 {
        if source <= 0.0 {
            return 0.0;
        }
        if source >= self.span {
            return 1.0;
        }
        let mut low = 0.0;
        let mut high = 1.0;
        // 52 iterations keep source error below one tick even for multi-day spans.
        for _ in 0..52 {
            let mid = (low + high) * 0.5;
            if self.source_at(mid) < source {
                low = mid;
            } else {
                high = mid;
            }
        }
        (low + high) * 0.5
    }

    fn integral_at(&self, u: f64) -> f64 {
        if u <= 0.0 {
            return 0.0;
        }
        let index = self.cells.partition_point(|cell| cell.u_end < u);
        let Some(cell) = self
            .cells
            .get(index.min(self.cells.len().saturating_sub(1)))
        else {
            return f64::NAN;
        };
        if u >= cell.u_end {
            return cell.clip_end;
        }
        cell.clip_start + self.quadrature(cell.u_start, u)
    }

    fn source_at_clip(&self, target: f64) -> f64 {
        let index = self.cells.partition_point(|cell| cell.clip_end < target);
        let Some(cell) = self
            .cells
            .get(index.min(self.cells.len().saturating_sub(1)))
        else {
            return f64::NAN;
        };
        if target <= cell.clip_start {
            return self.source_at(cell.u_start);
        }
        if target >= cell.clip_end {
            return self.source_at(cell.u_end);
        }
        let mut low = cell.u_start;
        let mut high = cell.u_end;
        let mut u =
            low + (high - low) * (target - cell.clip_start) / (cell.clip_end - cell.clip_start);
        // Newton is bracketed; a degenerate horizontal time derivative falls back
        // to bisection. Only one cached integration cell is evaluated per solve.
        for _ in 0..32 {
            let value = cell.clip_start + self.quadrature(cell.u_start, u);
            let error = value - target;
            if error.abs() * MAX_RETIME_RATE < 0.0001 {
                return self.source_at(u);
            }
            if value < target {
                low = u;
            } else {
                high = u;
            }
            let slope = self.integrand(u);
            let candidate = u - error / slope;
            u = if candidate.is_finite() && candidate > low && candidate < high {
                candidate
            } else {
                (low + high) * 0.5
            };
        }
        self.source_at((low + high) * 0.5)
    }
}

impl Segment {
    fn integral_at_source(&self, source: f64) -> f64 {
        let span = self.source_end - self.source_start;
        let offset = (source - self.source_start).clamp(0.0, span);
        match &self.kind {
            SegmentKind::Step => offset / self.rate_start,
            SegmentKind::Linear => {
                let slope = (self.rate_end - self.rate_start) / span;
                if slope.abs() < 1e-15 / span {
                    offset / self.rate_start
                } else {
                    (slope * offset / self.rate_start).ln_1p() / slope
                }
            }
            SegmentKind::Bezier(bezier) => bezier.integral_at(bezier.parameter_at_source(offset)),
        }
    }

    fn source_at_clip(&self, clip: f64) -> f64 {
        let offset = clip - self.clip_start;
        match &self.kind {
            SegmentKind::Step => self.source_start + offset * self.rate_start,
            SegmentKind::Linear => {
                let slope =
                    (self.rate_end - self.rate_start) / (self.source_end - self.source_start);
                if slope.abs() < 1e-15 / (self.source_end - self.source_start) {
                    self.source_start + offset * self.rate_start
                } else {
                    self.source_start + self.rate_start * (slope * offset).exp_m1() / slope
                }
            }
            SegmentKind::Bezier(bezier) => self.source_start + bezier.source_at_clip(offset),
        }
    }
}

impl CompiledRetime {
    pub fn constant(rate: f64) -> Self {
        Self {
            constant_rate: Some(clamp_rate(rate)),
            points: Vec::new(),
            segments: Vec::new(),
        }
    }

    pub fn curve(points: Vec<RetimeSpeedPoint>) -> Result<Self, String> {
        let points = normalize_points(points)?;
        if points.is_empty() {
            return Ok(Self::constant(1.0));
        }
        let tolerance = 0.002 / points.len().max(1) as f64;
        let mut segments = Vec::with_capacity(points.len().saturating_sub(1));
        let mut cumulative = 0.0;
        for pair in points.windows(2) {
            let first = &pair[0];
            let second = &pair[1];
            let span = second.source_time - first.source_time;
            if !span.is_finite() || span <= 0.0 {
                return Err("retime source span must be finite and positive".into());
            }
            let kind = match first.segment_to_next {
                RetimeSegmentKind::Step => SegmentKind::Step,
                RetimeSegmentKind::Linear => SegmentKind::Linear,
                RetimeSegmentKind::Bezier => {
                    let delta = second.rate - first.rate;
                    let right_dt = first
                        .right_handle
                        .as_ref()
                        .map_or(span / 3.0, |handle| handle.dt);
                    let right_dv = first
                        .right_handle
                        .as_ref()
                        .map_or(delta / 3.0, |handle| handle.dv);
                    let left_dt = second
                        .left_handle
                        .as_ref()
                        .map_or(-span / 3.0, |handle| handle.dt);
                    let left_dv = second
                        .left_handle
                        .as_ref()
                        .map_or(-delta / 3.0, |handle| handle.dv);
                    if !(first.rate + right_dv).is_finite() || !(second.rate + left_dv).is_finite()
                    {
                        return Err("retime bezier control rates must be finite".into());
                    }
                    let mut bezier = BezierSegment {
                        span,
                        x1: (right_dt / span).clamp(0.0, 1.0),
                        x2: (1.0 + left_dt / span).clamp(0.0, 1.0),
                        rates: [
                            first.rate,
                            first.rate + right_dv,
                            second.rate + left_dv,
                            second.rate,
                        ],
                        cells: Vec::new(),
                    };
                    bezier.compile_index(tolerance)?;
                    SegmentKind::Bezier(bezier)
                }
            };
            let mut segment = Segment {
                source_start: first.source_time,
                source_end: second.source_time,
                rate_start: first.rate,
                rate_end: second.rate,
                clip_start: cumulative,
                clip_end: cumulative,
                kind,
            };
            cumulative += segment.integral_at_source(second.source_time);
            if !cumulative.is_finite() {
                return Err("retime integral exceeds finite time range".into());
            }
            segment.clip_end = cumulative;
            segments.push(segment);
        }
        Ok(Self {
            constant_rate: None,
            points,
            segments,
        })
    }

    fn primitive(&self, source: f64) -> f64 {
        if let Some(rate) = self.constant_rate {
            return source / rate;
        }
        let Some(first) = self.points.first() else {
            return f64::NAN;
        };
        if self.points.len() == 1 || source <= first.source_time {
            return (source - first.source_time) / first.rate;
        }
        let Some(last) = self.points.last() else {
            return f64::NAN;
        };
        let Some(last_segment) = self.segments.last() else {
            return f64::NAN;
        };
        if source >= last.source_time {
            return last_segment.clip_end + (source - last.source_time) / last.rate;
        }
        let index = self
            .segments
            .partition_point(|segment| segment.source_end <= source);
        let Some(segment) = self.segments.get(index) else {
            return f64::NAN;
        };
        segment.clip_start + segment.integral_at_source(source)
    }

    fn source_for_primitive(&self, clip: f64) -> f64 {
        if let Some(rate) = self.constant_rate {
            return clip * rate;
        }
        let Some(first) = self.points.first() else {
            return f64::NAN;
        };
        if self.points.len() == 1 || clip <= 0.0 {
            return first.source_time + clip * first.rate;
        }
        let Some(last) = self.points.last() else {
            return f64::NAN;
        };
        let Some(last_segment) = self.segments.last() else {
            return f64::NAN;
        };
        if clip >= last_segment.clip_end {
            return last.source_time + (clip - last_segment.clip_end) * last.rate;
        }
        let index = self
            .segments
            .partition_point(|segment| segment.clip_end <= clip);
        let Some(segment) = self.segments.get(index) else {
            return f64::NAN;
        };
        segment.source_at_clip(clip)
    }

    /// source_start and offsets use caller units; time_scale is ticks per caller unit.
    pub fn source_to_clip(&self, source_offset: f64, source_start: f64, time_scale: f64) -> f64 {
        if !source_offset.is_finite()
            || !source_start.is_finite()
            || !time_scale.is_finite()
            || time_scale <= 0.0
        {
            return f64::NAN;
        }
        if let Some(rate) = self.constant_rate {
            return source_offset / rate;
        }
        let start = source_start * time_scale;
        (self.primitive(start + source_offset * time_scale) - self.primitive(start)) / time_scale
    }

    pub fn clip_to_source(&self, clip_time: f64, source_start: f64, time_scale: f64) -> f64 {
        if !clip_time.is_finite()
            || !source_start.is_finite()
            || !time_scale.is_finite()
            || time_scale <= 0.0
        {
            return f64::NAN;
        }
        if let Some(rate) = self.constant_rate {
            return clip_time * rate;
        }
        let start = source_start * time_scale;
        (self.source_for_primitive(self.primitive(start) + clip_time * time_scale) - start)
            / time_scale
    }

    pub fn rate_at_source(&self, source: f64) -> f64 {
        if !source.is_finite() {
            return f64::NAN;
        }
        if let Some(rate) = self.constant_rate {
            return rate;
        }
        let Some(first) = self.points.first() else {
            return f64::NAN;
        };
        if source < first.source_time || self.points.len() == 1 {
            return first.rate;
        }
        let Some(last) = self.points.last() else {
            return f64::NAN;
        };
        if source >= last.source_time {
            return last.rate;
        }
        let index = self
            .segments
            .partition_point(|segment| segment.source_end <= source);
        let Some(segment) = self.segments.get(index) else {
            return f64::NAN;
        };
        match &segment.kind {
            SegmentKind::Step => segment.rate_start,
            SegmentKind::Linear => {
                segment.rate_start
                    + (segment.rate_end - segment.rate_start) * (source - segment.source_start)
                        / (segment.source_end - segment.source_start)
            }
            SegmentKind::Bezier(bezier) => cubic(
                bezier.rates,
                bezier.parameter_at_source(source - segment.source_start),
            )
            .clamp(MIN_RETIME_RATE, MAX_RETIME_RATE),
        }
    }

    pub fn effective_rate_at_clip(
        &self,
        clip_time: f64,
        source_start: f64,
        time_scale: f64,
    ) -> f64 {
        let offset = self.clip_to_source(clip_time, source_start, time_scale);
        self.rate_at_source((source_start + offset) * time_scale)
    }

    pub fn duration_for_source_span(
        &self,
        source_span: f64,
        source_start: f64,
        time_scale: f64,
    ) -> f64 {
        if source_span <= 0.0 {
            return 0.0;
        }
        self.source_to_clip(source_span, source_start, time_scale)
    }

    pub fn source_times_at_clip_times(
        &self,
        clip_times: &[f64],
        source_start: f64,
        time_scale: f64,
    ) -> Vec<f64> {
        let start = source_start * time_scale;
        let origin = self.primitive(start);
        clip_times
            .iter()
            .map(|clip| {
                if let Some(rate) = self.constant_rate {
                    clip * rate
                } else {
                    (self.source_for_primitive(origin + clip * time_scale) - start) / time_scale
                }
            })
            .collect()
    }
}

static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);
static REGISTRY: Mutex<Option<HashMap<u64, CompiledRetime>>> = Mutex::new(None);

fn with_registry<R>(f: impl FnOnce(&mut HashMap<u64, CompiledRetime>) -> R) -> R {
    let mut guard = match REGISTRY.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    f(guard.get_or_insert_with(HashMap::new))
}

fn with_mapping<R>(handle: f64, f: impl FnOnce(&CompiledRetime) -> R) -> Option<R> {
    if !handle.is_finite() || handle < 1.0 || handle.fract() != 0.0 {
        return None;
    }
    with_registry(|registry| registry.get(&(handle as u64)).map(f))
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileRetimeMappingOptions {
    #[serde(default)]
    pub rate: Option<f64>,
    #[serde(default)]
    pub points: Option<Vec<RetimeSpeedPoint>>,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledRetimeQueryOptions {
    pub handle: f64,
    pub clip_time: f64,
    #[serde(default)]
    pub source_start: Option<f64>,
    #[serde(default)]
    pub time_scale: Option<f64>,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledRetimeSourceQueryOptions {
    pub handle: f64,
    pub source_time: f64,
    #[serde(default)]
    pub source_start: Option<f64>,
    #[serde(default)]
    pub time_scale: Option<f64>,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledRetimeBatchOptions {
    pub handle: f64,
    pub clip_times: Vec<f64>,
    #[serde(default)]
    pub source_start: Option<f64>,
    #[serde(default)]
    pub time_scale: Option<f64>,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseCompiledRetimeOptions {
    pub handle: f64,
}

#[export]
pub fn compile_retime_mapping(options: CompileRetimeMappingOptions) -> Result<f64, String> {
    let mapping = match options.points {
        Some(points) => CompiledRetime::curve(points)?,
        None => CompiledRetime::constant(options.rate.unwrap_or(1.0)),
    };
    with_registry(|registry| {
        if registry.len() >= MAX_REGISTRY_SIZE {
            return Err("compiled retime registry is full; release unused mappings".into());
        }
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        if handle >= (1 << 53) {
            return Err("compiled retime handle range exhausted".into());
        }
        registry.insert(handle, mapping);
        Ok(handle as f64)
    })
}

#[export]
pub fn evaluate_compiled_retime_source(options: CompiledRetimeQueryOptions) -> Option<f64> {
    with_mapping(options.handle, |mapping| {
        mapping.clip_to_source(
            options.clip_time,
            options.source_start.unwrap_or(0.0),
            options.time_scale.unwrap_or(1.0),
        )
    })
}

#[export]
pub fn evaluate_compiled_retime_clip(options: CompiledRetimeSourceQueryOptions) -> Option<f64> {
    with_mapping(options.handle, |mapping| {
        mapping.source_to_clip(
            options.source_time,
            options.source_start.unwrap_or(0.0),
            options.time_scale.unwrap_or(1.0),
        )
    })
}

#[export]
pub fn evaluate_compiled_retime_rate(options: CompiledRetimeQueryOptions) -> Option<f64> {
    with_mapping(options.handle, |mapping| {
        mapping.effective_rate_at_clip(
            options.clip_time,
            options.source_start.unwrap_or(0.0),
            options.time_scale.unwrap_or(1.0),
        )
    })
}

#[export]
pub fn evaluate_compiled_retime_rate_at_source(
    options: CompiledRetimeSourceQueryOptions,
) -> Option<f64> {
    with_mapping(options.handle, |mapping| {
        mapping.rate_at_source(options.source_time * options.time_scale.unwrap_or(1.0))
    })
}

#[export]
pub fn evaluate_compiled_retime_duration(options: CompiledRetimeSourceQueryOptions) -> Option<f64> {
    with_mapping(options.handle, |mapping| {
        mapping.duration_for_source_span(
            options.source_time,
            options.source_start.unwrap_or(0.0),
            options.time_scale.unwrap_or(1.0),
        )
    })
}

#[export]
pub fn get_source_times_at_clip_times(options: CompiledRetimeBatchOptions) -> Option<Vec<f64>> {
    with_mapping(options.handle, |mapping| {
        mapping.source_times_at_clip_times(
            &options.clip_times,
            options.source_start.unwrap_or(0.0),
            options.time_scale.unwrap_or(1.0),
        )
    })
}

#[export]
pub fn release_compiled_retime(options: ReleaseCompiledRetimeOptions) {
    with_registry(|registry| {
        registry.remove(&(options.handle as u64));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(id: &str, time: f64, rate: f64, kind: RetimeSegmentKind) -> RetimeSpeedPoint {
        RetimeSpeedPoint {
            id: id.into(),
            source_time: time,
            rate,
            segment_to_next: kind,
            tangent_mode: RetimeTangentMode::Auto,
            left_handle: None,
            right_handle: None,
        }
    }

    #[test]
    fn constant_signed_offsets_and_bounds() {
        let mapping = CompiledRetime::constant(2.0);
        assert_eq!(mapping.source_to_clip(-4.0, 100.0, 1.0), -2.0);
        assert_eq!(mapping.clip_to_source(-2.0, 100.0, 1.0), -4.0);
        assert_eq!(
            CompiledRetime::constant(0.0).clip_to_source(5.0, 0.0, 1.0),
            5.0
        );
        assert_eq!(
            CompiledRetime::constant(100.0).clip_to_source(5.0, 0.0, 1.0),
            25.0
        );
    }

    #[test]
    fn step_boundaries_and_trimmed_seconds() -> Result<(), String> {
        let mapping = CompiledRetime::curve(vec![
            point("a", 0.0, 1.0, RetimeSegmentKind::Step),
            point("b", 1_200_000.0, 2.0, RetimeSegmentKind::Step),
        ])?;
        assert_eq!(mapping.rate_at_source(1_200_000.0), 2.0);
        assert_eq!(mapping.duration_for_source_span(10.0, 5.0, 120_000.0), 7.5);
        assert_eq!(mapping.clip_to_source(7.5, 5.0, 120_000.0), 10.0);
        assert_eq!(mapping.clip_to_source(-5.0, 5.0, 120_000.0), -5.0);
        Ok(())
    }

    #[test]
    fn linear_log_integral_and_analytic_inverse() -> Result<(), String> {
        let mapping = CompiledRetime::curve(vec![
            point("a", 0.0, 1.0, RetimeSegmentKind::Linear),
            point("b", 1_200_000.0, 2.0, RetimeSegmentKind::Linear),
        ])?;
        let duration = mapping.duration_for_source_span(10.0, 0.0, 120_000.0);
        assert!((duration - 10.0 * 2.0_f64.ln()).abs() < 1e-10);
        for source in [-1_200.0, 0.0, 100.0, 600_000.0, 1_200_000.0, 2_400_000.0] {
            assert!(
                (mapping.clip_to_source(
                    mapping.source_to_clip(source, 500_000.0, 1.0),
                    500_000.0,
                    1.0
                ) - source)
                    .abs()
                    < 0.001
            );
        }
        Ok(())
    }

    #[test]
    fn bezier_extremes_clamp_interior_rate_and_invert_long_clip() -> Result<(), String> {
        let span = 120_000.0 * 60.0 * 60.0 * 24.0;
        let mut first = point("a", 0.0, 0.01, RetimeSegmentKind::Bezier);
        first.right_handle = Some(RetimeCurveHandle {
            dt: span * 0.1,
            dv: -1.0,
        });
        let mut last = point("b", span, 5.0, RetimeSegmentKind::Linear);
        last.left_handle = Some(RetimeCurveHandle {
            dt: -span * 0.1,
            dv: 4.0,
        });
        let mapping = CompiledRetime::curve(vec![first, last])?;
        let mut previous = f64::NEG_INFINITY;
        for index in 0..=100 {
            let source = span * index as f64 / 100.0;
            let clip = mapping.source_to_clip(source, 0.0, 1.0);
            let restored = mapping.clip_to_source(clip, 0.0, 1.0);
            assert!(
                (restored - source).abs() <= 1.0,
                "source={source} restored={restored}"
            );
            assert!(clip > previous);
            assert!((MIN_RETIME_RATE..=MAX_RETIME_RATE).contains(&mapping.rate_at_source(source)));
            previous = clip;
        }
        Ok(())
    }

    #[test]
    fn default_bezier_equals_linear_and_one_point_remains_source_anchored() -> Result<(), String> {
        let bezier = CompiledRetime::curve(vec![
            point("a", 0.0, 0.01, RetimeSegmentKind::Bezier),
            point("b", 1_200_000.0, 5.0, RetimeSegmentKind::Linear),
        ])?;
        let linear = CompiledRetime::curve(vec![
            point("a", 0.0, 0.01, RetimeSegmentKind::Linear),
            point("b", 1_200_000.0, 5.0, RetimeSegmentKind::Linear),
        ])?;
        assert!(
            (bezier.source_to_clip(1_200_000.0, 0.0, 1.0)
                - linear.source_to_clip(1_200_000.0, 0.0, 1.0))
            .abs()
                < 0.01
        );
        let single =
            CompiledRetime::curve(vec![point("only", 500.0, 2.0, RetimeSegmentKind::Linear)])?;
        assert_eq!(single.clip_to_source(10.0, 100.0, 1.0), 20.0);
        Ok(())
    }

    #[test]
    fn normalization_last_source_duplicate_wins_and_invalid_values_reject() -> Result<(), String> {
        let mapping = CompiledRetime::curve(vec![
            point("z", 0.0, 1.0, RetimeSegmentKind::Linear),
            point("a", 0.0, 2.0, RetimeSegmentKind::Linear),
        ])?;
        assert_eq!(mapping.rate_at_source(0.0), 2.0);
        assert!(
            CompiledRetime::curve(vec![point("a", f64::NAN, 1.0, RetimeSegmentKind::Linear)])
                .is_err()
        );
        assert!(
            CompiledRetime::curve(vec![
                point("a", 0.0, 1.0, RetimeSegmentKind::Linear),
                point("a", 10.0, 2.0, RetimeSegmentKind::Linear)
            ])
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn batch_matches_scalar_and_released_handles_are_invalid() -> Result<(), String> {
        let points = vec![
            point("a", 0.0, 0.01, RetimeSegmentKind::Bezier),
            point("b", 1_200_000.0, 5.0, RetimeSegmentKind::Linear),
        ];
        let mapping = CompiledRetime::curve(points.clone())?;
        let times = [-100.0, 0.0, 100.0, 500.0, 1_000.0];
        let batch = mapping.source_times_at_clip_times(&times, 0.0, 1.0);
        for (time, source) in times.iter().zip(batch) {
            assert!((source - mapping.clip_to_source(*time, 0.0, 1.0)).abs() < 0.001);
        }
        let handle = compile_retime_mapping(CompileRetimeMappingOptions {
            rate: None,
            points: Some(points),
        })?;
        release_compiled_retime(ReleaseCompiledRetimeOptions { handle });
        assert!(
            evaluate_compiled_retime_source(CompiledRetimeQueryOptions {
                handle,
                clip_time: 0.0,
                source_start: None,
                time_scale: None
            })
            .is_none()
        );
        Ok(())
    }
}
