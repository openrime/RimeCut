use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use bridge::export;
use serde::{Deserialize, Serialize};

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MovementKey {
    pub time: f64,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub easing: Option<[f64; 4]>,
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum DiscreteParamValue {
    Bool(bool),
    Number(f64),
    String(String),
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi, into_wasm_abi))]
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MovementRange {
    pub id: String,
    pub preset_id: String,
    pub label: String,
    pub start_time: i64,
    pub duration: i64,
    pub curve_start: f64,
    pub curve_end: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition_easing: Option<[f64; 4]>,
    #[cfg_attr(feature = "wasm", tsify(type = "Record<string, MovementKey[]>"))]
    pub channels: HashMap<String, Vec<MovementKey>>,
    #[serde(default)]
    #[cfg_attr(
        feature = "wasm",
        tsify(type = "Record<string, string | boolean | number>")
    )]
    pub params: HashMap<String, DiscreteParamValue>,
}

/// Rust-only movement range accepting fractional timeline timing.
///
/// This intentionally has no serialization or WASM ABI derives: wire movement
/// ranges retain their integer timing contract while native authoring can query
/// fractional ranges without lossy casts.
#[derive(Clone, Debug)]
pub struct FloatMovementRange {
    pub start_time: f64,
    pub duration: f64,
    pub curve_start: f64,
    pub curve_end: f64,
    pub transition_easing: Option<[f64; 4]>,
    pub channels: HashMap<String, Vec<MovementKey>>,
    pub params: HashMap<String, DiscreteParamValue>,
}

#[derive(Clone, Copy, Debug)]
enum Timing {
    Integer { start: i64, duration: i64 },
    Float { start: f64, duration: f64 },
}

#[derive(Clone, Copy, Debug)]
enum QueryTime {
    Integer(i64),
    Float(f64),
}

#[derive(Clone, Debug)]
pub struct CompiledRange {
    pub start_time: i64,
    pub duration: i64,
    pub curve_start: f64,
    pub curve_end: f64,
    pub transition_easing: Option<[f64; 4]>,
    pub channels: HashMap<String, Vec<MovementKey>>,
    pub params: HashMap<String, DiscreteParamValue>,
}

#[derive(Clone, Debug)]
pub struct CompiledMovementTrack {
    pub ranges: Vec<CompiledRange>,
    timings: Vec<Timing>,
}

static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);
static REGISTRY: Mutex<Option<HashMap<u64, CompiledMovementTrack>>> = Mutex::new(None);

fn with_registry<R>(f: impl FnOnce(&mut HashMap<u64, CompiledMovementTrack>) -> R) -> R {
    let mut guard = match REGISTRY.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let map = guard.get_or_insert_with(HashMap::new);
    f(map)
}

pub fn sample_cubic_bezier(easing: [f64; 4], t: f64) -> f64 {
    if t <= 0.0 {
        return 0.0;
    }
    if t >= 1.0 {
        return 1.0;
    }
    let [x1, y1, x2, y2] = easing;
    if (x1 - y1).abs() < 1e-6 && (x2 - y2).abs() < 1e-6 {
        return t;
    }

    let bezier_coord = |s: f64, c1: f64, c2: f64| -> f64 {
        let mt = 1.0 - s;
        3.0 * mt * mt * s * c1 + 3.0 * mt * s * s * c2 + s * s * s
    };

    let mut low = 0.0;
    let mut high = 1.0;
    let mut s = t;

    for _ in 0..24 {
        s = 0.5 * (low + high);
        let x = bezier_coord(s, x1, x2);
        if x < t {
            low = s;
        } else {
            high = s;
        }
    }

    bezier_coord(s, y1, y2)
}

pub fn interpolate_channel(keys: &[MovementKey], u: f64) -> Option<f64> {
    if keys.is_empty() {
        return None;
    }
    if keys.len() == 1 {
        return Some(keys[0].value);
    }
    if u <= keys[0].time {
        return Some(keys[0].value);
    }
    let last = keys.last()?;
    if u >= last.time {
        return Some(last.value);
    }

    for i in 0..keys.len() - 1 {
        let k0 = &keys[i];
        let k1 = &keys[i + 1];
        if u >= k0.time && u <= k1.time {
            let span = k1.time - k0.time;
            if span <= 1e-9 {
                return Some(k1.value);
            }
            let s = (u - k0.time) / span;
            let s_eased = match k0.easing {
                Some(easing) => sample_cubic_bezier(easing, s),
                None => s,
            };
            return Some(k0.value + s_eased * (k1.value - k0.value));
        }
    }

    Some(last.value)
}

