//! The native decoder publishes decoded planes as D3D11 shared textures; the
//! host opens them on its own D3D12 device. A field report has the converted
//! output opaque black while the source file demonstrably holds content, and
//! the conversion itself is covered by `yuv_range`. This exercises the
//! remaining link: whether content a D3D11 device writes is observable through
//! `import_d3d12_shared_texture_with_format`.
#![cfg(target_os = "windows")]

use gpu::GpuContext;
use gpu::native_codec::WindowsExportFence;
use windows::Win32::Foundation::{CloseHandle, GENERIC_ALL, HANDLE, HMODULE, WAIT_OBJECT_0};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
use windows::Win32::Graphics::Direct3D::ID3DBlob;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_BIND_UNORDERED_ACCESS,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_FENCE_FLAG_NONE, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_RESOURCE_MISC_SHARED, D3D11_RESOURCE_MISC_SHARED_NTHANDLE,
    D3D11_SDK_VERSION, D3D11_TEX2D_UAV, D3D11_TEXTURE2D_DESC, D3D11_UAV_DIMENSION_TEXTURE2D,
    D3D11_UNORDERED_ACCESS_VIEW_DESC, D3D11_UNORDERED_ACCESS_VIEW_DESC_0, D3D11_USAGE_DEFAULT,
    D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11ComputeShader, ID3D11Device, ID3D11Device5,
    ID3D11DeviceContext, ID3D11DeviceContext4, ID3D11Fence, ID3D11Texture2D,
    ID3D11UnorderedAccessView,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::IDXGIResource1;
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::core::Interface;

const SIZE: u32 = 256;
/// Distinct from 0 so an unwritten texture cannot pass, and from 255 so a
/// saturating path cannot pass either.
const FILL: u8 = 137;

struct D3d11Producer {
    _device: ID3D11Device,
    _context: ID3D11DeviceContext,
    texture: ID3D11Texture2D,
}

/// Create a D3D11 texture and fill it with `FILL` the way the decoder does —
/// a compute shader writing through a UAV — then signal and wait on a fence
/// exactly as the producer's `process` does. CPU-initialised content is
/// already resident when the texture is created, so it cannot show whether a
/// GPU write becomes visible across the device boundary.
fn create_filled_shared_texture() -> Option<D3d11Producer> {
    let mut device: Option<ID3D11Device> = None;
    let mut context: Option<ID3D11DeviceContext> = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )
        .ok()?;
    }
    let device = device?;
    let context = context?;

    let descriptor = D3D11_TEXTURE2D_DESC {
        Width: SIZE,
        Height: SIZE,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_R8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: (D3D11_BIND_UNORDERED_ACCESS.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
        CPUAccessFlags: 0,
        MiscFlags: (D3D11_RESOURCE_MISC_SHARED.0 | D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0) as u32,
    };
    let mut texture: Option<ID3D11Texture2D> = None;
    unsafe {
        device
            .CreateTexture2D(&descriptor, None, Some(&mut texture))
            .ok()?;
    }
    let texture = texture?;

    // Fill through a UAV, the way the decoder's plane-copy shaders write.
    let shader_source = format!(
        "RWTexture2D<float> u : register(u0);\n\
         [numthreads(16, 16, 1)]\n\
         void main(uint3 gid : SV_DispatchThreadID) {{\n\
         \x20   if (gid.x < {SIZE} && gid.y < {SIZE}) u[gid.xy] = {}.0 / 255.0;\n\
         }}\n",
        FILL
    );
    let mut blob: Option<ID3DBlob> = None;
    unsafe {
        D3DCompile(
            shader_source.as_ptr().cast(),
            shader_source.len(),
            None,
            None,
            None,
            windows::core::s!("main"),
            windows::core::s!("cs_5_0"),
            0,
            0,
            &mut blob,
            None,
        )
        .ok()?;
    }
    let blob = blob?;
    let mut shader: Option<ID3D11ComputeShader> = None;
    unsafe {
        let bytecode =
            std::slice::from_raw_parts(blob.GetBufferPointer().cast::<u8>(), blob.GetBufferSize());
        device
            .CreateComputeShader(bytecode, None, Some(&mut shader))
            .ok()?;
    }
    let mut uav: Option<ID3D11UnorderedAccessView> = None;
    let uav_desc = D3D11_UNORDERED_ACCESS_VIEW_DESC {
        Format: DXGI_FORMAT_R8_UNORM,
        ViewDimension: D3D11_UAV_DIMENSION_TEXTURE2D,
        Anonymous: D3D11_UNORDERED_ACCESS_VIEW_DESC_0 {
            Texture2D: D3D11_TEX2D_UAV { MipSlice: 0 },
        },
    };
    unsafe {
        device
            .CreateUnorderedAccessView(&texture, Some(&uav_desc), Some(&mut uav))
            .ok()?;
        context.CSSetShader(shader.as_ref(), None);
        context.CSSetUnorderedAccessViews(0, 1, Some([uav].as_ptr()), None);
        context.Dispatch(SIZE.div_ceil(16), SIZE.div_ceil(16), 1);
        context.CSSetUnorderedAccessViews(0, 1, Some([None].as_ptr()), None);
        context.Flush();
    }

    // Mirror the producer: signal a fence after Flush and wait for completion
    // before the consumer opens the handle.
    let device5: ID3D11Device5 = device.cast().ok()?;
    let context4: ID3D11DeviceContext4 = context.cast().ok()?;
    let mut fence: Option<ID3D11Fence> = None;
    unsafe {
        device5
            .CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence)
            .ok()?;
    }
    let fence = fence?;
    unsafe {
        context4.Signal(&fence, 1).ok()?;
        let event = CreateEventW(None, false, false, None).ok()?;
        fence.SetEventOnCompletion(1, event).ok()?;
        WaitForSingleObject(event, 5_000);
        let _ = CloseHandle(event);
    }

    Some(D3d11Producer {
        _device: device,
        _context: context,
        texture,
    })
}

