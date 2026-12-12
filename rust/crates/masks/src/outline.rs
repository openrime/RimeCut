/// Normalized boundary segments of an R8 matte at half coverage.
/// Collinear pixel edges are merged; holes and disconnected islands are retained.
pub fn alpha_outline_segments(
    data: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<f32>, &'static str> {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || w.checked_mul(h) != Some(data.len()) {
        return Err("Alpha outline requires nonzero dimensions matching the R8 data length");
    }
    let filled = |x: usize, y: usize| data[y * w + x] >= 128;
    let mut edges = Vec::new();
    for y in 0..=h {
        let mut start = None;
        for x in 0..=w {
            let boundary = x < w && ((y > 0 && filled(x, y - 1)) != (y < h && filled(x, y)));
            if boundary {
                start.get_or_insert(x);
            } else if let Some(left) = start.take() {
                edges.extend_from_slice(&[
                    left as f32 / width as f32,
                    y as f32 / height as f32,
                    x as f32 / width as f32,
                    y as f32 / height as f32,
                ]);
            }
        }
    }
    for x in 0..=w {
        let mut start = None;
        for y in 0..=h {
            let boundary = y < h && ((x > 0 && filled(x - 1, y)) != (x < w && filled(x, y)));
            if boundary {
                start.get_or_insert(y);
            } else if let Some(top) = start.take() {
                edges.extend_from_slice(&[
                    x as f32 / width as f32,
                    top as f32 / height as f32,
                    x as f32 / width as f32,
                    y as f32 / height as f32,
                ]);
            }
        }
    }
    Ok(edges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opaque_matte_has_only_outer_edges() {
        let edges = alpha_outline_segments(&[255; 6], 3, 2).unwrap();
        assert_eq!(
            edges,
            vec![
                0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 1.0,
            ]
        );
    }

    #[test]
    fn holes_and_disconnected_regions_keep_their_edges() {
        let edges = alpha_outline_segments(
            &[
                255, 255, 255, 0, 255, 255, 0, 255, 0, 0, 255, 255, 255, 0, 0,
            ],
            5,
            3,
        )
        .unwrap();
        let horizontal_length: f32 = edges
            .chunks_exact(4)
            .filter(|s| s[1] == s[3])
            .map(|s| (s[2] - s[0]) * 5.0)
            .sum();
        let vertical_length: f32 = edges
            .chunks_exact(4)
            .filter(|s| s[0] == s[2])
            .map(|s| (s[3] - s[1]) * 3.0)
            .sum();
        assert!((horizontal_length - 10.0).abs() < 0.0001);
        assert!((vertical_length - 10.0).abs() < 0.0001);
    }

    #[test]
    fn transparent_pixels_and_soft_alpha_use_half_coverage_boundary() {
        assert!(alpha_outline_segments(&[0, 127], 2, 1).unwrap().is_empty());
        assert_eq!(alpha_outline_segments(&[128], 1, 1).unwrap().len(), 16);
    }

    #[test]
    fn malformed_dimensions_are_rejected() {
        assert!(alpha_outline_segments(&[], 0, 1).is_err());
        assert!(alpha_outline_segments(&[255], 2, 1).is_err());
        assert!(alpha_outline_segments(&[], u32::MAX, u32::MAX).is_err());
    }
}
