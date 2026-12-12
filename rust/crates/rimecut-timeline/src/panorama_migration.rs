//! Project-load migration for output cameras saved before the H/e cutover.

use compositor::output_camera::migrate_legacy_sphere_distortion;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

use crate::animation_domain::scalar_value_at;
use crate::movement_domain::decode_raw_float_movement;

const FOV: &str = "panorama.fov";
const CORRECTION: &str = "panorama.correction";
const DISTORTION: &str = "panorama.distortion";
const MODE: &str = "panorama.mode";
const OLD_FOV: f64 = 120.0;
const OLD_CORRECTION: f64 = 0.5;

pub fn migrate_panorama_scene(scene: &mut Value, aspect: f64) -> Result<bool, String> {
    let Some(tracks) = scene.get_mut("tracks").and_then(Value::as_object_mut) else {
        return Ok(false);
    };
    let mut changed = false;
    for (name, track) in tracks {
        match name.as_str() {
            "main" => changed |= migrate_track(track, aspect)?,
            "overlay" | "audio" => {
                if let Some(group) = track.as_array_mut() {
                    for track in group {
                        changed |= migrate_track(track, aspect)?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(changed)
}

fn migrate_track(track: &mut Value, aspect: f64) -> Result<bool, String> {
    let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) else {
        return Ok(false);
    };
    let mut changed = false;
    for element in elements {
        changed |= migrate_element(element, aspect).map_err(|reason| {
            let id = element
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            format!("Panorama camera migration failed for clip {id}: {reason}")
        })?;
        if let Some(scene) = element.get_mut("templateScene") {
            changed |= migrate_panorama_scene(scene, aspect)?;
        }
    }
    Ok(changed)
}

fn contains(control: &Value, path: &str) -> bool {
    control.get(path).is_some() || control.get(format!("params.{path}")).is_some()
}

fn controls(element: &Value, path: &str) -> bool {
    contains(&element["params"], path)
        || contains(&element["animations"], path)
        || element["movements"].as_array().is_some_and(|ranges| {
            ranges
                .iter()
                .any(|range| contains(&range["channels"], path) || contains(&range["params"], path))
        })
}

fn checked_mode(mode: &Value) -> Result<&'static str, String> {
    match mode.as_str() {
        Some("little-planet") => Ok("little-planet"),
        Some("erp") => Ok("erp"),
        Some("avm") => Ok("avm"),
        None if mode.is_null() => Ok("little-planet"),
        _ => Err("unsupported panorama projection mode".into()),
    }
}

fn migrate_element(element: &mut Value, aspect: f64) -> Result<bool, String> {
    let mode = checked_mode(&element["params"][MODE])?;
    if element.get("panorama.projectionVersion").is_some()
        || controls(element, "panorama.projectionVersion")
        || controls(element, "panorama.viewFov")
    {
        return Err("unsupported panorama projection from before the correction camera".into());
    }
    if !controls(element, CORRECTION) {
        // The native timeline samples scalar channels against their stored base values.
        let mut changed = false;
        if mode == "little-planet" {
            for (path, default) in crate::movement_edit::CAMERA
                .iter()
                .copied()
                .filter(|(path, _)| matches!(*path, FOV | DISTORTION))
            {
                if element["params"].get(path).is_none() && contains(&element["animations"], path) {
                    params_mut(element)?.insert(path.into(), json!(default));
                    changed = true;
                }
            }
        }
        return Ok(changed);
    }
    let has_sphere = mode == "little-planet"
        || element["movements"].as_array().is_some_and(|ranges| {
            ranges
                .iter()
                .any(|range| range["params"][MODE] == "little-planet")
        });
    if has_sphere && controls(element, DISTORTION) {
        return Err(
            "ambiguous legacy correction and current distortion on the same spherical clip".into(),
        );
    }
    let original = element.clone();
    if mode == "little-planet" {
        let base_fov = number(original["params"].get(FOV), OLD_FOV)?;
        let base_correction = number(original["params"].get(CORRECTION), OLD_CORRECTION)?;
        let params = params_mut(element)?;
        params.insert(FOV.into(), json!(base_fov));
        params.insert(
            DISTORTION.into(),
            json!(convert(base_fov, base_correction, aspect)?),
        );
        migrate_animation(element, &original, aspect)?;
    }
    if let Some(ranges) = element.get_mut("movements").and_then(Value::as_array_mut) {
        for (range, original_range) in ranges
            .iter_mut()
            .zip(original["movements"].as_array().into_iter().flatten())
        {
            if has_sphere {
                migrate_movement(range, original_range, &original, mode, aspect)?;
            }
            remove_correction(range, "params");
            remove_correction(range, "channels");
        }
    }
    remove_correction(element, "params");
    remove_correction(element, "animations");
    Ok(true)
}

fn params_mut(element: &mut Value) -> Result<&mut Map<String, Value>, String> {
    element
        .as_object_mut()
        .ok_or("expected clip object")?
        .entry("params")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| "expected clip parameters object".into())
}

fn remove_correction(value: &mut Value, field: &str) {
    if let Some(map) = value.get_mut(field).and_then(Value::as_object_mut) {
        map.remove(CORRECTION);
        map.remove("params.panorama.correction");
    }
}

fn number(value: Option<&Value>, default: f64) -> Result<f64, String> {
    match value {
        None => Ok(default),
        Some(value) => value
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or_else(|| "legacy camera values must be finite numbers".into()),
    }
}

fn convert(fov: f64, correction: f64, aspect: f64) -> Result<f64, String> {
    migrate_legacy_sphere_distortion(fov, correction, aspect).map_err(str::to_owned)
}

fn leaf(channel: &Value) -> &Value {
    channel.get("value").unwrap_or(channel)
}

fn animation_value(element: &Value, path: &str, default: f64, time: i64) -> Result<f64, String> {
    let base = number(element["params"].get(path), default)?;
    let animations = &element["animations"];
    let direct = scalar_value_at(leaf(&animations[path]), time, base)?;
    scalar_value_at(leaf(&animations[format!("params.{path}")]), time, direct)
}

fn old_key(animations: &Value, path: &str, time: i64) -> Option<Value> {
    [format!("params.{path}"), path.to_owned()]
        .iter()
        .find_map(|name| {
            leaf(&animations[name])["keys"]
                .as_array()?
                .iter()
                .find(|key| key["time"].as_i64() == Some(time))
                .cloned()
        })
}

fn migrate_animation(element: &mut Value, original: &Value, aspect: f64) -> Result<(), String> {
    let animations = &original["animations"];
    let mut anchors = BTreeSet::new();
    for path in [
        FOV,
        "params.panorama.fov",
        CORRECTION,
        "params.panorama.correction",
    ] {
        if let Some(keys) = leaf(&animations[path])["keys"].as_array() {
            for key in keys {
                let time = key["time"]
                    .as_i64()
                    .ok_or("camera keyframe time must be integer ticks")?;
                if time.unsigned_abs() > 9_007_199_254_740_991 {
                    return Err("camera keyframe exceeds the safe tick range".into());
                }
                anchors.insert(time);
            }
        }
    }
    if anchors.is_empty() {
        return Ok(());
    }
    // Include the visible clip and the time immediately before each original key.
    // A legacy step must remain a jump, even when the other channel is continuous.
    let preroll: Vec<_> = anchors.iter().map(|time| time - 1).collect();
    anchors.extend(preroll);
    anchors.insert(0);
    if let Some(duration) = original["duration"].as_i64() {
        anchors.insert(duration);
    }
    let values = sampled_curve(
        anchors.into_iter().map(|t| t as f64),
        |time| {
            let time = time as i64;
            convert(
                animation_value(original, FOV, OLD_FOV, time)?,
                animation_value(original, CORRECTION, OLD_CORRECTION, time)?,
                aspect,
            )
        },
        f64::round,
    )?;
    let keys: Vec<_> = values
        .into_iter()
        .map(|(time, value)| {
            let time = time as i64;
            let mut key = old_key(animations, CORRECTION, time).unwrap_or_else(
                || json!({"id":format!("panorama-distortion-migration:{time}"),"time":time}),
            );
            key["value"] = json!(value);
            key["segmentToNext"] = json!("linear");
            key["tangentMode"] = json!("flat");
            if let Some(object) = key.as_object_mut() {
                object.remove("leftHandle");
                object.remove("rightHandle");
            }
            key
        })
        .collect();
    element["animations"][DISTORTION] = json!({"keys":keys});
    Ok(())
}

fn migrate_movement(
    range: &mut Value,
    original: &Value,
    element: &Value,
    base_mode: &str,
    aspect: f64,
) -> Result<(), String> {
    let has_camera_channel = [FOV, CORRECTION].iter().any(|path| {
        original["channels"].get(path).is_some() || original["params"].get(path).is_some()
    });
    if !has_camera_channel {
        return Ok(());
    }
    let mode = original["params"]
        .get(MODE)
        .map(checked_mode)
        .transpose()?
        .unwrap_or(base_mode);
    if mode != "little-planet" {
        return Ok(());
    }
    let movement = decode_raw_float_movement(original)?;
    let mut anchors = vec![0.0, 1.0, movement.curve_start, movement.curve_end];
    for path in [FOV, CORRECTION] {
        if let Some(keys) = movement.channels.get(path) {
            anchors.extend(keys.iter().map(|key| key.time));
        }
    }
    anchors.sort_by(f64::total_cmp);
    anchors.dedup();
    let values = sampled_curve(
        anchors.into_iter(),
        |progress| {
            let window = movement.curve_end - movement.curve_start;
            let timeline_progress = if window > 0.0 {
                ((progress - movement.curve_start) / window).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let time = (movement.start_time + movement.duration * timeline_progress).round() as i64;
            let sample = |path: &str, default: f64| {
                if let Some(value) = movement
                    .channels
                    .get(path)
                    .and_then(|keys| time::interpolate_channel(keys, progress))
                {
                    Ok(value)
                } else if let Some(value) = original["params"].get(path) {
                    number(Some(value), default)
                } else {
                    animation_value(element, path, default, time)
                }
            };
            convert(
                sample(FOV, OLD_FOV)?,
                sample(CORRECTION, OLD_CORRECTION)?,
                aspect,
            )
        },
        |value| value,
    )?;
    let keys: Vec<_> = values
        .into_iter()
        .map(|(time, value)| {
            let mut key = original["channels"][CORRECTION]
                .as_array()
                .and_then(|keys| keys.iter().find(|key| key["time"].as_f64() == Some(time)))
                .cloned()
                .unwrap_or_else(|| json!({"time":time}));
            key["value"] = json!(value);
            if let Some(key) = key.as_object_mut() {
                key.remove("easing");
            }
            key
        })
        .collect();
    range["channels"][DISTORTION] = json!(keys);
    Ok(())
}

// Fit the converted curve between existing anchors, preserving their time domain.
fn sampled_curve(
    anchors: impl Iterator<Item = f64>,
    sample: impl Fn(f64) -> Result<f64, String>,
    snap: impl Fn(f64) -> f64,
) -> Result<Vec<(f64, f64)>, String> {
    let mut result = Vec::new();
    for time in anchors {
        let right = (time, sample(time)?);
        if let Some(&left) = result.last() {
            refine(left, right, &sample, &snap, 0, &mut result)?;
        }
        result.push(right);
    }
    Ok(result)
}

fn refine(
    left: (f64, f64),
    right: (f64, f64),
    sample: &impl Fn(f64) -> Result<f64, String>,
    snap: &impl Fn(f64) -> f64,
    depth: u8,
    output: &mut Vec<(f64, f64)>,
) -> Result<(), String> {
    let span = right.0 - left.0;
    for fraction in [0.5, 0.25, 0.75] {
        let time = snap(left.0 + span * fraction);
        if time <= left.0 || time >= right.0 {
            continue;
        }
        let actual = sample(time)?;
        let linear = left.1 + (right.1 - left.1) * ((time - left.0) / span);
        if (actual - linear).abs() > 0.002 {
            if depth == 16 || output.len() >= 16_384 {
                return Err("legacy panorama curve exceeds the migration sampling budget".into());
            }
            let point = (time, actual);
            refine(left, point, sample, snap, depth + 1, output)?;
            output.push(point);
            refine(point, right, sample, snap, depth + 1, output)?;
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scalar(keys: &[(i64, f64, &str)]) -> Value {
        json!({"keys":keys.iter().map(|(time,value,segment)| {
            json!({"id":format!("key-{time}"),"time":time,"value":value,"segmentToNext":segment})
        }).collect::<Vec<_>>()})
    }

    #[test]
    fn legacy_panorama_uses_both_ordinary_channels_and_preserves_steps() {
        let original = json!({
            "id":"reframe","type":"video","duration":1000,
            "params":{(FOV):120,(CORRECTION):0.5,"panorama.pan":720},
            "animations":{
                (FOV):scalar(&[(0,120.0,"linear"),(1000,230.0,"linear")]),
                "params.panorama.correction":scalar(&[(0,0.3,"step"),(200,0.9,"linear"),(1000,0.4,"linear")]),
                "panorama.pan":scalar(&[(0,0.0,"linear"),(1000,720.0,"linear")]),
            }
        });
        let mut migrated = original.clone();
        let aspect = 16.0 / 9.0;
        assert!(migrate_element(&mut migrated, aspect).unwrap());
        assert_eq!(migrated["animations"][FOV], original["animations"][FOV]);
        assert_eq!(
            migrated["animations"]["panorama.pan"],
            original["animations"]["panorama.pan"]
        );
        assert_eq!(migrated["params"]["panorama.pan"], 720);
        assert!(!controls(&migrated, CORRECTION));
        for time in [0, 83, 199, 200, 307, 410, 800, 1000] {
            let fov = animation_value(&original, FOV, OLD_FOV, time).unwrap();
            let correction = animation_value(&original, CORRECTION, OLD_CORRECTION, time).unwrap();
            let actual = animation_value(&migrated, DISTORTION, 1.0, time).unwrap();
            assert!(
                (actual - convert(fov, correction, aspect).unwrap()).abs() <= 0.003,
                "{time} {actual}"
            );
        }
        let after = migrated.clone();
        assert!(!migrate_element(&mut migrated, aspect).unwrap());
        assert_eq!(after, migrated);
    }

    #[test]
    fn legacy_panorama_movement_preserves_curve_window_and_other_channels() {
        let original = json!({
            "params":{(FOV):140,(CORRECTION):0.5},
            "movements":[{
                "id":"move","presetId":"test","label":"test","startTime":20,"duration":100,
                "curveStart":0.2,"curveEnd":0.9,"transitionEasing":[0.3,0.4,0.5,0.6],
                "channels":{
                    (FOV):[{"time":0,"value":140,"easing":[0.25,0.1,0.75,0.9]},{"time":1,"value":280}],
                    (CORRECTION):[{"time":0,"value":0.2},{"time":1,"value":0.8}],
                    "panorama.tilt":[{"time":0,"value":-10},{"time":1,"value":8}]
                },
                "extension":"keep"
            }]
        });
        let mut migrated = original.clone();
        assert!(migrate_element(&mut migrated, 1.0).unwrap());
        let prev = &original["movements"][0];
        let next = &migrated["movements"][0];
        for field in [
            "curveStart",
            "curveEnd",
            "duration",
            "startTime",
            "transitionEasing",
            "extension",
        ] {
            assert_eq!(prev[field], next[field]);
        }
        for path in [FOV, "panorama.tilt"] {
            assert_eq!(prev["channels"][path], next["channels"][path]);
        }
        assert!(next["channels"].get(CORRECTION).is_none());
        let old = decode_raw_float_movement(prev).unwrap();
        let new = decode_raw_float_movement(next).unwrap();
        for u in [0.0, 0.2, 0.37, 0.81, 0.9, 1.0] {
            let fov = time::interpolate_channel(&old.channels[FOV], u).unwrap();
            let correction = time::interpolate_channel(&old.channels[CORRECTION], u).unwrap();
            let distortion = time::interpolate_channel(&new.channels[DISTORTION], u).unwrap();
            assert!((distortion - convert(fov, correction, 1.0).unwrap()).abs() <= 0.003);
        }
    }

    #[test]
    fn legacy_panorama_modes_and_sparse_current_keys_are_classified() {
        let mut avm =
            json!({"params":{(MODE):"avm",(FOV):170,(CORRECTION):0.5,"panorama.avmDistance":4.5}});
        assert!(migrate_element(&mut avm, 1.0).unwrap());
        assert_eq!(
            avm,
            json!({"params":{(MODE):"avm",(FOV):170,"panorama.avmDistance":4.5}})
        );
        let mut erp = json!({"params":{(MODE):"erp",(FOV):360,(CORRECTION):1}});
        assert!(migrate_element(&mut erp, 1.0).unwrap());
        assert_eq!(erp, json!({"params":{(MODE):"erp",(FOV):360}}));
        let mut sparse =
            json!({"params":{(FOV):140},"animations":{(DISTORTION):scalar(&[(0,0.8,"linear")])}});
        let keys = sparse["animations"].clone();
        assert!(migrate_element(&mut sparse, 1.0).unwrap());
        assert_eq!(sparse["params"][DISTORTION], 0.6);
        assert_eq!(sparse["animations"], keys);

        let mut invalid = json!({"params":{(FOV):90,(CORRECTION):15}});
        assert!(migrate_element(&mut invalid, 1.0).is_err());
        let mut ambiguous = json!({"params":{(FOV):90,(CORRECTION):0.4,(DISTORTION):0.2}});
        assert!(migrate_element(&mut ambiguous, 1.0).is_err());
    }
}
