//! Canonical, lossless freeform path edits. Transforms are already resolved by
//! the caller; preserving them changes only `path`, never an animated baseline.

use serde_json::{Map, Number, Value};

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy)]
struct Bounds {
    cx: f64,
    cy: f64,
    width: f64,
    height: f64,
}

#[derive(Clone)]
struct MaskPoint {
    raw: Map<String, Value>,
    id: String,
    x: f64,
    y: f64,
    in_x: f64,
    in_y: f64,
    out_x: f64,
    out_y: f64,
}

fn finite(value: &Value) -> Option<f64> {
    let number = value.as_f64()?;
    number.is_finite().then_some(number)
}

fn object_number(object: &Map<String, Value>, key: &str) -> Result<f64, &'static str> {
    object
        .get(key)
        .and_then(finite)
        .ok_or("freeform mask parameter must be a finite number")
}

fn number(value: f64) -> Result<Value, &'static str> {
    Number::from_f64(value)
        .map(Value::Number)
        .ok_or("freeform mask geometry is not finite")
}

fn read_bounds(value: &Value) -> Result<Bounds, &'static str> {
    let object = value
        .as_object()
        .ok_or("element bounds must be an object")?;
    let get = |key: &str| {
        object
            .get(key)
            .and_then(finite)
            .ok_or("element bounds must contain finite geometry")
    };
    Ok(Bounds {
        cx: get("cx")?,
        cy: get("cy")?,
        width: get("width")?,
        height: get("height")?,
    })
}

fn read_params(
    value: &Value,
) -> Result<(Map<String, Value>, f64, f64, f64, f64, bool, Vec<MaskPoint>), &'static str> {
    let object = value
        .as_object()
        .ok_or("freeform mask parameters must be an object")?;
    let center_x = object_number(object, "centerX")?;
    let center_y = object_number(object, "centerY")?;
    let rotation = object_number(object, "rotation")?;
    let scale = object_number(object, "scale")?;
    if scale == 0.0 {
        return Err("freeform mask scale must be nonzero");
    }
    let closed = object
        .get("closed")
        .and_then(Value::as_bool)
        .ok_or("freeform mask closed must be a boolean")?;
    let mut output = object.clone();
    let parsed = match output.remove("path") {
        Some(Value::Array(points)) => points,
        _ => return Err("freeform mask path must be an array"),
    };
    let mut points = Vec::with_capacity(parsed.len());
    for value in parsed {
        let Value::Object(point) = value else {
            return Err("freeform mask path point must be an object");
        };
        let id = point
            .get("id")
            .and_then(Value::as_str)
            .ok_or("freeform mask path point must have a string id")?
            .to_owned();
        let parsed = MaskPoint {
            id,
            x: object_number(&point, "x")?,
            y: object_number(&point, "y")?,
            in_x: object_number(&point, "inX")?,
            in_y: object_number(&point, "inY")?,
            out_x: object_number(&point, "outX")?,
            out_y: object_number(&point, "outY")?,
            raw: point,
        };
        points.push(parsed);
    }
    Ok((output, center_x, center_y, rotation, scale, closed, points))
}

fn rotate(point: Point, degrees: f64) -> Point {
    let radians = degrees * std::f64::consts::PI / 180.0;
    let (sin, cos) = radians.sin_cos();
    Point {
        x: point.x * cos - point.y * sin,
        y: point.x * sin + point.y * cos,
    }
}

fn local_to_canvas(
    point: Point,
    center_x: f64,
    center_y: f64,
    rotation: f64,
    scale: f64,
    bounds: Bounds,
) -> Point {
    let transformed = rotate(
        Point {
            x: point.x * bounds.width * scale,
            y: point.y * bounds.height * scale,
        },
        rotation,
    );
    Point {
        x: bounds.cx + center_x * bounds.width + transformed.x,
        y: bounds.cy + center_y * bounds.height + transformed.y,
    }
}

fn canvas_to_local(
    point: Point,
    center_x: f64,
    center_y: f64,
    rotation: f64,
    scale: f64,
    bounds: Bounds,
) -> Point {
    let center = Point {
        x: bounds.cx + center_x * bounds.width,
        y: bounds.cy + center_y * bounds.height,
    };
    let local = rotate(
        Point {
            x: point.x - center.x,
            y: point.y - center.y,
        },
        -rotation,
    );
    Point {
        x: if bounds.width == 0.0 {
            0.0
        } else {
            local.x / (bounds.width * scale)
        },
        y: if bounds.height == 0.0 {
            0.0
        } else {
            local.y / (bounds.height * scale)
        },
    }
}

