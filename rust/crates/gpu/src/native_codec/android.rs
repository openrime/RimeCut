use std::ffi::{CStr, CString};
use std::ptr::NonNull;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::interop_probe::{
    AndroidAhbDescriptor, AndroidInteropError, AndroidInteropProbe, AndroidInteropProbeInput,
    AndroidInteropUnsupportedReason, MIN_ANDROID_API_LEVEL, validate_android_interop_probe,
};
use crate::{GpuContext, wgpu};
use ash::vk;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AndroidInteropCounters {
    pub active_hardware_buffers: usize,
    pub active_vulkan_images: usize,
    pub active_vulkan_memories: usize,
    pub allocated_hardware_buffers: usize,
    pub released_hardware_buffers: usize,
    pub imported_vulkan_images: usize,
    pub failed_vulkan_imports: usize,
    pub released_vulkan_images: usize,
}

#[derive(Default)]
struct CounterLedger {
    active_hardware_buffers: AtomicUsize,
    active_vulkan_images: AtomicUsize,
    active_vulkan_memories: AtomicUsize,
    allocated_hardware_buffers: AtomicUsize,
    released_hardware_buffers: AtomicUsize,
    imported_vulkan_images: AtomicUsize,
    failed_vulkan_imports: AtomicUsize,
    released_vulkan_images: AtomicUsize,
}

static COUNTERS: CounterLedger = CounterLedger {
    active_hardware_buffers: AtomicUsize::new(0),
    active_vulkan_images: AtomicUsize::new(0),
    active_vulkan_memories: AtomicUsize::new(0),
    allocated_hardware_buffers: AtomicUsize::new(0),
    released_hardware_buffers: AtomicUsize::new(0),
    imported_vulkan_images: AtomicUsize::new(0),
    failed_vulkan_imports: AtomicUsize::new(0),
    released_vulkan_images: AtomicUsize::new(0),
};

pub fn android_interop_counters() -> AndroidInteropCounters {
    AndroidInteropCounters {
        active_hardware_buffers: COUNTERS.active_hardware_buffers.load(Ordering::Relaxed),
        active_vulkan_images: COUNTERS.active_vulkan_images.load(Ordering::Relaxed),
        active_vulkan_memories: COUNTERS.active_vulkan_memories.load(Ordering::Relaxed),
        allocated_hardware_buffers: COUNTERS.allocated_hardware_buffers.load(Ordering::Relaxed),
        released_hardware_buffers: COUNTERS.released_hardware_buffers.load(Ordering::Relaxed),
        imported_vulkan_images: COUNTERS.imported_vulkan_images.load(Ordering::Relaxed),
        failed_vulkan_imports: COUNTERS.failed_vulkan_imports.load(Ordering::Relaxed),
        released_vulkan_images: COUNTERS.released_vulkan_images.load(Ordering::Relaxed),
    }
}

struct AndroidHardwareBufferInner {
    raw: NonNull<ndk_sys::AHardwareBuffer>,
    descriptor: AndroidAhbDescriptor,
}

// AHardwareBuffer references are explicitly shareable across the GLES and
// Vulkan queues. Rust owners only expose the immutable descriptor/raw handle.
unsafe impl Send for AndroidHardwareBufferInner {}
unsafe impl Sync for AndroidHardwareBufferInner {}

#[derive(Clone)]
pub struct AndroidHardwareBuffer {
    inner: Arc<AndroidHardwareBufferInner>,
}

