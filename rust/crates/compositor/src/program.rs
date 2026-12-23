//! Host-owned GPU resources for declarative program passes.
//!
//! Providers only ever name resources. This module owns creation, caching,
//! frame/generation tracking, disposal and readback staging for both Direct
//! and any other provider.

use std::collections::HashMap;

use effects::{ProgramTextureFormat, ReadbackResult, ReadbackSpec};
use gpu::{GpuContext, wgpu};
use serde::{Deserialize, Serialize};

/// A standard pass list submitted offscreen against already decoded inputs.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramPassSubmission {
    pub instance_key: String,
    pub frame_index: u64,
    pub source_texture_id: String,
    pub source_width: u32,
    pub source_height: u32,
    #[serde(default)]
    pub aux_texture_id: Option<String>,
    #[serde(default)]
    pub time: f32,
    pub passes: Vec<effects::EffectPass>,
}

/// One named provider texture.
struct ProgramTexture {
    texture: wgpu::Texture,
    width: u32,
    height: u32,
    format: ProgramTextureFormat,
    persistent: bool,
    last_used_frame: u64,
    /// Namespace that owns this resource; `reset` matches ownership, never
    /// string prefixes (resource ids may themselves contain `/`).
    namespace: String,
}

/// One named provider buffer.
struct ProgramBuffer {
    buffer: wgpu::Buffer,
    #[cfg(target_os = "windows")]
    d3d12: Option<gpu::D3d12ProgramBuffer>,
    native_interop: bool,
    size: u64,
    persistent: bool,
    last_used_frame: u64,
    namespace: String,
}

/// A readback that has been encoded but not yet mapped.
pub struct PendingReadback {
    pub id: String,
    pub buffer: wgpu::Buffer,
    /// Allocation size of `buffer`, used to recycle it.
    pub alloc_size: u64,
    pub padded_bytes_per_row: u32,
    pub row_bytes: u32,
    pub rows: u32,
    /// Host submission index of the frame that encoded this readback, taken
    /// from that frame's descriptor. Never a resource generation.
    pub frame_index: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Bytes returned to the caller (unpadded rows times rows).
    pub raw_size: u64,
    pub data_offset: usize,
}

impl PendingReadback {
    /// Compact a mapped staging buffer into the caller-declared layout.
    ///
    /// Row padding is removed with the declared `bytesPerRow`; nothing about
    /// gray/extra/plane layout is assumed.
    pub fn compact(&self, mapped: &[u8]) -> ReadbackResult {
        let bytes = compact_rows(
            &mapped[self.data_offset..],
            self.padded_bytes_per_row as usize,
            self.row_bytes as usize,
            self.rows as usize,
            self.raw_size as usize,
        );
        ReadbackResult {
            id: self.id.clone(),
            bytes,
            frame_index: self.frame_index,
            width: self.width,
            height: self.height,
        }
    }
}

const INDEPENDENT_FRAME_SENTINEL: u64 = u64::MAX;

/// Named resources plus readback staging for the shared pass protocol.
#[derive(Default)]
pub struct ProgramResources {
    /// Resource lifetime generation. Advances once per rendered frame and
    /// drives `sweep`; never used as a readback identity.
    frame_index: u64,
    independent_frame: bool,
    textures: HashMap<String, ProgramTexture>,
    buffers: HashMap<String, ProgramBuffer>,
    /// Reusable MAP_READ staging buffers keyed by capacity.
    staging: Vec<(u64, wgpu::Buffer)>,
}

/// A namespace and its normalized owner name. `""` and `"default"` are the
/// same namespace; every other name is its own scope.
fn normalize_namespace(namespace: &str) -> &str {
    if namespace.is_empty() || namespace == "default" {
        "default"
    } else {
        namespace
    }
}

/// True when a resource owned by `owner` survives `reset(requested)`.
fn survives_reset(owner: &str, requested: &str) -> bool {
    !requested.is_empty() && owner != normalize_namespace(requested)
}

/// Retain every entry whose recorded namespace owner survives
/// `reset(requested)`; the key never participates in the decision.
fn retain_namespace<V>(
    entries: &mut HashMap<String, V>,
    owner: impl Fn(&V) -> &str,
    requested: &str,
) {
    entries.retain(|_, entry| survives_reset(owner(entry), requested));
}

pub fn resource_key(namespace: &str, id: &str) -> String {
    if normalize_namespace(namespace) == "default" {
        id.to_owned()
    } else {
        format!("{}/{}", normalize_namespace(namespace), id)
    }
}