impl QueryTime {
    fn as_float(self) -> f64 {
        match self {
            Self::Integer(value) => value as f64,
            Self::Float(value) => value,
        }
    }

    fn before(self, other: Self) -> bool {
        match (self, other) {
            (Self::Integer(left), Self::Integer(right)) => left < right,
            _ => self.as_float() < other.as_float(),
        }
    }

    fn difference(self, other: Self) -> f64 {
        match (self, other) {
            // Subtract before conversion: large integer clocks retain exact deltas.
            (Self::Integer(left), Self::Integer(right)) => (left - right) as f64,
            _ => self.as_float() - other.as_float(),
        }
    }
}

impl Timing {
    fn start(self) -> QueryTime {
        match self {
            Self::Integer { start, .. } => QueryTime::Integer(start),
            Self::Float { start, .. } => QueryTime::Float(start),
        }
    }

    fn end(self) -> QueryTime {
        match self {
            Self::Integer { start, duration } => QueryTime::Integer(start.saturating_add(duration)),
            Self::Float { start, duration } => QueryTime::Float(start + duration),
        }
    }

    fn duration(self) -> f64 {
        match self {
            Self::Integer { duration, .. } => duration as f64,
            Self::Float { duration, .. } => duration,
        }
    }
}

fn range_timing(range: &CompiledRange, index: usize, timings: &[Timing]) -> Timing {
    timings.get(index).copied().unwrap_or(Timing::Integer {
        start: range.start_time,
        duration: range.duration,
    })
}

fn evaluate_ranges_channel(
    ranges: &[CompiledRange],
    timings: &[Timing],
    property_path: &str,
    local_time: QueryTime,
    fallback_value: Option<f64>,
) -> Option<f64> {
    let mut matching = ranges
        .iter()
        .enumerate()
        .filter(|(_, r)| r.channels.contains_key(property_path))
        .peekable();
    while let Some((index, range)) = matching.next() {
        let keys = range.channels.get(property_path)?;
        let timing = range_timing(range, index, timings);
        let end = timing.end();
        if local_time.before(end) {
            let progress = if timing.duration() <= 0.0 {
                1.0
            } else {
                (local_time.difference(timing.start()) / timing.duration()).clamp(0.0, 1.0)
            };
            return interpolate_channel(
                keys,
                range.curve_start + progress * (range.curve_end - range.curve_start),
            );
        }
        let terminal = interpolate_channel(keys, range.curve_end)?;
        match matching.peek() {
            Some((next_index, next))
                if local_time.before(range_timing(next, *next_index, timings).start()) =>
            {
                let next_start = range_timing(next, *next_index, timings).start();
                if end.before(next_start) {
                    let target =
                        interpolate_channel(next.channels.get(property_path)?, next.curve_start)?;
                    let progress = local_time.difference(end) / next_start.difference(end);
                    let eased = sample_cubic_bezier(
                        range.transition_easing.unwrap_or([0.42, 0.0, 0.58, 1.0]),
                        progress,
                    );
                    return Some(terminal + (target - terminal) * eased);
                }
                return Some(terminal);
            }
            None => return Some(terminal),
            _ => {}
        }
    }
    fallback_value
}

fn evaluate_ranges_discrete(
    ranges: &[CompiledRange],
    timings: &[Timing],
    property_path: &str,
    local_time: QueryTime,
) -> Option<DiscreteParamValue> {
    let mut matching = ranges
        .iter()
        .enumerate()
        .filter(|(_, r)| r.params.contains_key(property_path))
        .peekable();
    let &(first_index, first) = matching.peek()?;
    if local_time.before(range_timing(first, first_index, timings).start()) {
        return first.params.get(property_path).cloned();
    }
    while let Some((index, range)) = matching.next() {
        let timing = range_timing(range, index, timings);
        if local_time.before(timing.end()) {
            return range.params.get(property_path).cloned();
        }
        let before_next = match matching.peek() {
            Some((next_index, next)) => {
                local_time.before(range_timing(next, *next_index, timings).start())
            }
            // Preserve the legacy integer sentinel, including its behavior at MAX.
            None if matches!(timing, Timing::Integer { .. }) => {
                local_time.before(QueryTime::Integer(i64::MAX))
            }
            None => true,
        };
        if before_next {
            return range.params.get(property_path).cloned();
        }
    }
    None
}

