use gpu::wgpu;
use gpu::GpuContext;

// ── Bounded staging-pool readback ring ─────────────────────────────────

const MAX_RETAINED_READBACK_BUFFERS: usize = 2;

pub struct PendingFrameReadback {
    device: wgpu::Device,
    buffer: wgpu::Buffer,
    capacity: u64,
    receiver: std::sync::mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
    submission: wgpu::SubmissionIndex,
    width: u32,
    height: u32,
    bytes_per_row: u32,
    padded_bytes_per_row: u32,
    is_bgra: bool,
}

impl PendingFrameReadback {
    pub fn wait_and_read(self) -> Result<(Vec<u8>, u64, wgpu::Buffer), String> {
        let wait_result = self
            .device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(self.submission),
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .map_err(|error| format!("GPU readback wait: {error}"))
            .and_then(|_| {
                self.receiver
                    .try_recv()
                    .map_err(|error| format!("GPU map callback: {error}"))
            })
            .and_then(|result| result.map_err(|error| format!("GPU map failed: {error}")));
        if let Err(error) = wait_result {
            self.buffer.unmap();
            return Err(error);
        }

        let mapped_size = u64::from(self.padded_bytes_per_row) * u64::from(self.height);
        let mapped = self.buffer.slice(..mapped_size).get_mapped_range();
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

        Ok((data, self.capacity, self.buffer))
    }
}

pub struct ReadbackRing {
    buffers: Vec<(u64, wgpu::Buffer)>,
    is_bgra: bool,
}

impl ReadbackRing {
    pub fn new(context: &GpuContext, w: u32, h: u32) -> Self {
        let bytes_per_row = w * 4;
        let padded_bytes_per_row = (bytes_per_row + 255) & !255;
        let buffer_size = (u64::from(padded_bytes_per_row) * u64::from(h)).max(256);
        let is_bgra = context.texture_format() == wgpu::TextureFormat::Bgra8Unorm;

        let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
            label: Some("request-readback"),
            size: buffer_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        Self {
            buffers: vec![(buffer_size, buffer)],
            is_bgra,
        }
    }

    pub fn submit(
        &mut self,
        context: &GpuContext,
        render_cmds: wgpu::CommandBuffer,
        texture: &wgpu::Texture,
        w: u32,
        h: u32,
    ) -> PendingFrameReadback {
        let bytes_per_row = w * 4;
        let padded_bytes_per_row = (bytes_per_row + 255) & !255;
        let required_size = (u64::from(padded_bytes_per_row) * u64::from(h)).max(256);
        let (capacity, buffer) = if let Some(index) = self
            .buffers
            .iter()
            .position(|(cap, _)| *cap >= required_size)
        {
            self.buffers.swap_remove(index)
        } else {
            let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some("request-readback"),
                size: required_size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            (required_size, buffer)
        };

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
        let submission = context.queue().submit([render_cmds, encoder.finish()]);
        let mapped_size = u64::from(padded_bytes_per_row) * u64::from(h);
        let (sender, receiver) = std::sync::mpsc::channel();
        buffer
            .slice(..mapped_size)
            .map_async(wgpu::MapMode::Read, move |result| {
                let _ = sender.send(result);
            });
        PendingFrameReadback {
            device: context.device().clone(),
            buffer,
            capacity,
            receiver,
            submission,
            width: w,
            height: h,
            bytes_per_row,
            padded_bytes_per_row,
            is_bgra: self.is_bgra,
        }
    }

    pub fn recycle(&mut self, capacity: u64, buffer: wgpu::Buffer) {
        if self.buffers.len() < MAX_RETAINED_READBACK_BUFFERS {
            self.buffers.push((capacity, buffer));
        } else if let Some(smallest) = self
            .buffers
            .iter()
            .enumerate()
            .min_by_key(|(_, (cap, _))| *cap)
            .filter(|(_, (cap, _))| *cap < capacity)
            .map(|(index, _)| index)
        {
            self.buffers[smallest] = (capacity, buffer);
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
        let pending = self.submit(context, render_cmds, texture, w, h);
        let (data, capacity, buffer) = pending.wait_and_read()?;
        self.recycle(capacity, buffer);
        Ok(data)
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

    #[test]
    fn readback_ring_supports_unlocked_concurrent_pending_submissions_and_recycles_buffers() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut ring = ReadbackRing::new(&context, 4, 4);
        let tex_a = upload_rgba(&context, &[210, 40, 15, 255].repeat(16), 4, 4);
        let tex_b = upload_rgba(&context, &[15, 90, 230, 255].repeat(16), 4, 4);
        let cmds_a = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("concurrent-readback-a"),
            })
            .finish();
        let cmds_b = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("concurrent-readback-b"),
            })
            .finish();
        let pending_a = ring.submit(&context, cmds_a, &tex_a, 4, 4);
        let pending_b = ring.submit(&context, cmds_b, &tex_b, 4, 4);
        // Wait outside any borrow of `ring`, mirroring `gpu_render_frame` dropping `state.gpu.lock()`.
        let (rgba_a, cap_a, buf_a) = pending_a.wait_and_read().expect("readback a");
        let (rgba_b, cap_b, buf_b) = pending_b.wait_and_read().expect("readback b");
        assert_eq!(rgba_a, [210, 40, 15, 255].repeat(16));
        assert_eq!(rgba_b, [15, 90, 230, 255].repeat(16));
        ring.recycle(cap_a, buf_a);
        ring.recycle(cap_b, buf_b);
        assert_eq!(ring.buffers.len(), 2);
    }
}