fn cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: f64) -> Point {
    let u = 1.0 - t;
    Point {
        x: u.powi(3) * p0.x
            + 3.0 * u.powi(2) * t * p1.x
            + 3.0 * u * t.powi(2) * p2.x
            + t.powi(3) * p3.x,
        y: u.powi(3) * p0.y
            + 3.0 * u.powi(2) * t * p1.y
            + 3.0 * u * t.powi(2) * p2.y
            + t.powi(3) * p3.y,
    }
}
fn lerp(a: Point, b: Point, t: f64) -> Point {
    Point {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
    }
}
fn squared_distance(a: Point, b: Point) -> Result<f64, &'static str> {
    let distance = (a.x - b.x).powi(2) + (a.y - b.y).powi(2);
    if distance.is_finite() {
        Ok(distance)
    } else {
        Err("freeform mask distance is not finite")
    }
}
fn checked_point(point: Point) -> Result<Point, &'static str> {
    if point.x.is_finite() && point.y.is_finite() {
        Ok(point)
    } else {
        Err("freeform mask geometry is not finite")
    }
}

fn validate_geometry(
    points: &[MaskPoint],
    center_x: f64,
    center_y: f64,
    rotation: f64,
    scale: f64,
    bounds: Bounds,
) -> Result<(), &'static str> {
    checked_point(local_to_canvas(
        Point { x: 0.0, y: 0.0 },
        center_x,
        center_y,
        rotation,
        scale,
        bounds,
    ))?;
    for point in points {
        let (anchor, input, output) = point_geometry(point);
        for local in [anchor, input, output] {
            checked_point(local)?;
            checked_point(local_to_canvas(
                local, center_x, center_y, rotation, scale, bounds,
            ))?;
        }
    }
    Ok(())
}
fn point_geometry(p: &MaskPoint) -> (Point, Point, Point) {
    (
        Point { x: p.x, y: p.y },
        Point {
            x: p.x + p.in_x,
            y: p.y + p.in_y,
        },
        Point {
            x: p.x + p.out_x,
            y: p.y + p.out_y,
        },
    )
}

fn write_point(point: &mut MaskPoint) -> Result<(), &'static str> {
    for (key, value) in [
        ("x", point.x),
        ("y", point.y),
        ("inX", point.in_x),
        ("inY", point.in_y),
        ("outX", point.out_x),
        ("outY", point.out_y),
    ] {
        point.raw.insert(key.into(), number(value)?);
    }
    Ok(())
}

fn recenter(
    points: &mut [MaskPoint],
    center_x: &mut f64,
    center_y: &mut f64,
    rotation: f64,
    scale: f64,
    bounds: Bounds,
) -> Result<(), &'static str> {
    if points.is_empty() {
        return Ok(());
    }
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut canvas = Vec::with_capacity(points.len());
    for point in points.iter() {
        let (anchor, input, output) = point_geometry(point);
        let values = [
            local_to_canvas(anchor, *center_x, *center_y, rotation, scale, bounds),
            local_to_canvas(input, *center_x, *center_y, rotation, scale, bounds),
            local_to_canvas(output, *center_x, *center_y, rotation, scale, bounds),
        ];
        for p in values {
            checked_point(p)?;
            min_x = min_x.min(p.x);
            max_x = max_x.max(p.x);
            min_y = min_y.min(p.y);
            max_y = max_y.max(p.y);
        }
        canvas.push(values);
    }
    let next_center_canvas = Point {
        x: (min_x + max_x) / 2.0,
        y: (min_y + max_y) / 2.0,
    };
    let next_x = if bounds.width == 0.0 {
        0.0
    } else {
        (next_center_canvas.x - bounds.cx) / bounds.width
    };
    let next_y = if bounds.height == 0.0 {
        0.0
    } else {
        (next_center_canvas.y - bounds.cy) / bounds.height
    };
    for (point, values) in points.iter_mut().zip(canvas) {
        let anchor = canvas_to_local(values[0], next_x, next_y, rotation, scale, bounds);
        let input = canvas_to_local(values[1], next_x, next_y, rotation, scale, bounds);
        let output = canvas_to_local(values[2], next_x, next_y, rotation, scale, bounds);
        point.x = anchor.x;
        point.y = anchor.y;
        point.in_x = input.x - anchor.x;
        point.in_y = input.y - anchor.y;
        point.out_x = output.x - anchor.x;
        point.out_y = output.y - anchor.y;
        write_point(point)?;
    }
    *center_x = next_x;
    *center_y = next_y;
    Ok(())
}

