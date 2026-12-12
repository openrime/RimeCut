use std::collections::HashMap;

use gpu::{GpuContext, wgpu};

type TextureKey = (u32, u32);

const SHRINK_AFTER_FRAMES: u32 = 120;

#[derive(Default)]
pub struct TexturePool {
    available: HashMap<TextureKey, Vec<wgpu::Texture>>,
    in_use: Vec<(TextureKey, wgpu::Texture)>,
    frame_active: bool,
    idle_frames: u32,
    intermediate: bool,
}

impl TexturePool {
    pub fn intermediate() -> Self {
        Self {
            intermediate: true,
            ..Self::default()
        }
    }

    pub fn recycle_frame(&mut self) {
        for (key, texture) in self.in_use.drain(..) {
            self.available.entry(key).or_default().push(texture);
        }

        if !std::mem::take(&mut self.frame_active) && !self.available.is_empty() {
            self.idle_frames += 1;
        } else {
            self.idle_frames = 0;
        }

        if self.idle_frames >= SHRINK_AFTER_FRAMES {
            self.available.clear();
            self.idle_frames = 0;
        }
    }

    pub fn acquire(
        &mut self,
        context: &GpuContext,
        width: u32,
        height: u32,
        label: &'static str,
    ) -> wgpu::Texture {
        let key = (width, height);
        self.frame_active = true;
        let texture = self
            .available
            .get_mut(&key)
            .and_then(Vec::pop)
            .unwrap_or_else(|| {
                if self.intermediate {
                    context.create_intermediate_texture(width, height, label)
                } else {
                    context.create_render_texture(width, height, label)
                }
            });
        self.in_use.push((key, texture.clone()));
        texture
    }

    pub fn release(&mut self, texture: &wgpu::Texture) -> bool {
        let Some(index) = self
            .in_use
            .iter()
            .position(|(_, candidate)| candidate == texture)
        else {
            return false;
        };
        let (key, texture) = self.in_use.swap_remove(index);
        self.available.entry(key).or_default().push(texture);
        // Retain released intermediates for the next frame. The pool is already
        // bounded by simultaneous demand; frame-end live counts exclude these
        // textures and must not be used to trim it.
        true
    }

    /// Drop retained and in-use intermediate textures. Session teardown uses
    /// this to return pooled memory to the baseline without touching the device.
    pub fn clear(&mut self) {
        self.available.clear();
        self.in_use.clear();
        self.frame_active = false;
        self.idle_frames = 0;
    }

    /// Returns whether this pool still tracks `texture` (live or retained for
    /// reuse), i.e. whether [`Self::take`] can transfer it to a caller.
    #[must_use]
    pub fn owns(&self, texture: &wgpu::Texture) -> bool {
        self.in_use
            .iter()
            .any(|(_, candidate)| candidate == texture)
            || self
                .available
                .values()
                .any(|textures| textures.iter().any(|candidate| candidate == texture))
    }

    /// Remove `texture` from the transient pool because the caller now owns it
    /// beyond the current frame (a named texture-store entry or a retained
    /// frame lease). Without this, the next frame's recycle would hand the
    /// same texture to an intermediate that clears or paints over pixels the
    /// caller still references.
    pub fn take(&mut self, texture: &wgpu::Texture) -> bool {
        if let Some(index) = self
            .in_use
            .iter()
            .position(|(_, candidate)| candidate == texture)
        {
            self.in_use.swap_remove(index);
            return true;
        }
        for textures in self.available.values_mut() {
            if let Some(index) = textures.iter().position(|candidate| candidate == texture) {
                textures.swap_remove(index);
                return true;
            }
        }
        false
    }

    #[cfg(test)]
    fn retained_count(&self) -> usize {
        self.in_use.len() + self.available.values().map(Vec::len).sum::<usize>()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn released_texture_is_reused_within_the_same_frame() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut pool = TexturePool::default();
        let first = pool.acquire(&context, 16, 16, "first");
        assert!(pool.release(&first));
        let second = pool.acquire(&context, 16, 16, "second");
        assert_eq!(first, second);
        assert_eq!(pool.retained_count(), 1);
    }

    #[test]
    fn released_intermediates_remain_reusable_across_frames() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut pool = TexturePool::default();
        let scene = pool.acquire(&context, 16, 16, "scene");
        let layer = pool.acquire(&context, 16, 16, "layer");
        let output = pool.acquire(&context, 16, 16, "output");
        assert!(pool.release(&scene));
        assert!(pool.release(&layer));
        for _ in 0..130 {
            pool.recycle_frame();
            let textures = [
                pool.acquire(&context, 16, 16, "scene"),
                pool.acquire(&context, 16, 16, "layer"),
                pool.acquire(&context, 16, 16, "output"),
            ];
            assert!(
                textures.iter().all(|texture| {
                    texture == &scene || texture == &layer || texture == &output
                }),
                "steady-state rendering must not allocate replacement textures"
            );
            assert!(pool.release(&textures[0]));
            assert!(pool.release(&textures[1]));
        }
    }

    #[test]
    fn fully_released_active_frames_are_not_idle() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut pool = TexturePool::default();
        let original = pool.acquire(&context, 16, 16, "original");
        assert!(pool.release(&original));
        for _ in 0..130 {
            pool.recycle_frame();
            let texture = pool.acquire(&context, 16, 16, "active");
            assert_eq!(texture, original);
            assert!(pool.release(&texture));
        }
        for _ in 0..=SHRINK_AFTER_FRAMES {
            pool.recycle_frame();
        }
        assert_eq!(pool.retained_count(), 0);
    }

    #[test]
    fn taken_texture_stays_out_of_later_frames() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut pool = TexturePool::default();
        let owned = pool.acquire(&context, 16, 16, "owned");
        assert!(pool.owns(&owned));
        assert!(pool.take(&owned));
        assert!(!pool.owns(&owned));
        assert!(!pool.take(&owned));
        pool.recycle_frame();
        let next = pool.acquire(&context, 16, 16, "next");
        assert_ne!(
            owned, next,
            "a taken texture belongs to its caller, not the transient pool"
        );
    }
}
