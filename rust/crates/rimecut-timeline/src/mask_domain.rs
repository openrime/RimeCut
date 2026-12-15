//! Source-guarded, lossless mask edits against raw scene JSON.
use crate::edit_exec::{EditExecOutcome, EditRejection};
use serde_json::{Map, Value};

const MAX_SAFE_INDEX: u64 = 9_007_199_254_740_991;
const NUMERIC_KEYS: &[&str] = &[
    "centerX",
    "centerY",
    "width",
    "height",
    "rotation",
    "scale",
    "feather",
    "strokeWidth",
    "fontSize",
    "letterSpacing",
    "lineHeight",
];

/// Smallest authored mask extent, mirrored from `MIN_MASK_DIMENSION`
/// (`apps/web/src/lib/masks/dimensions.ts`). Extents are normalized against
/// the element quad, so this is the same floor in every renderer.
pub(crate) const MIN_MASK_DIMENSION: f64 = 0.01;

/// Authored mask scale with the geometry fallback the web mask definitions
/// use: absent, non-finite and non-positive values mean an unscaled mask.
pub(crate) fn mask_scale(value: Option<f64>) -> f64 {
    match value {
        Some(scale) if scale.is_finite() && scale > 0.0 => scale,
        _ => 1.0,
    }
}

/// Normalized mask extent after scale, floored at `MIN_MASK_DIMENSION`
/// (mirrors `getBoxLikeGeometry`: `max(ratio * scale, MIN)`).
pub(crate) fn mask_extent(ratio: f64, scale: f64) -> f64 {
    let extent = ratio * scale;
    if extent.is_finite() {
        extent.max(MIN_MASK_DIMENSION)
    } else {
        MIN_MASK_DIMENSION
    }
}

/// Validate strict mask intent, allowing portable JSON parameter patches (including
/// freeform path arrays). Animated numeric values are checked against the target
/// registry capability and channel during execution, before committing a draft.
pub fn validate_payload(payload: &Value) -> Result<(), &'static str> {
    parse(payload).map(|_| ())
}

