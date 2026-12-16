mod context;
#[cfg(target_os = "windows")]
mod d3d12_program_buffer;
pub mod native_codec;
#[cfg(target_os = "windows")]
mod yuv_converter;

use thiserror::Error;

pub use context::GpuContext;
#[cfg(target_os = "windows")]
pub use d3d12_program_buffer::D3d12ProgramBuffer;
pub use wgpu;
#[cfg(target_os = "windows")]
pub use yuv_converter::YuvConverter;

pub const GPU_TEXTURE_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8Unorm;
pub const FULLSCREEN_SHADER_SOURCE: &str = include_str!("shaders/fullscreen.wgsl");

#[derive(Debug, Error)]
pub enum GpuError {
    #[error("No WebGPU adapter is available")]
    AdapterUnavailable,
    #[error("Failed to request a WebGPU device: {0}")]
    RequestDevice(#[from] wgpu::RequestDeviceError),
    #[error("Failed to create a WebGPU surface: {0}")]
    CreateSurface(#[from] wgpu::CreateSurfaceError),
    #[error("The output surface does not support the required texture format")]
    UnsupportedSurfaceFormat,
}
