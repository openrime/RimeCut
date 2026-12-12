use crate::types::{Quat64, TimeQuat};

pub fn unpack(data: &[f64]) -> Result<TimeQuat, String> {
    if !data.len().is_multiple_of(5) {
        return Err("Incomplete pose record".into());
    }
    let mut track = TimeQuat::new();
    let mut previous = None;
    for row in data.chunks_exact(5) {
        let timestamp = row[0];
        let ts = timestamp as i64;
        if timestamp.abs() > 9_007_199_254_740_991.0
            || timestamp != ts as f64
            || previous.is_some_and(|previous| ts <= previous)
        {
            return Err(
                "Fused orientation timestamps must be increasing integer microseconds".into(),
            );
        }
        let q = nalgebra::Quaternion::new(row[1], row[2], row[3], row[4]);
        let norm_squared = q.norm_squared();
        if !norm_squared.is_finite() || norm_squared <= f64::EPSILON {
            return Err("Invalid fused orientation quaternion".into());
        }
        track.insert(ts, Quat64::new_normalize(q));
        previous = Some(ts);
    }
    Ok(track)
}

pub fn pack(track: &TimeQuat) -> Vec<f64> {
    track
        .iter()
        .flat_map(|(&ts, q)| [ts as f64, q.w, q.i, q.j, q.k])
        .collect()
}
