use image::GrayImage;
use optical_flow_lk::{
    good_features_to_track_grid, TrackerContext, DEFAULT_FB_THRESHOLD, DEFAULT_MIN_EIGEN_THRESHOLD,
};
use rimeflow_types::{KeyPoint, TrackResult, TrackStatus};

pub struct LkPointTracker {
    ctx: TrackerContext,
    points: Vec<(f32, f32)>,
    prev_gray: Option<GrayImage>,
    pyramid_levels: usize,
    window_size: usize,
}

impl Default for LkPointTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl LkPointTracker {
    pub fn new() -> Self {
        Self {
            ctx: TrackerContext::new(),
            points: Vec::new(),
            prev_gray: None,
            pyramid_levels: 4,
            window_size: 21,
        }
    }

    pub fn detect_features(gray: &GrayImage, max_corners: u32) -> Vec<KeyPoint> {
        let grid_cols = 4u32;
        let grid_rows = 4u32;
        let max_per_cell = (max_corners / (grid_cols * grid_rows)).max(1);

        let corners =
            good_features_to_track_grid(gray, grid_cols, grid_rows, max_per_cell, 0.1, 5, &[]);

        corners
            .into_iter()
            .take(max_corners as usize)
            .map(|(x, y, score)| KeyPoint {
                x: x as f32,
                y: y as f32,
                score,
            })
            .collect()
    }

    pub fn set_points(&mut self, points: &[(f32, f32)]) {
        self.points.clear();
        self.points.extend_from_slice(points);
    }

    pub fn track(&mut self, gray: &GrayImage) -> Vec<TrackResult> {
        let prev = match self.prev_gray.take() {
            Some(p) => p,
            None => {
                self.prev_gray = Some(gray.clone());
                return Vec::new();
            }
        };

        if self.points.is_empty() {
            self.prev_gray = Some(gray.clone());
            return Vec::new();
        }

        self.ctx.prepare(&prev, gray, self.pyramid_levels);

        let lk_results = self.ctx.track_fb(
            &self.points,
            None,
            self.window_size,
            30,
            DEFAULT_MIN_EIGEN_THRESHOLD,
            DEFAULT_FB_THRESHOLD,
        );

        let results: Vec<TrackResult> =
            lk_results.iter().map(|r| convert_track_result(r)).collect();

        let mut new_points = Vec::with_capacity(self.points.len());
        for (r, _old) in results.iter().zip(self.points.iter()) {
            if r.status == TrackStatus::Tracked {
                new_points.push(r.pos);
            }
        }
        self.points = new_points;
        self.prev_gray = Some(gray.clone());
        results
    }

    pub fn points(&self) -> &[(f32, f32)] {
        &self.points
    }
}

fn convert_track_status(s: &optical_flow_lk::TrackStatus) -> TrackStatus {
    match s {
        optical_flow_lk::TrackStatus::Tracked => TrackStatus::Tracked,
        optical_flow_lk::TrackStatus::OutOfBounds => TrackStatus::OutOfBounds,
        optical_flow_lk::TrackStatus::Diverged => TrackStatus::Diverged,
        optical_flow_lk::TrackStatus::LowTexture => TrackStatus::LowTexture,
        optical_flow_lk::TrackStatus::FbInconsistent => TrackStatus::FbInconsistent,
    }
}

fn convert_track_result(r: &optical_flow_lk::TrackResult) -> TrackResult {
    TrackResult {
        pos: r.pos,
        status: convert_track_status(&r.status),
        error: r.error,
    }
}
