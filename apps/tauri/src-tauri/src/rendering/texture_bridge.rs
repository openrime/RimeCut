use gpu::wgpu;
use gpu::GpuContext;

// ── Double-buffered readback ring ──────────────────────────────────────

pub struct ReadbackRing {
    buffer: wgpu::Buffer,
    width: u32,
    height: u32,
    bytes_per_row: u32,
    padded_bytes_per_row: u32,
    is_bgra: bool,
}

impl ReadbackRing {
    pub fn new(context: &GpuContext, w: u32, h: u32) -> Self {
        let bytes_per_row = w * 4;
        let padded_bytes_per_row = (bytes_per_row + 255) & !255;
        let buffer_size = (padded_bytes_per_row * h) as u64;
        let is_bgra = context.texture_format() == wgpu::TextureFormat::Bgra8Unorm;

        let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
            label: Some("request-readback"),
            size: buffer_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        Self {
            buffer,
            width: w,
            height: h,
            bytes_per_row,
            padded_bytes_per_row,
            is_bgra,
        }
    }

    pub fn submit_and_read(
        &mut self,
        context: &GpuContext,
        render_cmds: wgpu::CommandBuffer,
        texture: &wgpu::Texture,
        w: u32,
        h: u32,
    ) -> Result<Vec<u8>, String> {
        if w != self.width || h != self.height {
            *self = Self::new(context, w, h);
        }

        let copy_cmds = self.encode_copy(context, texture);
        let submission = context.queue().submit([render_cmds, copy_cmds]);
        map_readback(context, &self.buffer, Some(submission))?;
        Ok(self.read_and_unmap())
    }

    fn encode_copy(&self, context: &GpuContext, texture: &wgpu::Texture) -> wgpu::CommandBuffer {
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("readback-copy-encoder"),
                });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &self.buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(self.padded_bytes_per_row),
                    rows_per_image: Some(self.height),
                },
            },
            wgpu::Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
        );
        encoder.finish()
    }

    fn read_and_unmap(&self) -> Vec<u8> {
        let mapped = self.buffer.slice(..).get_mapped_range();

        let mut data = if self.padded_bytes_per_row == self.bytes_per_row {
            mapped.to_vec()
        } else {
            let mut data = Vec::with_capacity((self.width * self.height * 4) as usize);
            for row in 0..self.height {
                let offset = (row * self.padded_bytes_per_row) as usize;
                data.extend_from_slice(&mapped[offset..offset + self.bytes_per_row as usize]);
            }
            data
        };

        drop(mapped);
        self.buffer.unmap();

        if self.is_bgra {
            for pixel in data.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
        }

        data
    }
}

// ── One-shot upload / readback (used by effects & masks) ───────────────

/// A failed mapping is cancelled; submitted resources remain owned by wgpu.
fn map_readback(
    context: &GpuContext,
    buffer: &wgpu::Buffer,
    submission: Option<wgpu::SubmissionIndex>,
) -> Result<(), String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| {
            let _ = sender.send(result);
        });
    let result = context
        .device()
        .poll(wgpu::PollType::Wait {
            submission_index: submission,
            timeout: Some(std::time::Duration::from_secs(5)),
        })
        .map_err(|error| format!("GPU readback wait: {error}"))
        .and_then(|_| {
            receiver
                .try_recv()
                .map_err(|error| format!("GPU map callback: {error}"))
        })
        .and_then(|result| result.map_err(|error| format!("GPU map failed: {error}")));
    if result.is_err() {
        buffer.unmap();
    }
    result
}

