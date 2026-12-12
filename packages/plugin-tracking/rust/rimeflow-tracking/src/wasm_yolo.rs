use wasm_bindgen::prelude::*;

use crate::bytetrack::{ByteTracker, Track};
use crate::ort_bridge;
use rimeflow_yolov8n::postprocess::{decode_yolo_output, nms};

#[wasm_bindgen]
pub struct YoloTrackerWasm {
    tracker: ByteTracker,
    initialized: bool,
}

#[wasm_bindgen]
impl YoloTrackerWasm {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            // max_age=60 (~4.5s at 13Hz detect cadence) tolerates brief
            // occlusion; min_hits=1 lets a marker bind to a target on its
            // very first appearance (no 3-frame confirmation lag).
            tracker: ByteTracker::new(60, 1),
            initialized: false,
        }
    }

    pub async fn init(&mut self, model_url: &str) -> Result<(), JsValue> {
        self.init_with_options(model_url, JsValue::UNDEFINED).await
    }

    /// Initialize ORT with explicit worker-safe setup (ORT module, wasm paths,
    /// thread count, and optional execution-provider settings).
    pub async fn init_with_options(
        &mut self,
        model_url: &str,
        init: JsValue,
    ) -> Result<(), JsValue> {
        // Preserve the shared-device setup for page callers; worker callers can
        // provide their own ORT module and execution-provider settings.
        ort_bridge::capture_webgpu_device();
        ort_bridge::ort_init(model_url, &init).await?;
        self.initialized = true;
        Ok(())
    }

    /// Run detection + ByteTrack on a transferred ImageBitmap or OffscreenCanvas.
    /// This is the worker entrypoint; it does not access the page or `document`.
    pub async fn detect_and_track_frame(&mut self, frame: JsValue) -> Result<Vec<f32>, JsValue> {
        if !self.initialized {
            return Err(JsValue::from_str("YoloTracker not initialized"));
        }
        let result = ort_bridge::ort_detect_frame(&frame).await?;
        if result.is_null() {
            return Ok(Self::serialize_tracks(&self.tracker.predict_only()));
        }
        let raw_output = ort_bridge::get_output_f32(&result, "output")
            .ok_or_else(|| JsValue::from_str("Missing output in ort_detect_frame result"))?;
        let scale = ort_bridge::get_f64(&result, "scale") as f32;
        let pad_x = ort_bridge::get_f64(&result, "padX") as f32;
        let pad_y = ort_bridge::get_f64(&result, "padY") as f32;
        let src_w = ort_bridge::get_f64(&result, "srcW") as u32;
        let src_h = ort_bridge::get_f64(&result, "srcH") as u32;
        let detections = decode_yolo_output(&raw_output, src_w, src_h, scale, pad_x, pad_y);
        let filtered = nms(&detections, 0.45);
        Ok(Self::serialize_tracks(&self.tracker.update(&filtered)))
    }

    /// Run detection only on a transferred ImageBitmap or OffscreenCanvas.
    pub async fn detect_only_frame(&self, frame: JsValue) -> Result<Vec<f32>, JsValue> {
        if !self.initialized {
            return Err(JsValue::from_str("YoloTracker not initialized"));
        }
        let result = ort_bridge::ort_detect_frame(&frame).await?;
        let raw_output = ort_bridge::get_output_f32(&result, "output")
            .ok_or_else(|| JsValue::from_str("Missing output in ort_detect_frame result"))?;
        let scale = ort_bridge::get_f64(&result, "scale") as f32;
        let pad_x = ort_bridge::get_f64(&result, "padX") as f32;
        let pad_y = ort_bridge::get_f64(&result, "padY") as f32;
        let src_w = ort_bridge::get_f64(&result, "srcW") as u32;
        let src_h = ort_bridge::get_f64(&result, "srcH") as u32;
        let detections = decode_yolo_output(&raw_output, src_w, src_h, scale, pad_x, pad_y);
        let filtered = nms(&detections, 0.45);
        let mut out = Vec::with_capacity(filtered.len() * 6);
        for d in &filtered {
            out.extend_from_slice(&d.bbox);
            out.push(d.score);
            out.push(d.class_id as f32);
        }
        Ok(out)
    }

    /// Run YOLO detection + ByteTrack on the compositor canvas.
    /// Returns flat array: [track_id, x1, y1, x2, y2, score, class_id, ...]
    pub async fn detect_and_track(
        &mut self,
        canvas: &web_sys::HtmlCanvasElement,
    ) -> Result<Vec<f32>, JsValue> {
        if !self.initialized {
            return Err(JsValue::from_str("YoloTracker not initialized"));
        }

        let result = ort_bridge::ort_detect(canvas).await?;

        // JS side returns `null` when it decided to skip this detection cycle
        // (e.g. canvas WebGPU tex was invalidated by the compositor between
        // submit and present — see ort_bridge_template.js). Keep the tracker
        // alive via Kalman-only prediction so tracks don't drop out.
        if result.is_null() {
            let tracks = self.tracker.predict_only();
            return Ok(Self::serialize_tracks(&tracks));
        }

        let raw_output = ort_bridge::get_output_f32(&result, "output")
            .ok_or_else(|| JsValue::from_str("Missing output in ort_detect result"))?;
        let scale = ort_bridge::get_f64(&result, "scale") as f32;
        let pad_x = ort_bridge::get_f64(&result, "padX") as f32;
        let pad_y = ort_bridge::get_f64(&result, "padY") as f32;
        let src_w = ort_bridge::get_f64(&result, "srcW") as u32;
        let src_h = ort_bridge::get_f64(&result, "srcH") as u32;

        let detections = decode_yolo_output(&raw_output, src_w, src_h, scale, pad_x, pad_y);
        let filtered = nms(&detections, 0.45);
        let tracks = self.tracker.update(&filtered);

        Ok(Self::serialize_tracks(&tracks))
    }

    /// Run detection only (no tracking). Returns flat: [x1,y1,x2,y2,score,class_id,...]
    pub async fn detect_only(
        &self,
        canvas: &web_sys::HtmlCanvasElement,
    ) -> Result<Vec<f32>, JsValue> {
        if !self.initialized {
            return Err(JsValue::from_str("YoloTracker not initialized"));
        }

        let result = ort_bridge::ort_detect(canvas).await?;

        let raw_output = ort_bridge::get_output_f32(&result, "output")
            .ok_or_else(|| JsValue::from_str("Missing output"))?;
        let scale = ort_bridge::get_f64(&result, "scale") as f32;
        let pad_x = ort_bridge::get_f64(&result, "padX") as f32;
        let pad_y = ort_bridge::get_f64(&result, "padY") as f32;
        let src_w = ort_bridge::get_f64(&result, "srcW") as u32;
        let src_h = ort_bridge::get_f64(&result, "srcH") as u32;

        let detections = decode_yolo_output(&raw_output, src_w, src_h, scale, pad_x, pad_y);
        let filtered = nms(&detections, 0.45);

        let mut out = Vec::with_capacity(filtered.len() * 6);
        for d in &filtered {
            out.extend_from_slice(&d.bbox);
            out.push(d.score);
            out.push(d.class_id as f32);
        }
        Ok(out)
    }

    pub fn find_nearest_track(&self, x: f32, y: f32) -> Option<u32> {
        self.tracker.find_nearest_track(x, y).map(|t| t.track_id)
    }

    pub fn reset(&mut self) {
        self.tracker.reset();
    }

    pub fn release(&mut self) {
        ort_bridge::ort_release();
        self.initialized = false;
        self.tracker.reset();
    }

    fn serialize_tracks(tracks: &[Track]) -> Vec<f32> {
        let mut out = Vec::with_capacity(tracks.len() * 7);
        for t in tracks {
            out.push(t.track_id as f32);
            out.extend_from_slice(&t.bbox);
            out.push(t.score);
            out.push(t.class_id as f32);
        }
        out
    }
}
