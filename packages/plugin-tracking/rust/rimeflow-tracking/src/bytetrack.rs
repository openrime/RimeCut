use rimeflow_yolov8n::postprocess::Detection;

#[derive(Debug, Clone)]
pub struct Track {
    pub track_id: u32,
    pub bbox: [f32; 4], // x1, y1, x2, y2 normalized 0..1
    pub score: f32,
    pub class_id: u32,
    kalman: KalmanBoxTracker,
    #[allow(dead_code)]
    age: u32,
    hits: u32,
    time_since_update: u32,
}

pub struct ByteTracker {
    tracks: Vec<Track>,
    next_id: u32,
    max_age: u32,
    min_hits: u32,
}

impl ByteTracker {
    pub fn new(max_age: u32, min_hits: u32) -> Self {
        Self {
            tracks: Vec::new(),
            next_id: 1,
            max_age,
            min_hits,
        }
    }

    pub fn update(&mut self, detections: &[Detection]) -> Vec<Track> {
        // Kalman predict all tracks
        for t in &mut self.tracks {
            t.kalman.predict();
        }

        // Split by confidence
        let high: Vec<_> = detections.iter().filter(|d| d.score >= 0.5).collect();
        let low: Vec<_> = detections
            .iter()
            .filter(|d| d.score >= 0.1 && d.score < 0.5)
            .collect();

        // Round 1: high-conf ↔ all tracks
        let (matched1, unmatched_tracks1, unmatched_dets1) =
            greedy_iou_match(&self.tracks, &high, 0.3);

        // Round 2: low-conf ↔ remaining tracks
        let remaining_tracks: Vec<_> = unmatched_tracks1
            .iter()
            .map(|&i| &self.tracks[i])
            .cloned()
            .collect();
        let (matched2, unmatched_tracks2_local, _) = greedy_iou_match(&remaining_tracks, &low, 0.5);

        // Update matched tracks (round 1)
        for (ti, di) in &matched1 {
            let t = &mut self.tracks[*ti];
            let d = high[*di];
            t.kalman.update(&d.bbox);
            t.bbox = d.bbox;
            t.score = d.score;
            t.class_id = d.class_id;
            t.hits += 1;
            t.time_since_update = 0;
        }

        // Update matched tracks (round 2)
        for (local_ti, di) in &matched2 {
            let global_ti = unmatched_tracks1[*local_ti];
            let t = &mut self.tracks[global_ti];
            let d = low[*di];
            t.kalman.update(&d.bbox);
            t.bbox = d.bbox;
            t.score = d.score;
            t.class_id = d.class_id;
            t.hits += 1;
            t.time_since_update = 0;
        }

        // New tracks from unmatched high-conf detections
        for &di in &unmatched_dets1 {
            let d = high[di];
            self.tracks.push(Track {
                track_id: self.next_id,
                bbox: d.bbox,
                score: d.score,
                class_id: d.class_id,
                kalman: KalmanBoxTracker::new(&d.bbox),
                age: 1,
                hits: 1,
                time_since_update: 0,
            });
            self.next_id += 1;
        }

        // Mark unmatched tracks as lost
        let global_unmatched: Vec<usize> = unmatched_tracks2_local
            .iter()
            .map(|&i| unmatched_tracks1[i])
            .collect();
        for &ti in &global_unmatched {
            self.tracks[ti].time_since_update += 1;
        }

        // Remove dead tracks
        self.tracks.retain(|t| t.time_since_update <= self.max_age);

        // Return confirmed tracks
        self.tracks
            .iter()
            .filter(|t| t.hits >= self.min_hits || t.time_since_update == 0)
            .cloned()
            .collect()
    }

    /// Advance all tracks' Kalman filters by one step WITHOUT matching new
    /// detections. Used when the frame source (e.g. WebGPU canvas) is
    /// temporarily unavailable so callers can maintain track continuity
    /// (predicted bboxes drift for one frame instead of the track dying).
    ///
    /// Bumps `time_since_update` on every track so aged-out tracks still
    /// get culled — the tracker doesn't leak.
    pub fn predict_only(&mut self) -> Vec<Track> {
        for t in &mut self.tracks {
            t.kalman.predict();
            t.time_since_update += 1;
        }
        self.tracks.retain(|t| t.time_since_update <= self.max_age);
        self.tracks
            .iter()
            .filter(|t| t.hits >= self.min_hits || t.time_since_update == 0)
            .cloned()
            .collect()
    }

    pub fn find_nearest_track(&self, x: f32, y: f32) -> Option<&Track> {
        self.tracks
            .iter()
            .filter(|t| x >= t.bbox[0] && x <= t.bbox[2] && y >= t.bbox[1] && y <= t.bbox[3])
            .min_by(|a, b| {
                let da = dist_to_center(x, y, &a.bbox);
                let db = dist_to_center(x, y, &b.bbox);
                da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
            })
    }