pub fn sample_scope_texture(
    context: &GpuContext,
    compositor: &mut compositor::Compositor,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let stride = compositor::ScopeTap::padded_bytes_per_row_for(width);
    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("scope-readback"),
        size: compositor::ScopeTap::required_buffer_size(width, height),
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    compositor
        .sample_scene_to_buffer(
            context,
            texture,
            &compositor::ScopeTap {
                width,
                height,
                readback_buffer: &buffer,
                padded_bytes_per_row: stride,
            },
        )
        .map_err(|error| error.to_string())?;
    let slice = buffer.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_secs(1)),
        })
        .map_err(|error| format!("scope GPU readback: {error}"))?;
    receiver
        .try_recv()
        .map_err(|error| format!("scope GPU readback callback: {error}"))?
        .map_err(|error| error.to_string())?;
    let mapped = slice.get_mapped_range();
    let row_bytes = (width * 4) as usize;
    let mut pixels = Vec::with_capacity(row_bytes * height as usize);
    for row in mapped.chunks_exact(stride as usize) {
        pixels.extend_from_slice(&row[..row_bytes]);
    }
    drop(mapped);
    buffer.unmap();
    if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        for pixel in pixels.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
    }
    Ok(pixels)
}

pub fn upload_rgba(context: &GpuContext, rgba: &[u8], w: u32, h: u32) -> wgpu::Texture {
    let texture = context.create_render_texture(w, h, "upload");

    let data = if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        let mut bgra = rgba.to_vec();
        for pixel in bgra.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
        bgra
    } else {
        rgba.to_vec()
    };

    write_texture_data(context, &texture, &data, w, h);
    texture
}

pub fn upload_bgra(context: &GpuContext, bgra: &[u8], w: u32, h: u32) -> wgpu::Texture {
    let texture = context.create_render_texture(w, h, "upload");

    let data = if context.texture_format() == wgpu::TextureFormat::Rgba8Unorm {
        let mut rgba = bgra.to_vec();
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
        rgba
    } else {
        bgra.to_vec()
    };

    write_texture_data(context, &texture, &data, w, h);
    texture
}

fn write_texture_data(context: &GpuContext, texture: &wgpu::Texture, data: &[u8], w: u32, h: u32) {
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(w * 4),
            rows_per_image: Some(h),
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
}

pub fn readback_bgra(
    context: &GpuContext,
    texture: &wgpu::Texture,
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    let bytes_per_row = w * 4;
    let padded_bytes_per_row = (bytes_per_row + 255) & !255;
    let buffer_size = (padded_bytes_per_row * h) as u64;

    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback-bgra"),
        size: buffer_size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });

    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("readback-bgra-encoder"),
        });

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
                bytes_per_row: Some(padded_bytes_per_row),
                rows_per_image: Some(h),
            },
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );

    context.queue().submit([encoder.finish()]);

    let slice = buffer.slice(..);
    map_readback(context, &buffer, None)?;

    let mapped = slice.get_mapped_range();

    let mut data = if padded_bytes_per_row == bytes_per_row {
        mapped.to_vec()
    } else {
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for row in 0..h {
            let offset = (row * padded_bytes_per_row) as usize;
            data.extend_from_slice(&mapped[offset..offset + (bytes_per_row as usize)]);
        }
        data
    };

    drop(mapped);
    buffer.unmap();

    // On RGBA backends, convert to BGRA for the encoder
    if context.texture_format() != wgpu::TextureFormat::Bgra8Unorm {
        for pixel in data.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
    }

    Ok(data)
}

/// GPU-to-GPU blit from src to dst without waiting for completion.
/// Returns the submission index so the caller can wait asynchronously.
pub fn blit_to_texture_submit(
    context: &GpuContext,
    src: &wgpu::Texture,
    dst: &wgpu::Texture,
    w: u32,
    h: u32,
) -> Result<wgpu::SubmissionIndex, String> {
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("export-gpu-blit"),
        });
    encoder.copy_texture_to_texture(
        src.as_image_copy(),
        dst.as_image_copy(),
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    Ok(context.queue().submit([encoder.finish()]))
}