impl AndroidHardwareBuffer {
    pub fn allocate(descriptor: AndroidAhbDescriptor) -> Result<Self, AndroidInteropError> {
        validate_descriptor(descriptor)?;
        let native_descriptor = ndk_sys::AHardwareBuffer_Desc {
            width: descriptor.width,
            height: descriptor.height,
            layers: 1,
            format: descriptor.format.raw(),
            usage: descriptor.usage.bits(),
            stride: 0,
            rfu0: 0,
            rfu1: 0,
        };
        let mut raw = std::ptr::null_mut();
        let result = unsafe { ndk_sys::AHardwareBuffer_allocate(&native_descriptor, &mut raw) };
        let Some(raw) = NonNull::new(raw) else {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                format!("AHardwareBuffer_allocate returned {result}"),
            ));
        };
        if result != 0 {
            unsafe { ndk_sys::AHardwareBuffer_release(raw.as_ptr()) };
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                format!("AHardwareBuffer_allocate returned {result}"),
            ));
        }
        COUNTERS
            .active_hardware_buffers
            .fetch_add(1, Ordering::Relaxed);
        COUNTERS
            .allocated_hardware_buffers
            .fetch_add(1, Ordering::Relaxed);
        Ok(Self {
            inner: Arc::new(AndroidHardwareBufferInner { raw, descriptor }),
        })
    }

    /// Acquires an independent reference to a borrowed AHardwareBuffer.
    ///
    /// # Safety
    ///
    /// `raw` must point to a live AHardwareBuffer matching `descriptor` for
    /// the duration of this call. The returned owner releases exactly the
    /// reference acquired here.
    pub unsafe fn acquire_from_raw(
        raw: *mut std::ffi::c_void,
        descriptor: AndroidAhbDescriptor,
    ) -> Result<Self, AndroidInteropError> {
        validate_descriptor(descriptor)?;
        let raw = NonNull::new(raw.cast::<ndk_sys::AHardwareBuffer>()).ok_or_else(|| {
            runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                "AHardwareBuffer pointer is null".into(),
            )
        })?;
        unsafe { ndk_sys::AHardwareBuffer_acquire(raw.as_ptr()) };
        COUNTERS
            .active_hardware_buffers
            .fetch_add(1, Ordering::Relaxed);
        COUNTERS
            .allocated_hardware_buffers
            .fetch_add(1, Ordering::Relaxed);
        Ok(Self {
            inner: Arc::new(AndroidHardwareBufferInner { raw, descriptor }),
        })
    }

    pub fn descriptor(&self) -> AndroidAhbDescriptor {
        self.inner.descriptor
    }

    pub fn as_raw_ptr(&self) -> *mut std::ffi::c_void {
        self.inner.raw.as_ptr().cast()
    }

    fn raw(&self) -> *mut ndk_sys::AHardwareBuffer {
        self.inner.raw.as_ptr()
    }

    #[cfg(feature = "android-device-test")]
    pub fn fill_rgba_for_device_test(&mut self, rgba: [u8; 4]) -> Result<(), AndroidInteropError> {
        let mut described = ndk_sys::AHardwareBuffer_Desc {
            width: 0,
            height: 0,
            layers: 0,
            format: 0,
            usage: 0,
            stride: 0,
            rfu0: 0,
            rfu1: 0,
        };
        unsafe { ndk_sys::AHardwareBuffer_describe(self.raw(), &mut described) };
        let mut address = std::ptr::null_mut();
        let result = unsafe {
            ndk_sys::AHardwareBuffer_lock(
                self.raw(),
                super::AndroidAhbUsage::CPU_WRITE_RARELY.bits(),
                -1,
                std::ptr::null(),
                &mut address,
            )
        };
        if result != 0 || address.is_null() {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                format!("AHardwareBuffer_lock returned {result}"),
            ));
        }
        let row_bytes = usize::try_from(described.stride)
            .ok()
            .and_then(|stride| stride.checked_mul(4))
            .ok_or_else(|| {
                runtime_error(
                    AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                    "AHB row size overflow".into(),
                )
            })?;
        for row in 0..usize::try_from(described.height).unwrap_or(0) {
            let row_address = unsafe { address.cast::<u8>().add(row * row_bytes) };
            for column in 0..usize::try_from(described.width).unwrap_or(0) {
                unsafe {
                    std::ptr::copy_nonoverlapping(rgba.as_ptr(), row_address.add(column * 4), 4)
                };
            }
        }
        let result = unsafe { ndk_sys::AHardwareBuffer_unlock(self.raw(), std::ptr::null_mut()) };
        if result != 0 {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                format!("AHardwareBuffer_unlock returned {result}"),
            ));
        }
        Ok(())
    }
}

