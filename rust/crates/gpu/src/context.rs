use std::sync::OnceLock;
use wgpu::util::DeviceExt;

#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
use std::cell::RefCell;

#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
use wasm_bindgen::JsCast;

use crate::{FULLSCREEN_SHADER_SOURCE, GpuError};

// Deferred close for VideoFrame clones passed to copy_external_image_to_texture.
// wgpu drops the clone without calling .close(), which leaks the decoder's frame
// buffer. We keep a JsValue reference to the clone and close it on the NEXT frame,
// giving the GPU a full frame to process the copy before releasing the buffer.
#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
thread_local! {
    static PENDING_VF_CLOSE: RefCell<Option<web_sys::VideoFrame>> = const { RefCell::new(None) };
}

#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
struct CachedCanvasSurface {
    surface: wgpu::Surface<'static>,
    size: (u32, u32),
}

#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
#[derive(Debug)]
struct WebDisplay;

#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
impl wgpu::rwh::HasDisplayHandle for WebDisplay {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        let raw = wgpu::rwh::WebDisplayHandle::new();
        Ok(unsafe { wgpu::rwh::DisplayHandle::borrow_raw(raw.into()) })
    }
}

const BLIT_SHADER_SOURCE: &str = include_str!("shaders/blit.wgsl");

const FULLSCREEN_QUAD_POSITIONS: [[f32; 2]; 6] = [
    [-1.0, -1.0],
    [1.0, -1.0],
    [-1.0, 1.0],
    [-1.0, 1.0],
    [1.0, -1.0],
    [1.0, 1.0],
];

pub struct GpuContext {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
    texture_format: wgpu::TextureFormat,
    fullscreen_quad: wgpu::Buffer,
    linear_sampler: wgpu::Sampler,
    nearest_sampler: wgpu::Sampler,
    texture_sampler_bind_group_layout: wgpu::BindGroupLayout,
    blit_pipeline_layout: wgpu::PipelineLayout,
    blit_pipeline: wgpu::RenderPipeline,
    blit_pipeline_srgb: OnceLock<Option<wgpu::RenderPipeline>>,
    supports_external_texture_copies: bool,
    /// The HTML canvas that the WebGL context is bound to. Only populated on the WebGL
    /// fallback path. Used by render_texture_via_gl_canvas to output frames on WebGL.
    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    gl_canvas: Option<web_sys::HtmlCanvasElement>,
    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    gl_surface: RefCell<Option<CachedCanvasSurface>>,
}