    /// Read-only lookup: the last-known Track for a given id (or None if
    /// dead / never existed). Used by callers who need class_label/score
    /// alongside the extrapolated bbox.
    pub fn track_by_id(&self, track_id: u32) -> Option<&Track> {
        self.tracks.iter().find(|t| t.track_id == track_id)
    }

    pub fn reset(&mut self) {
        self.tracks.clear();
        self.next_id = 1;
    }
}

fn dist_to_center(x: f32, y: f32, bbox: &[f32; 4]) -> f32 {
    let cx = (bbox[0] + bbox[2]) / 2.0;
    let cy = (bbox[1] + bbox[3]) / 2.0;
    ((x - cx).powi(2) + (y - cy).powi(2)).sqrt()
}

/// Greedy IoU matching: sort by IoU descending, assign greedily.
fn greedy_iou_match(
    tracks: &[Track],
    dets: &[&Detection],
    threshold: f32,
) -> (Vec<(usize, usize)>, Vec<usize>, Vec<usize>) {
    if tracks.is_empty() || dets.is_empty() {
        return (
            Vec::new(),
            (0..tracks.len()).collect(),
            (0..dets.len()).collect(),
        );
    }

    // Compute all IoU pairs
    let mut pairs: Vec<(f32, usize, usize)> = Vec::new();
    for (ti, t) in tracks.iter().enumerate() {
        let predicted = t.kalman.to_bbox();
        for (di, d) in dets.iter().enumerate() {
            let iou = rimeflow_yolov8n::postprocess::iou(&predicted, &d.bbox);
            if iou > threshold {
                pairs.push((iou, ti, di));
            }
        }
    }
    pairs.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    let mut matched = Vec::new();
    let mut used_tracks = vec![false; tracks.len()];
    let mut used_dets = vec![false; dets.len()];

    for (_, ti, di) in &pairs {
        if used_tracks[*ti] || used_dets[*di] {
            continue;
        }
        matched.push((*ti, *di));
        used_tracks[*ti] = true;
        used_dets[*di] = true;
    }

    let unmatched_tracks: Vec<usize> = (0..tracks.len()).filter(|i| !used_tracks[*i]).collect();
    let unmatched_dets: Vec<usize> = (0..dets.len()).filter(|i| !used_dets[*i]).collect();

    (matched, unmatched_tracks, unmatched_dets)
}

// Simplified Kalman filter for bbox tracking (constant velocity model)
#[derive(Debug, Clone)]
struct KalmanBoxTracker {
    // State: [cx, cy, area, aspect_ratio, dcx, dcy, darea]
    state: [f64; 7],
}

impl KalmanBoxTracker {
    fn new(bbox: &[f32; 4]) -> Self {
        let cx = (bbox[0] + bbox[2]) as f64 / 2.0;
        let cy = (bbox[1] + bbox[3]) as f64 / 2.0;
        let w = (bbox[2] - bbox[0]) as f64;
        let h = (bbox[3] - bbox[1]) as f64;
        let area = w * h;
        let ratio = if h > 0.0 { w / h } else { 1.0 };
        Self {
            state: [cx, cy, area, ratio, 0.0, 0.0, 0.0],
        }
    }

    fn predict(&mut self) {
        self.state[0] += self.state[4];
        self.state[1] += self.state[5];
        self.state[2] = (self.state[2] + self.state[6]).max(0.0);
    }

    fn update(&mut self, bbox: &[f32; 4]) {
        let cx = (bbox[0] + bbox[2]) as f64 / 2.0;
        let cy = (bbox[1] + bbox[3]) as f64 / 2.0;
        let w = (bbox[2] - bbox[0]) as f64;
        let h = (bbox[3] - bbox[1]) as f64;
        let area = w * h;
        let alpha = 0.6;
        self.state[4] = alpha * (cx - self.state[0]) + (1.0 - alpha) * self.state[4];
        self.state[5] = alpha * (cy - self.state[1]) + (1.0 - alpha) * self.state[5];
        self.state[6] = alpha * (area - self.state[2]) + (1.0 - alpha) * self.state[6];
        self.state[0] = cx;
        self.state[1] = cy;
        self.state[2] = area;
        self.state[3] = if h > 0.0 { w / h } else { self.state[3] };
    }

    fn to_bbox(&self) -> [f32; 4] {
        let [cx, cy, s, r, ..] = self.state;
        let w = (s.max(0.0) * r).sqrt();
        let h = if w > 0.0 { s / w } else { 0.0 };
        [
            (cx - w / 2.0) as f32,
            (cy - h / 2.0) as f32,
            (cx + w / 2.0) as f32,
            (cy + h / 2.0) as f32,
        ]
    }
}