impl CompiledMovementTrack {
    pub fn new(movements: Vec<MovementRange>) -> Self {
        let ranges = movements
            .into_iter()
            .map(|r| CompiledRange {
                start_time: r.start_time,
                duration: r.duration,
                curve_start: r.curve_start,
                transition_easing: r.transition_easing,
                curve_end: r.curve_end,
                channels: r.channels,
                params: r.params,
            })
            .collect();

        Self {
            ranges,
            timings: Vec::new(),
        }
    }

    /// Compile already-validated native ranges, preserving input order.
    /// Timing is kept separately from the legacy integer range projection.
    pub fn from_float_ranges(movements: Vec<FloatMovementRange>) -> Self {
        let mut ranges = Vec::with_capacity(movements.len());
        let mut timings = Vec::with_capacity(movements.len());
        for range in movements {
            timings.push(Timing::Float {
                start: range.start_time,
                duration: range.duration,
            });
            ranges.push(CompiledRange {
                start_time: range.start_time as i64,
                duration: range.duration as i64,
                curve_start: range.curve_start,
                curve_end: range.curve_end,
                transition_easing: range.transition_easing,
                channels: range.channels,
                params: range.params,
            });
        }
        Self { ranges, timings }
    }

    /// Query fractional native timing. Callers own finite, safe-range validation.
    pub fn evaluate_at(
        &self,
        property_path: &str,
        local_time: f64,
        fallback_value: Option<f64>,
    ) -> Option<f64> {
        evaluate_ranges_channel(
            &self.ranges,
            &self.timings,
            property_path,
            QueryTime::Float(local_time),
            fallback_value,
        )
    }

    pub fn evaluate_discrete_at(
        &self,
        property_path: &str,
        local_time: f64,
    ) -> Option<DiscreteParamValue> {
        evaluate_ranges_discrete(
            &self.ranges,
            &self.timings,
            property_path,
            QueryTime::Float(local_time),
        )
    }

    pub fn evaluate(
        &self,
        property_path: &str,
        local_time: i64,
        fallback_value: Option<f64>,
    ) -> Option<f64> {
        evaluate_ranges_channel(
            &self.ranges,
            &self.timings,
            property_path,
            QueryTime::Integer(local_time),
            fallback_value,
        )
    }

