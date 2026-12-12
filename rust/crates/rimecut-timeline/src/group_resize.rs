//! Group resize math shared by web/WASM and native timeline owners.
//!
//! The JSON entrypoint intentionally mirrors the web `GroupResizeMember` shape:
//! media times are integer ticks, retime is the raw config document, and the
//! result contains one common delta plus per-element patches.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::{CompiledRetime, FrameRate, MediaTime as TimeMediaTime, TICKS_PER_SECOND};

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResizeRequest {
    pub members: Vec<GroupResizeMember>,
    pub side: ResizeSide,
    pub delta_time: i64,
    pub fps: FrameRate,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResizeMember {
    pub track_id: String,
    pub element_id: String,
    pub start_time: i64,
    pub duration: i64,
    pub trim_start: i64,
    pub trim_end: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_duration: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retime: Option<Value>,
    pub left_neighbor_bound: Option<i64>,
    pub right_neighbor_bound: Option<i64>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResizeSide {
    Left,
    Right,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResizeResult {
    pub delta_time: i64,
    pub updates: Vec<GroupResizeUpdate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResizeUpdate {
    pub track_id: String,
    pub element_id: String,
    pub patch: GroupResizePatch,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResizePatch {
    pub trim_start: i64,
    pub trim_end: i64,
    pub start_time: i64,
    pub duration: i64,
}

/// Compute one common, frame-snapped resize delta and all resulting patches.
pub fn compute_group_resize(request: &GroupResizeRequest) -> Result<GroupResizeResult, String> {
    if request.members.is_empty() {
        return Ok(GroupResizeResult {
            delta_time: 0,
            updates: Vec::new(),
        });
    }
    if !request.fps.is_valid() {
        return Err("fps must have positive numerator and denominator".into());
    }
    safe_input(request.delta_time, "deltaTime")?;
    for member in &request.members {
        validate_member(member)?;
    }
    let min_duration = ((TICKS_PER_SECOND as f64 * request.fps.denominator as f64
        / request.fps.numerator as f64)
        .round()) as i64;
    let mappings = request
        .members
        .iter()
        .map(compile_retime)
        .collect::<Result<Vec<_>, _>>()?;
    let mut minimum = i64::MIN;
    let mut maximum = i64::MAX;
    for (member, mapping) in request.members.iter().zip(&mappings) {
        minimum = minimum.max(minimum_allowed(
            member,
            mapping.as_ref(),
            request.side,
            min_duration,
        )?);
        maximum = maximum.min(maximum_allowed(
            member,
            mapping.as_ref(),
            request.side,
            min_duration,
        )?);
    }
    let clamped = clamp_delta(request.delta_time, minimum, maximum);
    // Match TS roundFrameTime: integerize first, then use frame rounding when
    // a valid integral ticks-per-frame exists; otherwise retain integer ticks.
    let snapped = round_frame(clamped, request.fps);
    let final_delta = clamp_delta(snapped, minimum, maximum);
    let updates = request
        .members
        .iter()
        .zip(&mappings)
        .map(|(member, mapping)| build_update(member, mapping.as_ref(), request.side, final_delta))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(GroupResizeResult {
        delta_time: final_delta,
        updates,
    })
}

/// JSON convenience API used by the WASM bridge.
pub fn compute_group_resize_json(input: &str) -> Result<String, String> {
    let request: GroupResizeRequest = serde_json::from_str(input)
        .map_err(|error| format!("invalid group resize request: {error}"))?;
    let result = compute_group_resize(&request)?;
    serde_json::to_string(&result)
        .map_err(|error| format!("serialize group resize result: {error}"))
}

fn clamp_delta(value: i64, minimum: i64, maximum: i64) -> i64 {
    if minimum > maximum {
        minimum
    } else {
        value.max(minimum).min(maximum)
    }
}

fn round_frame(value: i64, fps: FrameRate) -> i64 {
    TimeMediaTime::from_ticks(value)
        .round_to_frame(fps)
        .map_or(value, TimeMediaTime::as_ticks)
}

fn compile_retime(member: &GroupResizeMember) -> Result<Option<CompiledRetime>, String> {
    member
        .retime
        .as_ref()
        .map(|raw| crate::compile_raw_retime(Some(raw)).map_err(|error| error.to_string()))
        .transpose()
}

fn validate_member(member: &GroupResizeMember) -> Result<(), String> {
    for (field, value) in [
        ("startTime", member.start_time),
        ("duration", member.duration),
        ("trimStart", member.trim_start),
        ("trimEnd", member.trim_end),
    ] {
        safe_input(value, field)?;
    }
    if let Some(value) = member.source_duration {
        safe_input(value, "sourceDuration")?;
    }
    if let Some(value) = member.left_neighbor_bound {
        safe_input(value, "leftNeighborBound")?;
    }
    if let Some(value) = member.right_neighbor_bound {
        safe_input(value, "rightNeighborBound")?;
    }
    Ok(())
}

fn source_delta(
    member: &GroupResizeMember,
    mapping: Option<&CompiledRetime>,
    clip_delta: i64,
    side: ResizeSide,
) -> Result<i64, String> {
    let Some(mapping) = mapping else {
        return Ok(clip_delta);
    };
    let origin = if matches!(side, ResizeSide::Left) {
        0
    } else {
        member.duration
    };
    let query = checked_add(origin, clip_delta, "retime clip query")?;
    let source = mapping.clip_to_source(query as f64, member.trim_start as f64, 1.0)
        - mapping.clip_to_source(origin as f64, member.trim_start as f64, 1.0);
    finite_tick(source, "retime source delta")
}

fn minimum_allowed(
    member: &GroupResizeMember,
    mapping: Option<&CompiledRetime>,
    side: ResizeSide,
    min_duration: i64,
) -> Result<i64, String> {
    if matches!(side, ResizeSide::Right) {
        return checked_sub(min_duration, member.duration, "minimum right resize delta");
    }
    let left_floor = match member.left_neighbor_bound {
        Some(bound) => checked_sub(bound, member.start_time, "left neighbor resize bound")?,
        None => checked_neg(member.start_time, "timeline origin resize bound")?,
    };
    if member.source_duration.is_none() {
        return Ok(left_floor);
    }
    let Some(mapping) = mapping else {
        return Ok(left_floor.max(checked_neg(member.trim_start, "left source resize bound")?));
    };
    let source_offset = checked_neg(member.trim_start, "left source extension")?;
    let extension = finite_tick(
        -mapping.source_to_clip(source_offset as f64, member.trim_start as f64, 1.0),
        "source extension",
    )?;
    Ok(left_floor.max(checked_neg(extension, "source extension resize bound")?))
}

fn maximum_allowed(
    member: &GroupResizeMember,
    mapping: Option<&CompiledRetime>,
    side: ResizeSide,
    min_duration: i64,
) -> Result<i64, String> {
    if matches!(side, ResizeSide::Left) {
        return checked_sub(member.duration, min_duration, "maximum left resize delta");
    }
    let neighbor = member
        .right_neighbor_bound
        .map(|bound| {
            checked_sub(
                bound,
                checked_add(member.start_time, member.duration, "right element edge")?,
                "right neighbor resize bound",
            )
        })
        .transpose()?;
    let Some(source_duration) = member.source_duration else {
        return Ok(neighbor.unwrap_or(MAX_SAFE_TICK));
    };
    let visible = checked_sub(source_duration, member.trim_start, "visible source extent")?;
    let max_duration = match mapping {
        Some(_) if visible <= 0 => 0,
        Some(mapping) => finite_tick(
            mapping.source_to_clip(visible as f64, member.trim_start as f64, 1.0),
            "retime duration",
        )?,
        None => visible,
    };
    let source_limit = checked_sub(max_duration, member.duration, "source extent resize bound")?;
    Ok(neighbor.map_or(source_limit, |limit| limit.min(source_limit)))
}

fn build_update(
    member: &GroupResizeMember,
    mapping: Option<&CompiledRetime>,
    side: ResizeSide,
    delta: i64,
) -> Result<GroupResizeUpdate, String> {
    let delta_source = source_delta(member, mapping, delta, side)?;
    let patch = match side {
        ResizeSide::Left => GroupResizePatch {
            trim_start: checked_add(member.trim_start, delta_source, "left trim start")?.max(0),
            trim_end: member.trim_end,
            start_time: checked_add(member.start_time, delta, "left start time")?,
            duration: checked_sub(member.duration, delta, "left duration")?,
        },
        ResizeSide::Right => GroupResizePatch {
            trim_start: member.trim_start,
            trim_end: checked_sub(member.trim_end, delta_source, "right trim end")?.max(0),
            start_time: member.start_time,
            duration: checked_add(member.duration, delta, "right duration")?,
        },
    };
    Ok(GroupResizeUpdate {
        track_id: member.track_id.clone(),
        element_id: member.element_id.clone(),
        patch,
    })
}

fn safe_input(value: i64, field: &str) -> Result<(), String> {
    if !(-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(&value) {
        return Err(format!("{field} is outside the safe tick range"));
    }
    Ok(())
}

fn checked_add(left: i64, right: i64, field: &str) -> Result<i64, String> {
    left.checked_add(right)
        .filter(|value| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(value))
        .ok_or_else(|| format!("{field} exceeds the safe tick range"))
}

fn checked_sub(left: i64, right: i64, field: &str) -> Result<i64, String> {
    left.checked_sub(right)
        .filter(|value| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(value))
        .ok_or_else(|| format!("{field} exceeds the safe tick range"))
}

fn checked_neg(value: i64, field: &str) -> Result<i64, String> {
    value
        .checked_neg()
        .filter(|value| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(value))
        .ok_or_else(|| format!("{field} exceeds the safe tick range"))
}

fn finite_tick(value: f64, field: &str) -> Result<i64, String> {
    if !value.is_finite() || value.abs() > MAX_SAFE_TICK as f64 {
        return Err(format!("{field} is outside the safe tick range"));
    }
    Ok(value.round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(member: Value, side: &str, delta: i64, fps: FrameRate) -> GroupResizeRequest {
        serde_json::from_value(json!({"members":[member],"side":side,"deltaTime":delta,"fps":fps}))
            .unwrap()
    }

    #[test]
    fn curve_resize_matches_fixed_oracle() {
        let member = json!({"trackId":"main","elementId":"video","startTime":600000,"duration":240000,"trimStart":120000,"trimEnd":120000,"sourceDuration":600000,"leftNeighborBound":null,"rightNeighborBound":null,"retime":{"mode":"curve","points":[{"id":"slow","sourceTime":0,"rate":0.5,"segmentToNext":"step"},{"id":"normal","sourceTime":120000,"rate":1,"segmentToNext":"step"},{"id":"fast","sourceTime":240000,"rate":2,"segmentToNext":"step"}]}});
        let right =
            compute_group_resize(&request(member.clone(), "right", 60000, FrameRate::FPS_30))
                .unwrap();
        assert_eq!(right.delta_time, 60000);
        assert_eq!(right.updates[0].patch.duration, 300000);
        assert_eq!(right.updates[0].patch.trim_end, 0);
        let left =
            compute_group_resize(&request(member, "left", -60000, FrameRate::FPS_30)).unwrap();
        assert_eq!(left.delta_time, -60000);
        assert_eq!(left.updates[0].patch.duration, 300000);
        assert_eq!(left.updates[0].patch.trim_start, 90000);
    }

    #[test]
    fn constant_rate_and_source_extent_clamp() {
        let member = json!({"trackId":"t","elementId":"e","startTime":0,"duration":60000,"trimStart":0,"trimEnd":30000,"sourceDuration":150000,"leftNeighborBound":null,"rightNeighborBound":null,"retime":{"rate":2}});
        let result =
            compute_group_resize(&request(member, "right", 600000, FrameRate::FPS_30)).unwrap();
        assert_eq!(result.delta_time, 15000);
        assert_eq!(result.updates[0].patch.duration, 75000);
        assert_eq!(result.updates[0].patch.trim_end, 0);
    }

    #[test]
    fn neighbor_bound_reclamps_after_frame_snap() {
        let member = json!({"trackId":"t","elementId":"e","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"sourceDuration":null,"leftNeighborBound":null,"rightNeighborBound":147000});
        let result =
            compute_group_resize(&request(member, "right", 60000, FrameRate::FPS_30)).unwrap();
        assert_eq!(result.delta_time, 27000);
        assert_eq!(result.updates[0].patch.duration, 147000);
    }

    #[test]
    fn fractional_fps_snaps_then_reclamps_to_one_frame_minimum() {
        let member = json!({"trackId":"t","elementId":"e","startTime":0,"duration":100000,"trimStart":0,"trimEnd":0,"sourceDuration":null,"leftNeighborBound":null,"rightNeighborBound":null});
        let result = compute_group_resize(&request(
            member,
            "right",
            -90000,
            FrameRate::new(24000, 1001),
        ))
        .unwrap();
        assert_eq!(result.delta_time, -90090);
        assert_eq!(result.updates[0].patch.duration, 9910);
    }
}