fn shared_handle(texture: &ID3D11Texture2D) -> Option<HANDLE> {
    let resource: IDXGIResource1 = texture.cast().ok()?;
    unsafe { resource.CreateSharedHandle(None, GENERIC_ALL.0, None).ok() }
}

/// Read back the centre of an imported texture. A single-channel plane has one
/// byte per texel, so every byte read is content.
fn read_centre(context: &GpuContext, texture: &wgpu::Texture) -> (u8, u8) {
    const READ: u32 = 64;
    let bytes_per_row = READ.div_ceil(256) * 256;
    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("import-test-readback"),
        size: u64::from(bytes_per_row * READ),
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("import-test-readback"),
        });
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d {
                x: (SIZE - READ) / 2,
                y: (SIZE - READ) / 2,
                z: 0,
            },
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bytes_per_row),
                rows_per_image: Some(READ),
            },
        },
        wgpu::Extent3d {
            width: READ,
            height: READ,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit(Some(encoder.finish()));
    let slice = buffer.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .expect("poll the readback");
    receiver.recv().expect("readback completes").expect("map");
    let mapped = slice.get_mapped_range();
    let (mut lo, mut hi) = (u8::MAX, u8::MIN);
    for row in 0..READ as usize {
        let start = row * bytes_per_row as usize;
        for value in &mapped[start..start + READ as usize] {
            lo = lo.min(*value);
            hi = hi.max(*value);
        }
    }
    drop(mapped);
    buffer.unmap();
    (lo, hi)
}

#[test]
fn d3d11_shared_texture_content_survives_the_d3d12_import() {
    // `GpuContext::new()` takes whatever adapter the default instance offers,
    // which is Vulkan on this host; the import path exists only on D3D12. The
    // app builds its context from `create_instance`, which prefers DX12.
    let context = pollster::block_on(async {
        let instance = GpuContext::create_instance().await;
        GpuContext::new_with_instance_and_surface(instance, None).await
    });
    let Ok(context) = context else {
        eprintln!("skipped: no GPU adapter");
        return;
    };
    assert_eq!(
        context.backend(),
        wgpu::Backend::Dx12,
        "the host runs this import on D3D12; a test that silently skips on \
         another backend reports success without exercising anything"
    );
    let Some(producer) = create_filled_shared_texture() else {
        eprintln!("skipped: no D3D11 hardware device");
        return;
    };
    let Some(handle) = shared_handle(&producer.texture) else {
        eprintln!("skipped: the texture exposes no NT shared handle");
        return;
    };

    let imported = unsafe {
        context.import_d3d12_shared_texture_with_format(
            handle.0,
            SIZE,
            SIZE,
            wgpu::TextureFormat::R8Unorm,
        )
    }
    .expect("import the shared plane");

    let (lo, hi) = read_centre(&context, &imported);
    assert_eq!(
        (lo, hi),
        (FILL, FILL),
        "a D3D11 texture filled with {FILL} read back as [{lo}..{hi}] through the \
         host's D3D12 import; the decoder publishes its planes this way, so a \
         black reading here is the field's black frame with no decoder involved"
    );
}