    pub fn evaluate_discrete(
        &self,
        property_path: &str,
        local_time: i64,
    ) -> Option<DiscreteParamValue> {
        evaluate_ranges_discrete(
            &self.ranges,
            &self.timings,
            property_path,
            QueryTime::Integer(local_time),
        )
    }
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileMovementTrackOptions {
    pub movements: Vec<MovementRange>,
}

#[export]
pub fn compile_movement_track(
    CompileMovementTrackOptions { movements }: CompileMovementTrackOptions,
) -> f64 {
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
    let track = CompiledMovementTrack::new(movements);
    with_registry(|reg| {
        reg.insert(handle, track);
    });
    handle as f64
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateCompiledMovementOptions {
    pub handle: f64,
    pub property_path: String,
    pub local_time: i64,
    #[serde(default)]
    pub fallback_value: Option<f64>,
}

#[export]
pub fn evaluate_compiled_movement(
    EvaluateCompiledMovementOptions {
        handle,
        property_path,
        local_time,
        fallback_value,
    }: EvaluateCompiledMovementOptions,
) -> Option<f64> {
    let key = handle as u64;
    with_registry(|reg| {
        reg.get(&key)
            .and_then(|track| track.evaluate(&property_path, local_time, fallback_value))
    })
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateCompiledDiscreteMovementOptions {
    pub handle: f64,
    pub property_path: String,
    pub local_time: i64,
}

#[export]
pub fn evaluate_compiled_discrete_movement(
    EvaluateCompiledDiscreteMovementOptions {
        handle,
        property_path,
        local_time,
    }: EvaluateCompiledDiscreteMovementOptions,
) -> Option<DiscreteParamValue> {
    let key = handle as u64;
    with_registry(|reg| {
        reg.get(&key)
            .and_then(|track| track.evaluate_discrete(&property_path, local_time))
    })
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseCompiledMovementTrackOptions {
    pub handle: f64,
}

#[export]
pub fn release_compiled_movement_track(
    ReleaseCompiledMovementTrackOptions { handle }: ReleaseCompiledMovementTrackOptions,
) {
    let key = handle as u64;
    with_registry(|reg| {
        reg.remove(&key);
    });
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleCubicBezierOptions {
    pub easing: [f64; 4],
    pub t: f64,
}

#[export]
pub fn sample_cubic_bezier_wasm(
    SampleCubicBezierOptions { easing, t }: SampleCubicBezierOptions,
) -> f64 {
    sample_cubic_bezier(easing, t)
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateMovementOptions {
    pub movements: Vec<MovementRange>,
    pub property_path: String,
    pub local_time: i64,
    #[serde(default)]
    pub fallback_value: Option<f64>,
}

#[export]
pub fn evaluate_movement(
    EvaluateMovementOptions {
        movements,
        property_path,
        local_time,
        fallback_value,
    }: EvaluateMovementOptions,
) -> Option<f64> {
    let track = CompiledMovementTrack::new(movements);
    track.evaluate(&property_path, local_time, fallback_value)
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateDiscreteMovementOptions {
    pub movements: Vec<MovementRange>,
    pub property_path: String,
    pub local_time: i64,
}

#[export]
pub fn evaluate_discrete_movement(
    EvaluateDiscreteMovementOptions {
        movements,
        property_path,
        local_time,
    }: EvaluateDiscreteMovementOptions,
) -> Option<DiscreteParamValue> {
    let track = CompiledMovementTrack::new(movements);
    track.evaluate_discrete(&property_path, local_time)
}

#[cfg_attr(feature = "wasm", derive(tsify_next::Tsify))]
#[cfg_attr(feature = "wasm", tsify(from_wasm_abi))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMovementFovEndpointsOptions {
    #[serde(default)]
    pub avm: bool,
    pub keys: Vec<MovementKey>,
    pub curve_start: f64,
    pub curve_end: f64,
    pub start_fov: f64,
    pub end_fov: f64,
}

/// Edit the visible endpoints, including trimmed instances, without scaling the other endpoint.
///
/// Retains every original key whose time differs from both visible boundaries,
/// including interior and off-window keys. Inserts the start (inheriting the
/// last original easing at or before it) and, unless held, the end with no easing.
/// For strictly ordered input, output length is input length minus original
/// boundary matches plus one held key or two distinct endpoint keys. Output is
/// sorted by time; raw callers must merge opaque key metadata by exact time,
/// not by output index. A replacement boundary keeps its own raw metadata;
/// inserted boundaries do not inherit the preceding key's opaque fields.
#[export]
pub fn set_movement_fov_endpoints(
    options: SetMovementFovEndpointsOptions,
) -> Result<Vec<MovementKey>, String> {
    let maximum = if options.avm { 180.0 } else { 359.0 };
    let minimum = 1.0;
    if ![options.start_fov, options.end_fov]
        .iter()
        .all(|v| v.is_finite() && *v >= minimum && *v <= maximum)
        || !options.curve_start.is_finite()
        || !options.curve_end.is_finite()
        || options.curve_start < 0.0
        || options.curve_end > 1.0
        || options.curve_start > options.curve_end
    {
        return Err(format!(
            "FOV endpoints must be within {minimum}–{maximum} degrees and the curve window within 0–1"
        ));
    }
    if options.curve_start == options.curve_end && options.start_fov != options.end_fov {
        return Err("A held frame requires identical start and end FOV".into());
    }
    let easing = options
        .keys
        .iter()
        .rev()
        .find(|key| key.time <= options.curve_start)
        .and_then(|key| key.easing);
    let mut keys: Vec<MovementKey> = options
        .keys
        .into_iter()
        .filter(|key| key.time != options.curve_start && key.time != options.curve_end)
        .collect();
    keys.push(MovementKey {
        time: options.curve_start,
        value: options.start_fov,
        easing,
    });
    if options.curve_start != options.curve_end {
        keys.push(MovementKey {
            time: options.curve_end,
            value: options.end_fov,
            easing: None,
        });
    }
    keys.sort_by(|a, b| a.time.total_cmp(&b.time));
    Ok(keys)
}

/// Expand implicit transitions before a clip split so trimmed curves retain their timing.
#[export]
pub fn prepare_movement_split(mut movements: Vec<MovementRange>) -> Vec<MovementRange> {
    movements.sort_by_key(|range| range.start_time);
    let mut result = Vec::with_capacity(movements.len());
    for (index, range) in movements.iter().enumerate() {
        if index == 0 && range.start_time > 0 {
            let mut hold = range.clone();
            hold.id = format!("{}:leading", range.id);
            hold.start_time = 0;
            hold.duration = range.start_time;
            hold.curve_end = hold.curve_start;
            result.push(hold);
        }
        result.push(range.clone());
        let Some(next) = movements.get(index + 1) else {
            continue;
        };
        let end = range.start_time.saturating_add(range.duration);
        if next.start_time <= end {
            continue;
        }
        let mut gap = range.clone();
        gap.id = format!("{}:transition", range.id);
        gap.start_time = end;
        gap.duration = next.start_time - end;
        gap.curve_start = 0.0;
        gap.curve_end = 1.0;
        gap.channels.clear();
        for (path, keys) in &range.channels {
            let Some(start) = interpolate_channel(keys, range.curve_end) else {
                continue;
            };
            let target = next
                .channels
                .get(path)
                .and_then(|keys| interpolate_channel(keys, next.curve_start))
                .unwrap_or(start);
            gap.channels.insert(
                path.clone(),
                vec![
                    MovementKey {
                        time: 0.0,
                        value: start,
                        easing: Some(range.transition_easing.unwrap_or([0.42, 0.0, 0.58, 1.0])),
                    },
                    MovementKey {
                        time: 1.0,
                        value: target,
                        easing: None,
                    },
                ],
            );
        }
        result.push(gap);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linear_keys(start: f64, end: f64) -> Vec<MovementKey> {
        vec![
            MovementKey {
                time: 0.0,
                value: start,
                easing: None,
            },
            MovementKey {
                time: 1.0,
                value: end,
                easing: None,
            },
        ]
    }

    fn float_range(
        start: f64,
        duration: f64,
        path: &str,
        from: f64,
        to: f64,
    ) -> FloatMovementRange {
        FloatMovementRange {
            start_time: start,
            duration,
            curve_start: 0.0,
            curve_end: 1.0,
            transition_easing: Some([0.0, 0.0, 1.0, 1.0]),
            channels: HashMap::from([(path.into(), linear_keys(from, to))]),
            params: HashMap::new(),
        }
    }

    #[test]
    fn fractional_active_window_and_leading_trailing_holds_are_not_quantized() {
        let track = CompiledMovementTrack::from_float_ranges(vec![float_range(
            0.25, 2.5, "pan", 10.0, 30.0,
        )]);
        for (at, expected) in [
            (0.0, 10.0),
            (0.25, 10.0),
            (1.5, 20.0),
            (2.75, 30.0),
            (9.0, 30.0),
        ] {
            assert_eq!(track.evaluate_at("pan", at, None), Some(expected));
        }
        assert_eq!(track.evaluate_at("missing", 1.5, Some(17.0)), Some(17.0));
        let mut trimmed = float_range(0.25, 2.5, "pan", 0.0, 100.0);
        trimmed.curve_start = 0.25;
        trimmed.curve_end = 0.75;
        let track = CompiledMovementTrack::from_float_ranges(vec![trimmed]);
        assert_eq!(track.evaluate_at("pan", 0.0, None), Some(25.0));
        assert_eq!(track.evaluate_at("pan", 1.5, None), Some(50.0));
        assert_eq!(track.evaluate_at("pan", 3.0, None), Some(75.0));
    }

    #[test]
    fn fractional_gap_ignores_unrelated_owners_and_discrete_switches_at_exact_start() {
        let mut first = float_range(0.25, 1.0, "pan", 10.0, 20.0);
        first
            .params
            .insert("mode".into(), DiscreteParamValue::Bool(false));
        let tilt = float_range(1.5, 0.5, "tilt", 0.0, 10.0);
        let mut next = float_range(2.75, 0.5, "pan", 40.0, 60.0);
        next.params
            .insert("mode".into(), DiscreteParamValue::Bool(true));
        let track = CompiledMovementTrack::from_float_ranges(vec![first, tilt, next]);
        assert_eq!(track.evaluate_at("pan", 2.0, None), Some(30.0));
        assert_eq!(track.evaluate_at("tilt", 2.0, None), Some(10.0));
        for at in [0.0, 1.25, 2.0, 2.749] {
            assert_eq!(
                track.evaluate_discrete_at("mode", at),
                Some(DiscreteParamValue::Bool(false))
            );
        }
        for at in [2.75, 3.25, f64::MAX] {
            assert_eq!(
                track.evaluate_discrete_at("mode", at),
                Some(DiscreteParamValue::Bool(true))
            );
        }
        assert_eq!(track.evaluate_discrete_at("missing", 2.0), None);
    }

    fn integer_range(start: i64, duration: i64, from: f64, to: f64) -> MovementRange {
        MovementRange {
            id: "id".into(),
            preset_id: "preset".into(),
            label: "label".into(),
            start_time: start,
            duration,
            curve_start: 0.0,
            curve_end: 1.0,
            transition_easing: Some([0.0, 0.0, 1.0, 1.0]),
            channels: HashMap::from([("pan".into(), linear_keys(from, to))]),
            params: HashMap::from([("mode".into(), DiscreteParamValue::Bool(true))]),
        }
    }

    #[test]
    fn legacy_integer_deltas_above_double_precision_remain_exact() {
        let start = 9_007_199_254_740_993;
        let track = CompiledMovementTrack::new(vec![
            integer_range(start, 4, 0.0, 100.0),
            integer_range(start + 8, 4, 200.0, 300.0),
        ]);
        assert_eq!(track.evaluate("pan", start + 1, None), Some(25.0));
        assert_eq!(track.evaluate("pan", start + 4, None), Some(100.0));
        assert_eq!(track.evaluate("pan", start + 6, None), Some(150.0));
        assert_eq!(track.evaluate("pan", start + 8, None), Some(200.0));
    }

    #[test]
    fn legacy_integer_saturating_end_and_discrete_max_sentinel_are_preserved() {
        let track = CompiledMovementTrack::new(vec![integer_range(i64::MAX - 2, 8, 0.0, 100.0)]);
        assert_eq!(track.evaluate("pan", i64::MAX - 1, None), Some(12.5));
        assert_eq!(track.evaluate("pan", i64::MAX, None), Some(100.0));
        assert_eq!(
            track.evaluate_discrete("mode", i64::MAX - 1),
            Some(DiscreteParamValue::Bool(true))
        );
        assert_eq!(track.evaluate_discrete("mode", i64::MAX), None);
    }

    #[test]
    fn canonical_sampler_retains_tiny_span_terminal_rule() {
        let keys = vec![
            MovementKey {
                time: 0.0,
                value: 0.0,
                easing: None,
            },
            MovementKey {
                time: 5e-10,
                value: 10.0,
                easing: None,
            },
            MovementKey {
                time: 1.0,
                value: 20.0,
                easing: None,
            },
        ];
        assert_eq!(interpolate_channel(&keys, 2.5e-10), Some(10.0));
    }

    #[test]
    fn visible_fov_window_retains_interior_and_exterior_keys_with_boundary_easing() {
        let easing = Some([0.25, 0.1, 0.75, 0.9]);
        let keys = vec![
            MovementKey {
                time: 0.0,
                value: 300.0,
                easing,
            },
            MovementKey {
                time: 0.5,
                value: 200.0,
                easing: None,
            },
            MovementKey {
                time: 1.0,
                value: 100.0,
                easing: None,
            },
        ];
        let result = set_movement_fov_endpoints(SetMovementFovEndpointsOptions {
            avm: false,
            keys: keys.clone(),
            curve_start: 0.25,
            curve_end: 0.75,
            start_fov: 250.0,
            end_fov: 120.0,
        })
        .unwrap();
        assert_eq!(
            result,
            vec![
                keys[0].clone(),
                MovementKey {
                    time: 0.25,
                    value: 250.0,
                    easing
                },
                keys[1].clone(),
                MovementKey {
                    time: 0.75,
                    value: 120.0,
                    easing: None
                },
                keys[2].clone(),
            ]
        );
        let replacement = set_movement_fov_endpoints(SetMovementFovEndpointsOptions {
            avm: false,
            keys: result,
            curve_start: 0.25,
            curve_end: 0.75,
            start_fov: 240.0,
            end_fov: 130.0,
        })
        .unwrap();
        assert_eq!(replacement.len(), 5);
        assert_eq!(
            replacement[1],
            MovementKey {
                time: 0.25,
                value: 240.0,
                easing
            }
        );
        assert_eq!(
            replacement[3],
            MovementKey {
                time: 0.75,
                value: 130.0,
                easing: None
            }
        );
        let held = set_movement_fov_endpoints(SetMovementFovEndpointsOptions {
            avm: false,
            keys,
            curve_start: 0.5,
            curve_end: 0.5,
            start_fov: 150.0,
            end_fov: 150.0,
        })
        .unwrap();
        assert_eq!(held.len(), 3);
        assert_eq!(
            held[1],
            MovementKey {
                time: 0.5,
                value: 150.0,
                easing: None
            }
        );
    }
    #[test]
    fn edits_visible_fov_endpoints_without_retuning_other_keys() -> Result<(), String> {
        let keys = vec![
            MovementKey {
                time: 0.0,
                value: 300.0,
                easing: Some([0.42, 0.0, 0.58, 1.0]),
            },
            MovementKey {
                time: 1.0,
                value: 100.0,
                easing: None,
            },
        ];
        let edited = set_movement_fov_endpoints(SetMovementFovEndpointsOptions {
            avm: false,
            keys,
            curve_start: 0.25,
            curve_end: 0.75,
            start_fov: 250.0,
            end_fov: 120.0,
        })?;
        assert_eq!(interpolate_channel(&edited, 0.25), Some(250.0));
        assert_eq!(interpolate_channel(&edited, 0.75), Some(120.0));
        assert_eq!(interpolate_channel(&edited, 0.0), Some(300.0));
        assert_eq!(interpolate_channel(&edited, 1.0), Some(100.0));
        assert!(
            set_movement_fov_endpoints(SetMovementFovEndpointsOptions {
                avm: false,
                keys: edited,
                curve_start: 0.5,
                curve_end: 0.5,
                start_fov: 100.0,
                end_fov: 120.0,
            })
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn cubic_bezier_linear_evaluates_exact() {
        assert!((sample_cubic_bezier([0.0, 0.0, 1.0, 1.0], 0.25) - 0.25).abs() < 1e-5);
        assert!((sample_cubic_bezier([0.0, 0.0, 1.0, 1.0], 0.75) - 0.75).abs() < 1e-5);
    }

    #[test]
    fn interpolate_channel_preserves_unbounded_angles() {
        let keys = vec![
            MovementKey {
                time: 0.0,
                value: 0.0,
                easing: None,
            },
            MovementKey {
                time: 1.0,
                value: 720.0,
                easing: None,
            },
        ];
        assert_eq!(interpolate_channel(&keys, 0.0), Some(0.0));
        assert_eq!(interpolate_channel(&keys, 0.5), Some(360.0));
        assert_eq!(interpolate_channel(&keys, 1.0), Some(720.0));
    }

    #[test]
    fn unrelated_tilt_range_does_not_reset_held_yaw() {
        let mut channels1 = HashMap::new();
        channels1.insert(
            "panorama.pan".to_string(),
            vec![
                MovementKey {
                    time: 0.0,
                    value: 0.0,
                    easing: None,
                },
                MovementKey {
                    time: 1.0,
                    value: 90.0,
                    easing: None,
                },
            ],
        );
        let mut channels2 = HashMap::new();
        channels2.insert(
            "panorama.tilt".to_string(),
            vec![
                MovementKey {
                    time: 0.0,
                    value: 0.0,
                    easing: None,
                },
                MovementKey {
                    time: 1.0,
                    value: 45.0,
                    easing: None,
                },
            ],
        );

        let movements = vec![
            MovementRange {
                id: "r1".to_string(),
                preset_id: "p1".to_string(),
                label: "Pan".to_string(),
                transition_easing: None,
                start_time: 0,
                duration: 1000,
                curve_start: 0.0,
                curve_end: 1.0,
                channels: channels1,
                params: HashMap::new(),
            },
            MovementRange {
                id: "r2".to_string(),
                preset_id: "p2".to_string(),
                label: "Tilt".to_string(),
                transition_easing: None,
                start_time: 2000,
                duration: 1000,
                curve_start: 0.0,
                curve_end: 1.0,
                channels: channels2,
                params: HashMap::new(),
            },
        ];

        let track = CompiledMovementTrack::new(movements);

        // During r2 (local_time = 2500):
        // Tilt should be 22.5
        assert_eq!(track.evaluate("panorama.tilt", 2500, Some(0.0)), Some(22.5));
        // Pan should PRESERVE the 90.0 value held from r1, NOT reset to fallback!
        assert_eq!(track.evaluate("panorama.pan", 2500, Some(0.0)), Some(90.0));
    }
}
