// SPDX-License-Identifier: MIT OR Apache-2.0
// Adapted from caozisheng/telemetry-parser a44ef1b; see ../UPSTREAM.md.

use media_telemetry_types::GpsPoint;
use telemetry_parser::tags_impl::*;

fn scalar(v: &Scalar) -> f64 {
    match v {
        Scalar::i8(v) => *v as f64,
        Scalar::u8(v) => *v as f64,
        Scalar::i16(v) => *v as f64,
        Scalar::u16(v) => *v as f64,
        Scalar::i32(v) => *v as f64,
        Scalar::u32(v) => *v as f64,
        Scalar::i64(v) => *v as f64,
        Scalar::u64(v) => *v as f64,
        Scalar::f32(v) => *v as f64,
        Scalar::f64(v) => *v,
        _ => f64::NAN,
    }
}

fn scales(value: &TagValue) -> Vec<f64> {
    macro_rules! numeric {
        ($($single:ident, $list:ident),*) => {
            match value {
                $(TagValue::$single(v) => vec![*v.get() as f64],
                  TagValue::$list(v) => v.get().iter().map(|v| *v as f64).collect(),)*
                TagValue::Vec_Scalar(v) => v.get().iter().map(scalar).collect(),
                _ => Vec::new(),
            }
        };
    }
    numeric!(
        i8, Vec_i8, u8, Vec_u8, i16, Vec_i16, u16, Vec_u16, i32, Vec_i32, u32, Vec_u32, f32,
        Vec_f32, f64, Vec_f64
    )
}

/// Convert upstream raw GPS tags directly to the public model. Returns whether
/// a supported raw stream was found. Upstream canonical GPS remains untouched.
pub(crate) fn extract(tags: &GroupedTagMap, out: &mut Vec<GpsPoint>) -> bool {
    let mut found = false;
    // Cameras can carry GPS5 and GPS9 in the same packet. The fork mapped
    // both to GPS/Data, retaining GPS9; keep that precedence without emitting
    // the same receiver's lower precision GPS5 rows a second time.
    let has_gps9 = [GroupId::GPS, GroupId::Custom("GPS9".into())]
        .iter()
        .filter_map(|id| tags.get(id))
        .flat_map(|group| group.values())
        .any(|tag| {
            tag.native_id == Some(u32::from_be_bytes(*b"GPS9")) || tag.description == "GPS9"
        });
    // Upstream recognizes GPS5, but leaves GPS9 in a custom group. Default
    // contains the detector's snapshot and must not duplicate the first packet.
    for id in [GroupId::GPS, GroupId::Custom("GPS9".into())] {
        let Some(gps) = tags.get(&id) else {
            continue;
        };
        for desc in gps.values() {
            let gps9 = match desc.native_id {
                Some(id) if id == u32::from_be_bytes(*b"GPS9") => true,
                Some(id) if id == u32::from_be_bytes(*b"GPS5") => false,
                _ if desc.description == "GPS9" => true,
                _ if desc.description == "GPS5" => false,
                _ => continue,
            };
            if has_gps9 && !gps9 {
                continue;
            }
            let rows: Vec<Vec<f64>> = match &desc.value {
                TagValue::Vec_Vec_i32(v) => v
                    .get()
                    .iter()
                    .map(|r| r.iter().map(|v| *v as f64).collect())
                    .collect(),
                TagValue::Vec_Vec_Scalar(v) if gps9 => v
                    .get()
                    .iter()
                    .map(|r| r.iter().map(scalar).collect())
                    .collect(),
                TagValue::Vec_Scalar(v) if gps9 => vec![v.get().iter().map(scalar).collect()],
                _ => continue,
            };
            found = true;
            // normalize_parsed_strm_map can expose the same tag as both Data
            // and Unknown(GPS9). Read the data entry once when both are present.
            if desc.id != TagId::Data
                && gps
                    .get(&TagId::Data)
                    .is_some_and(|data| data.native_id == desc.native_id)
            {
                continue;
            }
            let frame_fix: Option<&u32> = gps
                .get_t(TagId::Unknown(u32::from_be_bytes(*b"GPSF")))
                .or_else(|| {
                    tags.get(&GroupId::GPS)?
                        .get_t(TagId::Unknown(u32::from_be_bytes(*b"GPSF")))
                });
            extract_rows(gps, gps9, frame_fix.copied(), rows, out);
        }
    }
    found
}

fn extract_rows(
    gps: &TagMap,
    gps9: bool,
    frame_fix: Option<u32>,
    rows: Vec<Vec<f64>>,
    out: &mut Vec<GpsPoint>,
) {
    let divisors = gps
        .get(&TagId::Scale)
        .map(|d| scales(&d.value))
        .unwrap_or_default();
    let defaults = [1e7, 1e7, 1e3, 1e3, 1e3, 1.0, 1e3, 1e2, 1.0];
    let divisor = |col: usize| {
        if divisors.len() == 1 {
            divisors.first()
        } else {
            divisors.get(col)
        }
        .copied()
    };
    let scale = |col: usize| {
        divisor(col)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(defaults[col])
    };
    let utc: Option<&u64> = gps.get_t(TagId::Unknown(u32::from_be_bytes(*b"GPSU")));
    let locked = |fix: f64| fix == 2.0 || fix == 3.0;
    let frame_locked = frame_fix.is_some_and(|fix| locked(fix as f64));
    for row in rows {
        if row.len() < if gps9 { 9 } else { 5 }
            || row
                .iter()
                .enumerate()
                .any(|(col, v)| !(gps9 && col == 7) && !v.is_finite())
        {
            continue;
        }
        // An invalid optional DOP retains the point without inventing accuracy.
        let dop = if gps9 {
            divisor(7)
                .or_else(|| (!gps.contains_key(&TagId::Scale)).then_some(100.0))
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(|v| row[7] / v)
                .filter(|v| v.is_finite() && *v > 0.0)
        } else {
            None
        };
        let timestamp = if gps9 {
            946_684_800.0 + row[5] / scale(5) * 86_400.0 + row[6] / scale(6)
        } else {
            utc.map(|v| *v as f64 / 1000.0).unwrap_or(0.0)
        };
        let speed = row[3] / scale(3);
        out.push(GpsPoint {
            timestamp_us: (timestamp * 1_000_000.0) as i64,
            lat: row[0] / scale(0),
            lon: row[1] / scale(1),
            alt: row[2] / scale(2),
            speed: (speed.is_finite() && speed >= 0.0).then_some(speed),
            dop,
            // Preserve the fork's bounded row-fix OR frame-fix policy. This is
            // compatibility behavior, not a claim of receiver-level precedence.
            is_acquired: frame_locked || (gps9 && locked(row[8] / scale(8))),
        });
    }
}