fn into_path(points: Vec<MaskPoint>) -> Value {
    Value::Array(
        points
            .into_iter()
            .map(|point| Value::Object(point.raw))
            .collect(),
    )
}
fn finish(
    mut params: Map<String, Value>,
    mut points: Vec<MaskPoint>,
    center_x: f64,
    center_y: f64,
    recenter_path: bool,
    rotation: f64,
    scale: f64,
    bounds: Bounds,
) -> Result<Value, &'static str> {
    let (mut next_x, mut next_y) = (center_x, center_y);
    if recenter_path {
        recenter(
            &mut points,
            &mut next_x,
            &mut next_y,
            rotation,
            scale,
            bounds,
        )?;
    }
    validate_geometry(&points, next_x, next_y, rotation, scale, bounds)?;
    params.insert("path".into(), into_path(points));
    if recenter_path {
        params.insert("centerX".into(), number(next_x)?);
        params.insert("centerY".into(), number(next_y)?);
    }
    Ok(Value::Object(params))
}

pub(crate) fn append_point(
    params: &Value,
    point_id: &str,
    canvas_point: &Value,
    bounds: &Value,
    preserve_transform: bool,
) -> Result<Value, &'static str> {
    let (object, center_x, center_y, rotation, scale, _closed, mut points) = read_params(params)?;
    let bounds = read_bounds(bounds)?;
    let canvas = read_canvas_point(canvas_point)?;
    validate_geometry(&points, center_x, center_y, rotation, scale, bounds)?;
    if points.iter().any(|point| point.id == point_id) {
        return Err("freeform mask point id already exists");
    }
    if points.is_empty() && !preserve_transform {
        let center_x = if bounds.width == 0.0 {
            0.0
        } else {
            (canvas.x - bounds.cx) / bounds.width
        };
        let center_y = if bounds.height == 0.0 {
            0.0
        } else {
            (canvas.y - bounds.cy) / bounds.height
        };
        let mut point = new_point(point_id, Point { x: 0.0, y: 0.0 });
        write_point(&mut point)?;
        points.push(point);
        let mut result = object;
        result.insert("path".into(), into_path(points));
        result.insert("centerX".into(), number(center_x)?);
        result.insert("centerY".into(), number(center_y)?);
        result.insert("rotation".into(), number(0.0)?);
        result.insert("scale".into(), number(1.0)?);
        return Ok(Value::Object(result));
    }
    let local = canvas_to_local(canvas, center_x, center_y, rotation, scale, bounds);
    let mut point = new_point(point_id, local);
    write_point(&mut point)?;
    points.push(point);
    finish(
        object,
        points,
        center_x,
        center_y,
        !preserve_transform,
        rotation,
        scale,
        bounds,
    )
}

