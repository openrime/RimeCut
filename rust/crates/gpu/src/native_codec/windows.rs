use crate::{wgpu, GpuContext};
use windows::core::Interface;
use windows::Win32::Graphics::Direct3D::D3D_FEATURE_LEVEL_11_0;
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11Multithread, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
};
use windows::Win32::Graphics::Direct3D11on12::D3D11On12CreateDevice;
use windows::Win32::Graphics::Direct3D12::{
    ID3D12CommandQueue, ID3D12Device, D3D12_COMMAND_LIST_TYPE_DIRECT, D3D12_COMMAND_QUEUE_DESC,
};

/// Video API wrapper on the host's existing device and a command queue.
/// This owns COM references, not a second independent GPU device.
pub struct WindowsOn12Device {
    device: ID3D11Device,
    queue: ID3D12CommandQueue,
}

impl WindowsOn12Device {
    /// Wrap the host D3D12 device and wgpu's primary graphics command queue.
    pub fn new(context: &GpuContext) -> Result<Self, String> {
        Self::create(context, false)
    }

    /// Wrap the host D3D12 device with a dedicated DIRECT command queue on the
    /// same `ID3D12Device`. Use this when a second D3D11-on-12 consumer (such as
    /// WebView2 `TextureStream` presentation) must flush, query, or unwrap/return
    /// shared resources independently of wgpu's graphics queue and the decoder
    /// D3D11-on-12 wrapper.
    pub fn new_with_dedicated_queue(context: &GpuContext) -> Result<Self, String> {
        Self::create(context, true)
    }

    fn create(context: &GpuContext, dedicated_queue: bool) -> Result<Self, String> {
        if !context
            .device()
            .features()
            .contains(wgpu::Features::TEXTURE_FORMAT_NV12)
        {
            return Err("host GPU does not support direct NV12 sampling".into());
        }
        // SAFETY: the HAL guard retains the live host device while creating
        // an owned D3D11-on-12 wrapper around that same D3D12 device.
        unsafe {
            let hal = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("Windows native video requires the D3D12 host")?;
            let raw_device: &ID3D12Device = hal.raw_device();
            let queue = if dedicated_queue {
                raw_device
                    .CreateCommandQueue(&D3D12_COMMAND_QUEUE_DESC {
                        Type: D3D12_COMMAND_LIST_TYPE_DIRECT,
                        ..Default::default()
                    })
                    .map_err(|e| format!("create dedicated D3D12 presentation queue: {e}"))?
            } else {
                hal.raw_queue().clone()
            };
            let mut device = None;
            D3D11On12CreateDevice(
                raw_device,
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

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::Direct3D11::{
        ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_QUERY_DESC,
        D3D11_QUERY_EVENT, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
    };
    use windows::Win32::Graphics::Direct3D11on12::ID3D11On12Device2;
    use windows::Win32::Graphics::Direct3D12::{
        ID3D12Fence, ID3D12Resource, D3D12_FENCE_FLAG_NONE,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};

    #[test]
    fn dedicated_queue_shares_host_device_and_roundtrips_unwrap_return() -> Result<(), String> {
        let context = pollster::block_on(GpuContext::new_native()).map_err(|e| e.to_string())?;
        let shared_queue_on12 = WindowsOn12Device::new(&context)?;
        let dedicated_on12 = WindowsOn12Device::new_with_dedicated_queue(&context)?;

        // SAFETY: all COM interfaces remain owned for the duration of this test.
        unsafe {
            let hal = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("expected DX12 host")?;
            assert_eq!(shared_queue_on12.queue().as_raw(), hal.raw_queue().as_raw());
            assert_ne!(
                dedicated_on12.queue().as_raw(),
                hal.raw_queue().as_raw(),
                "dedicated presentation wrapper must not share wgpu's command queue"
            );

            let interop: ID3D11On12Device2 =
                dedicated_on12.device().cast().map_err(|e| e.to_string())?;
            let underlying: ID3D12Device = interop.GetD3D12Device().map_err(|e| e.to_string())?;
            assert_eq!(
                underlying.as_raw(),
                hal.raw_device().as_raw(),
                "dedicated presentation wrapper must stay on the single host D3D12 device"
            );

            let mut tex = None;
            dedicated_on12
                .device()
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: 64,
                        Height: 64,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)
                            as u32,
                        ..Default::default()
                    },
                    None,
                    Some(&mut tex),
                )
                .map_err(|e| e.to_string())?;
            let tex: ID3D11Texture2D = tex.ok_or("missing test texture")?;

            let unwrapped: ID3D12Resource = interop
                .UnwrapUnderlyingResource(&tex, hal.raw_queue())
                .map_err(|e| format!("unwrap onto host queue failed: {e}"))?;
            drop(unwrapped);

            let fence: ID3D12Fence = hal
                .raw_device()
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            hal.raw_queue()
                .Signal(&fence, 1)
                .map_err(|e| e.to_string())?;
            interop
                .ReturnUnderlyingResource(&tex, 1, &1u64, [Some(fence.clone())].as_ptr())
                .map_err(|e| format!("return from host queue failed: {e}"))?;

            let immediate = dedicated_on12
                .device()
                .GetImmediateContext()
                .map_err(|e| e.to_string())?;
            let mut query = None;
            dedicated_on12
                .device()
                .CreateQuery(
                    &D3D11_QUERY_DESC {
                        Query: D3D11_QUERY_EVENT,
                        MiscFlags: 0,
                    },
                    Some(&mut query),
                )
                .map_err(|e| e.to_string())?;
            let query = query.ok_or("missing event query")?;
            immediate.End(&query);
            immediate.Flush();

            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let mut done = 0u32;
                immediate
                    .GetData(&query, Some((&mut done as *mut u32).cast()), 4, 0)
                    .map_err(|e| e.to_string())?;
                if done != 0 {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("dedicated-queue completion query timed out".into());
                }
                std::thread::yield_now();
            }
        }
        Ok(())
    }
}