impl ProgramResources {
    pub fn frame_index(&self) -> u64 {
        self.frame_index
    }

    /// Advance the resource lifetime generation for a rendered frame.
    pub fn begin_frame(&mut self) {
        self.independent_frame = false;
        self.frame_index = self.frame_index.wrapping_add(1);
        if self.frame_index == INDEPENDENT_FRAME_SENTINEL {
            self.frame_index = 1;
        }
    }

    /// Scope transient allocations to an auxiliary/independent render so they
    /// are reclaimed at the end of that pass without evicting non-persistent
    /// resources owned by the active main timeline composition.
    pub fn begin_independent_frame(&mut self) {
        self.independent_frame = true;
    }

    /// Create or update the named texture. Existing allocations are reused
    /// and marked as used by the current frame; callers read the handle back
    /// through [`ProgramResources::texture`] when they need it.
    pub fn ensure_texture(
        &mut self,
        context: &GpuContext,
        namespace: &str,
        id: &str,
        width: u32,
        height: u32,
        format: ProgramTextureFormat,
        persistent: bool,
    ) {
        let key = resource_key(namespace, id);
        let owner = normalize_namespace(namespace);
        let existing_state = self
            .textures
            .get(&key)
            .map(|entry| (entry.last_used_frame, entry.persistent));
        let frame = if self.independent_frame {
            existing_state.map_or(INDEPENDENT_FRAME_SENTINEL, |(saved, _)| saved)
        } else {
            self.frame_index
        };
        let effective_persistent = if self.independent_frame {
            existing_state.is_some_and(|(_, saved)| saved) || persistent
        } else {
            persistent
        };
        let needs_create = match self.textures.get(&key) {
            Some(entry) => entry.width != width || entry.height != height || entry.format != format,
            None => true,
        };
        if needs_create {
            let texture = context.device().create_texture(&wgpu::TextureDescriptor {
                label: Some("program-named-texture"),
                size: wgpu::Extent3d {
                    width: width.max(1),
                    height: height.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu_texture_format(format),
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_SRC
                    | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            self.textures.insert(
                key,
                ProgramTexture {
                    texture,
                    width,
                    height,
                    format,
                    persistent: effective_persistent,
                    last_used_frame: frame,
                    namespace: owner.to_owned(),
                },
            );
        } else if let Some(entry) = self.textures.get_mut(&key) {
            entry.last_used_frame = frame;
            entry.persistent = effective_persistent;
        }
    }

    pub fn texture(&self, key: &str) -> Option<&wgpu::Texture> {
        self.textures.get(key).map(|entry| &entry.texture)
    }

    #[cfg(target_os = "windows")]
    pub(crate) fn d3d12_buffer(
        &self,
        namespace: &str,
        id: &str,
    ) -> Option<(&wgpu::Buffer, *mut std::ffi::c_void)> {
        let entry = self.buffers.get(&resource_key(namespace, id))?;
        if entry.namespace != normalize_namespace(namespace) {
            return None;
        }
        Some((&entry.buffer, entry.d3d12.as_ref()?.as_raw()))
    }

    pub fn texture_size(&self, key: &str) -> Option<(u32, u32, ProgramTextureFormat)> {
        self.textures
            .get(key)
            .map(|entry| (entry.width, entry.height, entry.format))
    }

    /// Create or grow the named buffer. Existing allocations are reused and
    /// marked as used by the current frame; callers read the handle back
    /// through [`ProgramResources::buffer`] when they need it.
    #[allow(clippy::too_many_arguments)]
    pub fn ensure_buffer(
        &mut self,
        context: &GpuContext,
        clear_encoder: Option<&mut wgpu::CommandEncoder>,
        namespace: &str,
        id: &str,
        size: u64,
        persistent: bool,
        zero_initialize: bool,
        native_interop: bool,
    ) -> Result<(), String> {
        let key = resource_key(namespace, id);
        let owner = normalize_namespace(namespace);
        let existing = self.buffers.get(&key);
        let existing_state = existing.map(|entry| (entry.last_used_frame, entry.persistent));
        let frame = if self.independent_frame {
            existing_state.map_or(INDEPENDENT_FRAME_SENTINEL, |(saved, _)| saved)
        } else {
            self.frame_index
        };
        let effective_persistent = if self.independent_frame {
            existing_state.is_some_and(|(_, saved)| saved) || persistent
        } else {
            persistent
        };
        if native_interop && existing.is_some_and(|entry| !entry.native_interop) {
            return Err(format!(
                "Program buffer {key} must declare nativeInterop on its first allocation"
            ));
        }
        let native_interop = native_interop || existing.is_some_and(|entry| entry.native_interop);
        let needs_create = existing.is_none_or(|entry| entry.size < size);
        if needs_create {
            #[cfg(target_arch = "wasm32")]
            let interop_label = id
                .starts_with("webgpu/")
                .then(|| format!("rimecut-program-webgpu:{key}"));
            #[cfg(target_arch = "wasm32")]
            let label = interop_label.as_deref().unwrap_or("program-named-buffer");
            #[cfg(not(target_arch = "wasm32"))]
            let label = "program-named-buffer";
            let descriptor = wgpu::BufferDescriptor {
                label: Some(label),
                size: size.max(4),
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            };
            #[cfg(target_os = "windows")]
            let (buffer, d3d12) = if native_interop {
                let (buffer, native) =
                    gpu::D3d12ProgramBuffer::create(context.device(), &descriptor)
                        .map_err(|error| format!("Program buffer {key}: {error}"))?;
                (buffer, Some(native))
            } else {
                (context.device().create_buffer(&descriptor), None)
            };
            #[cfg(not(target_os = "windows"))]
            let buffer = {
                if native_interop {
                    return Err(format!(
                        "Program buffer {key}: native GPU buffer interop requires Windows D3D12"
                    ));
                }
                context.device().create_buffer(&descriptor)
            };
            if zero_initialize {
                if let Some(encoder) = clear_encoder {
                    encoder.clear_buffer(&buffer, 0, None);
                } else {
                    let mut encoder =
                        context
                            .device()
                            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                                label: Some("program-clear-buffer"),
                            });
                    encoder.clear_buffer(&buffer, 0, None);
                    context.queue().submit([encoder.finish()]);
                }
            }
            self.buffers.insert(
                key,
                ProgramBuffer {
                    buffer,
                    #[cfg(target_os = "windows")]
                    d3d12,
                    native_interop,
                    size: size.max(4),
                    persistent: effective_persistent,
                    last_used_frame: frame,
                    namespace: owner.to_owned(),
                },
            );
        } else if let Some(entry) = self.buffers.get_mut(&key) {
            entry.last_used_frame = frame;
            entry.persistent = effective_persistent;
        }
        Ok(())
    }

    pub fn buffer(&self, key: &str) -> Option<&wgpu::Buffer> {
        self.buffers.get(key).map(|entry| &entry.buffer)
    }

    pub fn touch_buffer(&mut self, key: &str) -> Option<&wgpu::Buffer> {
        let independent = self.independent_frame;
        let frame = self.frame_index;
        let entry = self.buffers.get_mut(key)?;
        if !independent {
            entry.last_used_frame = frame;
        }
        Some(&entry.buffer)
    }

    pub fn touch_texture(&mut self, key: &str) -> Option<&wgpu::Texture> {
        let independent = self.independent_frame;
        let frame = self.frame_index;
        let entry = self.textures.get_mut(key)?;
        if !independent {
            entry.last_used_frame = frame;
        }
        Some(&entry.texture)
    }

    /// Release every non-persistent resource the finished frame did not use.
    pub fn sweep(&mut self) {
        self.independent_frame = false;
        let frame = self.frame_index;
        self.textures
            .retain(|_, entry| entry.persistent || entry.last_used_frame == frame);
        self.buffers
            .retain(|_, entry| entry.persistent || entry.last_used_frame == frame);
    }

    /// Reclaim only transient resources allocated during [`Self::begin_independent_frame`].
    pub fn sweep_independent(&mut self) {
        self.independent_frame = false;
        self.textures.retain(|_, entry| {
            entry.persistent || entry.last_used_frame != INDEPENDENT_FRAME_SENTINEL
        });
        self.buffers.retain(|_, entry| {
            entry.persistent || entry.last_used_frame != INDEPENDENT_FRAME_SENTINEL
        });
    }

    /// Drop provider resources. An empty namespace clears everything;
    /// `"default"` clears resources created without a namespace (or under
    /// `"default"`). Matching is by recorded ownership, because ids may
    /// themselves contain `/` and so prefixes cannot identify a namespace.
    pub fn reset(&mut self, namespace: &str) {
        retain_namespace(&mut self.textures, |entry| &entry.namespace, namespace);
        retain_namespace(&mut self.buffers, |entry| &entry.namespace, namespace);
    }

    pub fn resource_counts(&self) -> (usize, usize) {
        (self.textures.len(), self.buffers.len())
    }

    pub fn clear(&mut self) {
        self.textures.clear();
        self.buffers.clear();
    }

    /// Drop named resources and reusable readback staging on session release.
    /// The device and shader registry survive for the next session.
    pub fn release_session_resources(&mut self) {
        self.clear();
        self.staging.clear();
        self.frame_index = 0;
        self.independent_frame = false;
    }

    fn acquire_staging(&mut self, context: &GpuContext, size: u64) -> (wgpu::Buffer, u64) {
        if let Some(index) = self
            .staging
            .iter()
            .position(|(capacity, _)| *capacity >= size)
        {
            let (capacity, buffer) = self.staging.swap_remove(index);
            return (buffer, capacity);
        }
        let capacity = size.max(256);
        let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
            label: Some("program-readback-staging"),
            size: capacity,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        (buffer, capacity)
    }

    pub fn recycle_staging(&mut self, buffer: wgpu::Buffer, capacity: u64) {
        self.staging.push((capacity, buffer));
    }

    /// Encode `copy_texture_to_buffer` for a named texture.
    pub fn encode_texture_readback(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        key: &str,
        spec: &ReadbackSpec,
        frame_index: u64,
    ) -> Result<PendingReadback, String> {
        let (width, height, format) = self
            .texture_size(key)
            .ok_or_else(|| format!("readback source texture '{key}' is not a host resource"))?;
        let texture = self
            .texture(key)
            .ok_or_else(|| format!("readback source texture '{key}' disappeared"))?
            .clone();
        self.encode_texture_readback_with(
            context,
            encoder,
            &texture,
            width,
            height,
            format,
            spec,
            frame_index,
        )
    }

    /// Encode a texture readback for a texture the host does not name (output
    /// taps), using the caller-declared row pitch and byte span.
    #[allow(clippy::too_many_arguments)]
    pub fn encode_texture_readback_with(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
        width: u32,
        height: u32,
        format: ProgramTextureFormat,
        spec: &ReadbackSpec,
        frame_index: u64,
    ) -> Result<PendingReadback, String> {
        let row_bytes = spec
            .bytes_per_row
            .unwrap_or_else(|| width.saturating_mul(format.row_bytes_per_pixel()))
            .max(1);
        let padded = padded_row_bytes(row_bytes);
        let rows = height.max(1);
        let alloc = padded as u64 * rows as u64;
        let (buffer, capacity) = self.acquire_staging(context, alloc);
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(rows),
                },
            },
            wgpu::Extent3d {
                width,
                height: rows,
                depth_or_array_layers: 1,
            },
        );
        Ok(PendingReadback {
            id: spec.id.clone(),
            buffer,
            alloc_size: capacity,
            padded_bytes_per_row: padded,
            row_bytes,
            rows,
            frame_index,
            width: Some(width),
            height: Some(rows),
            raw_size: row_bytes as u64 * rows as u64,
            data_offset: 0,
        })
    }

    /// Encode `copy_buffer_to_buffer` for a named buffer.
    pub fn encode_buffer_readback(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        key: &str,
        spec: &ReadbackSpec,
        frame_index: u64,
    ) -> Result<PendingReadback, String> {
        let buffer = self
            .buffer(key)
            .ok_or_else(|| format!("readback source buffer '{key}' is not a host resource"))?
            .clone();
        let source_size = buffer.size();
        let offset = spec.offset;
        if offset >= source_size {
            return Err(format!(
                "readback '{key}' offset {offset} is outside {source_size} bytes"
            ));
        }
        let size = spec.size.unwrap_or(source_size - offset);
        let end = offset
            .checked_add(size)
            .filter(|end| *end <= source_size)
            .ok_or_else(|| format!("readback '{key}' byte range exceeds {source_size} bytes"))?;
        if size == 0 {
            return Err(format!("readback '{key}' has an empty byte range"));
        }
        let copy_start = offset / wgpu::COPY_BUFFER_ALIGNMENT * wgpu::COPY_BUFFER_ALIGNMENT;
        let copy_end = end.div_ceil(wgpu::COPY_BUFFER_ALIGNMENT) * wgpu::COPY_BUFFER_ALIGNMENT;
        let alloc = copy_end - copy_start;
        let (staging, capacity) = self.acquire_staging(context, alloc);
        encoder.copy_buffer_to_buffer(&buffer, copy_start, &staging, 0, alloc);
        Ok(PendingReadback {
            id: spec.id.clone(),
            buffer: staging,
            alloc_size: capacity,
            padded_bytes_per_row: size as u32,
            row_bytes: size as u32,
            rows: 1,
            frame_index,
            width: None,
            height: None,
            raw_size: size,
            data_offset: (offset - copy_start) as usize,
        })
    }
}

