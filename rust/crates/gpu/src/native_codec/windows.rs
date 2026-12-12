use crate::{GpuContext, wgpu};
use windows::Win32::Graphics::Direct3D::D3D_FEATURE_LEVEL_11_0;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, ID3D11Device,
    ID3D11Multithread,
};
use windows::Win32::Graphics::Direct3D11on12::D3D11On12CreateDevice;
use windows::Win32::Graphics::Direct3D12::ID3D12CommandQueue;
use windows::core::Interface;

/// Video API wrapper on the host's existing device and command queue.
/// This owns COM references, not a second independent GPU device.
pub struct WindowsOn12Device {
    device: ID3D11Device,
    queue: ID3D12CommandQueue,
}

impl WindowsOn12Device {
    pub fn new(context: &GpuContext) -> Result<Self, String> {
        if !context
            .device()
            .features()
            .contains(wgpu::Features::TEXTURE_FORMAT_NV12)
        {
            return Err("host GPU does not support direct NV12 sampling".into());
        }
        // SAFETY: the HAL guard retains the live host device while creating
        // an owned D3D11-on-12 wrapper around that same device/queue.
        unsafe {
            let hal = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("Windows native video requires the D3D12 host")?;
            let queue = hal.raw_queue().clone();
            let mut device = None;
            D3D11On12CreateDevice(
                hal.raw_device(),
                (D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT).0,
                Some(&[D3D_FEATURE_LEVEL_11_0]),
                Some(&[Some(queue.cast().map_err(|e| e.to_string())?)]),
                0,
                Some(&mut device),
                None,
                None,
            )
            .map_err(|e| format!("create host D3D11-on-12 video device: {e}"))?;
            let device: ID3D11Device = device.ok_or("D3D11-on-12 returned no device")?;
            let multithread: ID3D11Multithread = device.cast().map_err(|e| e.to_string())?;
            let _ = multithread.SetMultithreadProtected(true);
            Ok(Self { device, queue })
        }
    }

    pub fn device(&self) -> &ID3D11Device {
        &self.device
    }
    pub fn queue(&self) -> &ID3D12CommandQueue {
        &self.queue
    }
}