struct Intent<'a> {
    element_id: &'a str,
    source_track_id: &'a str,
    action: Action<'a>,
}
enum Action<'a> {
    Replace(&'a Vec<Value>),
    Remove(&'a str),
    Inverted(&'a str, bool),
    Params(
        &'a str,
        &'a Map<String, Value>,
        u64,
        Option<&'a Map<String, Value>>,
    ),
    DeletePoints(&'a str, &'a Vec<Value>),
    InsertPoint(
        &'a str,
        &'a str,
        usize,
        Option<(&'a str, &'a str)>,
        &'a Value,
        &'a Value,
        u64,
    ),
    AppendPoint(&'a str, &'a str, &'a Value, &'a Value, u64),
}
fn nonempty(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}
fn index(v: &Value) -> Result<u64, &'static str> {
    v.as_u64()
        .filter(|n| *n <= MAX_SAFE_INDEX)
        .ok_or("value must be a safe nonnegative integer")
}
fn point(v: &Value) -> Result<(), &'static str> {
    let o = v.as_object().ok_or("canvasPoint must be an object")?;
    if o.len() != 2
        || ["x", "y"].iter().any(|k| {
            !o.get(*k)
                .and_then(Value::as_f64)
                .is_some_and(f64::is_finite)
        })
    {
        return Err("canvasPoint must contain finite x and y only");
    }
    Ok(())
}
fn bounds(v: &Value) -> Result<(), &'static str> {
    let o = v.as_object().ok_or("bounds must be an object")?;
    if o.len() != 5
        || ["cx", "cy", "width", "height", "rotation"].iter().any(|k| {
            !o.get(*k)
                .and_then(Value::as_f64)
                .is_some_and(f64::is_finite)
        })
    {
        return Err("bounds must contain finite cx, cy, width, height, and rotation only");
    }
    Ok(())
}
fn parse(v: &Value) -> Result<Intent<'_>, &'static str> {
    let o = v.as_object().ok_or("payload must be an object")?;
    if v["payloadVersion"].as_i64() != Some(1) {
        return Err("payloadVersion must be 1");
    }
    let element_id = nonempty(&v["elementId"]).ok_or("elementId must be nonempty")?;
    let source_track_id = nonempty(&v["sourceTrackId"]).ok_or("sourceTrackId must be nonempty")?;
    let name = v["action"].as_str().ok_or("action required")?;
    let allowed = |k: &str| {
        matches!(
            k,
            "payloadVersion" | "elementId" | "sourceTrackId" | "action"
        ) || match name {
            "replace-list" => k == "masks",
            "remove" | "set-inverted" => {
                k == "maskId" || (name == "set-inverted" && k == "inverted")
            }
            "params" => matches!(k, "maskId" | "params" | "localTime" | "keyframeIds"),
            "delete-points" => matches!(k, "maskId" | "pointIds"),
            "insert-point" => matches!(
                k,
                "maskId"
                    | "pointId"
                    | "segmentIndex"
                    | "segmentStartPointId"
                    | "segmentEndPointId"
                    | "canvasPoint"
                    | "bounds"
                    | "localTime"
            ),
            "append-point" => matches!(
                k,
                "maskId" | "pointId" | "canvasPoint" | "bounds" | "localTime"
            ),
            _ => false,
        }
    };
    if o.keys().any(|k| !allowed(k)) {
        return Err("unknown or forbidden action field");
    }
    let id = || nonempty(&v["maskId"]).ok_or("maskId must be nonempty");
    let action = match name {
        "replace-list" => {
            let masks = v["masks"].as_array().ok_or("masks must be an array")?;
            for m in masks {
                validate_mask(m)?;
            }
            Action::Replace(masks)
        }
        "remove" => Action::Remove(id()?),
        "set-inverted" => Action::Inverted(
            id()?,
            v["inverted"].as_bool().ok_or("inverted must be boolean")?,
        ),
        "params" => {
            let p = v["params"].as_object().ok_or("params must be an object")?;
            portable(&v["params"])?;
            let t = index(&v["localTime"])?;
            let ids = match v.get("keyframeIds") {
                None => None,
                Some(x) => Some(x.as_object().ok_or("keyframeIds must be an object")?),
            };
            if let Some(ids) = ids {
                for x in ids.values() {
                    if nonempty(x).is_none() {
                        return Err("keyframe IDs must be nonempty strings");
                    }
                }
            }
            Action::Params(id()?, p, t, ids)
        }
        "delete-points" => {
            let a = v["pointIds"]
                .as_array()
                .ok_or("pointIds must be an array")?;
            for x in a {
                if nonempty(x).is_none() {
                    return Err("point IDs must be nonempty strings");
                }
            }
            Action::DeletePoints(id()?, a)
        }
        "insert-point" | "append-point" => {
            let mid = id()?;
            let pid = nonempty(&v["pointId"]).ok_or("pointId must be nonempty")?;
            point(&v["canvasPoint"])?;
            bounds(&v["bounds"])?;
            let t = index(&v["localTime"])?;
            if name == "insert-point" {
                let segment = usize::try_from(index(&v["segmentIndex"])?)
                    .map_err(|_| "segmentIndex too large")?;
                let start = v.get("segmentStartPointId");
                let end = v.get("segmentEndPointId");
                let pair = match (start, end) {
                    (None, None) => None,
                    (Some(start), Some(end)) => Some((
                        nonempty(start).ok_or("segmentStartPointId must be nonempty")?,
                        nonempty(end).ok_or("segmentEndPointId must be nonempty")?,
                    )),
                    _ => return Err("segment point identities must be provided together"),
                };
                Action::InsertPoint(mid, pid, segment, pair, &v["canvasPoint"], &v["bounds"], t)
            } else {
                Action::AppendPoint(mid, pid, &v["canvasPoint"], &v["bounds"], t)
            }
        }
        _ => return Err("unknown mask action"),
    };
    Ok(Intent {
        element_id,
        source_track_id,
        action,
    })
}
fn validate_mask(v: &Value) -> Result<(), &'static str> {
    let o = v.as_object().ok_or("mask must be an object")?;
    if nonempty(&v["id"]).is_none() || nonempty(&v["type"]).is_none() {
        return Err("mask requires nonempty id and type");
    }
    if !v["params"].is_object() {
        return Err("mask params must be an object");
    }
    portable(v)?;
    let _ = o;
    Ok(())
}
fn portable(v: &Value) -> Result<(), &'static str> {
    crate::payload::assert_no_pixel_payload(v).map_err(|_| "pixel payload is not portable")?;
    fn walk(v: &Value) -> Result<(), &'static str> {
        match v {
            Value::Object(o) => {
                for (k, x) in o {
                    if ["buffer", "nativeHandle", "textureHandle"]
                        .iter()
                        .any(|n| k.eq_ignore_ascii_case(n))
                    {
                        return Err("runtime fields are not portable");
                    }
                    walk(x)?
                }
            }
            Value::Array(a) => {
                for x in a {
                    walk(x)?
                }
            }
            Value::Number(n) if !n.as_f64().is_some_and(f64::is_finite) => {
                return Err("numbers must be finite");
            }
            _ => {}
        }
        Ok(())
    }
    walk(v)
}
type TrackLocation = (&'static str, usize);
fn resolve_track<'a>(scene: &'a Value, id: &str) -> Option<(TrackLocation, &'a Value)> {
    let tracks = scene.get("tracks")?;
    if let Some(track) = tracks.get("main") {
        if track["id"].as_str() == Some(id) {
            return Some((("main", 0), track));
        }
    }
    for group in ["overlay", "audio"] {
        if let Some(tracks) = tracks.get(group).and_then(Value::as_array) {
            for (index, track) in tracks.iter().enumerate() {
                if track["id"].as_str() == Some(id) {
                    return Some(((group, index), track));
                }
            }
        }
    }
    None
}
fn elements_mut(scene: &mut Value, (g, i): TrackLocation) -> Option<&mut Vec<Value>> {
    let t = scene.get_mut("tracks")?;
    let t = if g == "main" {
        t.get_mut(g)?
    } else {
        t.get_mut(g)?.as_array_mut()?.get_mut(i)?
    };
    t.get_mut("elements")?.as_array_mut()
}
fn reject(reason: &str, detail: &str) -> EditExecOutcome {
    EditExecOutcome::Rejected(EditRejection {
        reason: reason.into(),
        detail: detail.into(),
    })
}
fn is_mask_channel(path: &str, id: &str) -> bool {
    let Some(rest) = path.strip_prefix("masks.") else {
        return false;
    };
    let Some((mask, tail)) = rest.split_once('.') else {
        return false;
    };
    mask == id
        && !mask.is_empty()
        && !mask.contains('.')
        && tail.strip_prefix("params.").is_some_and(|key| {
            (!key.is_empty() && !key.contains('.') && NUMERIC_KEYS.contains(&key))
                || mask_point_param_key(key).is_some()
        })
}
fn maskable(e: &Value) -> bool {
    matches!(
        e["type"].as_str(),
        Some("video" | "image" | "graphic" | "effect")
    )
}
// Data-only native-unit mirror of masks/registry.ts, box-like.ts, freeform,
// split, and text definitions. Unknown/plugin types deliberately have no policy.
#[derive(Clone, Copy)]
struct Numeric {
    min: f64,
    max: f64,
    step: f64,
    default: f64,
}
fn numeric(kind: &str, key: &str) -> Option<Numeric> {
    let boxed = matches!(
        kind,
        "rectangle" | "ellipse" | "heart" | "diamond" | "star" | "cinematic-bars"
    );
    if !boxed && !matches!(kind, "split" | "text" | "freeform") {
        return None;
    }
    let (min, max, step, default) = match key {
        "feather" => (0.0, 1000.0, 10.0, 0.0),
        "strokeWidth" => (0.0, 100.0, 1.0, 0.0),
        "centerX" | "centerY" => (-1.0, 1.0, 0.01, 0.0),
        "rotation" => (0.0, 360.0, 1.0, 0.0),
        "scale" if kind != "split" => (0.01, 5.0, 0.01, 1.0),
        "width" | "height" if boxed => (0.01, f64::INFINITY, 0.01, 0.6),
        "fontSize" if kind == "text" => (5.0, 300.0, 1.0, 15.0),
        "letterSpacing" if kind == "text" => (-100.0, 500.0, 1.0, 0.0),
        "lineHeight" if kind == "text" => (0.1, 10.0, 0.1, 1.2),
        _ => return None,
    };
    Some(Numeric {
        min,
        max,
        step,
        default,
    })
}
fn builtin_numeric(kind: &str, key: &str) -> bool {
    numeric(kind, key).is_some()
}