#[test]
fn d3d12_direct_render_target_write_is_visible_to_d3d11_after_export_fence() {
    let context = pollster::block_on(async {
        let instance = GpuContext::create_instance().await;
        GpuContext::new_with_instance_and_surface(instance, None).await
    });
    let Ok(context) = context else {
        eprintln!("skipped: no GPU adapter");
        return;
    };
    assert_eq!(context.backend(), wgpu::Backend::Dx12);

    let mut d3d11_device: Option<ID3D11Device> = None;
    let mut d3d11_context: Option<ID3D11DeviceContext> = None;
    // SAFETY: local pointers valid for D3D11CreateDevice.
    let created = unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut d3d11_device),
            None,
            Some(&mut d3d11_context),
        )
    };
    if created.is_err() {
        eprintln!("skipped: no D3D11 hardware device");
        return;
    }
    let d3d11_device = d3d11_device.expect("D3D11 device");
    let d3d11_context = d3d11_context.expect("D3D11 context");

    let rt_desc = D3D11_TEXTURE2D_DESC {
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
        BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
        CPUAccessFlags: 0,
        MiscFlags: (D3D11_RESOURCE_MISC_SHARED.0 | D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0) as u32,
    };
    let mut rt_texture: Option<ID3D11Texture2D> = None;
    // SAFETY: valid device and local descriptor/out pointer.
    unsafe { d3d11_device.CreateTexture2D(&rt_desc, None, Some(&mut rt_texture)) }
        .expect("create shared BGRA render target");
    let rt_texture = rt_texture.expect("render target texture");
    let handle = shared_handle(&rt_texture).expect("NT shared handle");

    // SAFETY: `handle` is a live NT shared handle for a `D3D11_BIND_RENDER_TARGET` BGRA texture.
    let imported = unsafe {
        context.import_d3d12_shared_render_target_with_format(
            handle.0,
            64,
            64,
            wgpu::TextureFormat::Bgra8Unorm,
        )
    }
    .expect("import D3D11 shared render target");

    let mut fence = WindowsExportFence::new(&context).expect("export fence");
    // SAFETY: event stays live until after WaitForSingleObject + wait_idle.
    let event = unsafe { CreateEventW(None, true, false, None) }.expect("completion event");

    let view = imported.create_view(&wgpu::TextureViewDescriptor::default());
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("d3d12-direct-rt-test"),
        });
    {
        let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("d3d12-direct-rt-clear"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color {
                        r: 0.25,
                        g: 0.5,
                        b: 0.75,
                        a: 1.0,
                    }),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
    }
    encoder.transition_resources(
        std::iter::empty(),
        std::iter::once(wgpu::TextureTransition {
            texture: &imported,
            selector: None,
            state: wgpu::TextureUses::PRESENT,
        }),
    );
    context.queue().submit([encoder.finish()]);
    // Signal without calling synchronous `device.poll(Wait)`.
    // SAFETY: `event` stays open until `wait_idle` succeeds below.
    unsafe { fence.signal_and_notify(event.0) }.expect("signal export fence");
    // SAFETY: waiting on the live event owned by this test.
    assert_eq!(unsafe { WaitForSingleObject(event, 5_000) }, WAIT_OBJECT_0);
    fence.wait_idle(5_000).expect("export fence idle");

    let staging_desc = D3D11_TEXTURE2D_DESC {
        Width: 64,
        Height: 64,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut staging: Option<ID3D11Texture2D> = None;
    // SAFETY: valid D3D11 device and staging descriptor.
    unsafe { d3d11_device.CreateTexture2D(&staging_desc, None, Some(&mut staging)) }
        .expect("create staging texture");
    let staging = staging.expect("staging texture");
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    // SAFETY: D3D12 write finished before `event` signaled; copy and map staging texture on D3D11.
    let bgra = unsafe {
        d3d11_context.CopyResource(&staging, &rt_texture);
        d3d11_context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .expect("map staging");
        let row = std::slice::from_raw_parts(
            mapped.pData.cast::<u8>().add(32 * mapped.RowPitch as usize),
            64 * 4,
        );
        let pixel = [
            row[32 * 4],
            row[32 * 4 + 1],
            row[32 * 4 + 2],
            row[32 * 4 + 3],
        ];
        d3d11_context.Unmap(&staging, 0);
        let _ = CloseHandle(event);
        let _ = CloseHandle(handle);
        pixel
    };
    // BGRA8 for r=0.25 (64), g=0.5 (128), b=0.75 (191), a=1.0 (255).
    for (actual, expected) in bgra.into_iter().zip([191u8, 128, 64, 255]) {
        assert!(
            actual.abs_diff(expected) <= 1,
            "unexpected D3D11 readback BGRA {bgra:?}, expected ~[191, 128, 64, 255]"
        );
    }
}
