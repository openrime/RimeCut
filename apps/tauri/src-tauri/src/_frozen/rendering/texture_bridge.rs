use std::time::Instant;

use gpu::GpuContext;
use gpu::wgpu;

// ── Double-buffered readback ring ──────────────────────────────────────

struct ReadbackSlot {
    buffer: wgpu::Buffer,
}

enum ReadbackPhase {
    Cold,
    Priming { cached_data: Vec<u8> },
    Steady { pending_slot: usize },
}

pub struct ReadbackRing {
    slots: [ReadbackSlot; 2],
    phase: ReadbackPhase,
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

        let make_slot = |label| ReadbackSlot {
            buffer: context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: buffer_size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            }),
        };

        Self {
            slots: [make_slot("readback-ring-0"), make_slot("readback-ring-1")],
            phase: ReadbackPhase::Cold,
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
    ) -> Vec<u8> {
        if w != self.width || h != self.height {
            *self = Self::new(context, w, h);
        }

        match std::mem::replace(&mut self.phase, ReadbackPhase::Cold) {
            ReadbackPhase::Cold => {
                let copy_cmds = self.encode_copy(context, texture, 0);
                context.queue().submit([render_cmds, copy_cmds]);

                let slice = self.slots[0].buffer.slice(..);
                slice.map_async(wgpu::MapMode::Read, |_| {});
                context
                    .device()
                    .poll(wgpu::PollType::wait_indefinitely())
                    .unwrap();

                let data = self.read_and_unmap(0);
                self.phase = ReadbackPhase::Priming {
                    cached_data: data.clone(),
                };
                data
            }

            ReadbackPhase::Priming { cached_data } => {
                let copy_cmds = self.encode_copy(context, texture, 0);
                context.queue().submit([render_cmds, copy_cmds]);

                self.slots[0]
                    .buffer
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, |_| {});

                self.phase = ReadbackPhase::Steady { pending_slot: 0 };
                cached_data
            }

            ReadbackPhase::Steady { pending_slot } => {
                let t0 = Instant::now();

                // Submit new GPU work FIRST so render overlaps with the poll wait
                let write_slot = 1 - pending_slot;
                let copy_cmds = self.encode_copy(context, texture, write_slot);
                context.queue().submit([render_cmds, copy_cmds]);
                let t_submit = t0.elapsed();

                // Now block for the previous frame's buffer
                context
                    .device()
                    .poll(wgpu::PollType::wait_indefinitely())
                    .unwrap();
                let t_poll = t0.elapsed();

                let data = self.read_and_unmap(pending_slot);
                let t_read = t0.elapsed();

                eprintln!(
                    "  [readback] submit={:.1}ms poll={:.1}ms read={:.1}ms",
                    t_submit.as_secs_f64() * 1000.0,
                    (t_poll - t_submit).as_secs_f64() * 1000.0,
                    (t_read - t_poll).as_secs_f64() * 1000.0,
                );

                self.slots[write_slot]
                    .buffer
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, |_| {});

                self.phase = ReadbackPhase::Steady {
                    pending_slot: write_slot,
                };
                data
            }
        }
    }

    fn encode_copy(
        &self,
        context: &GpuContext,
        texture: &wgpu::Texture,
        slot: usize,
    ) -> wgpu::CommandBuffer {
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
                buffer: &self.slots[slot].buffer,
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

    fn read_and_unmap(&self, slot: usize) -> Vec<u8> {
        let mapped = self.slots[slot].buffer.slice(..).get_mapped_range();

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
        self.slots[slot].buffer.unmap();

        if self.is_bgra {
            for pixel in data.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
        }

        data
    }
}

// ── One-shot upload / readback (used by effects & masks) ───────────────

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

    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &data,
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

    texture
}

pub fn readback_rgba(context: &GpuContext, texture: &wgpu::Texture, w: u32, h: u32) -> Vec<u8> {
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
    slice.map_async(wgpu::MapMode::Read, |_| {});
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .unwrap();

    let mapped = slice.get_mapped_range();
    let is_bgra = context.texture_format() == wgpu::TextureFormat::Bgra8Unorm;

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

    data
}
