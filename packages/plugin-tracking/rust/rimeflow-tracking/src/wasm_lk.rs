use image::GrayImage;
use rimeflow_types::TrackStatus;
use wasm_bindgen::prelude::*;

use crate::lk_tracker::LkPointTracker;

fn rgba_to_gray(pixels: &[u8], width: u32, height: u32) -> GrayImage {
    let expected = (width as usize) * (height as usize) * 4;
    assert!(pixels.len() >= expected, "rgba_to_gray: buffer too small");

    let mut gray = GrayImage::new(width, height);
    let out = gray.as_mut();
    for i in 0..(width as usize * height as usize) {
        let base = i * 4;
        let r = pixels[base] as f32;
        let g = pixels[base + 1] as f32;
        let b = pixels[base + 2] as f32;
        out[i] = (0.299 * r + 0.587 * g + 0.114 * b).round() as u8;
    }
    gray
}

fn status_to_f32(s: TrackStatus) -> f32 {
    match s {
        TrackStatus::Tracked => 0.0,
        TrackStatus::OutOfBounds => 1.0,
        TrackStatus::Diverged => 2.0,
        TrackStatus::LowTexture => 3.0,
        TrackStatus::FbInconsistent => 4.0,
    }
}

#[wasm_bindgen]
pub struct LkTrackerWasm {
    inner: LkPointTracker,
}

#[wasm_bindgen]
impl LkTrackerWasm {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: LkPointTracker::new(),
        }
    }

    pub fn detect(&self, pixels: &[u8], width: u32, height: u32, max_corners: u32) -> Vec<f32> {
        let gray = rgba_to_gray(pixels, width, height);
        let keypoints = LkPointTracker::detect_features(&gray, max_corners);
        let mut out = Vec::with_capacity(keypoints.len() * 3);
        for kp in &keypoints {
            out.push(kp.x);
            out.push(kp.y);
            out.push(kp.score);
        }
        out
    }

    pub fn set_points(&mut self, flat_points: &[f32]) {
        let pairs: Vec<(f32, f32)> = flat_points.chunks_exact(2).map(|c| (c[0], c[1])).collect();
        self.inner.set_points(&pairs);
    }

    pub fn track(&mut self, pixels: &[u8], width: u32, height: u32) -> Vec<f32> {
        let gray = rgba_to_gray(pixels, width, height);
        let results = self.inner.track(&gray);
        let mut out = Vec::with_capacity(results.len() * 4);
        for r in &results {
            out.push(r.pos.0);
            out.push(r.pos.1);
            out.push(status_to_f32(r.status));
            out.push(r.error);
        }
        out
    }

    pub fn points_count(&self) -> u32 {
        self.inner.points().len() as u32
    }
}