pub fn wgpu_texture_format(format: ProgramTextureFormat) -> wgpu::TextureFormat {
    match format {
        ProgramTextureFormat::Rgba16Float => wgpu::TextureFormat::Rgba16Float,
        ProgramTextureFormat::Rgba8Unorm => wgpu::TextureFormat::Rgba8Unorm,
        ProgramTextureFormat::R8Unorm => wgpu::TextureFormat::R8Unorm,
        ProgramTextureFormat::R32Float => wgpu::TextureFormat::R32Float,
    }
}

pub fn padded_row_bytes(row_bytes: u32) -> u32 {
    row_bytes.div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT
}

fn compact_rows(
    mapped: &[u8],
    stride: usize,
    row_bytes: usize,
    rows: usize,
    raw_size: usize,
) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(row_bytes.saturating_mul(rows).min(mapped.len()));
    if stride == row_bytes {
        let take = stride.saturating_mul(rows).min(mapped.len());
        bytes.extend_from_slice(&mapped[..take]);
    } else {
        for row in mapped.chunks_exact(stride.max(1)).take(rows) {
            bytes.extend_from_slice(&row[..row_bytes.min(row.len())]);
        }
    }
    bytes.truncate(raw_size);
    bytes
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{
        ProgramResources, compact_rows, padded_row_bytes, resource_key, retain_namespace,
        survives_reset,
    };
    use gpu::wgpu;

    #[test]
    fn compact_strips_row_padding_and_keeps_declared_span() {
        let row_bytes = 6u32;
        let padded = padded_row_bytes(row_bytes);
        let mut mapped = vec![0u8; padded as usize * 2];
        for row in 0..2usize {
            for col in 0..row_bytes as usize {
                mapped[row * padded as usize + col] = (row * 10 + col) as u8;
            }
        }
        let result = compact_rows(
            &mapped,
            padded as usize,
            row_bytes as usize,
            2,
            row_bytes as usize * 2,
        );
        assert_eq!(result, vec![0, 1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15]);
    }

    #[test]
    fn compact_honours_buffer_span_without_row_logic() {
        let result = compact_rows(&[9u8; 16], 16, 16, 1, 12);
        assert_eq!(result, vec![9; 12]);
    }

    #[test]
    fn namespaced_keys_do_not_collide_with_default() {
        assert_eq!(resource_key("default", "band"), "band");
        assert_eq!(resource_key("adaptive:1", "band"), "adaptive:1/band");
    }

    #[test]
    fn padded_row_bytes_uses_copy_alignment() {
        assert_eq!(padded_row_bytes(1), wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        assert_eq!(padded_row_bytes(1024), 1024);
    }

    #[test]
    fn reset_matches_recorded_ownership_not_key_prefixes() {
        // Default-namespace resources are keyed bare, and their ids may
        // contain '/', so only ownership can separate them.
        assert!(!survives_reset("default", "default"));
        assert!(!survives_reset("default", ""));
        assert!(survives_reset("probe", "default"));
        assert!(!survives_reset("probe", "probe"));
        assert!(survives_reset("default", "probe"));
        // An empty request clears every namespace.
        assert!(!survives_reset("probe", ""));
        assert!(!survives_reset("adaptive", ""));
    }

    #[test]
    fn default_reset_drops_bare_keys_with_slashes_in_their_ids() {
        // Bare keys are default-namespace resources even when the provider id
        // itself contains '/', so the retainer must ignore the key entirely.
        let mut resources: HashMap<String, String> = HashMap::from([
            ("capture/band-atlas".into(), "default".into()),
            ("source:main/clip:video".into(), "default".into()),
            ("adaptive/capture/band-atlas".into(), "adaptive".into()),
            ("adaptive/tps/active".into(), "adaptive".into()),
        ]);
        retain_namespace(&mut resources, |owner| owner.as_str(), "default");
        let mut remaining: Vec<&str> = resources.keys().map(String::as_str).collect();
        remaining.sort_unstable();
        assert_eq!(
            remaining,
            vec!["adaptive/capture/band-atlas", "adaptive/tps/active"]
        );
    }
}
