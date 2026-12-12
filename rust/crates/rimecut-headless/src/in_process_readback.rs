//! In-process reference implementation of `runtime.frame.readback/v1`.
//!
//! The registry stores pixel bytes only inside the host process. The
//! returned `SharedFrameBuffer` is a data-only descriptor; callers
//! must use `map(buffer_id)` through the same provider instance to
//! access the bytes and `release(buffer_id)` when finished. Neither
//! method is part of the serde wire object, so no pixel matrix can
//! cross Tauri/Worker IPC accidentally.

use crate::engine_error::{EngineError, EngineErrorCode};
use crate::readback::{
    ReadbackPixelFormat, ReadbackProviderCapabilities, ReadbackRequest, SharedFrameBuffer,
    SharedMemoryTransport, SharedMemoryTransportKind,
};
use crate::{BoxedFuture, ProviderCatalog, ProviderDefinitionDescriptor, ProviderLease};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

pub const IN_PROCESS_READBACK_PROVIDER_ID: &str = "org.rimecut.in-process-readback";

pub fn create_in_process_readback_provider_catalog(
    max_bytes_per_request: u64,
) -> Result<ProviderCatalog, EngineError> {
    let catalog = ProviderCatalog::new();
    let descriptor = ProviderDefinitionDescriptor {
        provider_id: IN_PROCESS_READBACK_PROVIDER_ID.into(),
        capability: crate::READBACK_CAPABILITY_ID.into(),
        capability_version: "v1".into(),
        priority: "fallback".into(),
        platforms: vec![
            "web".into(),
            "windows".into(),
            "macos".into(),
            "linux".into(),
            "ios".into(),
            "android".into(),
        ],
        compatibility: None,
    };
    let factory_descriptor = descriptor.clone();
    catalog.register(
        descriptor,
        Arc::new(move |_| {
            let descriptor = factory_descriptor.clone();
            Box::pin(async move {
                Ok(Arc::new(InProcessReadbackLease {
                    descriptor,
                    _provider: InProcessReadbackProvider::new(max_bytes_per_request),
                    active: AtomicBool::new(false),
                    disposed: AtomicBool::new(false),
                }) as Arc<dyn ProviderLease>)
            })
        }),
    )?;
    Ok(catalog)
}

struct InProcessReadbackLease {
    descriptor: ProviderDefinitionDescriptor,
    _provider: InProcessReadbackProvider,
    active: AtomicBool,
    disposed: AtomicBool,
}

impl ProviderLease for InProcessReadbackLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }

    fn activate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            if self.disposed.load(Ordering::Acquire) {
                return Err(EngineError::new(
                    EngineErrorCode::ProviderDisposed,
                    "in-process readback provider is disposed",
                ));
            }
            self.active.store(true, Ordering::Release);
            Ok(())
        })
    }

    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move { Ok(()) })
    }

    fn deactivate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.active.store(false, Ordering::Release);
            Ok(())
        })
    }

    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.active.store(false, Ordering::Release);
            self.disposed.store(true, Ordering::Release);
            Ok(())
        })
    }
}

pub struct InProcessReadbackProvider {
    max_bytes_per_request: u64,
    next_id: AtomicU64,
    buffers: Mutex<HashMap<String, Vec<u8>>>,
}

impl InProcessReadbackProvider {
    pub fn new(max_bytes_per_request: u64) -> Self {
        Self {
            max_bytes_per_request,
            next_id: AtomicU64::new(1),
            buffers: Mutex::new(HashMap::new()),
        }
    }

    pub fn capabilities(&self) -> ReadbackProviderCapabilities {
        ReadbackProviderCapabilities {
            protocol_version: 1,
            formats: vec![
                ReadbackPixelFormat::Rgba8unorm,
                ReadbackPixelFormat::Bgra8unorm,
                ReadbackPixelFormat::Rgba16float,
                ReadbackPixelFormat::Rgba32float,
                ReadbackPixelFormat::Nv12,
                ReadbackPixelFormat::Yuv420p,
                ReadbackPixelFormat::Y8,
            ],
            transports: vec![SharedMemoryTransportKind::InProcessArraybuffer],
            max_bytes_per_request: self.max_bytes_per_request,
        }
    }

    pub fn request(&self, request: ReadbackRequest) -> Result<SharedFrameBuffer, EngineError> {
        let crop = request.crop.unwrap_or(crate::readback::ReadbackCrop {
            x: 0,
            y: 0,
            width: request.handle.width,
            height: request.handle.height,
        });
        if crop.width == 0
            || crop.height == 0
            || crop.x.saturating_add(crop.width) > request.handle.width
            || crop.y.saturating_add(crop.height) > request.handle.height
        {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "readback crop is outside the frame",
            ));
        }
        let natural_stride = natural_stride(request.format, crop.width);
        let alignment = request.row_alignment.unwrap_or(1).max(1);
        let stride = natural_stride.div_ceil(alignment) * alignment;
        let byte_length = stride as u64 * crop.height as u64;
        if byte_length > self.max_bytes_per_request {
            return Err(EngineError::new(
                EngineErrorCode::HostTransportError,
                "readback request exceeds provider byte quota",
            )
            .with_detail("byteLength", byte_length)
            .with_detail("maxBytesPerRequest", self.max_bytes_per_request));
        }
        let buffer_id = format!("readback-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        self.buffers
            .lock()
            .insert(buffer_id.clone(), vec![0; byte_length as usize]);
        Ok(SharedFrameBuffer {
            buffer_id: buffer_id.clone(),
            format: request.format,
            width: crop.width,
            height: crop.height,
            stride_bytes: stride,
            byte_length,
            transport: SharedMemoryTransport::InProcessArraybuffer {
                buffer_key: buffer_id,
            },
        })
    }

    pub fn map(&self, buffer_id: &str) -> Result<Vec<u8>, EngineError> {
        self.buffers.lock().get(buffer_id).cloned().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProviderNotFound,
                "readback buffer not found",
            )
        })
    }

    pub fn release(&self, buffer_id: &str) -> Result<(), EngineError> {
        if self.buffers.lock().remove(buffer_id).is_some() {
            Ok(())
        } else {
            Err(EngineError::new(
                EngineErrorCode::ProviderNotFound,
                "readback buffer not found",
            ))
        }
    }
}

fn natural_stride(format: ReadbackPixelFormat, width: u32) -> u32 {
    let bytes_per_pixel = match format {
        ReadbackPixelFormat::Rgba8unorm | ReadbackPixelFormat::Bgra8unorm => 4,
        ReadbackPixelFormat::Rgba16float => 8,
        ReadbackPixelFormat::Rgba32float => 16,
        ReadbackPixelFormat::Nv12 | ReadbackPixelFormat::Yuv420p => 1,
        ReadbackPixelFormat::Y8 => 1,
    };
    width.saturating_mul(bytes_per_pixel)
}

impl SharedMemoryTransport {
    pub fn kind(&self) -> SharedMemoryTransportKind {
        match self {
            Self::PosixShm { .. } => SharedMemoryTransportKind::PosixShm,
            Self::WindowsFileMapping { .. } => SharedMemoryTransportKind::WindowsFileMapping,
            Self::WebgpuBuffer { .. } => SharedMemoryTransportKind::WebgpuBuffer,
            Self::InProcessArraybuffer { .. } => SharedMemoryTransportKind::InProcessArraybuffer,
        }
    }
}