impl Drop for AndroidHardwareBufferInner {
    fn drop(&mut self) {
        unsafe { ndk_sys::AHardwareBuffer_release(self.raw.as_ptr()) };
        COUNTERS
            .active_hardware_buffers
            .fetch_sub(1, Ordering::Relaxed);
        COUNTERS
            .released_hardware_buffers
            .fetch_add(1, Ordering::Relaxed);
    }
}

pub struct AndroidImportedImage {
    device: ash::Device,
    image: vk::Image,
    memory: vk::DeviceMemory,
    buffer: Option<AndroidHardwareBuffer>,
    descriptor: AndroidAhbDescriptor,
    memory_type_index: u32,
    allocation_size: u64,
    ownership: AndroidImageOwnership,
    access: AndroidImageAccess,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AndroidImageOwnership {
    Foreign,
    Vulkan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AndroidImageAccess {
    Sampled,
    RenderTarget,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AndroidSynchronizationCounters {
    pub acquire_submissions: usize,
    pub release_submissions: usize,
    pub completed_submissions: usize,
    pub fence_timeouts: usize,
}

#[derive(Default)]
struct SynchronizationLedger {
    acquire_submissions: AtomicUsize,
    release_submissions: AtomicUsize,
    completed_submissions: AtomicUsize,
    fence_timeouts: AtomicUsize,
}

static SYNCHRONIZATION: SynchronizationLedger = SynchronizationLedger {
    acquire_submissions: AtomicUsize::new(0),
    release_submissions: AtomicUsize::new(0),
    completed_submissions: AtomicUsize::new(0),
    fence_timeouts: AtomicUsize::new(0),
};

pub fn android_synchronization_counters() -> AndroidSynchronizationCounters {
    AndroidSynchronizationCounters {
        acquire_submissions: SYNCHRONIZATION.acquire_submissions.load(Ordering::Relaxed),
        release_submissions: SYNCHRONIZATION.release_submissions.load(Ordering::Relaxed),
        completed_submissions: SYNCHRONIZATION
            .completed_submissions
            .load(Ordering::Relaxed),
        fence_timeouts: SYNCHRONIZATION.fence_timeouts.load(Ordering::Relaxed),
    }
}

impl AndroidImportedImage {
    pub fn import(
        context: &GpuContext,
        buffer: AndroidHardwareBuffer,
    ) -> Result<Self, AndroidInteropError> {
        Self::import_with_access(context, buffer, AndroidImageAccess::Sampled)
    }

    pub fn import_render_target(
        context: &GpuContext,
        buffer: AndroidHardwareBuffer,
    ) -> Result<Self, AndroidInteropError> {
        Self::import_with_access(context, buffer, AndroidImageAccess::RenderTarget)
    }

    fn import_with_access(
        context: &GpuContext,
        buffer: AndroidHardwareBuffer,
        access: AndroidImageAccess,
    ) -> Result<Self, AndroidInteropError> {
        let result = Self::import_inner(context, buffer, access);
        if result.is_err() {
            COUNTERS
                .failed_vulkan_imports
                .fetch_add(1, Ordering::Relaxed);
        }
        result
    }

    fn import_inner(
        context: &GpuContext,
        buffer: AndroidHardwareBuffer,
        access: AndroidImageAccess,
    ) -> Result<Self, AndroidInteropError> {
        validate_android_interop_gpu_context(context)?;
        let hal_device = unsafe { context.device().as_hal::<wgpu_hal::api::Vulkan>() }
            .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
        let raw_device = hal_device.raw_device().clone();
        let extension = ash::android::external_memory_android_hardware_buffer::Device::new(
            hal_device.shared_instance().raw_instance(),
            hal_device.raw_device(),
        );
        let mut properties = vk::AndroidHardwareBufferPropertiesANDROID::default();
        unsafe {
            extension.get_android_hardware_buffer_properties(
                buffer.raw().cast::<vk::AHardwareBuffer>(),
                &mut properties,
            )
        }
        .map_err(|error| {
            runtime_error(
                AndroidInteropUnsupportedReason::VulkanPropertyQueryFailed,
                format!("vkGetAndroidHardwareBufferPropertiesANDROID: {error:?}"),
            )
        })?;

        let descriptor = buffer.descriptor();
        let mut external_image = vk::ExternalMemoryImageCreateInfo::default()
            .handle_types(vk::ExternalMemoryHandleTypeFlags::ANDROID_HARDWARE_BUFFER_ANDROID);
        let image_info = vk::ImageCreateInfo::default()
            .push_next(&mut external_image)
            .image_type(vk::ImageType::TYPE_2D)
            .format(vk::Format::R8G8B8A8_UNORM)
            .extent(vk::Extent3D {
                width: descriptor.width,
                height: descriptor.height,
                depth: 1,
            })
            .mip_levels(1)
            .array_layers(1)
            .samples(vk::SampleCountFlags::TYPE_1)
            .tiling(vk::ImageTiling::OPTIMAL)
            .usage(match access {
                AndroidImageAccess::Sampled => vk::ImageUsageFlags::SAMPLED,
                AndroidImageAccess::RenderTarget => vk::ImageUsageFlags::TRANSFER_DST,
            })
            .sharing_mode(vk::SharingMode::EXCLUSIVE)
            .initial_layout(vk::ImageLayout::UNDEFINED);
        let image = unsafe { raw_device.create_image(&image_info, None) }.map_err(|error| {
            runtime_error(
                AndroidInteropUnsupportedReason::VulkanImageCreationFailed,
                format!("vkCreateImage: {error:?}"),
            )
        })?;

        let memory_requirements = unsafe { raw_device.get_image_memory_requirements(image) };
        let compatible = properties.memory_type_bits & memory_requirements.memory_type_bits;
        if compatible == 0 {
            unsafe { raw_device.destroy_image(image, None) };
            return Err(AndroidInteropUnsupportedReason::NoCompatibleMemoryType.into());
        }
        let memory_type_index = compatible.trailing_zeros();
        let mut import_info = vk::ImportAndroidHardwareBufferInfoANDROID::default()
            .buffer(buffer.raw().cast::<vk::AHardwareBuffer>());
        let mut dedicated_info = vk::MemoryDedicatedAllocateInfo::default().image(image);
        let allocation_info = vk::MemoryAllocateInfo::default()
            .push_next(&mut import_info)
            .push_next(&mut dedicated_info)
            .allocation_size(properties.allocation_size)
            .memory_type_index(memory_type_index);
        let memory = match unsafe { raw_device.allocate_memory(&allocation_info, None) } {
            Ok(memory) => memory,
            Err(error) => {
                unsafe { raw_device.destroy_image(image, None) };
                return Err(runtime_error(
                    AndroidInteropUnsupportedReason::VulkanMemoryImportFailed,
                    format!("vkAllocateMemory: {error:?}"),
                ));
            }
        };
        if let Err(error) = unsafe { raw_device.bind_image_memory(image, memory, 0) } {
            unsafe {
                raw_device.free_memory(memory, None);
                raw_device.destroy_image(image, None);
            }
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanBindFailed,
                format!("vkBindImageMemory: {error:?}"),
            ));
        }
        COUNTERS
            .active_vulkan_images
            .fetch_add(1, Ordering::Relaxed);
        COUNTERS
            .active_vulkan_memories
            .fetch_add(1, Ordering::Relaxed);
        COUNTERS
            .imported_vulkan_images
            .fetch_add(1, Ordering::Relaxed);
        Ok(Self {
            device: raw_device,
            image,
            memory,
            buffer: Some(buffer),
            descriptor,
            memory_type_index,
            allocation_size: properties.allocation_size,
            ownership: AndroidImageOwnership::Foreign,
            access,
        })
    }

    pub const fn descriptor(&self) -> AndroidAhbDescriptor {
        self.descriptor
    }

    pub const fn memory_type_index(&self) -> u32 {
        self.memory_type_index
    }

    pub const fn allocation_size(&self) -> u64 {
        self.allocation_size
    }

    pub fn raw_image_handle(&self) -> u64 {
        use ash::vk::Handle;

        self.image.as_raw()
    }

    pub const fn ownership(&self) -> AndroidImageOwnership {
        self.ownership
    }

    pub fn create_wgpu_texture(
        &self,
        context: &GpuContext,
    ) -> Result<wgpu::Texture, AndroidInteropError> {
        if self.ownership != AndroidImageOwnership::Vulkan
            || self.access != AndroidImageAccess::Sampled
        {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                "sampled AHB image must be Vulkan-owned before creating a texture".into(),
            ));
        }
        let hal_device = unsafe { context.device().as_hal::<wgpu_hal::api::Vulkan>() }
            .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
        let descriptor = self.descriptor();
        let hal_descriptor = wgpu_hal::TextureDescriptor {
            label: Some("premium-android-ahb-texture"),
            size: wgpu::Extent3d {
                width: descriptor.width,
                height: descriptor.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUses::RESOURCE | wgpu::TextureUses::COPY_SRC,
            memory_flags: wgpu_hal::MemoryFlags::empty(),
            view_formats: Vec::new(),
        };
        let hal_texture = unsafe {
            hal_device.texture_from_raw(
                self.image,
                &hal_descriptor,
                Some(Box::new(|| {})),
                wgpu_hal::vulkan::TextureMemory::External,
            )
        };
        drop(hal_device);
        let wgpu_descriptor = wgpu::TextureDescriptor {
            label: Some("premium-android-ahb-texture"),
            size: wgpu::Extent3d {
                width: descriptor.width,
                height: descriptor.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        };
        Ok(unsafe {
            context
                .device()
                .create_texture_from_hal::<wgpu_hal::api::Vulkan>(hal_texture, &wgpu_descriptor)
        })
    }

    /// Wraps an external AHardwareBuffer that wgpu will fully overwrite.
    pub fn create_wgpu_render_target(
        &self,
        context: &GpuContext,
    ) -> Result<wgpu::Texture, AndroidInteropError> {
        if self.ownership != AndroidImageOwnership::Vulkan
            || self.access != AndroidImageAccess::RenderTarget
        {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                "render-target AHB image must be Vulkan-owned before wrapping".into(),
            ));
        }
        let descriptor = self.descriptor();
        let hal_device = unsafe { context.device().as_hal::<wgpu_hal::api::Vulkan>() }
            .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
        let hal_descriptor = wgpu_hal::TextureDescriptor {
            label: Some("premium-android-ahb-render-target"),
            size: wgpu::Extent3d {
                width: descriptor.width,
                height: descriptor.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUses::COPY_DST,
            memory_flags: wgpu_hal::MemoryFlags::empty(),
            view_formats: Vec::new(),
        };
        let hal_texture = unsafe {
            hal_device.texture_from_raw(
                self.image,
                &hal_descriptor,
                Some(Box::new(|| {})),
                wgpu_hal::vulkan::TextureMemory::External,
            )
        };
        drop(hal_device);
        let wgpu_descriptor = wgpu::TextureDescriptor {
            label: Some("premium-android-ahb-render-target"),
            size: wgpu::Extent3d {
                width: descriptor.width,
                height: descriptor.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        };
        Ok(unsafe {
            context
                .device()
                .create_texture_from_hal::<wgpu_hal::api::Vulkan>(hal_texture, &wgpu_descriptor)
        })
    }

    pub fn acquire_for_vulkan_async(
        &mut self,
        context: &GpuContext,
    ) -> Result<wgpu::SubmissionIndex, AndroidInteropError> {
        if self.ownership != AndroidImageOwnership::Foreign {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                "AHB image is already Vulkan-owned".into(),
            ));
        }
        let submission = submit_ownership_barrier(context, self.image, self.access, true)?;
        SYNCHRONIZATION
            .acquire_submissions
            .fetch_add(1, Ordering::Relaxed);
        self.ownership = AndroidImageOwnership::Vulkan;
        Ok(submission)
    }

    pub fn acquire_for_vulkan(&mut self, context: &GpuContext) -> Result<(), AndroidInteropError> {
        let submission = self.acquire_for_vulkan_async(context)?;
        if let Err(error) = wait_for_submission(context, submission) {
            self.ownership = AndroidImageOwnership::Foreign;
            return Err(error);
        }
        Ok(())
    }

    pub fn release_to_foreign_async(
        &mut self,
        context: &GpuContext,
    ) -> Result<wgpu::SubmissionIndex, AndroidInteropError> {
        if self.ownership != AndroidImageOwnership::Vulkan {
            return Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                "AHB image is not Vulkan-owned".into(),
            ));
        }
        let submission = submit_ownership_barrier(context, self.image, self.access, false)?;
        SYNCHRONIZATION
            .release_submissions
            .fetch_add(1, Ordering::Relaxed);
        self.ownership = AndroidImageOwnership::Foreign;
        Ok(submission)
    }

    pub fn release_to_foreign(&mut self, context: &GpuContext) -> Result<(), AndroidInteropError> {
        let submission = self.release_to_foreign_async(context)?;
        wait_for_submission(context, submission)
    }

    pub fn release_into_hardware_buffer(
        mut self,
        context: &GpuContext,
    ) -> Result<AndroidHardwareBuffer, AndroidInteropError> {
        self.release_to_foreign(context)?;
        self.destroy_imported_handles();
        self.buffer.take().ok_or_else(|| {
            runtime_error(
                AndroidInteropUnsupportedReason::HardwareBufferAllocationFailed,
                "imported image no longer owns its hardware buffer".into(),
            )
        })
    }

    fn destroy_imported_handles(&mut self) {
        if self.image == vk::Image::null() {
            return;
        }
        unsafe {
            self.device.destroy_image(self.image, None);
            self.device.free_memory(self.memory, None);
        }
        self.image = vk::Image::null();
        self.memory = vk::DeviceMemory::null();
        COUNTERS
            .active_vulkan_images
            .fetch_sub(1, Ordering::Relaxed);
        COUNTERS
            .active_vulkan_memories
            .fetch_sub(1, Ordering::Relaxed);
        COUNTERS
            .released_vulkan_images
            .fetch_add(1, Ordering::Relaxed);
    }
}

