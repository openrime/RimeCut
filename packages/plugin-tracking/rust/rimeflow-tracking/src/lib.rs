#[cfg(feature = "wasm-yolo")]
pub mod bytetrack;
pub mod lk_tracker;

#[cfg(feature = "wasm-yolo")]
pub mod web_yolo;

#[cfg(target_arch = "wasm32")]
pub mod wasm_lk;

#[cfg(all(target_arch = "wasm32", feature = "wasm-yolo"))]
pub mod wasm_yolo;

#[cfg(all(target_arch = "wasm32", feature = "wasm-yolo"))]
pub mod ort_bridge;