pub(crate) fn animation_numeric_spec(
    kind: &str,
    key: &str,
) -> Option<(Option<f64>, Option<f64>, f64, f64)> {
    if kind == "freeform" && mask_point_param_key(key).is_some() {
        return Some((None, None, 0.001, 0.0));
    }
    numeric(kind, key).map(|spec| {
        (
            spec.min.is_finite().then_some(spec.min),
            spec.max.is_finite().then_some(spec.max),
            spec.step,
            spec.default,
        )
    })
}

pub(crate) fn mask_point_param_key(key: &str) -> Option<(&str, &str)> {
    let rest = key.strip_prefix("path.")?;
    let (point_id, component) = rest.split_once('.')?;
    if point_id.is_empty()
        || point_id.contains('.')
        || !matches!(component, "x" | "y" | "inX" | "inY" | "outX" | "outY")
    {
        return None;
    }
    Some((point_id, component))
}
// Preserve registry step-then-clamp semantics, but reject arithmetic overflow
// transactionally instead of persisting a nonfinite key or a JSON null.
fn coerce_builtin(kind: &str, key: &str, value: f64) -> Result<f64, &'static str> {
    let Some(definition) = numeric(kind, key) else {
        return Ok(value);
    };
    let snapped = (value / definition.step + 0.5).floor() * definition.step;
    let digits = if definition.step == 0.01 {
        100.0
    } else if definition.step == 0.1 {
        10.0
    } else {
        1.0
    };
    let scaled = snapped * digits;
    if !snapped.is_finite() || !scaled.is_finite() {
        return Err("mask numeric coercion overflow");
    }
    Ok((scaled.round() / digits).clamp(definition.min, definition.max))
}

fn json_num(value: f64) -> Result<Value, &'static str> {
    serde_json::Number::from_f64(value)
        .map(Value::Number)
        .ok_or("mask transform must remain finite")
}

// A path patch changes topology statically, but existing animated coordinates
// remain in their own channels. Never bake the sampled path into its base.
fn edit_path_params(
    mask: &mut Value,
    animations: &mut Value,
    id: &str,
    proposed: &Value,
    time: u64,
    ids: Option<&Map<String, Value>>,
) -> Result<bool, &'static str> {
    let points = proposed
        .as_array()
        .ok_or("freeform path must be an array")?;
    let base = mask["params"]["path"]
        .as_array()
        .ok_or("freeform path must be an array")?;
    let mut next = points.clone();
    let mut changed = false;
    let mut seen = std::collections::HashSet::new();
    for point in &mut next {
        let pid = point
            .get("id")
            .and_then(Value::as_str)
            .ok_or("freeform point ID missing")?
            .to_owned();
        if pid.is_empty() || !seen.insert(pid.clone()) {
            return Err("duplicate or empty freeform point ID");
        }
        let source = base.iter().find(|p| p["id"].as_str() == Some(&pid));
        if let Some(source) = source {
            let target = point
                .as_object_mut()
                .ok_or("freeform point must be an object")?;
            if let Some(source) = source.as_object() {
                for (key, value) in source {
                    target.entry(key.clone()).or_insert_with(|| value.clone());
                }
            }
        }
        for component in ["x", "y", "inX", "inY", "outX", "outY"] {
            let value = point
                .get(component)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .ok_or("freeform point must be finite")?;
            let Some(source) = source else { continue };
            let key = format!("path.{pid}.{component}");
            let path = format!("masks.{id}.params.{key}");
            let Some(channel) = animations.get(&path) else {
                continue;
            };
            if !channel["keys"]
                .as_array()
                .is_some_and(|keys| !keys.is_empty())
            {
                continue;
            }
            let fallback = source[component]
                .as_f64()
                .ok_or("freeform point must be finite")?;
            let sampled = crate::animation_domain::scalar_value_at(channel, time as i64, fallback)
                .map_err(|_| "invalid point animation channel")?;
            if value != sampled {
                let key_id = ids
                    .and_then(|m| m.get(&key))
                    .and_then(Value::as_str)
                    .or_else(|| {
                        channel["keys"]
                            .as_array()?
                            .iter()
                            .find(|k| k["time"].as_u64() == Some(time))?["id"]
                            .as_str()
                    })
                    .ok_or("keyframe ID required for new point key")?;
                let updated = crate::animation_domain::upsert_scalar_key(
                    channel,
                    key_id,
                    time as i64,
                    value,
                    Some("linear"),
                )
                .map_err(|_| "invalid point animation channel")?;
                animations[&path] = updated;
                changed = true;
            }
            point[component] = source[component].clone();
        }
    }
    if let Some(channels) = animations.as_object_mut() {
        let prefix = format!("masks.{id}.params.");
        let count = channels.len();
        channels.retain(|path, _| {
            path.strip_prefix(&prefix)
                .and_then(mask_point_param_key)
                .is_none_or(|(pid, _)| seen.contains(pid))
        });
        changed |= count != channels.len();
    }
    mask["params"]["path"] = Value::Array(next);
    Ok(changed)
}