pub fn validate_android_interop_gpu_context(
    context: &GpuContext,
) -> Result<(), AndroidInteropError> {
    let hal_device = unsafe { context.device().as_hal::<wgpu_hal::api::Vulkan>() }
        .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
    let extensions = hal_device.enabled_device_extensions();
    if !extensions.contains(&ash::android::external_memory_android_hardware_buffer::NAME) {
        return Err(AndroidInteropUnsupportedReason::ExternalMemoryAhbExtensionUnavailable.into());
    }
    if !extensions.contains(&ash::khr::external_memory::NAME) {
        return Err(AndroidInteropUnsupportedReason::ExternalMemoryExtensionUnavailable.into());
    }
    if !extensions.contains(&ash::khr::dedicated_allocation::NAME) {
        return Err(
            AndroidInteropUnsupportedReason::DedicatedAllocationExtensionUnavailable.into(),
        );
    }
    Ok(())
}

impl Drop for AndroidImportedImage {
    fn drop(&mut self) {
        self.destroy_imported_handles();
    }
}

fn submit_ownership_barrier(
    context: &GpuContext,
    image: vk::Image,
    access: AndroidImageAccess,
    acquire: bool,
) -> Result<wgpu::SubmissionIndex, AndroidInteropError> {
    let hal_device = unsafe { context.device().as_hal::<wgpu_hal::api::Vulkan>() }
        .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
    let raw_device = hal_device.raw_device().clone();
    let queue_family_index = hal_device.queue_family_index();
    drop(hal_device);

    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some(if acquire {
                "premium-android-ahb-acquire"
            } else {
                "premium-android-ahb-release"
            }),
        });
    let recorded = unsafe {
        encoder.as_hal_mut::<wgpu_hal::api::Vulkan, _, _>(|hal_encoder| {
            let Some(hal_encoder) = hal_encoder else {
                return false;
            };
            let (src_access, dst_access, old_layout, new_layout, source_stage, destination_stage) =
                match (access, acquire) {
                    (AndroidImageAccess::Sampled, true) => (
                        vk::AccessFlags::empty(),
                        vk::AccessFlags::SHADER_READ,
                        vk::ImageLayout::GENERAL,
                        vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL,
                        vk::PipelineStageFlags::TOP_OF_PIPE,
                        vk::PipelineStageFlags::FRAGMENT_SHADER,
                    ),
                    (AndroidImageAccess::Sampled, false) => (
                        vk::AccessFlags::SHADER_READ,
                        vk::AccessFlags::empty(),
                        vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL,
                        vk::ImageLayout::GENERAL,
                        vk::PipelineStageFlags::FRAGMENT_SHADER,
                        vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                    ),
                    (AndroidImageAccess::RenderTarget, true) => (
                        vk::AccessFlags::empty(),
                        vk::AccessFlags::TRANSFER_WRITE,
                        vk::ImageLayout::GENERAL,
                        vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                        vk::PipelineStageFlags::TOP_OF_PIPE,
                        vk::PipelineStageFlags::TRANSFER,
                    ),
                    (AndroidImageAccess::RenderTarget, false) => (
                        vk::AccessFlags::TRANSFER_WRITE,
                        vk::AccessFlags::empty(),
                        vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                        vk::ImageLayout::GENERAL,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                    ),
                };
            let barrier = vk::ImageMemoryBarrier::default()
                .src_access_mask(src_access)
                .dst_access_mask(dst_access)
                .old_layout(old_layout)
                .new_layout(new_layout)
                .src_queue_family_index(if acquire {
                    vk::QUEUE_FAMILY_FOREIGN_EXT
                } else {
                    queue_family_index
                })
                .dst_queue_family_index(if acquire {
                    queue_family_index
                } else {
                    vk::QUEUE_FAMILY_FOREIGN_EXT
                })
                .image(image)
                .subresource_range(color_subresource_range());
            raw_device.cmd_pipeline_barrier(
                hal_encoder.raw_handle(),
                source_stage,
                destination_stage,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &[barrier],
            );
            true
        })
    };
    if !recorded {
        return Err(runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            "cannot access the shared Vulkan command encoder".into(),
        ));
    }
    Ok(context.queue().submit([encoder.finish()]))
}

