use thiserror::Error;

// The decoder path uses the NDK ASurfaceTexture API introduced in Android 28.
pub const MIN_ANDROID_API_LEVEL: i32 = 28;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AndroidAhbFormat {
    Rgba8Unorm,
    Other(u32),
}

impl AndroidAhbFormat {
    #[cfg(target_os = "android")]
    pub(crate) const fn raw(self) -> u32 {
        match self {
            Self::Rgba8Unorm => 1,
            Self::Other(value) => value,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AndroidAhbUsage(u64);

impl AndroidAhbUsage {
    pub const GPU_SAMPLED_IMAGE: Self = Self(1 << 8);
    pub const GPU_COLOR_OUTPUT: Self = Self(1 << 9);
    pub const CPU_WRITE_RARELY: Self = Self(1 << 5);

    pub const fn from_bits(bits: u64) -> Self {
        Self(bits)
    }

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    pub const fn bits(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AndroidAhbDescriptor {
    pub width: u32,
    pub height: u32,
    pub format: AndroidAhbFormat,
    pub usage: AndroidAhbUsage,
}

impl AndroidAhbDescriptor {
    pub const fn rgba_sampled_color_output(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            format: AndroidAhbFormat::Rgba8Unorm,
            usage: AndroidAhbUsage::GPU_SAMPLED_IMAGE.union(AndroidAhbUsage::GPU_COLOR_OUTPUT),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AndroidInteropProbeInput {
    pub api_level: i32,
    pub vulkan_backend: bool,
    pub external_memory_ahb: bool,
    pub external_memory: bool,
    pub dedicated_allocation: bool,
    pub descriptor: AndroidAhbDescriptor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AndroidInteropProbe {
    pub api_level: i32,
    pub descriptor: AndroidAhbDescriptor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum AndroidInteropUnsupportedReason {
    #[error("android-api-level-too-low")]
    ApiLevelTooLow,
    #[error("vulkan-backend-unavailable")]
    VulkanBackendUnavailable,
    #[error("external-memory-ahb-extension-unavailable")]
    ExternalMemoryAhbExtensionUnavailable,
    #[error("external-memory-extension-unavailable")]
    ExternalMemoryExtensionUnavailable,
    #[error("dedicated-allocation-extension-unavailable")]
    DedicatedAllocationExtensionUnavailable,
    #[error("unsupported-ahb-format")]
    UnsupportedFormat,
    #[error("unsupported-ahb-usage")]
    UnsupportedUsage,
    #[error("invalid-ahb-dimensions")]
    InvalidDimensions,
    #[error("hardware-buffer-allocation-failed")]
    HardwareBufferAllocationFailed,
    #[error("vulkan-property-query-failed")]
    VulkanPropertyQueryFailed,
    #[error("no-compatible-vulkan-memory-type")]
    NoCompatibleMemoryType,
    #[error("vulkan-image-creation-failed")]
    VulkanImageCreationFailed,
    #[error("vulkan-memory-import-failed")]
    VulkanMemoryImportFailed,
    #[error("vulkan-image-bind-failed")]
    VulkanBindFailed,
    #[error("vulkan-device-initialization-failed")]
    VulkanDeviceInitializationFailed,
}

impl AndroidInteropUnsupportedReason {
    pub const fn code(self) -> &'static str {
        match self {
            Self::ApiLevelTooLow => "android-api-level-too-low",
            Self::VulkanBackendUnavailable => "vulkan-backend-unavailable",
            Self::ExternalMemoryAhbExtensionUnavailable => {
                "external-memory-ahb-extension-unavailable"
            }
            Self::ExternalMemoryExtensionUnavailable => "external-memory-extension-unavailable",
            Self::DedicatedAllocationExtensionUnavailable => {
                "dedicated-allocation-extension-unavailable"
            }
            Self::UnsupportedFormat => "unsupported-ahb-format",
            Self::UnsupportedUsage => "unsupported-ahb-usage",
            Self::InvalidDimensions => "invalid-ahb-dimensions",
            Self::HardwareBufferAllocationFailed => "hardware-buffer-allocation-failed",
            Self::VulkanPropertyQueryFailed => "vulkan-property-query-failed",
            Self::NoCompatibleMemoryType => "no-compatible-vulkan-memory-type",
            Self::VulkanImageCreationFailed => "vulkan-image-creation-failed",
            Self::VulkanMemoryImportFailed => "vulkan-memory-import-failed",
            Self::VulkanBindFailed => "vulkan-image-bind-failed",
            Self::VulkanDeviceInitializationFailed => "vulkan-device-initialization-failed",
        }
    }
}

#[derive(Debug, Error)]
pub enum AndroidInteropError {
    #[error("Android native GPU interop is unsupported: {0}")]
    Unsupported(#[from] AndroidInteropUnsupportedReason),
    #[error("Android native GPU interop failed ({reason}): {detail}")]
    Runtime {
        reason: AndroidInteropUnsupportedReason,
        detail: String,
    },
}

impl AndroidInteropError {
    pub const fn reason(&self) -> AndroidInteropUnsupportedReason {
        match self {
            Self::Unsupported(reason) | Self::Runtime { reason, .. } => *reason,
        }
    }
}

pub fn validate_android_interop_probe(
    input: AndroidInteropProbeInput,
) -> Result<AndroidInteropProbe, AndroidInteropUnsupportedReason> {
    if input.api_level < MIN_ANDROID_API_LEVEL {
        return Err(AndroidInteropUnsupportedReason::ApiLevelTooLow);
    }
    if !input.vulkan_backend {
        return Err(AndroidInteropUnsupportedReason::VulkanBackendUnavailable);
    }
    if !input.external_memory_ahb {
        return Err(AndroidInteropUnsupportedReason::ExternalMemoryAhbExtensionUnavailable);
    }
    if !input.external_memory {
        return Err(AndroidInteropUnsupportedReason::ExternalMemoryExtensionUnavailable);
    }
    if !input.dedicated_allocation {
        return Err(AndroidInteropUnsupportedReason::DedicatedAllocationExtensionUnavailable);
    }
    if input.descriptor.width == 0 || input.descriptor.height == 0 {
        return Err(AndroidInteropUnsupportedReason::InvalidDimensions);
    }
    if input.descriptor.format != AndroidAhbFormat::Rgba8Unorm {
        return Err(AndroidInteropUnsupportedReason::UnsupportedFormat);
    }
    let required_usage = AndroidAhbUsage::GPU_SAMPLED_IMAGE
        .union(AndroidAhbUsage::GPU_COLOR_OUTPUT)
        .bits();
    if input.descriptor.usage.bits() & required_usage != required_usage {
        return Err(AndroidInteropUnsupportedReason::UnsupportedUsage);
    }
    Ok(AndroidInteropProbe {
        api_level: input.api_level,
        descriptor: input.descriptor,
    })
}