/// GPU-to-GPU blit from src to dst and wait for completion.
/// Used by the zero-copy export path to write compositor output into an IOSurface-backed texture.
pub fn blit_to_texture(
    context: &GpuContext,
    src: &wgpu::Texture,
    dst: &wgpu::Texture,
    w: u32,
    h: u32,
) -> Result<(), String> {
    let submission = blit_to_texture_submit(context, src, dst, w, h)?;
    context
        .device()
        .poll(wgpu::PollType::Wait {
            submission_index: Some(submission),
            timeout: Some(std::time::Duration::from_secs(5)),
        })
        .map_err(|error| format!("wait for GPU blit completion: {error:?}"))?;
    Ok(())
}

pub fn readback_rgba(
    context: &GpuContext,
    texture: &wgpu::Texture,
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    let bytes_per_row = w * 4;
    // wgpu requires rows aligned to 256 bytes
    let padded_bytes_per_row = (bytes_per_row + 255) & !255;
    let buffer_size = (padded_bytes_per_row * h) as u64;

    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback"),
        size: buffer_size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });

    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("readback-encoder"),
        });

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
                bytes_per_row: Some(padded_bytes_per_row),
                rows_per_image: Some(h),
            },
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );

    context.queue().submit([encoder.finish()]);

    let slice = buffer.slice(..);
    map_readback(context, &buffer, None)?;

    let mapped = slice.get_mapped_range();
    let is_bgra = texture.format() == wgpu::TextureFormat::Bgra8Unorm;

    // Strip row padding and convert BGRA→RGBA if needed
    let mut data = Vec::with_capacity((w * h * 4) as usize);
    for row in 0..h {
        let offset = (row * padded_bytes_per_row) as usize;
        let row_bytes = &mapped[offset..offset + (bytes_per_row as usize)];
        data.extend_from_slice(row_bytes);
    }
    drop(mapped);
    buffer.unmap();

    if is_bgra {
        for pixel in data.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
    }

    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readback_returns_each_requested_frame_across_interleaved_callers() {
        let context = pollster::block_on(GpuContext::new()).expect("test GPU");
        let mut ring = ReadbackRing::new(&context, 3, 2);
        for (width, height, pixel) in [
            (3, 2, [255, 0, 0, 255]),
            (3, 2, [0, 255, 0, 255]),
            (3, 2, [0, 0, 255, 255]),
            (1, 1, [41, 72, 103, 255]),
            (3, 2, [14, 27, 39, 255]),
        ] {
            let pixels = pixel.repeat((width * height) as usize);
            let texture = upload_rgba(&context, &pixels, width, height);
            let commands = context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("frame-readback-test"),
                })
                .finish();
            let actual = ring
                .submit_and_read(&context, commands, &texture, width, height)
                .expect("readback");
            assert_eq!(actual, pixels, "readback must belong to this request");
        }
    }

    #[test]
    fn scope_sample_downscales_to_tightly_packed_rgba() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut compositor = compositor::Compositor::new(&context);
        let pixel = [240, 70, 25, 255];
        let texture = upload_rgba(&context, &pixel.repeat(18), 6, 3);
        let pixels = sample_scope_texture(&context, &mut compositor, &texture, 3, 2)
            .expect("scope texture readback");
        assert_eq!(pixels, pixel.repeat(6));
    }

    #[test]
    fn readback_ring_returns_canonical_rgba() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let texture = context.create_render_texture(1, 1, "readback-test-source");
        let source = if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
            [0, 0, 255, 255]
        } else {
            [255, 0, 0, 255]
        };
        write_texture_data(&context, &texture, &source, 1, 1);
        let render_cmds = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("readback-test-render-commands"),
            })
            .finish();

        let mut ring = ReadbackRing::new(&context, 1, 1);
        let rgba = ring
            .submit_and_read(&context, render_cmds, &texture, 1, 1)
            .expect("readback");

        assert_eq!(&rgba[..4], &[255, 0, 0, 255]);
    }
}