fn wait_for_submission(
    context: &GpuContext,
    submission: wgpu::SubmissionIndex,
) -> Result<(), AndroidInteropError> {
    let result = context.device().poll(wgpu::PollType::Wait {
        submission_index: Some(submission),
        timeout: Some(std::time::Duration::from_secs(2)),
    });
    match result {
        Ok(_) => {
            SYNCHRONIZATION
                .completed_submissions
                .fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        Err(wgpu::PollError::Timeout) => {
            SYNCHRONIZATION
                .fence_timeouts
                .fetch_add(1, Ordering::Relaxed);
            Err(runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                "shared Vulkan submission timed out".into(),
            ))
        }
        Err(error) => Err(runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            format!("shared Vulkan submission failed: {error}"),
        )),
    }
}

const fn color_subresource_range() -> vk::ImageSubresourceRange {
    vk::ImageSubresourceRange {
        aspect_mask: vk::ImageAspectFlags::COLOR,
        base_mip_level: 0,
        level_count: 1,
        base_array_layer: 0,
        layer_count: 1,
    }
}

pub async fn create_android_interop_gpu_context(
    descriptor: AndroidAhbDescriptor,
) -> Result<(GpuContext, AndroidInteropProbe), AndroidInteropError> {
    let api_level = android_api_level()?;
    validate_descriptor_for_api(api_level, descriptor)?;
    let instance = GpuContext::create_instance().await;
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
        })
        .await
        .map_err(|error| {
            runtime_error(
                AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
                error.to_string(),
            )
        })?;
    if adapter.get_info().backend != wgpu::Backend::Vulkan {
        return Err(AndroidInteropUnsupportedReason::VulkanBackendUnavailable.into());
    }
    let hal_adapter = unsafe { adapter.as_hal::<wgpu_hal::api::Vulkan>() }
        .ok_or(AndroidInteropUnsupportedReason::VulkanBackendUnavailable)?;
    let supported = unsafe {
        hal_adapter
            .shared_instance()
            .raw_instance()
            .enumerate_device_extension_properties(hal_adapter.raw_physical_device())
    }
    .map_err(|error| {
        runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            format!("vkEnumerateDeviceExtensionProperties: {error:?}"),
        )
    })?;
    let has_extension = |required: &CStr| {
        supported.iter().any(|extension| {
            let name = unsafe { CStr::from_ptr(extension.extension_name.as_ptr()) };
            name == required
        })
    };
    let probe = validate_android_interop_probe(AndroidInteropProbeInput {
        api_level,
        vulkan_backend: true,
        external_memory_ahb: has_extension(
            ash::android::external_memory_android_hardware_buffer::NAME,
        ),
        external_memory: has_extension(ash::khr::external_memory::NAME),
        dedicated_allocation: has_extension(ash::khr::dedicated_allocation::NAME),
        descriptor,
    })?;

    let required_extensions = [
        ash::android::external_memory_android_hardware_buffer::NAME,
        ash::khr::external_memory::NAME,
        ash::khr::dedicated_allocation::NAME,
    ];
    let device_descriptor = GpuContext::native_device_descriptor(&adapter);
    let open_device = unsafe {
        hal_adapter.open_with_callback(
            device_descriptor.required_features,
            &device_descriptor.required_limits,
            &device_descriptor.memory_hints,
            Some(Box::new(move |arguments| {
                for extension in required_extensions {
                    if !arguments.extensions.contains(&extension) {
                        arguments.extensions.push(extension);
                    }
                }
            })),
        )
    }
    .map_err(|error| {
        runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            error.to_string(),
        )
    })?;
    drop(hal_adapter);
    let (device, queue) = unsafe {
        adapter.create_device_from_hal::<wgpu_hal::api::Vulkan>(open_device, &device_descriptor)
    }
    .map_err(|error| {
        runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            error.to_string(),
        )
    })?;
    Ok((
        GpuContext::from_native_parts(instance, adapter, device, queue),
        probe,
    ))
}