pub(crate) fn insert_point(
    params: &Value,
    point_id: &str,
    segment_index: usize,
    canvas_point: &Value,
    bounds: &Value,
    preserve_transform: bool,
) -> Result<Value, &'static str> {
    let (object, center_x, center_y, rotation, scale, closed, mut points) = read_params(params)?;
    let bounds = read_bounds(bounds)?;
    let target = read_canvas_point(canvas_point)?;
    validate_geometry(&points, center_x, center_y, rotation, scale, bounds)?;
    if points.iter().any(|point| point.id == point_id) {
        return Err("freeform mask point id already exists");
    }
    let count = if points.len() < 2 {
        0
    } else if closed {
        points.len()
    } else {
        points.len() - 1
    };
    if segment_index >= count {
        return Err("freeform mask segment index is out of range");
    }
    let end = (segment_index + 1) % points.len();
    let (start_anchor, _, start_out) = point_geometry(&points[segment_index]);
    let (end_anchor, end_in, _) = point_geometry(&points[end]);
    let p0 = local_to_canvas(start_anchor, center_x, center_y, rotation, scale, bounds);
    let p1 = local_to_canvas(start_out, center_x, center_y, rotation, scale, bounds);
    let p2 = local_to_canvas(end_in, center_x, center_y, rotation, scale, bounds);
    let p3 = local_to_canvas(end_anchor, center_x, center_y, rotation, scale, bounds);
    let mut best_t = 0.0;
    let mut best_distance = squared_distance(target, p0)?;
    for step in 0..=24 {
        let t = step as f64 / 24.0;
        let distance = squared_distance(target, checked_point(cubic(p0, p1, p2, p3, t))?)?;
        if distance < best_distance {
            best_distance = distance;
            best_t = t;
        }
    }
    let mut search_step = 1.0 / 24.0;
    for _ in 0..8 {
        // Snapshot all candidates before updating best_t, matching the UI.
        let candidates = [
            (best_t - search_step).clamp(0.0, 1.0),
            best_t,
            (best_t + search_step).clamp(0.0, 1.0),
        ];
        for t in candidates {
            let distance = squared_distance(target, checked_point(cubic(p0, p1, p2, p3, t))?)?;
            if distance < best_distance {
                best_distance = distance;
                best_t = t;
            }
        }
        search_step /= 2.0;
    }
    let t = best_t.clamp(0.001, 0.999);
    // Split in the original local coordinate system, exactly as the UI does.
    // Inverting a canvas split would lose geometry when an extent is zero.
    let a = lerp(start_anchor, start_out, t);
    let b = lerp(start_out, end_in, t);
    let c = lerp(end_in, end_anchor, t);
    let d = lerp(a, b, t);
    let e = lerp(b, c, t);
    let split = lerp(d, e, t);
    points[segment_index].out_x = a.x - start_anchor.x;
    points[segment_index].out_y = a.y - start_anchor.y;
    points[end].in_x = c.x - end_anchor.x;
    points[end].in_y = c.y - end_anchor.y;
    write_point(&mut points[segment_index])?;
    write_point(&mut points[end])?;
    let mut inserted = new_point(point_id, split);
    inserted.in_x = d.x - split.x;
    inserted.in_y = d.y - split.y;
    inserted.out_x = e.x - split.x;
    inserted.out_y = e.y - split.y;
    write_point(&mut inserted)?;
    points.insert(end, inserted);
    finish(
        object,
        points,
        center_x,
        center_y,
        !preserve_transform,
        rotation,
        scale,
        bounds,
    )
}

