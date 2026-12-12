use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::js_file_reader::JsFileReader;

#[wasm_bindgen(js_name = parseTelemetry)]
pub fn parse_telemetry(data: &[u8]) -> Result<JsValue, JsError> {
    crate::wasm_logger::init();
    let result =
        media_telemetry_parser::parse_file(data).map_err(|e| JsError::new(&format!("{:?}", e)))?;
    result
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&format!("{}", e)))
}

/// Streaming variant — the JS side provides a synchronous `readAt` callback
/// instead of the entire file buffer. Designed for Web Worker contexts where
/// `FileReaderSync` is available.
///
/// `read_fn`: `(offset: number, length: number) => Uint8Array`
/// `file_size`: total byte length of the file
#[wasm_bindgen(js_name = parseTelemetryStreaming)]
pub fn parse_telemetry_streaming(
    read_fn: &js_sys::Function,
    file_size: usize,
) -> Result<JsValue, JsError> {
    crate::wasm_logger::init();
    let mut reader = JsFileReader::new(read_fn.clone(), file_size as u64);
    let result = media_telemetry_parser::parse_from_reader(&mut reader, file_size, &[])
        .map_err(|e| JsError::new(&format!("{:?}", e)))?;
    result
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&format!("{}", e)))
}

#[wasm_bindgen(js_name = probeTelemetry)]
pub fn probe_telemetry(header: &[u8]) -> bool {
    media_telemetry_parser::probe(header)
}

#[wasm_bindgen(js_name = isEquirectangularMp4Movie)]
pub fn is_equirectangular_mp4_movie(movie: &[u8]) -> bool {
    media_telemetry_parser::is_equirectangular_mp4_movie(movie)
}