fn validate_descriptor(descriptor: AndroidAhbDescriptor) -> Result<(), AndroidInteropError> {
    validate_descriptor_for_api(MIN_ANDROID_API_LEVEL, descriptor).map(|_| ())
}

fn validate_descriptor_for_api(
    api_level: i32,
    descriptor: AndroidAhbDescriptor,
) -> Result<AndroidInteropProbe, AndroidInteropError> {
    validate_android_interop_probe(AndroidInteropProbeInput {
        api_level,
        vulkan_backend: true,
        external_memory_ahb: true,
        external_memory: true,
        dedicated_allocation: true,
        descriptor,
    })
    .map_err(Into::into)
}

fn runtime_error(reason: AndroidInteropUnsupportedReason, detail: String) -> AndroidInteropError {
    AndroidInteropError::Runtime { reason, detail }
}

fn android_api_level() -> Result<i32, AndroidInteropError> {
    let property = CString::new("ro.build.version.sdk").map_err(|error| {
        runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            error.to_string(),
        )
    })?;
    let mut value = [0 as libc::c_char; 92];
    let length = unsafe { libc::__system_property_get(property.as_ptr(), value.as_mut_ptr()) };
    if length <= 0 {
        return Err(runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            "cannot read ro.build.version.sdk".into(),
        ));
    }
    let value = unsafe { CStr::from_ptr(value.as_ptr()) };
    value.to_string_lossy().parse::<i32>().map_err(|error| {
        runtime_error(
            AndroidInteropUnsupportedReason::VulkanDeviceInitializationFailed,
            format!("invalid ro.build.version.sdk: {error}"),
        )
    })
}