fn new_point(id: &str, point: Point) -> MaskPoint {
    let mut raw = Map::new();
    raw.insert("id".into(), Value::String(id.into()));
    MaskPoint {
        raw,
        id: id.into(),
        x: point.x,
        y: point.y,
        in_x: 0.0,
        in_y: 0.0,
        out_x: 0.0,
        out_y: 0.0,
    }
}
fn read_canvas_point(value: &Value) -> Result<Point, &'static str> {
    let object = value.as_object().ok_or("canvas point must be an object")?;
    Ok(Point {
        x: object_number(object, "x")?,
        y: object_number(object, "y")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn params(path: Value, closed: bool) -> Value {
        serde_json::json!({"centerX":0.0,"centerY":0.0,"rotation":0.0,"scale":1.0,"closed":closed,"path":path,"extra":"keep"})
    }
    fn bounds() -> Value {
        serde_json::json!({"cx":0.0,"cy":0.0,"width":100.0,"height":100.0,"rotation":31.0})
    }
    fn p(id: &str, x: f64, y: f64, ix: f64, iy: f64, ox: f64, oy: f64) -> Value {
        serde_json::json!({"id":id,"x":x,"y":y,"inX":ix,"inY":iy,"outX":ox,"outY":oy,"extension":{"keep":true}})
    }
    fn path(value: &Value) -> Vec<Value> {
        value["path"].as_array().unwrap().clone()
    }
    #[test]
    fn splits_straight_segment_and_preserves_extensions() {
        let input = params(
            serde_json::json!([
                p("a", -0.5, 0.0, 0.0, 0.0, 0.0, 0.0),
                p("b", 0.5, 0.0, 0.0, 0.0, 0.0, 0.0)
            ]),
            false,
        );
        let out = insert_point(
            &input,
            "new",
            0,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true,
        )
        .unwrap();
        let pts = path(&out);
        assert_eq!(pts.len(), 3);
        assert_eq!(pts[1]["id"], "new");
        assert_eq!(pts[1]["x"], 0.0);
        assert_eq!(pts[0]["extension"]["keep"], true);
        assert_eq!(pts[2]["extension"]["keep"], true);
        assert_eq!(pts[1]["inX"], -0.25);
        assert_eq!(pts[1]["outX"], 0.25);
        for step in 0..=10 {
            let u = step as f64 / 10.0;
            let left = cubic(
                Point { x: -0.5, y: 0.0 },
                Point { x: -0.5, y: 0.0 },
                Point { x: -0.25, y: 0.0 },
                Point { x: 0.0, y: 0.0 },
                u,
            );
            let original = cubic(
                Point { x: -0.5, y: 0.0 },
                Point { x: -0.5, y: 0.0 },
                Point { x: 0.5, y: 0.0 },
                Point { x: 0.5, y: 0.0 },
                u * 0.5,
            );
            assert!((left.x - original.x).abs() < 1e-12);
        }
    }
    #[test]
    fn splits_curved_segment_with_de_casteljau_handles() {
        let input = params(
            serde_json::json!([
                p("a", 0.0, 0.0, 0.0, 0.0, 0.3, 0.5),
                p("b", 1.0, 0.0, -0.3, 0.5, 0.0, 0.0)
            ]),
            false,
        );
        let out = insert_point(
            &input,
            "new",
            0,
            &serde_json::json!({"x":50.0,"y":37.5}),
            &bounds(),
            true,
        )
        .unwrap();
        let pts = path(&out);
        assert_eq!(pts.len(), 3);
        assert!((pts[0]["outX"].as_f64().unwrap() - 0.15).abs() < 1e-12);
        assert!((pts[0]["outY"].as_f64().unwrap() - 0.25).abs() < 1e-12);
        assert!((pts[1]["inX"].as_f64().unwrap() + 0.175).abs() < 1e-12);
        assert_eq!(pts[1]["inY"], 0.0);
        assert_eq!(pts[1]["outY"], 0.0);
        assert!((pts[2]["inY"].as_f64().unwrap() - 0.25).abs() < 1e-12);
        for step in 0..=10 {
            let u = step as f64 / 10.0;
            let left = cubic(
                Point { x: 0.0, y: 0.0 },
                Point { x: 0.15, y: 0.25 },
                Point { x: 0.325, y: 0.375 },
                Point { x: 0.5, y: 0.375 },
                u,
            );
            let original = cubic(
                Point { x: 0.0, y: 0.0 },
                Point { x: 0.3, y: 0.5 },
                Point { x: 0.7, y: 0.5 },
                Point { x: 1.0, y: 0.0 },
                u * 0.5,
            );
            assert!((left.x - original.x).abs() < 1e-12);
            assert!((left.y - original.y).abs() < 1e-12);
        }
    }
    #[test]
    fn inserts_closed_last_segment_between_last_and_first() {
        let input = params(
            serde_json::json!([
                p("a", 0.0, 0.0, 0.0, 0.0, 0.0, 0.0),
                p("b", 0.5, 0.0, 0.0, 0.0, 0.0, 0.0),
                p("c", 0.5, 0.5, 0.0, 0.0, 0.0, 0.0)
            ]),
            true,
        );
        let out = insert_point(
            &input,
            "new",
            2,
            &serde_json::json!({"x":25.0,"y":25.0}),
            &bounds(),
            true,
        )
        .unwrap();
        let pts = path(&out);
        assert_eq!(pts.len(), 4);
        assert_eq!(pts[0]["id"], "new");
    }
    #[test]
    fn append_recenter_preserves_canvas_geometry_under_transform() {
        let mut input = params(
            serde_json::json!([p("a", -0.5, 0.0, 0.0, 0.0, 0.1, 0.0)]),
            false,
        );
        input["rotation"] = serde_json::json!(37.0);
        input["scale"] = serde_json::json!(1.7);
        let before = local_to_canvas(
            Point { x: -0.5, y: 0.0 },
            0.0,
            0.0,
            37.0,
            1.7,
            Bounds {
                cx: 0.0,
                cy: 0.0,
                width: 100.0,
                height: 100.0,
            },
        );
        let out = append_point(
            &input,
            "b",
            &serde_json::json!({"x":100.0,"y":60.0}),
            &bounds(),
            false,
        )
        .unwrap();
        let pts = path(&out);
        let after = local_to_canvas(
            Point {
                x: pts[0]["x"].as_f64().unwrap(),
                y: pts[0]["y"].as_f64().unwrap(),
            },
            out["centerX"].as_f64().unwrap(),
            out["centerY"].as_f64().unwrap(),
            37.0,
            1.7,
            Bounds {
                cx: 0.0,
                cy: 0.0,
                width: 100.0,
                height: 100.0,
            },
        );
        assert!((before.x - after.x).abs() < 1e-9);
        assert!((before.y - after.y).abs() < 1e-9);
        assert_eq!(out["rotation"], 37.0);
        assert_eq!(out["scale"], 1.7);
        assert_eq!(out["extra"], "keep");
        assert_eq!(pts[0]["extension"]["keep"], true);
    }
    #[test]
    fn first_append_resets_transform_and_writes_full_array_fixture() {
        let input = serde_json::json!({
            "centerX":-0.4,"centerY":0.6,"rotation":90.0,"scale":2.0,
            "closed":true,"path":[],"extra":{"untouched":[1,"x",true]}
        });
        let out = append_point(
            &input,
            "assigned",
            &serde_json::json!({"x":12.0,"y":20.0}),
            &bounds(),
            false,
        )
        .unwrap();
        let expected = serde_json::json!({
            "centerX":0.12,"centerY":0.2,"rotation":0.0,"scale":1.0,
            "closed":true,"extra":{"untouched":[1,"x",true]},
            "path":[{"id":"assigned","x":0.0,"y":0.0,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0}]
        });
        assert_eq!(out, expected);
        let retained = append_point(
            &input,
            "kept",
            &serde_json::json!({"x":12.0,"y":20.0}),
            &bounds(),
            true,
        )
        .unwrap();
        assert_eq!(retained["centerX"], input["centerX"]);
        assert_eq!(retained["centerY"], input["centerY"]);
        assert_eq!(retained["rotation"], input["rotation"]);
        assert_eq!(retained["scale"], input["scale"]);
        assert_eq!(retained["extra"], input["extra"]);
        assert_eq!(path(&retained)[0]["id"], "kept");
    }
    #[test]
    fn invalid_input_segment_and_duplicate_ids_are_rejected() {
        let input = params(
            serde_json::json!([
                p("a", 0.0, 0.0, 0.0, 0.0, 0.0, 0.0),
                p("b", 1.0, 0.0, 0.0, 0.0, 0.0, 0.0)
            ]),
            false,
        );
        assert!(insert_point(
            &input,
            "c",
            1,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        assert!(insert_point(
            &input,
            "a",
            0,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        assert!(append_point(
            &input,
            "c",
            &serde_json::json!({"x":f64::NAN,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        let invalid = params(serde_json::json!([{"id":"bad","x":0.0}]), false);
        assert!(insert_point(
            &invalid,
            "new",
            0,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        assert!(append_point(
            &input,
            "a",
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        let mut zero_scale = input.clone();
        zero_scale["scale"] = serde_json::json!(0.0);
        assert!(append_point(
            &zero_scale,
            "c",
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        let huge = params(
            serde_json::json!([p("a", 1e308, 0.0, 0.0, 0.0, 0.0, 0.0)]),
            false,
        );
        assert!(append_point(
            &huge,
            "c",
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        let mut non_array = input.clone();
        non_array["path"] = serde_json::json!({"not":"an array"});
        assert!(append_point(
            &non_array,
            "c",
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
        let mut obsolete = input.clone();
        obsolete["path"] = Value::String("[]".into());
        assert!(append_point(
            &obsolete,
            "c",
            &serde_json::json!({"x":0.0,"y":0.0}),
            &bounds(),
            true
        )
        .is_err());
    }
    #[test]
    fn preserves_resolved_animation_transform_for_path_only_edits() {
        let mut input = params(
            serde_json::json!([
                p("a", 0.0, 0.0, 0.0, 0.0, 0.0, 0.0),
                p("b", 0.8, 0.2, 0.0, 0.0, 0.0, 0.0)
            ]),
            false,
        );
        input["centerX"] = serde_json::json!(0.23);
        input["centerY"] = serde_json::json!(-0.17);
        input["rotation"] = serde_json::json!(62.0);
        input["scale"] = serde_json::json!(1.4);
        let original = (
            input["centerX"].clone(),
            input["centerY"].clone(),
            input["rotation"].clone(),
            input["scale"].clone(),
        );
        let out = insert_point(
            &input,
            "new",
            0,
            &serde_json::json!({"x":35.0,"y":22.0}),
            &bounds(),
            true,
        )
        .unwrap();
        assert_eq!(
            (
                out["centerX"].clone(),
                out["centerY"].clone(),
                out["rotation"].clone(),
                out["scale"].clone()
            ),
            original
        );
        let appended = append_point(
            &input,
            "end",
            &serde_json::json!({"x":18.0,"y":44.0}),
            &bounds(),
            true,
        )
        .unwrap();
        assert_eq!(
            (
                appended["centerX"].clone(),
                appended["centerY"].clone(),
                appended["rotation"].clone(),
                appended["scale"].clone()
            ),
            original
        );
        let points = path(&appended);
        assert_eq!(points[2]["id"], "end");
        let expected = canvas_to_local(
            Point { x: 18.0, y: 44.0 },
            0.23,
            -0.17,
            62.0,
            1.4,
            Bounds {
                cx: 0.0,
                cy: 0.0,
                width: 100.0,
                height: 100.0,
            },
        );
        assert!((points[2]["x"].as_f64().unwrap() - expected.x).abs() < 1e-12);
        assert!((points[2]["y"].as_f64().unwrap() - expected.y).abs() < 1e-12);
    }
    #[test]
    fn degenerate_bounds_support_actual_array_path_contract() {
        let zero = serde_json::json!({"cx":7.0,"cy":8.0,"width":0.0,"height":0.0,"rotation":0.0});
        let input = params(serde_json::json!([]), false);
        let out = append_point(
            &input,
            "a",
            &serde_json::json!({"x":40.0,"y":30.0}),
            &zero,
            false,
        )
        .unwrap();
        assert_eq!(out["centerX"], 0.0);
        assert_eq!(out["centerY"], 0.0);
        assert_eq!(path(&out)[0]["x"], 0.0);
        assert!(insert_point(
            &input,
            "b",
            0,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &zero,
            true
        )
        .is_err());
    }
    #[test]
    fn rotated_scaled_canvas_conversion_has_independent_expected_coordinates() {
        let mut input = params(serde_json::json!([]), false);
        input["centerX"] = serde_json::json!(0.1);
        input["centerY"] = serde_json::json!(-0.2);
        input["rotation"] = serde_json::json!(90.0);
        input["scale"] = serde_json::json!(2.0);
        let bounds =
            serde_json::json!({"cx":10.0,"cy":20.0,"width":200.0,"height":100.0,"rotation":-75.0});
        let out = append_point(
            &input,
            "a",
            &serde_json::json!({"x":-20.0,"y":200.0}),
            &bounds,
            true,
        )
        .unwrap();
        let pts = path(&out);
        assert!((pts[0]["x"].as_f64().unwrap() - 0.5).abs() < 1e-12);
        assert!((pts[0]["y"].as_f64().unwrap() - 0.25).abs() < 1e-12);
    }
    #[test]
    fn recenter_uses_handles_not_only_anchor_extents() {
        let input = params(
            serde_json::json!([p("a", 0.0, 0.0, 0.0, 0.0, 2.0, 0.0)]),
            false,
        );
        let out = append_point(
            &input,
            "b",
            &serde_json::json!({"x":100.0,"y":0.0}),
            &bounds(),
            false,
        )
        .unwrap();
        assert_eq!(out["centerX"], 1.0);
        assert_eq!(path(&out)[0]["x"], -1.0);
        assert_eq!(path(&out)[0]["outX"], 2.0);
    }
    #[test]
    fn endpoint_search_clamps_and_degenerate_insert_retains_local_geometry() {
        let input = params(
            serde_json::json!([
                p("a", 0.0, 0.0, 0.0, 0.0, 0.3, 0.0),
                p("b", 1.0, 0.0, -0.3, 0.0, 0.0, 0.0)
            ]),
            false,
        );
        let zero = serde_json::json!({"cx":0.0,"cy":0.0,"width":0.0,"height":0.0,"rotation":0.0});
        let out = insert_point(
            &input,
            "new",
            0,
            &serde_json::json!({"x":0.0,"y":0.0}),
            &zero,
            true,
        )
        .unwrap();
        let pts = path(&out);
        assert!((pts[0]["outX"].as_f64().unwrap() - 0.0003).abs() < 1e-12);
        assert!(pts[1]["x"].as_f64().unwrap() > 0.0);
        assert_eq!(pts[2]["x"], 1.0);
    }
}