impl GpuContext {
    pub async fn new() -> Result<Self, GpuError> {
        #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
        let (instance, adapter, device, queue, gl_canvas) = Self::acquire_device().await?;
        #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
        let (instance, adapter, device, queue) = Self::acquire_device().await?;
        let info = adapter.get_info();
        #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
        web_sys::console::log_1(
            &format!(
                "[gpu] WebGPU adapter: {} (vendor=0x{:04X}, device=0x{:04X}, backend={:?})",
                info.name, info.vendor, info.device, info.backend
            )
            .into(),
        );
        #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
        eprintln!(
            "[gpu] adapter: {} (vendor=0x{:04X}, device=0x{:04X}, backend={:?})",
            info.name, info.vendor, info.device, info.backend
        );
        let texture_format = if adapter.get_info().backend == wgpu::Backend::Gl {
            wgpu::TextureFormat::Rgba8Unorm
        } else {
            wgpu::TextureFormat::Bgra8Unorm
        };
        let fullscreen_quad = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("gpu-fullscreen-quad-buffer"),
            contents: bytemuck::cast_slice(&FULLSCREEN_QUAD_POSITIONS),
            usage: wgpu::BufferUsages::VERTEX,
        });
        let linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("gpu-linear-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let nearest_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("gpu-nearest-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let texture_sampler_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("gpu-texture-sampler-bind-group-layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            multisampled: false,
                            view_dimension: wgpu::TextureViewDimension::D2,
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
        let vertex_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-fullscreen-shader"),
            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
        });
        let blit_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-blit-shader"),
            source: wgpu::ShaderSource::Wgsl(BLIT_SHADER_SOURCE.into()),
        });
        let blit_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("gpu-blit-pipeline-layout"),
            bind_group_layouts: &[Some(&texture_sampler_bind_group_layout)],
            immediate_size: 0,
        });
        let blit_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("gpu-blit-pipeline"),
            layout: Some(&blit_pipeline_layout),
            vertex: wgpu::VertexState {
                module: &vertex_shader_module,
                entry_point: Some("vertex_main"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &blit_shader_module,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: texture_format,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });

        let blit_pipeline_srgb = OnceLock::new();

        let supports_external_texture_copies = adapter
            .get_downlevel_capabilities()
            .flags
            .contains(wgpu::DownlevelFlags::UNRESTRICTED_EXTERNAL_TEXTURE_COPIES);

        Ok(Self {
            instance,
            adapter,
            device,
            queue,
            texture_format,
            fullscreen_quad,
            linear_sampler,
            nearest_sampler,
            texture_sampler_bind_group_layout,
            blit_pipeline_layout,
            blit_pipeline,
            blit_pipeline_srgb,
            supports_external_texture_copies,
            #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
            gl_canvas,
            #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
            gl_surface: RefCell::new(None),
        })
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    async fn acquire_device() -> Result<
        (
            wgpu::Instance,
            wgpu::Adapter,
            wgpu::Device,
            wgpu::Queue,
            Option<web_sys::HtmlCanvasElement>,
        ),
        GpuError,
    > {
        let instance = wgpu::util::new_instance_with_webgpu_detection(
            wgpu::InstanceDescriptor::new_without_display_handle(),
        )
        .await;

        match Self::try_request_device(&instance, None).await {
            Ok((adapter, device, queue)) => return Ok((instance, adapter, device, queue, None)),
            Err(_) => {}
        }

        let (gl_instance, adapter, device, queue, canvas) = Self::try_gl_fallback().await?;
        Ok((gl_instance, adapter, device, queue, Some(canvas)))
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    fn native_default_instance_descriptor() -> wgpu::InstanceDescriptor {
        let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
        #[cfg(target_os = "windows")]
        {
            // Native Windows hosts have no OpenGL fallback (`try_gl_fallback`
            // returns `AdapterUnavailable`), and probing WGL (`opengl32.dll`)
            // triggers AMD `atig6pxx.dll`'s modal `LoadLibrary failed with
            // error 126` dialog on headless, Remote Desktop, or hybrid-GPU
            // Windows hosts where no display is attached to the AMD adapter.
            descriptor.backends = wgpu::Backends::DX12 | wgpu::Backends::VULKAN;
        }
        descriptor
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    async fn acquire_device()
    -> Result<(wgpu::Instance, wgpu::Adapter, wgpu::Device, wgpu::Queue), GpuError> {
        let instance = wgpu::util::new_instance_with_webgpu_detection(
            Self::native_default_instance_descriptor(),
        )
        .await;

        match Self::try_request_device(&instance, None).await {
            Ok((adapter, device, queue)) => return Ok((instance, adapter, device, queue)),
            Err(_) => {}
        }

        Self::try_gl_fallback().await
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    async fn try_gl_fallback() -> Result<
        (
            wgpu::Instance,
            wgpu::Adapter,
            wgpu::Device,
            wgpu::Queue,
            web_sys::HtmlCanvasElement,
        ),
        GpuError,
    > {
        let mut gl_desc = wgpu::InstanceDescriptor::new_without_display_handle();
        gl_desc.backends = wgpu::Backends::GL;
        gl_desc.display = Some(Box::new(WebDisplay));
        let gl_instance = wgpu::Instance::new(gl_desc);

        let document = web_sys::window()
            .and_then(|w| w.document())
            .ok_or(GpuError::AdapterUnavailable)?;
        let canvas: web_sys::HtmlCanvasElement = document
            .create_element("canvas")
            .map_err(|_| GpuError::AdapterUnavailable)?
            .unchecked_into();
        canvas.set_width(1);
        canvas.set_height(1);
        let surface = gl_instance.create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone()))?;

        let (adapter, device, queue) =
            Self::try_request_device(&gl_instance, Some(&surface)).await?;
        Ok((gl_instance, adapter, device, queue, canvas))
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    async fn try_gl_fallback()
    -> Result<(wgpu::Instance, wgpu::Adapter, wgpu::Device, wgpu::Queue), GpuError> {
        Err(GpuError::AdapterUnavailable)
    }

    /// Builds the exact device contract used by every native shell backend.
    /// Platform interop adapters may extend the HAL open callback, but must not
    /// silently request a second or differently-configured logical device.
    pub fn native_device_descriptor(adapter: &wgpu::Adapter) -> wgpu::DeviceDescriptor<'static> {
        let adapter_limits = adapter.limits();
        let mut required_limits =
            wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter_limits.clone());
        // Request only capabilities exposed by the adapter. Some WebView
        // WebGPU adapters report zero dynamic storage-buffer bindings; asking
        // for one makes device creation fail before the compositor can start.
        required_limits.max_dynamic_storage_buffers_per_pipeline_layout =
            adapter_limits.max_dynamic_storage_buffers_per_pipeline_layout;
        required_limits.max_storage_buffers_per_shader_stage =
            adapter_limits.max_storage_buffers_per_shader_stage;
        required_limits.max_storage_buffer_binding_size =
            adapter_limits.max_storage_buffer_binding_size;
        required_limits.max_compute_workgroup_storage_size =
            adapter_limits.max_compute_workgroup_storage_size;
        required_limits.max_compute_invocations_per_workgroup =
            adapter_limits.max_compute_invocations_per_workgroup;
        required_limits.max_compute_workgroup_size_x = adapter_limits.max_compute_workgroup_size_x;
        required_limits.max_compute_workgroup_size_y = adapter_limits.max_compute_workgroup_size_y;
        required_limits.max_compute_workgroup_size_z = adapter_limits.max_compute_workgroup_size_z;
        required_limits.max_compute_workgroups_per_dimension =
            adapter_limits.max_compute_workgroups_per_dimension;

        let required_features = wgpu::Features::empty();
        #[cfg(target_os = "windows")]
        let required_features = required_features
            | (adapter.features()
                & (wgpu::Features::TEXTURE_FORMAT_16BIT_NORM
                    | wgpu::Features::TEXTURE_FORMAT_NV12
                    | wgpu::Features::TEXTURE_FORMAT_P010));

        wgpu::DeviceDescriptor {
            label: Some("gpu-device"),
            required_features,
            required_limits,
            // Use smaller suballocator memory blocks (8-64 MiB device / 4-32 MiB
            // host on DX12/Vulkan) so transient 8K export targets release VRAM
            // back to the OS immediately when trimmed instead of remaining
            // pinned inside 256 MiB heaps alongside small preview resources.
            memory_hints: wgpu::MemoryHints::MemoryUsage,
            experimental_features: wgpu::ExperimentalFeatures::disabled(),
            trace: wgpu::Trace::Off,
        }
    }

    async fn try_request_device(
        instance: &wgpu::Instance,
        compatible_surface: Option<&wgpu::Surface<'_>>,
    ) -> Result<(wgpu::Adapter, wgpu::Device, wgpu::Queue), GpuError> {
        #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
        let power_preference = wgpu::PowerPreference::None;
        #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
        let power_preference = wgpu::PowerPreference::HighPerformance;
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                power_preference,
                compatible_surface,
                force_fallback_adapter: false,
            })
            .await
            .map_err(|_| GpuError::AdapterUnavailable)?;

        let descriptor = Self::native_device_descriptor(&adapter);
        let (device, queue) = adapter.request_device(&descriptor).await?;

        Ok((adapter, device, queue))
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    pub async fn create_instance() -> wgpu::Instance {
        #[cfg(target_os = "windows")]
        {
            let instance = Self::create_windows_dx12_instance().await;
            if instance
                .request_adapter(&wgpu::RequestAdapterOptions::default())
                .await
                .is_ok()
            {
                return instance;
            }
        }
        wgpu::util::new_instance_with_webgpu_detection(Self::native_default_instance_descriptor())
            .await
    }

    #[cfg(target_os = "windows")]
    async fn create_windows_dx12_instance_with_compiler(
        shader_compiler: wgpu::Dx12Compiler,
    ) -> wgpu::Instance {
        let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
        descriptor.backends = wgpu::Backends::DX12;
        descriptor.backend_options.dx12.shader_compiler = shader_compiler;
        wgpu::util::new_instance_with_webgpu_detection(descriptor).await
    }

    #[cfg(target_os = "windows")]
    async fn create_windows_dx12_instance() -> wgpu::Instance {
        // Naga's workgroup-uniform loads in compute kernels prefer DXC, but
        // `wgpu-hal`'s `Auto` mode aborts DX12 backend initialization instead
        // of falling back to FXC when a dynamic `dxcompiler.dll` on PATH fails
        // `IDxcCompiler3` creation. Retry with FXC when `Auto` exposes no
        // DX12 adapters.
        let auto_instance =
            Self::create_windows_dx12_instance_with_compiler(wgpu::Dx12Compiler::Auto).await;
        if !auto_instance
            .enumerate_adapters(wgpu::Backends::DX12)
            .await
            .is_empty()
        {
            return auto_instance;
        }
        Self::create_windows_dx12_instance_with_compiler(wgpu::Dx12Compiler::Fxc).await
    }

    #[cfg(target_os = "windows")]
    fn dx12_adapter_luid(adapter: &wgpu::Adapter) -> Option<u64> {
        // SAFETY: `adapter` is live for this call; `as_hal::<wgpu::hal::dx12::Api>()`
        // borrows the underlying DXGI adapter for the lifetime of the guard.
        let guard = unsafe { adapter.as_hal::<wgpu::hal::dx12::Api>() };
        let hal_adapter = guard.as_ref()?;
        // SAFETY: `GetDesc1` reads immutable DXGI adapter metadata into a stack struct.
        let desc = unsafe { hal_adapter.as_raw().GetDesc1() }.ok()?;
        Some((desc.AdapterLuid.LowPart as u64) | ((desc.AdapterLuid.HighPart as u32 as u64) << 32))
    }

    /// Creates a Windows DX12 native context aligned to `preferred_luid` when that
    /// hardware adapter is present (matching WebView2's `RenderAdapterLUID` on
    /// hybrid iGPU+dGPU machines so TextureStream presentation stays zero-copy
    /// without a second device or CPU readback). Falls back to the default
    /// high-performance DX12 adapter when `preferred_luid` is `None` or absent.
    #[cfg(target_os = "windows")]
    pub async fn new_native_with_preferred_luid(
        preferred_luid: Option<u64>,
    ) -> Result<Self, GpuError> {
        let dx12_instance = Self::create_windows_dx12_instance().await;
        if let Some(target_luid) = preferred_luid {
            let adapters = dx12_instance.enumerate_adapters(wgpu::Backends::DX12).await;
            if let Some(adapter) = adapters.into_iter().find(|adapter| {
                adapter.get_info().device_type != wgpu::DeviceType::Cpu
                    && Self::dx12_adapter_luid(adapter) == Some(target_luid)
            }) {
                let descriptor = Self::native_device_descriptor(&adapter);
                if let Ok((device, queue)) = adapter.request_device(&descriptor).await {
                    let info = adapter.get_info();
                    eprintln!(
                        "[gpu] matched preferred DX12 adapter LUID 0x{target_luid:016X}: {} (vendor=0x{:04X}, device=0x{:04X})",
                        info.name, info.vendor, info.device
                    );
                    return Ok(Self::build_native(dx12_instance, adapter, device, queue));
                }
            }
        }
        if let Ok((adapter, device, queue)) = Self::try_request_device(&dx12_instance, None).await {
            return Ok(Self::build_native(dx12_instance, adapter, device, queue));
        }
        let instance = wgpu::util::new_instance_with_webgpu_detection(
            Self::native_default_instance_descriptor(),
        )
        .await;
        Self::new_with_instance_and_surface(instance, None).await
    }

    /// Creates a native context preferring DX12 on Windows in a single adapter
    /// request, avoiding a redundant probe `request_adapter` before device
    /// creation.
    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    pub async fn new_native() -> Result<Self, GpuError> {
        #[cfg(target_os = "windows")]
        {
            return Self::new_native_with_preferred_luid(None).await;
        }
        #[cfg(not(target_os = "windows"))]
        {
            let instance = wgpu::util::new_instance_with_webgpu_detection(
                wgpu::InstanceDescriptor::new_without_display_handle(),
            )
            .await;
            Self::new_with_instance_and_surface(instance, None).await
        }
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    pub async fn new_with_instance_and_surface(
        instance: wgpu::Instance,
        compatible_surface: Option<&wgpu::Surface<'_>>,
    ) -> Result<Self, GpuError> {
        let (adapter, device, queue) =
            Self::try_request_device(&instance, compatible_surface).await?;
        Ok(Self::build_native(instance, adapter, device, queue))
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    pub fn from_native_parts(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Self {
        Self::build_native(instance, adapter, device, queue)
    }

    #[cfg(not(all(feature = "wasm", target_arch = "wasm32")))]
    fn build_native(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Self {
        let texture_format = if adapter.get_info().backend == wgpu::Backend::Gl {
            wgpu::TextureFormat::Rgba8Unorm
        } else {
            wgpu::TextureFormat::Bgra8Unorm
        };
        let fullscreen_quad = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("gpu-fullscreen-quad-buffer"),
            contents: bytemuck::cast_slice(&FULLSCREEN_QUAD_POSITIONS),
            usage: wgpu::BufferUsages::VERTEX,
        });
        let linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("gpu-linear-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let nearest_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("gpu-nearest-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let texture_sampler_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("gpu-texture-sampler-bind-group-layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            multisampled: false,
                            view_dimension: wgpu::TextureViewDimension::D2,
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
        let vertex_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-fullscreen-shader"),
            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
        });
        let blit_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-blit-shader"),
            source: wgpu::ShaderSource::Wgsl(BLIT_SHADER_SOURCE.into()),
        });
        let blit_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("gpu-blit-pipeline-layout"),
            bind_group_layouts: &[Some(&texture_sampler_bind_group_layout)],
            immediate_size: 0,
        });
        let blit_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("gpu-blit-pipeline"),
            layout: Some(&blit_pipeline_layout),
            vertex: wgpu::VertexState {
                module: &vertex_shader_module,
                entry_point: Some("vertex_main"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &blit_shader_module,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: texture_format,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let blit_pipeline_srgb = OnceLock::new();
        let supports_external_texture_copies = adapter
            .get_downlevel_capabilities()
            .flags
            .contains(wgpu::DownlevelFlags::UNRESTRICTED_EXTERNAL_TEXTURE_COPIES);

        Self {
            instance,
            adapter,
            device,
            queue,
            texture_format,
            fullscreen_quad,
            linear_sampler,
            nearest_sampler,
            texture_sampler_bind_group_layout,
            blit_pipeline_layout,
            blit_pipeline,
            blit_pipeline_srgb,
            supports_external_texture_copies,
        }
    }

    pub fn create_intermediate_texture(
        &self,
        width: u32,
        height: u32,
        label: &'static str,
    ) -> wgpu::Texture {
        self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
    }

    pub fn create_render_texture(
        &self,
        width: u32,
        height: u32,
        label: &'static str,
    ) -> wgpu::Texture {
        self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: self.texture_format,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
    }

    pub fn instance(&self) -> &wgpu::Instance {
        &self.instance
    }

    pub fn adapter(&self) -> &wgpu::Adapter {
        &self.adapter
    }

    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    pub fn backend(&self) -> wgpu::Backend {
        self.adapter.get_info().backend
    }

    #[cfg(target_os = "windows")]
    pub fn d3d12_adapter_luid(&self) -> Option<u64> {
        let guard = unsafe { self.device.as_hal::<wgpu::hal::dx12::Api>() };
        let device = guard.as_ref()?;
        let luid = unsafe { device.raw_device().GetAdapterLuid() };
        Some((luid.LowPart as u64) | ((luid.HighPart as u32 as u64) << 32))
    }

    pub fn texture_format(&self) -> wgpu::TextureFormat {
        self.texture_format
    }

    pub fn fullscreen_quad(&self) -> &wgpu::Buffer {
        &self.fullscreen_quad
    }

    pub fn linear_sampler(&self) -> &wgpu::Sampler {
        &self.linear_sampler
    }

    pub fn nearest_sampler(&self) -> &wgpu::Sampler {
        &self.nearest_sampler
    }

    pub fn texture_sampler_bind_group_layout(&self) -> &wgpu::BindGroupLayout {
        &self.texture_sampler_bind_group_layout
    }

    fn srgb_surface_format(&self) -> Option<wgpu::TextureFormat> {
        match self.texture_format {
            wgpu::TextureFormat::Rgba8Unorm => Some(wgpu::TextureFormat::Rgba8UnormSrgb),
            wgpu::TextureFormat::Bgra8Unorm => Some(wgpu::TextureFormat::Bgra8UnormSrgb),
            _ => None,
        }
    }

    fn blit_pipeline_srgb(&self) -> Option<&wgpu::RenderPipeline> {
        self.blit_pipeline_srgb
            .get_or_init(|| {
                let fmt = self.srgb_surface_format()?;
                let vertex_shader_module =
                    self.device
                        .create_shader_module(wgpu::ShaderModuleDescriptor {
                            label: Some("gpu-fullscreen-shader"),
                            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
                        });
                let blit_shader_module =
                    self.device
                        .create_shader_module(wgpu::ShaderModuleDescriptor {
                            label: Some("gpu-blit-shader"),
                            source: wgpu::ShaderSource::Wgsl(BLIT_SHADER_SOURCE.into()),
                        });
                Some(
                    self.device
                        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                            label: Some("gpu-blit-pipeline-srgb"),
                            layout: Some(&self.blit_pipeline_layout),
                            vertex: wgpu::VertexState {
                                module: &vertex_shader_module,
                                entry_point: Some("vertex_main"),
                                buffers: &[wgpu::VertexBufferLayout {
                                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                                    step_mode: wgpu::VertexStepMode::Vertex,
                                    attributes: &[wgpu::VertexAttribute {
                                        format: wgpu::VertexFormat::Float32x2,
                                        offset: 0,
                                        shader_location: 0,
                                    }],
                                }],
                                compilation_options: wgpu::PipelineCompilationOptions::default(),
                            },
                            fragment: Some(wgpu::FragmentState {
                                module: &blit_shader_module,
                                entry_point: Some("fragment_main"),
                                targets: &[Some(wgpu::ColorTargetState {
                                    format: fmt,
                                    blend: None,
                                    write_mask: wgpu::ColorWrites::ALL,
                                })],
                                compilation_options: wgpu::PipelineCompilationOptions::default(),
                            }),
                            primitive: wgpu::PrimitiveState::default(),
                            depth_stencil: None,
                            multisample: wgpu::MultisampleState::default(),
                            multiview_mask: None,
                            cache: None,
                        }),
                )
            })
            .as_ref()
    }

    pub fn blit_pipeline(&self) -> &wgpu::RenderPipeline {
        &self.blit_pipeline
    }

    /// Whether the GPU backend can render to arbitrary canvas surfaces.
    /// True for WebGPU, false for WebGL which can only surface-render to
    /// the specific canvas its GL context was originally created on.
    pub fn supports_surface_rendering(&self) -> bool {
        self.supports_external_texture_copies
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn gl_canvas(&self) -> Option<&web_sys::HtmlCanvasElement> {
        self.gl_canvas.as_ref()
    }

    #[cfg(target_vendor = "apple")]
    pub fn metal_device_ptr(&self) -> *mut std::ffi::c_void {
        use objc2::runtime::ProtocolObject;
        use objc2_metal::MTLDevice;

        let guard = unsafe { self.device.as_hal::<wgpu::hal::metal::Api>() };
        let hal_device = guard.as_ref().expect("Metal backend not available");
        let mtl_device: &ProtocolObject<dyn MTLDevice> = hal_device.raw_device();
        mtl_device as *const _ as *mut std::ffi::c_void
    }

    #[cfg(target_vendor = "apple")]
    pub unsafe fn import_metal_texture(
        &self,
        mtl_texture_ptr: *mut std::ffi::c_void,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        use objc2::rc::Retained;
        use objc2::runtime::ProtocolObject;
        use objc2_metal::{MTLTexture, MTLTextureType};

        let raw = mtl_texture_ptr as *mut ProtocolObject<dyn MTLTexture>;
        let retained =
            unsafe { Retained::retain(raw) }.expect("MTLTexture pointer must not be null");

        let hal_texture = unsafe {
            wgpu::hal::metal::Device::texture_from_raw(
                retained,
                wgpu::TextureFormat::Bgra8Unorm,
                MTLTextureType::Type2D,
                1,
                1,
                wgpu_hal::CopyExtent {
                    width,
                    height,
                    depth: 1,
                },
            )
        };

        let desc = wgpu::TextureDescriptor {
            label: Some("video-frame-zero-copy"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Bgra8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        };

        unsafe {
            self.device
                .create_texture_from_hal::<wgpu::hal::metal::Api>(hal_texture, &desc)
        }
    }

    #[cfg(target_os = "windows")]
    /// Wrap a planar allocation from this host device without splitting or
    /// copying its planes. Select a decoded picture with per-plane array views.
    ///
    /// # Safety
    /// The producer must hand this resource over in COMMON state and retain
    /// exclusive ownership until the consumer finishes all queued reads and
    /// returns it to COMMON. COM ownership alone does not prevent DPB reuse.
    pub unsafe fn import_d3d12_planar_texture(
        &self,
        resource: windows::Win32::Graphics::Direct3D12::ID3D12Resource,
    ) -> Result<wgpu::Texture, String> {
        use windows::Win32::Graphics::Direct3D12::{
            D3D12_RESOURCE_DIMENSION_TEXTURE2D, D3D12_RESOURCE_FLAG_DENY_SHADER_RESOURCE,
            ID3D12Device,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_FORMAT_P010};
        use windows::core::Interface;

        // SAFETY: wgpu owns the live device; the returned HAL guard prevents
        // concurrent device destruction while inspecting its native identity.
        let guard = unsafe { self.device.as_hal::<wgpu::hal::dx12::Api>() };
        let hal = guard.as_ref().ok_or("planar import requires D3D12")?;
        let mut owner: Option<ID3D12Device> = None;
        // SAFETY: resource is an owned COM reference; both output structures
        // have their documented types and remain live for the calls.
        unsafe { resource.GetDevice(&mut owner) }
            .map_err(|error| format!("planar resource device: {error}"))?;
        let owner = owner.ok_or("planar resource has no device")?;
        if owner.as_raw() != hal.raw_device().as_raw() {
            return Err("planar resource belongs to another D3D12 device".into());
        }
        // SAFETY: resource remains owned throughout descriptor validation.
        let native = unsafe { resource.GetDesc() };
        let (format, feature) = match native.Format {
            DXGI_FORMAT_NV12 => (
                wgpu::TextureFormat::NV12,
                wgpu::Features::TEXTURE_FORMAT_NV12,
            ),
            DXGI_FORMAT_P010 => (
                wgpu::TextureFormat::P010,
                wgpu::Features::TEXTURE_FORMAT_P010,
            ),
            _ => return Err("planar import requires NV12 or P010".into()),
        };
        if !self.device.features().contains(feature) {
            return Err(format!("device did not enable {format:?} textures"));
        }
        let width = u32::try_from(native.Width).map_err(|_| "planar width overflows u32")?;
        if native.Dimension != D3D12_RESOURCE_DIMENSION_TEXTURE2D
            || native
                .Flags
                .contains(D3D12_RESOURCE_FLAG_DENY_SHADER_RESOURCE)
            || native.MipLevels != 1
            || native.SampleDesc.Count != 1
            || width == 0
            || native.Height == 0
            || width % 2 != 0
            || native.Height % 2 != 0
            || native.DepthOrArraySize == 0
            || width > self.device.limits().max_texture_dimension_2d
            || native.Height > self.device.limits().max_texture_dimension_2d
            || u32::from(native.DepthOrArraySize) > self.device.limits().max_texture_array_layers
        {
            return Err("invalid planar texture dimensions, samples or mip count".into());
        }
        let size = wgpu::Extent3d {
            width,
            height: native.Height,
            depth_or_array_layers: u32::from(native.DepthOrArraySize),
        };
        // SAFETY: native format/extent/device match the descriptor. The caller
        // owns producer/consumer ordering under the function's safety contract.
        let raw = unsafe {
            wgpu::hal::dx12::Device::texture_from_raw(
                resource,
                format,
                wgpu::TextureDimension::D2,
                size,
                1,
                1,
            )
        };
        // SAFETY: the HAL texture above was validated against this device.
        Ok(unsafe {
            self.device.create_texture_from_hal::<wgpu::hal::dx12::Api>(
                raw,
                &wgpu::TextureDescriptor {
                    label: Some("native-planar-allocation"),
                    size,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                },
            )
        })
    }

    #[cfg(target_os = "windows")]
    pub unsafe fn import_d3d12_shared_texture_with_format(
        &self,
        shared_handle: *mut std::ffi::c_void,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
    ) -> Result<wgpu::Texture, String> {
        // SAFETY: caller upholds the NT handle validity and lifetime invariants.
        unsafe {
            self.import_d3d12_shared_texture_with_usage(
                shared_handle,
                width,
                height,
                format,
                wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_DST
                    | wgpu::TextureUsages::COPY_SRC,
            )
        }
    }

    /// Import an NT-shared D3D11 render target (`D3D11_BIND_RENDER_TARGET`) on
    /// the same physical adapter LUID with `RENDER_ATTACHMENT` usage so the
    /// compositor can draw directly into it without an intermediate SDR copy.
    ///
    /// # Safety
    ///
    /// `shared_handle` must be a live Windows NT shared handle created with
    /// `D3D11_BIND_RENDER_TARGET` on the same physical adapter LUID and remain
    /// open for the duration of this call; external GPU synchronization across
    /// D3D12 and D3D11 is owned by the caller.
    #[cfg(target_os = "windows")]
    pub unsafe fn import_d3d12_shared_render_target_with_format(
        &self,
        shared_handle: *mut std::ffi::c_void,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
    ) -> Result<wgpu::Texture, String> {
        // SAFETY: caller guarantees `shared_handle` is a live NT shared handle
        // created with `D3D11_BIND_RENDER_TARGET` on the same adapter LUID.
        unsafe {
            self.import_d3d12_shared_texture_with_usage(
                shared_handle,
                width,
                height,
                format,
                wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_DST
                    | wgpu::TextureUsages::COPY_SRC,
            )
        }
    }

    #[cfg(target_os = "windows")]
    unsafe fn import_d3d12_shared_texture_with_usage(
        &self,
        shared_handle: *mut std::ffi::c_void,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        usage: wgpu::TextureUsages,
    ) -> Result<wgpu::Texture, String> {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Graphics::Direct3D12::ID3D12Resource;

        // SAFETY: reading the live HAL DX12 device guard to open a same-adapter handle.
        let guard = unsafe { self.device.as_hal::<wgpu::hal::dx12::Api>() };
        let hal_device = guard.as_ref().ok_or("wgpu is not using D3D12 backend")?;
        let mut resource: Option<ID3D12Resource> = None;
        // SAFETY: `shared_handle` is a live NT handle valid for this call.
        unsafe {
            hal_device
                .raw_device()
                .OpenSharedHandle(HANDLE(shared_handle), &mut resource)
                .map_err(|error| format!("OpenSharedHandle: {error}"))?;
        }
        let resource = resource.ok_or("OpenSharedHandle returned null resource")?;
        let extent = wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        // SAFETY: `resource` is an owned D3D12 resource opened on this device with matching extent/format.
        let hal_texture = unsafe {
            wgpu::hal::dx12::Device::texture_from_raw(
                resource,
                format,
                wgpu::TextureDimension::D2,
                extent,
                1,
                1,
            )
        };
        let descriptor = wgpu::TextureDescriptor {
            label: Some("native-codec-d3d11-shared-texture"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        };
        // SAFETY: `hal_texture` matches `descriptor` and belongs to `self.device`.
        Ok(unsafe {
            self.device
                .create_texture_from_hal::<wgpu::hal::dx12::Api>(hal_texture, &descriptor)
        })
    }

    pub fn render_texture_to_surface(
        &self,
        texture: &wgpu::Texture,
        surface: &wgpu::Surface<'_>,
        surface_format: wgpu::TextureFormat,
    ) -> Result<(), GpuError> {
        let surface_texture = self.acquire_surface_texture(surface)?;
        let target_view = surface_texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("gpu-surface-blit-encoder"),
            });
        self.encode_texture_blit_to_surface_view(
            &mut encoder,
            texture,
            &target_view,
            surface_format,
            "gpu-surface-blit",
        );
        self.queue.submit([encoder.finish()]);
        surface_texture.present();
        Ok(())
    }

    pub fn present_texture_to_surface(
        &self,
        texture: &wgpu::Texture,
        surface: &wgpu::Surface<'_>,
    ) -> Result<(), GpuError> {
        let surface_texture = self.acquire_surface_texture(surface)?;
        let target_view = surface_texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("gpu-surface-blit-encoder"),
            });
        self.encode_texture_blit_to_view(&mut encoder, texture, &target_view, "gpu-surface-blit");
        self.queue.submit([encoder.finish()]);
        surface_texture.present();
        Ok(())
    }

    pub fn configure_surface(
        &self,
        surface: &wgpu::Surface<'_>,
        width: u32,
        height: u32,
    ) -> Result<wgpu::TextureFormat, GpuError> {
        self.configure_surface_with_alpha(surface, width, height, None)
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn configure_transparent_surface(
        &self,
        surface: &wgpu::Surface<'_>,
        width: u32,
        height: u32,
    ) -> Result<wgpu::TextureFormat, GpuError> {
        // wgpu's browser backend accepts premultiplied alpha even though its
        // surface capabilities only advertise Opaque.
        let alpha = (self.backend() == wgpu::Backend::BrowserWebGpu)
            .then_some(wgpu::CompositeAlphaMode::PreMultiplied);
        self.configure_surface_with_alpha(surface, width, height, alpha)
    }

    fn configure_surface_with_alpha(
        &self,
        surface: &wgpu::Surface<'_>,
        width: u32,
        height: u32,
        alpha: Option<wgpu::CompositeAlphaMode>,
    ) -> Result<wgpu::TextureFormat, GpuError> {
        let caps = surface.get_capabilities(&self.adapter);
        let format = if caps.formats.contains(&self.texture_format) {
            self.texture_format
        } else if self.srgb_surface_format().is_some()
            && caps.formats.contains(&wgpu::TextureFormat::Rgba8UnormSrgb)
        {
            wgpu::TextureFormat::Rgba8UnormSrgb
        } else if !caps.formats.is_empty() {
            caps.formats[0]
        } else {
            return Err(GpuError::UnsupportedSurfaceFormat);
        };
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width,
            height,
            present_mode: wgpu::PresentMode::Fifo,
            alpha_mode: alpha.unwrap_or_else(|| {
                caps.alpha_modes
                    .iter()
                    .copied()
                    .find(|m| *m == wgpu::CompositeAlphaMode::PreMultiplied)
                    .or_else(|| {
                        caps.alpha_modes
                            .iter()
                            .copied()
                            .find(|m| *m == wgpu::CompositeAlphaMode::PostMultiplied)
                    })
                    .or_else(|| {
                        caps.alpha_modes
                            .iter()
                            .copied()
                            .find(|m| *m == wgpu::CompositeAlphaMode::Auto)
                    })
                    .or_else(|| caps.alpha_modes.first().copied())
                    .unwrap_or(wgpu::CompositeAlphaMode::Auto)
            }),
            view_formats: vec![],
            desired_maximum_frame_latency: 2,
        };
        surface.configure(&self.device, &config);
        Ok(format)
    }

    pub fn acquire_surface_texture(
        &self,
        surface: &wgpu::Surface<'_>,
    ) -> Result<wgpu::SurfaceTexture, GpuError> {
        match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(surface_texture)
            | wgpu::CurrentSurfaceTexture::Suboptimal(surface_texture) => Ok(surface_texture),
            wgpu::CurrentSurfaceTexture::Timeout
            | wgpu::CurrentSurfaceTexture::Occluded
            | wgpu::CurrentSurfaceTexture::Outdated
            | wgpu::CurrentSurfaceTexture::Lost
            | wgpu::CurrentSurfaceTexture::Validation => Err(GpuError::UnsupportedSurfaceFormat),
        }
    }

    pub fn encode_texture_blit_to_view(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        label: &'static str,
    ) {
        self.encode_blit_with_pipeline(
            encoder,
            texture,
            target_view,
            &self.blit_pipeline,
            label,
            None,
        );
    }

    /// Draw into a top-left viewport while clearing the complete attachment.
    /// Callers guarantee a positive viewport fitting within the target view.
    /// This reuses the ordinary output pass; it adds no padding-copy pass.
    pub fn encode_texture_blit_to_viewport(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        width: u32,
        height: u32,
        label: &'static str,
    ) {
        self.encode_blit_with_pipeline(
            encoder,
            texture,
            target_view,
            &self.blit_pipeline,
            label,
            Some((width, height)),
        );
    }

    pub fn encode_texture_blit_to_surface_view(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        surface_format: wgpu::TextureFormat,
        label: &'static str,
    ) {
        let pipeline = if surface_format != self.texture_format {
            self.blit_pipeline_srgb().unwrap_or(&self.blit_pipeline)
        } else {
            &self.blit_pipeline
        };
        self.encode_blit_with_pipeline(encoder, texture, target_view, pipeline, label, None);
    }

    fn encode_blit_with_pipeline(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        pipeline: &wgpu::RenderPipeline,
        label: &'static str,
        viewport: Option<(u32, u32)>,
    ) {
        let source_view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("gpu-blit-bind-group"),
            layout: &self.texture_sampler_bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&source_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                },
            ],
        });

        let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some(label),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target_view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
        if let Some((width, height)) = viewport {
            render_pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.0, 1.0);
        }
        render_pass.set_pipeline(pipeline);
        render_pass.set_vertex_buffer(0, self.fullscreen_quad.slice(..));
        render_pass.set_bind_group(0, &bind_group, &[]);
        render_pass.draw(0..6, 0..1);
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn import_offscreen_canvas_texture(
        &self,
        canvas: &wgpu::web_sys::OffscreenCanvas,
        width: u32,
        height: u32,
        label: &'static str,
    ) -> wgpu::Texture {
        let texture = self.create_render_texture(width, height, label);

        if self.supports_external_texture_copies {
            self.queue.copy_external_image_to_texture(
                &wgpu::CopyExternalImageSourceInfo {
                    source: wgpu::ExternalImageSource::OffscreenCanvas(canvas.clone()),
                    origin: wgpu::Origin2d::ZERO,
                    flip_y: false,
                },
                wgpu::CopyExternalImageDestInfo {
                    texture: &texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                    color_space: wgpu::PredefinedColorSpace::Srgb,
                    premultiplied_alpha: false,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        } else {
            let ctx: web_sys::OffscreenCanvasRenderingContext2d = canvas
                .get_context("2d")
                .ok()
                .flatten()
                .expect("Failed to get 2d context for texture import")
                .unchecked_into();
            let image_data = ctx
                .get_image_data(
                    0.into(),
                    0.into(),
                    (width as i32).into(),
                    (height as i32).into(),
                )
                .expect("Failed to read pixel data from canvas");
            let rgba_bytes = image_data.data();

            let pixel_bytes = if self.texture_format == wgpu::TextureFormat::Bgra8Unorm {
                let mut bytes = rgba_bytes.to_vec();
                for pixel in bytes.chunks_exact_mut(4) {
                    pixel.swap(0, 2);
                }
                bytes
            } else {
                rgba_bytes.to_vec()
            };

            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &pixel_bytes,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(width * 4),
                    rows_per_image: Some(height),
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        }

        texture
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn import_video_frame_texture(
        &self,
        video_frame: &web_sys::VideoFrame,
        width: u32,
        height: u32,
        label: &'static str,
    ) -> Result<wgpu::Texture, wasm_bindgen::JsValue> {
        if width == 0
            || height == 0
            || video_frame.display_width() == 0
            || video_frame.display_height() == 0
        {
            return Err(wasm_bindgen::JsValue::from_str(
                "VideoFrame texture dimensions must be positive",
            ));
        }
        let texture = self.create_render_texture(width, height, label);

        // GPU-copy path: VideoFrame → GPU texture via copyExternalImageToTexture.
        // This copies pixels within GPU memory; it is not a zero-copy import.
        // The cloned VideoFrame is kept alive via a JsValue reference until the NEXT
        // frame, then closed — gives the GPU a full frame to read before releasing
        // the decoder's buffer. No sync flush, no early close, no GC warning.
        #[cfg(web_sys_unstable_apis)]
        if self.supports_external_texture_copies {
            // Close the previous frame's clone (GPU has had a full frame to process it)
            PENDING_VF_CLOSE.with(|cell| {
                if let Some(prev) = cell.borrow_mut().take() {
                    prev.close();
                }
            });

            let vf_clone = video_frame.clone()?;
            // Keep a second JsValue reference to the same JS object (cheap ref-count bump)
            let vf_for_close: web_sys::VideoFrame =
                AsRef::<wasm_bindgen::JsValue>::as_ref(&vf_clone)
                    .clone()
                    .unchecked_into();

            self.queue.copy_external_image_to_texture(
                &wgpu::CopyExternalImageSourceInfo {
                    source: wgpu::ExternalImageSource::VideoFrame(vf_clone),
                    origin: wgpu::Origin2d::ZERO,
                    flip_y: false,
                },
                wgpu::CopyExternalImageDestInfo {
                    texture: &texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                    color_space: wgpu::PredefinedColorSpace::Srgb,
                    premultiplied_alpha: false,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );

            // Store ref for deferred close on next frame
            PENDING_VF_CLOSE.with(|cell| {
                cell.borrow_mut().replace(vf_for_close);
            });
            return Ok(texture);
        }

        // Fallback (WebGL): VideoFrame → OffscreenCanvas → GPU texture
        let canvas = wgpu::web_sys::OffscreenCanvas::new(width, height)?;
        let ctx: web_sys::OffscreenCanvasRenderingContext2d = canvas
            .get_context("2d")?
            .ok_or_else(|| wasm_bindgen::JsValue::from_str("Failed to get 2d context"))?
            .unchecked_into();
        ctx.draw_image_with_video_frame_and_dw_and_dh(
            video_frame,
            0.0,
            0.0,
            width as f64,
            height as f64,
        )?;

        // Re-use the OffscreenCanvas import which tries copy_external_image first
        // (supports_external_texture_copies check), only falling back to
        // getImageData + write_texture on truly ancient WebGL backends.
        // We already created `texture` above, so drop it and let import_offscreen
        // create its own — the zero-copy ExternalImageSource::VideoFrame path
        // above already returned early when available.
        texture.destroy();
        Ok(self.import_offscreen_canvas_texture(&canvas, width, height, label))
    }

    /// Write a VideoFrame into an existing GPU texture (same dimensions required).
    /// Avoids allocating a new texture — eliminates deferred-destroy memory pressure
    /// when the caller already holds a texture of the right size.
    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn write_video_frame_to_texture(
        &self,
        video_frame: &web_sys::VideoFrame,
        texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> Result<(), wasm_bindgen::JsValue> {
        if width == 0
            || height == 0
            || video_frame.display_width() == 0
            || video_frame.display_height() == 0
        {
            return Err(wasm_bindgen::JsValue::from_str(
                "VideoFrame texture dimensions must be positive",
            ));
        }
        // Zero-copy path: same deferred-close pattern as import_video_frame_texture.
        #[cfg(web_sys_unstable_apis)]
        if self.supports_external_texture_copies {
            PENDING_VF_CLOSE.with(|cell| {
                if let Some(prev) = cell.borrow_mut().take() {
                    prev.close();
                }
            });

            let vf_clone = video_frame.clone()?;
            let vf_for_close: web_sys::VideoFrame =
                AsRef::<wasm_bindgen::JsValue>::as_ref(&vf_clone)
                    .clone()
                    .unchecked_into();

            self.queue.copy_external_image_to_texture(
                &wgpu::CopyExternalImageSourceInfo {
                    source: wgpu::ExternalImageSource::VideoFrame(vf_clone),
                    origin: wgpu::Origin2d::ZERO,
                    flip_y: false,
                },
                wgpu::CopyExternalImageDestInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                    color_space: wgpu::PredefinedColorSpace::Srgb,
                    premultiplied_alpha: false,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );

            PENDING_VF_CLOSE.with(|cell| {
                cell.borrow_mut().replace(vf_for_close);
            });
            return Ok(());
        }

        // Fallback (WebGL): VideoFrame → OffscreenCanvas → write_texture
        let canvas = wgpu::web_sys::OffscreenCanvas::new(width, height)?;
        let ctx: web_sys::OffscreenCanvasRenderingContext2d = canvas
            .get_context("2d")?
            .ok_or_else(|| wasm_bindgen::JsValue::from_str("Failed to get 2d context"))?
            .unchecked_into();
        ctx.draw_image_with_video_frame_and_dw_and_dh(
            video_frame,
            0.0,
            0.0,
            width as f64,
            height as f64,
        )?;
        self.write_canvas_to_texture(&canvas, texture, width, height);
        Ok(())
    }

    /// Write an OffscreenCanvas into an existing GPU texture.
    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn write_canvas_to_texture(
        &self,
        canvas: &wgpu::web_sys::OffscreenCanvas,
        texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) {
        if self.supports_external_texture_copies {
            self.queue.copy_external_image_to_texture(
                &wgpu::CopyExternalImageSourceInfo {
                    source: wgpu::ExternalImageSource::OffscreenCanvas(canvas.clone()),
                    origin: wgpu::Origin2d::ZERO,
                    flip_y: false,
                },
                wgpu::CopyExternalImageDestInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                    color_space: wgpu::PredefinedColorSpace::Srgb,
                    premultiplied_alpha: false,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        } else {
            let ctx: web_sys::OffscreenCanvasRenderingContext2d = canvas
                .get_context("2d")
                .ok()
                .flatten()
                .expect("Failed to get 2d context for texture import")
                .unchecked_into();
            let image_data = ctx
                .get_image_data(
                    0.into(),
                    0.into(),
                    (width as i32).into(),
                    (height as i32).into(),
                )
                .expect("Failed to read pixel data from canvas");
            let rgba_bytes = image_data.data();

            let pixel_bytes = if self.texture_format == wgpu::TextureFormat::Bgra8Unorm {
                let mut bytes = rgba_bytes.to_vec();
                for pixel in bytes.chunks_exact_mut(4) {
                    pixel.swap(0, 2);
                }
                bytes
            } else {
                rgba_bytes.to_vec()
            };

            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &pixel_bytes,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(width * 4),
                    rows_per_image: Some(height),
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn render_texture_to_offscreen_canvas(
        &self,
        texture: &wgpu::Texture,
        canvas: &wgpu::web_sys::OffscreenCanvas,
        width: u32,
        height: u32,
    ) -> Result<(), GpuError> {
        if self.supports_external_texture_copies {
            let surface = self
                .instance
                .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone()))?;
            let surface_format = self.configure_surface(&surface, width, height)?;
            return self.render_texture_to_surface(texture, &surface, surface_format);
        }

        self.render_texture_to_offscreen_canvas_via_gl_canvas(texture, canvas, width, height)
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    fn render_texture_to_offscreen_canvas_via_gl_canvas(
        &self,
        texture: &wgpu::Texture,
        canvas: &wgpu::web_sys::OffscreenCanvas,
        width: u32,
        height: u32,
    ) -> Result<(), GpuError> {
        let gl_canvas = self.render_texture_to_gl_canvas_surface(texture, width, height)?;

        let ctx: web_sys::OffscreenCanvasRenderingContext2d = canvas
            .get_context("2d")
            .ok()
            .flatten()
            .ok_or(GpuError::AdapterUnavailable)?
            .unchecked_into();
        ctx.clear_rect(0.0, 0.0, width as f64, height as f64);
        ctx.draw_image_with_html_canvas_element(gl_canvas, 0.0, 0.0)
            .map_err(|_| GpuError::AdapterUnavailable)?;

        Ok(())
    }

    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn render_texture_to_gl_canvas_surface(
        &self,
        texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> Result<&web_sys::HtmlCanvasElement, GpuError> {
        let gl_canvas = self
            .gl_canvas
            .as_ref()
            .ok_or(GpuError::AdapterUnavailable)?;

        gl_canvas.set_width(width);
        gl_canvas.set_height(height);

        let mut cached_surface = self.gl_surface.borrow_mut();
        let cached_surface = match cached_surface.as_mut() {
            Some(cached_surface) => cached_surface,
            None => {
                let surface = self
                    .instance
                    .create_surface(wgpu::SurfaceTarget::Canvas(gl_canvas.clone()))?;
                cached_surface.replace(CachedCanvasSurface {
                    surface,
                    size: (0, 0),
                });
                cached_surface
                    .as_mut()
                    .expect("gl_surface cache should exist after initialization")
            }
        };

        if cached_surface.size != (width, height) {
            let caps = cached_surface.surface.get_capabilities(&self.adapter);
            let surface_format = if caps.formats.contains(&self.texture_format) {
                self.texture_format
            } else if caps.formats.contains(&wgpu::TextureFormat::Rgba8UnormSrgb) {
                wgpu::TextureFormat::Rgba8UnormSrgb
            } else if !caps.formats.is_empty() {
                caps.formats[0]
            } else {
                return Err(GpuError::UnsupportedSurfaceFormat);
            };
            let config = wgpu::SurfaceConfiguration {
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                format: surface_format,
                width,
                height,
                present_mode: wgpu::PresentMode::Fifo,
                alpha_mode: caps
                    .alpha_modes
                    .first()
                    .copied()
                    .unwrap_or(wgpu::CompositeAlphaMode::Auto),
                view_formats: vec![],
                desired_maximum_frame_latency: 2,
            };
            cached_surface.surface.configure(&self.device, &config);
            cached_surface.size = (width, height);
        }

        let surface_texture = self.acquire_surface_texture(&cached_surface.surface)?;
        let surface_view = surface_texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());

        let caps = cached_surface.surface.get_capabilities(&self.adapter);
        let surface_format = caps.formats.first().copied().unwrap_or(self.texture_format);
        let pipeline = if surface_format != self.texture_format {
            self.blit_pipeline_srgb().unwrap_or(&self.blit_pipeline)
        } else {
            &self.blit_pipeline
        };

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("gpu-gl-canvas-blit-encoder"),
            });
        self.encode_blit_with_pipeline(
            &mut encoder,
            texture,
            &surface_view,
            pipeline,
            "gpu-gl-canvas-blit",
            None,
        );
        self.queue.submit([encoder.finish()]);
        surface_texture.present();

        Ok(gl_canvas)
    }

    /// Renders a texture to an arbitrary HTML canvas on the WebGL backend.
    ///
    /// WebGL can only surface-render to the canvas its GL context was originally created on.
    /// This method renders the texture to the GL canvas, then uses drawImage to copy the
    /// result to the target canvas — avoiding the async buffer readback issue entirely.
    ///
    /// When the surface reports `Rgba8UnormSrgb` (e.g. Android WebView) instead of
    /// our internal `Rgba8Unorm`, we use `blit_pipeline_srgb` to match the surface format.
    #[cfg(all(feature = "wasm", target_arch = "wasm32"))]
    pub fn render_texture_via_gl_canvas(
        &self,
        texture: &wgpu::Texture,
        target_canvas: &web_sys::HtmlCanvasElement,
        width: u32,
        height: u32,
    ) -> Result<(), GpuError> {
        let gl_canvas = self.render_texture_to_gl_canvas_surface(texture, width, height)?;

        let ctx: web_sys::CanvasRenderingContext2d = target_canvas
            .get_context("2d")
            .ok()
            .flatten()
            .ok_or(GpuError::AdapterUnavailable)?
            .unchecked_into();
        ctx.draw_image_with_html_canvas_element(gl_canvas, 0.0, 0.0)
            .map_err(|_| GpuError::AdapterUnavailable)?;

        Ok(())
    }
}

#[cfg(all(test, not(all(feature = "wasm", target_arch = "wasm32"))))]
mod native_instance_tests {
    use super::GpuContext;

    #[test]
    fn native_default_instance_descriptor_excludes_gl_on_windows() {
        let descriptor = GpuContext::native_default_instance_descriptor();
        #[cfg(target_os = "windows")]
        {
            assert!(
                !descriptor.backends.contains(wgpu::Backends::GL),
                "Windows native wgpu descriptor must exclude OpenGL (WGL) to avoid modal driver LoadLibrary dialogs on headless/RDP/hybrid AMD hosts"
            );
            assert!(descriptor.backends.contains(wgpu::Backends::DX12));
            assert!(descriptor.backends.contains(wgpu::Backends::VULKAN));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert!(!descriptor.backends.is_empty());
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_dx12_instance_exposes_dx12_without_initializing_gl() {
        let instance = pollster::block_on(GpuContext::create_windows_dx12_instance());
        let gl_adapters = pollster::block_on(instance.enumerate_adapters(wgpu::Backends::GL));
        assert!(
            gl_adapters.is_empty(),
            "Windows DX12 instance must never initialize WGL adapters"
        );
    }
}
