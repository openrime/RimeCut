use std::ffi::c_void;
use windows::{
    Win32::Graphics::{
        Direct3D12::*,
        Dxgi::Common::{DXGI_FORMAT_UNKNOWN, DXGI_SAMPLE_DESC},
    },
    core::Interface,
};

use crate::wgpu;

/// Owns the D3D12 reference for a compositor buffer imported into wgpu.
pub struct D3d12ProgramBuffer(ID3D12Resource);

impl D3d12ProgramBuffer {
    pub fn create(
        device: &wgpu::Device,
        descriptor: &wgpu::BufferDescriptor<'_>,
    ) -> Result<(wgpu::Buffer, Self), String> {
        use wgpu::hal::dx12::{Api, Device};

        let heap = D3D12_HEAP_PROPERTIES {
            Type: D3D12_HEAP_TYPE_DEFAULT,
            CreationNodeMask: 1,
            VisibleNodeMask: 1,
            ..Default::default()
        };
        let shape = D3D12_RESOURCE_DESC {
            Dimension: D3D12_RESOURCE_DIMENSION_BUFFER,
            Width: descriptor.size,
            Height: 1,
            DepthOrArraySize: 1,
            MipLevels: 1,
            Format: DXGI_FORMAT_UNKNOWN,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Layout: D3D12_TEXTURE_LAYOUT_ROW_MAJOR,
            Flags: D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS,
            ..Default::default()
        };
        // SAFETY: allocate on this exact device and import a retained reference
        // with the same size and flags, initially in D3D12 COMMON state.
        unsafe {
            let resource: ID3D12Resource = {
                let hal = device
                    .as_hal::<Api>()
                    .ok_or("native compositor has no D3D12 device")?;
                let mut resource = None;
                hal.raw_device()
                    .CreateCommittedResource(
                        &heap,
                        D3D12_HEAP_FLAG_NONE,
                        &shape,
                        D3D12_RESOURCE_STATE_COMMON,
                        None,
                        &mut resource,
                    )
                    .map_err(|error| format!("could not allocate D3D12 program buffer: {error}"))?;
                resource.ok_or("D3D12 returned no program buffer resource")?
            };
            let buffer = Device::buffer_from_raw(resource.clone(), descriptor.size);
            Ok((
                device.create_buffer_from_hal::<Api>(buffer, descriptor),
                Self(resource),
            ))
        }
    }

    pub fn as_raw(&self) -> *mut c_void {
        self.0.as_raw()
    }
}