fn edited_point_params(
    mask: &Value,
    animations: &Value,
    id: &str,
    point_id: &str,
    segment: Option<usize>,
    canvas: &Value,
    bounds: &Value,
    time: u64,
) -> Result<Value, &'static str> {
    if mask["type"] != "freeform" {
        return Err("point insertion requires freeform mask");
    }
    let mut resolved = mask["params"].clone();
    let mut animated = false;
    if let Some(points) = resolved.get_mut("path").and_then(Value::as_array_mut) {
        for point in points {
            let point_id = point["id"]
                .as_str()
                .ok_or("freeform point ID missing")?
                .to_owned();
            for component in ["x", "y", "inX", "inY", "outX", "outY"] {
                let path = format!("masks.{id}.params.path.{point_id}.{component}");
                let Some(channel) = animations.get(&path) else {
                    continue;
                };
                let has_keys = channel["keys"]
                    .as_array()
                    .is_some_and(|keys| !keys.is_empty());
                animated |= has_keys;
                if !has_keys {
                    continue;
                }
                let base = point[component]
                    .as_f64()
                    .ok_or("freeform point must be finite")?;
                point[component] = json_num(
                    crate::animation_domain::scalar_value_at(channel, time as i64, base)
                        .map_err(|_| "invalid point animation channel")?,
                )?;
            }
        }
    }
    for key in ["centerX", "centerY", "rotation", "scale"] {
        let path = format!("masks.{id}.params.{key}");
        let channel = &animations[&path];
        let present = animations
            .get(&path)
            .is_some_and(|channel| !channel.is_null() && channel.as_bool() != Some(false));
        let has_keys = channel["keys"]
            .as_array()
            .is_some_and(|keys| !keys.is_empty());
        animated |= has_keys;
        if !present {
            continue;
        }
        if !channel.is_object() || !channel["keys"].is_array() {
            return Err("invalid animation channel");
        }
        let fallback = resolved[key]
            .as_f64()
            .unwrap_or(if key == "scale" { 1.0 } else { 0.0 });
        let value = crate::animation_domain::scalar_value_at(channel, time as i64, fallback)
            .map_err(|_| "invalid animation channel")?;
        let (minimum, maximum) = match key {
            "centerX" | "centerY" => (-1.0, 1.0),
            "rotation" => (0.0, 360.0),
            _ => (0.01, 5.0),
        };
        resolved[key] = json_num(value.clamp(minimum, maximum))?;
    }
    let updated = if let Some(index) = segment {
        crate::mask_geometry::insert_point(&resolved, point_id, index, canvas, bounds, animated)?
    } else {
        crate::mask_geometry::append_point(&resolved, point_id, canvas, bounds, animated)?
    };
    let fields = if animated {
        &["path"][..]
    } else if segment.is_none()
        && mask["params"]["path"]
            .as_array()
            .is_some_and(|points| points.is_empty())
    {
        &["path", "centerX", "centerY", "rotation", "scale"][..]
    } else {
        &["path", "centerX", "centerY"][..]
    };
    let mut patch = Map::new();
    for field in fields {
        let value = updated
            .get(*field)
            .ok_or("geometry result is missing mask parameter")?;
        patch.insert((*field).to_string(), value.clone());
    }
    Ok(Value::Object(patch))
}
// Legacy insertion derives one patch from the first matching mask and maps it to
fn edit_points(
    masks: &mut [Value],
    animations: &mut Value,
    id: &str,
    pid: &str,
    segment: Option<usize>,
    identity: Option<(&str, &str)>,
    canvas: &Value,
    bounds: &Value,
    time: u64,
) -> Result<bool, &'static str> {
    for mask in masks.iter().filter(|m| m["id"].as_str() == Some(id)) {
        if mask["type"] != "freeform" {
            return Err("point insertion requires freeform mask");
        }
    }
    let first = masks
        .iter()
        .find(|m| m["id"].as_str() == Some(id))
        .ok_or("mask not found")?;
    let resolved_segment = if let Some((start_id, end_id)) = identity {
        let path = first["params"]["path"]
            .as_array()
            .ok_or("freeform path must be an array")?;
        let mut start = None;
        let mut end = None;
        for (index, point) in path.iter().enumerate() {
            if point["id"].as_str() == Some(start_id) && start.replace(index).is_some() {
                return Err("mask segment identity changed");
            };
            if point["id"].as_str() == Some(end_id) && end.replace(index).is_some() {
                return Err("mask segment identity changed");
            }
        }
        let (Some(start), Some(end)) = (start, end) else {
            return Err("mask segment identity changed");
        };
        let next = if start + 1 < path.len() {
            Some(start + 1)
        } else if first["params"]["closed"] == true && !path.is_empty() {
            Some(0)
        } else {
            None
        };
        if next != Some(end) {
            return Err("mask segment identity changed");
        };
        Some(start)
    } else {
        segment
    };
    let patch = edited_point_params(
        first,
        animations,
        id,
        pid,
        resolved_segment,
        canvas,
        bounds,
        time,
    )?;
    let mut animations_changed = false;
    for mask in masks.iter_mut().filter(|m| m["id"].as_str() == Some(id)) {
        let points = patch
            .get("path")
            .and_then(Value::as_array)
            .ok_or("geometry result is missing path")?;
        let mut key_ids = Map::new();
        for point in points {
            let point_id = point["id"].as_str().ok_or("freeform point ID missing")?;
            for component in ["x", "y", "inX", "inY", "outX", "outY"] {
                let key = format!("path.{point_id}.{component}");
                key_ids.insert(key.clone(), Value::String(format!("{pid}:{key}")));
            }
        }
        animations_changed |=
            edit_path_params(mask, animations, id, &patch["path"], time, Some(&key_ids))?;
        let Some(params) = mask.get_mut("params").and_then(Value::as_object_mut) else {
            return Err("mask params must be object");
        };
        for (key, value) in patch
            .as_object()
            .ok_or("geometry patch must be an object")?
        {
            if key == "path" {
                continue;
            }
            params.insert(key.clone(), value.clone());
        }
    }
    Ok(animations_changed)
}
pub(crate) fn execute(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = nonempty(&command["sceneId"]) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let intent = match parse(&command["payload"]) {
        Ok(x) => x,
        Err(e) => return reject("payload-invalid", e),
    };
    let Some(entry) = document["scenes"]
        .as_array()
        .and_then(|a| a.iter().find(|e| e["sceneId"].as_str() == Some(scene_id)))
    else {
        return reject("scene-not-found", "scene not found");
    };
    let wrapper = &entry["payload"];
    let scene = wrapper.get("scenePayload").unwrap_or(wrapper);
    let Some((loc, track)) = resolve_track(scene, intent.source_track_id) else {
        return reject("element-not-found", "source track not found");
    };
    let Some(elements) = track["elements"].as_array() else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    let mut found = false;
    for e in elements
        .iter()
        .filter(|e| e["id"].as_str() == Some(intent.element_id))
    {
        found = true;
        if !maskable(e) {
            return reject("payload-invalid", "element does not support masks");
        };
        let masks = match e.get("masks") {
            None => &[][..],
            Some(Value::Array(x)) => x.as_slice(),
            _ => return reject("payload-invalid", "existing masks must be an array"),
        };
        for m in masks {
            if let Err(err) = validate_mask(m) {
                return reject("payload-invalid", err);
            }
        }
        match &intent.action {
            Action::Remove(id)
            | Action::Inverted(id, _)
            | Action::Params(id, ..)
            | Action::DeletePoints(id, _)
            | Action::InsertPoint(id, ..)
            | Action::AppendPoint(id, ..)
                if !masks.iter().any(|m| m["id"].as_str() == Some(*id)) =>
            {
                return reject("element-not-found", "mask not found");
            }
            _ => {}
        }
    }
    if !found {
        return reject("element-not-found", "element not found on source track");
    };
    let mut draft = scene.clone();
    let Some(els) = elements_mut(&mut draft, loc) else {
        return reject("payload-invalid", "source track elements missing");
    };
    for e in els
        .iter_mut()
        .filter(|e| e["id"].as_str() == Some(intent.element_id))
    {
        let changed = &mut *e;
        let mut animations = if matches!(
            &intent.action,
            Action::Params(..)
                | Action::DeletePoints(..)
                | Action::InsertPoint(..)
                | Action::AppendPoint(..)
                | Action::Remove(..)
        ) {
            changed
                .get("animations")
                .cloned()
                .unwrap_or(Value::Object(Map::new()))
        } else {
            Value::Null
        };
        let mut write_animations = false;
        {
            let Some(obj) = changed.as_object_mut() else {
                return reject("payload-invalid", "element must be an object");
            };
            if let Action::Replace(m) = &intent.action {
                obj.insert("masks".into(), Value::Array((*m).clone()));
            } else {
                let Some(masks) = obj
                    .entry("masks")
                    .or_insert_with(|| Value::Array(vec![]))
                    .as_array_mut()
                else {
                    return reject("payload-invalid", "existing masks must be an array");
                };
                match &intent.action {
                    Action::Remove(id) => {
                        masks.retain(|m| m["id"].as_str() != Some(*id));
                        if let Some(a) = animations.as_object_mut() {
                            a.retain(|path, _| !is_mask_channel(path, id));
                            write_animations = true;
                        }
                    }
                    Action::Inverted(id, b) => {
                        for m in masks.iter_mut().filter(|m| m["id"].as_str() == Some(*id)) {
                            m["params"]["inverted"] = Value::Bool(*b)
                        }
                    }
                    Action::Params(id, p, time, ids) => {
                        if !animations.is_object() {
                            return reject("payload-invalid", "animations must be an object");
                        }
                        for m in masks.iter_mut().filter(|m| m["id"].as_str() == Some(*id)) {
                            for (key, value) in p.iter() {
                                if key == "path" && m["type"] == "freeform" {
                                    match edit_path_params(
                                        m,
                                        &mut animations,
                                        id,
                                        value,
                                        *time,
                                        *ids,
                                    ) {
                                        Ok(changed) => write_animations |= changed,
                                        Err(error) => return reject("payload-invalid", error),
                                    }
                                    continue;
                                }
                                let path = format!("masks.{id}.params.{key}");
                                let animated = NUMERIC_KEYS.contains(&key.as_str())
                                    && builtin_numeric(m["type"].as_str().unwrap_or(""), key);
                                let channel = animations.get(&path);
                                if animated
                                    && channel
                                        .and_then(|c| c["keys"].as_array())
                                        .is_some_and(|keys| !keys.is_empty())
                                {
                                    let Some(number) =
                                        value.as_f64().filter(|number| number.is_finite())
                                    else {
                                        return reject(
                                            "payload-invalid",
                                            "animated numeric mask params require finite numbers",
                                        );
                                    };
                                    let Some(channel) = channel else {
                                        return reject(
                                            "payload-invalid",
                                            "animated numeric mask channel missing",
                                        );
                                    };
                                    let Some(keys) = channel["keys"].as_array() else {
                                        return reject(
                                            "payload-invalid",
                                            "animation keys must be an array",
                                        );
                                    };
                                    let Some(definition) =
                                        numeric(m["type"].as_str().unwrap_or(""), key)
                                    else {
                                        return reject(
                                            "payload-invalid",
                                            "animated mask parameter lacks numeric metadata",
                                        );
                                    };
                                    let fallback =
                                        m["params"][key].as_f64().unwrap_or(definition.default);
                                    let current = match crate::animation_domain::scalar_value_at(
                                        channel,
                                        *time as i64,
                                        fallback,
                                    ) {
                                        Ok(v) => v.clamp(definition.min, definition.max),
                                        Err(_) => {
                                            return reject(
                                                "payload-invalid",
                                                "invalid animation channel",
                                            );
                                        }
                                    };
                                    if number == current {
                                        continue;
                                    }
                                    let key_id = ids
                                        .and_then(|m| m.get(key))
                                        .and_then(Value::as_str)
                                        .or_else(|| {
                                            keys.iter()
                                                .find(|k| k["time"].as_u64() == Some(*time))
                                                .and_then(|k| k["id"].as_str())
                                        });
                                    let Some(key_id) = key_id else {
                                        return reject(
                                            "payload-invalid",
                                            "keyframe ID required for new key",
                                        );
                                    };
                                    let coerced = match coerce_builtin(
                                        m["type"].as_str().unwrap_or(""),
                                        key,
                                        number,
                                    ) {
                                        Ok(value) => value,
                                        Err(detail) => return reject("payload-invalid", detail),
                                    };
                                    match crate::animation_domain::upsert_scalar_key(
                                        channel,
                                        key_id,
                                        *time as i64,
                                        coerced,
                                        Some("linear"),
                                    ) {
                                        Ok(next) => {
                                            animations[&path] = next;
                                            write_animations = true
                                        }
                                        Err(_) => {
                                            return reject(
                                                "payload-invalid",
                                                "invalid animation channel",
                                            );
                                        }
                                    };
                                } else {
                                    m["params"][key] = value.clone();
                                }
                            }
                        }
                    }
                    Action::DeletePoints(id, point_ids) => {
                        for m in masks.iter_mut().filter(|m| m["id"].as_str() == Some(*id)) {
                            if m["type"] != "freeform" {
                                return reject(
                                    "payload-invalid",
                                    "point deletion requires freeform mask",
                                );
                            }
                            let Some(path) = m["params"]["path"].as_array_mut() else {
                                return reject("payload-invalid", "freeform path must be an array");
                            };
                            let before = path.len();
                            path.retain(|p| !point_ids.iter().any(|id| p["id"] == *id));
                            let remaining = path.len();
                            if remaining != before {
                                let closed = m["params"]["closed"].as_bool().unwrap_or(false)
                                    && remaining >= 3;
                                m["params"]["closed"] = Value::Bool(closed);
                            }
                        }
                        if let Some(channels) = animations.as_object_mut() {
                            let prefix = format!("masks.{id}.params.");
                            let count = channels.len();
                            channels.retain(|path, _| {
                                path.strip_prefix(&prefix)
                                    .and_then(mask_point_param_key)
                                    .is_none_or(|(pid, _)| !point_ids.iter().any(|id| pid == *id))
                            });
                            write_animations |= count != channels.len();
                        }
                    }
                    Action::InsertPoint(id, pid, segment, identity, canvas, b, time) => {
                        match edit_points(
                            masks,
                            &mut animations,
                            id,
                            pid,
                            Some(*segment),
                            *identity,
                            canvas,
                            b,
                            *time,
                        ) {
                            Ok(changed) => write_animations |= changed,
                            Err(error) => return reject("payload-invalid", error),
                        }
                    }
                    Action::AppendPoint(id, pid, canvas, b, time) => {
                        match edit_points(
                            masks,
                            &mut animations,
                            id,
                            pid,
                            None,
                            None,
                            canvas,
                            b,
                            *time,
                        ) {
                            Ok(changed) => write_animations |= changed,
                            Err(error) => return reject("payload-invalid", error),
                        }
                    }
                    Action::Replace(_) => {}
                }
            }
        }
        if write_animations {
            let Some(object) = changed.as_object_mut() else {
                return reject("payload-invalid", "element must be an object");
            };
            if animations.as_object().is_some_and(|a| a.is_empty()) {
                object.remove("animations");
            } else {
                object.insert("animations".into(), animations);
            }
        }
    }

    EditExecOutcome::Applied {
        scene_id: scene_id.into(),
        scene_payload: draft,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mask() -> Value {
        json!({"id":"mask","type":"freeform","futureMask":{"keep":true},"params":{"path":[{"id":"a","x":-0.4,"y":0,"inX":0,"inY":0,"outX":0,"outY":0,"futurePoint":7},{"id":"b","x":0.4,"y":0,"inX":0,"inY":0,"outX":0,"outY":0}],"closed":false,"centerX":0,"centerY":0,"rotation":0,"scale":1,"futureParam":{"keep":9}}})
    }
    fn element(kind: &str) -> Value {
        json!({"id":"element","type":kind,"masks":[mask()],"futureElement":{"keep":1},"animations":{"unrelated":{"futureChannel":1}}})
    }
    fn document(elements: Vec<Value>) -> Value {
        json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"futureScene":{"keep":2},"tracks":{"futureTracks":3,"main":{"id":"source","elements":elements,"futureTrack":4},"overlay":[{"id":"other","elements":[element("image")]}],"audio":[]}}}}]})
    }
    fn command(action: Value) -> Value {
        let mut p = json!({"payloadVersion":1,"elementId":"element","sourceTrackId":"source"});
        p.as_object_mut()
            .unwrap()
            .extend(action.as_object().unwrap().clone());
        json!({"sceneId":"scene","payload":p})
    }
    fn apply(doc: &Value, action: Value) -> Value {
        match execute(doc, &command(action)) {
            EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
            other => panic!("expected applied: {other:?}"),
        }
    }
    fn target(scene: &Value) -> &Value {
        &scene["tracks"]["main"]["elements"][0]
    }
    fn channel() -> Value {
        json!({"futureChannel":{"keep":1},"extrapolation":{"before":"hold","after":"hold","future":2},"keys":[{"id":"key","time":0,"value":0.0,"segmentToNext":"linear","tangentMode":"flat","futureKey":3}]})
    }

    #[test]
    fn identity_pair_rebases_after_segment_insertion_and_rejects_stale_segment_atomically() {
        let mut element = element("graphic");
        let params = &mut element["masks"][0]["params"];
        let third = json!({"id":"c","x":0.7,"y":0.3,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0});
        params["path"][0]["outX"] = json!(0.1);
        params["path"][1]["inX"] = json!(-0.1);
        params["path"].as_array_mut().unwrap().push(third);
        let original = document(vec![element]);
        let bounds = json!({"cx":0,"cy":0,"width":100,"height":100,"rotation":0});
        let mut first_payload = json!({"action":"insert-point","maskId":"mask","pointId":"inserted","segmentIndex":0,"canvasPoint":{"x":10,"y":10},"bounds":bounds,"localTime":0});
        let first = apply(&original, first_payload.clone());
        let mut queued = original.clone();
        queued["scenes"][0]["payload"]["scenePayload"] = first;
        let pair_payload = json!({"action":"insert-point","maskId":"mask","pointId":"stable","segmentIndex":1,"segmentStartPointId":"b","segmentEndPointId":"c","canvasPoint":{"x":50,"y":20},"bounds":bounds,"localTime":0});
        assert!(validate_payload(&command(pair_payload.clone())["payload"]).is_ok());
        let rebased = apply(&queued, pair_payload.clone());
        assert!(target(&rebased)["masks"][0]["params"]["path"]
            .as_array()
            .unwrap()
            .windows(3)
            .any(|p| p[0]["id"] == "b" && p[1]["id"] == "stable" && p[2]["id"] == "c"));
        first_payload["pointId"] = json!("remove-c");
        first_payload["segmentIndex"] = json!(1);
        first_payload["segmentStartPointId"] = json!("b");
        first_payload["segmentEndPointId"] = json!("c");
        let removed = apply(&queued, first_payload);
        queued["scenes"][0]["payload"]["scenePayload"] = removed;
        let before = queued.clone();
        let stale = command(pair_payload);
        assert!(
            matches!(execute(&queued,&stale),EditExecOutcome::Rejected(EditRejection{reason,detail}) if reason=="payload-invalid"&&detail=="mask segment identity changed")
        );
        assert_eq!(queued, before);
    }

    #[test]
    fn unbounded_animated_width_overflow_rejects_without_half_document() {
        let first = element("video");
        let mut second = element("image");
        second["masks"][0]["type"] = json!("rectangle");
        second["masks"][0]["params"]["width"] = json!(0.6);
        second["animations"]["masks.mask.params.width"] = channel();
        let d = document(vec![first, second]);
        let before = d.clone();
        let c = command(
            json!({"action":"params","maskId":"mask","params":{"futureStatic":{"would":"change"},"width":1e308},"localTime":0}),
        );
        assert!(validate_payload(&c["payload"]).is_ok());
        assert!(
            matches!(execute(&d,&c),EditExecOutcome::Rejected(EditRejection{reason,detail}) if reason=="payload-invalid"&&detail=="mask numeric coercion overflow")
        );
        assert_eq!(d, before);
    }

    #[test]
    fn empty_transform_channel_clamps_but_does_not_preserve_transform() {
        let mut mask = mask();
        mask["params"]["centerX"] = json!(2.0);
        let bounds = json!({"cx":0,"cy":0,"width":100,"height":100,"rotation":0});
        let canvas = json!({"x":100,"y":0});
        let patch = edited_point_params(
            &mask,
            &json!({"masks.mask.params.centerX":{"keys":[]}}),
            "mask",
            "new",
            Some(0),
            &canvas,
            &bounds,
            0,
        )
        .unwrap();
        assert!((patch["centerX"].as_f64().unwrap() - 1.0).abs() < 1e-9);
        assert!(patch.get("centerY").is_some());
        assert!(patch.get("rotation").is_none());
        let no_channel = edited_point_params(
            &mask,
            &json!({}),
            "mask",
            "new",
            Some(0),
            &canvas,
            &bounds,
            0,
        )
        .unwrap();
        assert!((no_channel["centerX"].as_f64().unwrap() - 2.0).abs() < 1e-9);
    }

    #[test]
    fn replace_list_keeps_full_scene_and_animations() {
        let d = document(vec![element("video")]);
        let replacement = json!({"id":"plugin-mask","type":"future-plugin","params":{"nested":{"opaque":[1,true,"yes"]}},"futureBody":7});
        let result = apply(
            &d,
            json!({"action":"replace-list","masks":[replacement.clone()]}),
        );
        let mut expected = d["scenes"][0]["payload"]["scenePayload"].clone();
        expected["tracks"]["main"]["elements"][0]["masks"] = json!([replacement]);
        assert_eq!(result, expected);
    }

    #[test]
    fn source_guard_and_exact_capabilities_apply_to_all_same_id_targets() {
        for kind in ["video", "image", "graphic", "effect"] {
            let d = document(vec![element(kind), element(kind)]);
            let result = apply(
                &d,
                json!({"action":"set-inverted","maskId":"mask","inverted":false}),
            );
            for e in result["tracks"]["main"]["elements"].as_array().unwrap() {
                assert_eq!(e["masks"][0]["params"]["inverted"], false);
            }
            assert_eq!(
                result["tracks"]["overlay"],
                d["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"]
            );
        }
        for kind in ["text", "sticker", "gauge", "audio", "template"] {
            let d = document(vec![element("video"), element(kind)]);
            assert!(
                matches!(execute(&d,&command(json!({"action":"remove","maskId":"mask"}))),EditExecOutcome::Rejected(EditRejection{reason,..}) if reason=="payload-invalid")
            );
        }
        let d = document(vec![element("video")]);
        let mut c = command(json!({"action":"remove","maskId":"mask"}));
        c["payload"]["sourceTrackId"] = json!("missing");
        assert!(
            matches!(execute(&d,&c),EditExecOutcome::Rejected(EditRejection{reason,..}) if reason=="element-not-found")
        );
    }

    #[test]
    fn removal_cleans_only_parsed_numeric_paths_and_all_matching_masks() {
        let mut e = element("video");
        e["masks"].as_array_mut().unwrap().push(mask());
        e["animations"] = json!({"masks.mask.params.centerX":channel(),"masks.mask.params.feather":channel(),"masks.mask.params.unknown":7,"masks.mask.params.centerX.deep":8,"masks.mask.extra.params.centerX":9,"masks.other.params.centerX":10,"other":11});
        let result = apply(
            &document(vec![e]),
            json!({"action":"remove","maskId":"mask"}),
        );
        assert_eq!(target(&result)["masks"], json!([]));
        assert_eq!(
            target(&result)["animations"],
            json!({"masks.mask.params.unknown":7,"masks.mask.params.centerX.deep":8,"masks.mask.extra.params.centerX":9,"masks.other.params.centerX":10,"other":11})
        );
        let mut e = element("video");
        e["animations"] = json!({"masks.mask.params.centerX":channel()});
        let result = apply(
            &document(vec![e]),
            json!({"action":"remove","maskId":"mask"}),
        );
        assert!(target(&result).get("animations").is_none());
    }

    #[test]
    fn params_upsert_reuses_identity_without_baking_and_preserves_extensions() {
        let mut e = element("image");
        e["animations"]["masks.mask.params.centerX"] = channel();
        let before = e.clone();
        let result = apply(
            &document(vec![e]),
            json!({"action":"params","maskId":"mask","params":{"centerX":0.5,"futureStatic":true},"localTime":0}),
        );
        let e = target(&result);
        assert_eq!(
            e["masks"][0]["params"]["centerX"],
            before["masks"][0]["params"]["centerX"]
        );
        assert_eq!(
            e["masks"][0]["params"]["futureParam"],
            before["masks"][0]["params"]["futureParam"]
        );
        assert_eq!(e["masks"][0]["params"]["futureStatic"], true);
        let c = &e["animations"]["masks.mask.params.centerX"];
        assert_eq!(c["futureChannel"], channel()["futureChannel"]);
        assert_eq!(c["keys"][0]["id"], "key");
        assert_eq!(c["keys"][0]["futureKey"], 3);
        assert_eq!(c["keys"][0]["value"], 0.5);
    }

    #[test]
    fn animated_freeform_point_edits_upsert_stable_coordinate_channels_without_baking() {
        let mut element = element("image");
        element["animations"]["masks.mask.params.path.a.x"] = json!({"keys":[
            {"id":"left","time":0,"value":-0.4,"segmentToNext":"linear","tangentMode":"flat"},
            {"id":"right","time":100,"value":0.4,"segmentToNext":"linear","tangentMode":"flat"}
        ]});
        let before = document(vec![element]);
        let mut ids = Map::new();
        ids.insert("path.a.x".into(), json!("middle"));
        let after = apply(
            &before,
            json!({"action":"params","maskId":"mask","params":{"path":[{"id":"a","x":0.2,"y":0,"inX":0,"inY":0,"outX":0,"outY":0},{"id":"b","x":0.4,"y":0,"inX":0,"inY":0,"outX":0,"outY":0}]},"localTime":50,"keyframeIds":ids}),
        );
        let actual = target(&after);
        assert_eq!(actual["masks"][0]["params"]["path"][0]["x"], json!(-0.4));
        assert_eq!(
            actual["animations"]["masks.mask.params.path.a.x"]["keys"][1]["id"],
            json!("middle")
        );
        assert_eq!(
            actual["animations"]["masks.mask.params.path.a.x"]["keys"][1]["value"],
            json!(0.2)
        );
        assert_eq!(
            actual["masks"][0]["params"]["path"][0]["futurePoint"],
            json!(7)
        );
    }

    #[test]
    fn params_require_new_identity_but_skip_resolved_identical_edits() {
        let mut e = element("video");
        e["animations"]["masks.mask.params.centerX"] = channel();
        let d = document(vec![e]);
        let unchanged = apply(
            &d,
            json!({"action":"params","maskId":"mask","params":{"centerX":0},"localTime":10}),
        );
        assert_eq!(unchanged, d["scenes"][0]["payload"]["scenePayload"]);
        assert!(
            matches!(execute(&d,&command(json!({"action":"params","maskId":"mask","params":{"centerX":0.4},"localTime":10}))),EditExecOutcome::Rejected(EditRejection{reason,..}) if reason=="payload-invalid")
        );
        let result = apply(
            &d,
            json!({"action":"params","maskId":"mask","params":{"centerX":9},"localTime":10,"keyframeIds":{"centerX":"new"}}),
        );
        assert_eq!(
            target(&result)["animations"]["masks.mask.params.centerX"]["keys"][1]["id"],
            "new"
        );
        assert_eq!(
            target(&result)["animations"]["masks.mask.params.centerX"]["keys"][1]["value"],
            1.0
        );
    }

    #[test]
    fn unsupported_registry_metadata_never_mutates_channels() {
        for kind in ["pixelmask", "future-plugin"] {
            let mut e = element("video");
            e["masks"][0]["type"] = json!(kind);
            e["animations"]["masks.mask.params.feather"] = channel();
            let result = apply(
                &document(vec![e]),
                json!({"action":"params","maskId":"mask","params":{"feather":19,"future":true},"localTime":10}),
            );
            assert_eq!(
                target(&result)["animations"]["masks.mask.params.feather"],
                channel()
            );
            assert_eq!(target(&result)["masks"][0]["params"]["feather"], 19);
        }
    }

    #[test]
    fn point_deletion_preserves_raw_points_and_transform_and_opens_short_paths() {
        let mut e = element("graphic");
        e["masks"][0]["params"]["closed"] = json!(true);
        e["animations"]["masks.mask.params.path.a.x"] = channel();
        e["animations"]["masks.mask.params.path.b.outY"] = channel();
        let before = e.clone();
        let result = apply(
            &document(vec![e]),
            json!({"action":"delete-points","maskId":"mask","pointIds":["b"]}),
        );
        let e = target(&result);
        assert_eq!(
            e["masks"][0]["params"]["path"],
            json!([before["masks"][0]["params"]["path"][0]])
        );
        assert_eq!(e["masks"][0]["params"]["closed"], false);
        for key in ["centerX", "centerY", "rotation", "scale", "futureParam"] {
            assert_eq!(
                e["masks"][0]["params"][key],
                before["masks"][0]["params"][key]
            );
        }
        assert_eq!(
            e["animations"]["masks.mask.params.path.a.x"],
            before["animations"]["masks.mask.params.path.a.x"]
        );
        assert!(e["animations"]
            .get("masks.mask.params.path.b.outY")
            .is_none());
        assert_eq!(
            e["animations"]["unrelated"],
            before["animations"]["unrelated"]
        );
    }

    #[test]
    fn portable_param_patches_keep_arrays_nested_metadata_and_static_native_values() {
        let mut path = mask()["params"]["path"].clone();
        path[0]["x"] = json!(-0.25);
        let patch = json!({"path":path,"futureNested":{"items":[null,true,{"opaque":"value"}]},"centerX":1.2345});
        let d = document(vec![element("video")]);
        let command =
            command(json!({"action":"params","maskId":"mask","params":patch,"localTime":5}));
        assert!(validate_payload(&command["payload"]).is_ok());
        let result = match execute(&d, &command) {
            EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
            other => panic!("expected applied: {other:?}"),
        };
        let params = &target(&result)["masks"][0]["params"];
        assert_eq!(params["path"], patch["path"]);
        assert_eq!(params["futureNested"], patch["futureNested"]);
        assert_eq!(params["centerX"], 1.2345);
        assert_eq!(
            target(&result)["animations"],
            target(&d["scenes"][0]["payload"]["scenePayload"])["animations"]
        );
        for bad in [
            json!({"pixels":[1]}),
            json!({"metadata":{"textureHandle":3}}),
            json!({"asset":"data:image/png;base64,x"}),
        ] {
            let mut invalid = command["payload"].clone();
            invalid["params"] = bad;
            assert!(validate_payload(&invalid).is_err());
        }
    }

    #[test]
    fn animated_numeric_params_reject_portable_non_numeric_values_atomically() {
        let mut e = element("image");
        e["animations"]["masks.mask.params.centerX"] = channel();
        let d = document(vec![e]);
        for value in [
            json!([1]),
            json!({"future":true}),
            json!("invalid"),
            Value::Null,
        ] {
            let c = command(
                json!({"action":"params","maskId":"mask","params":{"centerX":value,"future":"uncommitted"},"localTime":0}),
            );
            assert!(validate_payload(&c["payload"]).is_ok());
            assert!(
                matches!(execute(&d,&c),EditExecOutcome::Rejected(EditRejection{reason,..}) if reason=="payload-invalid")
            );
        }
    }

    #[test]
    fn validator_rejects_action_leaks_runtime_and_wrong_bounds() {
        let c = command(
            json!({"action":"append-point","maskId":"mask","pointId":"new","canvasPoint":{"x":0,"y":0},"bounds":{"cx":0,"cy":0,"width":0,"height":0,"rotation":0},"localTime":0}),
        );
        assert!(validate_payload(&c["payload"]).is_ok());
        for field in ["x", "canvasRef"] {
            let mut p = c["payload"].clone();
            p["bounds"][field] = json!(0);
            assert!(validate_payload(&p).is_err());
        }
        let mut p = c["payload"].clone();
        p["segmentIndex"] = json!(0);
        assert!(validate_payload(&p).is_err());
        for bad in [
            json!({"nativeHandle":3}),
            json!({"bytes":[1]}),
            json!({"nested":{"url":"data:image/png;base64,x"}}),
        ] {
            let mut m = mask();
            m["future"] = bad;
            assert!(validate_payload(
                &command(json!({"action":"replace-list","masks":[m]}))["payload"]
            )
            .is_err());
        }
    }

    #[test]
    fn late_failure_never_returns_an_applied_partial_scene() {
        let mut second = element("video");
        second["masks"][0]["type"] = json!("rectangle");
        let d = document(vec![element("video"), second]);
        let before = d.clone();
        assert!(
            matches!(execute(&d,&command(json!({"action":"delete-points","maskId":"mask","pointIds":["a"]}))),EditExecOutcome::Rejected(EditRejection{reason,..}) if reason=="payload-invalid")
        );
        assert_eq!(d, before);
    }
}
