#![cfg(target_os = "windows")]

use gpu::{GpuContext, wgpu};
use windows::Win32::Graphics::Direct3D::D3D_FEATURE_LEVEL_11_0;
use windows::Win32::Graphics::Direct3D12::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory4};
use windows::core::Interface;

fn context() -> Result<GpuContext, gpu::GpuError> {
    pollster::block_on(async {
        let instance = GpuContext::create_instance().await;
        GpuContext::new_with_instance_and_surface(instance, None).await
    })
}

fn allocation(context: &GpuContext, format: DXGI_FORMAT) -> ID3D12Resource {
    // SAFETY: retain the device guard while obtaining an owned COM reference.
    let device = unsafe { context.device().as_hal::<wgpu::hal::dx12::Api>() }
        .expect("DX12")
        .raw_device()
        .clone();
    allocation_on(&device, format)
}

fn allocation_on(device: &ID3D12Device, format: DXGI_FORMAT) -> ID3D12Resource {
    // SAFETY: this test owns its context and creates an idle DEFAULT resource
    // on that exact device. No producer or submitted consumer uses it yet.
    unsafe {
        let mut resource = None;
        device
            .CreateCommittedResource(
                &D3D12_HEAP_PROPERTIES {
                    Type: D3D12_HEAP_TYPE_DEFAULT,
                    ..Default::default()
                },
                D3D12_HEAP_FLAG_NONE,
                &D3D12_RESOURCE_DESC {
                    Dimension: D3D12_RESOURCE_DIMENSION_TEXTURE2D,
                    Width: 128,
                    Height: 64,
                    DepthOrArraySize: 3,
                    MipLevels: 1,
                    Format: format,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    ..Default::default()
                },
                D3D12_RESOURCE_STATE_COMMON,
                None,
                &mut resource,
            )
            .expect("native planar allocation");
        resource.expect("resource returned")
    }
}

#[test]
fn planar_import_preserves_native_allocation_and_array_views() {
    let context = context().expect("hardware context");
    if !context
        .device()
        .features()
        .contains(wgpu::Features::TEXTURE_FORMAT_NV12)
    {
        eprintln!("skipped: adapter has no NV12 sampling support");
        return;
    }
    let resource = allocation(&context, DXGI_FORMAT_NV12);
    // SAFETY: the allocation is idle, COMMON, on this host device.
    let texture = unsafe { context.import_d3d12_planar_texture(resource.clone()) }.expect("import");
    assert_eq!(texture.depth_or_array_layers(), 3);
    assert_eq!(texture.size().width, 128);
    // SAFETY: retain both references while comparing COM identity; no GPU work.
    unsafe {
        let imported = texture
            .as_hal::<wgpu::hal::dx12::Api>()
            .expect("DX12 texture");
        assert_eq!(
            imported.raw_resource().as_raw(),
            resource.as_raw(),
            "import copied the allocation"
        );
    }
    for (format, aspect) in [
        (wgpu::TextureFormat::R8Unorm, wgpu::TextureAspect::Plane0),
        (wgpu::TextureFormat::Rg8Unorm, wgpu::TextureAspect::Plane1),
    ] {
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            format: Some(format),
            aspect,
            base_array_layer: 2,
            array_layer_count: Some(1),
            dimension: Some(wgpu::TextureViewDimension::D2),
            ..Default::default()
        });
        drop(view);
    }
}

#[test]
fn planar_import_rejects_foreign_device_and_nonplanar_format() {
    let host = context().expect("host context");
    // D3D12 devices are singleton-per-adapter. WARP provides a truly distinct
    // device; a second hardware wgpu context may share the same native device.
    // SAFETY: this test owns the factory, software adapter and idle device.
    let foreign: ID3D12Device = unsafe {
        let factory: IDXGIFactory4 = CreateDXGIFactory1().expect("DXGI factory");
        let adapter: IDXGIAdapter = factory.EnumWarpAdapter().expect("WARP adapter");
        let mut device = None;
        D3D12CreateDevice(&adapter, D3D_FEATURE_LEVEL_11_0, &mut device).expect("WARP device");
        device.expect("WARP returned")
    };
    // SAFETY: idle same-device resources; malformed format must return an error.
    let nonplanar =
        unsafe { host.import_d3d12_planar_texture(allocation(&host, DXGI_FORMAT_B8G8R8A8_UNORM)) };
    assert!(
        nonplanar
            .err()
            .expect("format rejected")
            .contains("NV12 or P010")
    );
    // SAFETY: the resource is live but foreign. Identity validation must reject
    // it before it is wrapped by wgpu as one of the host's allocations.
    let result = unsafe {
        host.import_d3d12_planar_texture(allocation_on(&foreign, DXGI_FORMAT_B8G8R8A8_UNORM))
    };
    assert!(
        result
            .err()
            .expect("foreign device rejected")
            .contains("another D3D12 device")
    );
}
