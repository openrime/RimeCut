use std::collections::HashMap;

use gpu::wgpu;

pub struct StoredTexture {
    texture: wgpu::Texture,
    width: u32,
    height: u32,
    luma: Option<wgpu::Texture>,
}

impl StoredTexture {
    pub fn new(texture: wgpu::Texture, width: u32, height: u32) -> Self {
        Self {
            texture,
            width,
            height,
            luma: None,
        }
    }

    pub fn texture(&self) -> &wgpu::Texture {
        &self.texture
    }

    pub(crate) fn luma(&self) -> Option<&wgpu::Texture> {
        self.luma.as_ref()
    }
}

#[derive(Default)]
pub struct TextureStore {
    textures: HashMap<String, StoredTexture>,
}

impl TextureStore {
    pub fn upsert(&mut self, id: String, texture: wgpu::Texture, width: u32, height: u32) {
        self.textures
            .insert(id, StoredTexture::new(texture, width, height));
    }

    /// If a texture with `id` already exists and has the same dimensions,
    /// return a reference to it so the caller can overwrite its contents
    /// in-place (via `copy_external_image_to_texture` / `write_texture`).
    /// This avoids allocating a new GPU texture and waiting for the old
    /// one's deferred `destroy()` to actually free memory.
    pub fn reuse(&self, id: &str, width: u32, height: u32) -> Option<&wgpu::Texture> {
        let entry = self.textures.get(id)?;
        if entry.width == width && entry.height == height {
            Some(&entry.texture)
        } else {
            None
        }
    }

    pub fn get(&self, id: &str) -> Option<&StoredTexture> {
        self.textures.get(id)
    }

    pub(crate) fn set_luma(&mut self, id: &str, luma: wgpu::Texture) {
        if let Some(entry) = self.textures.get_mut(id) {
            entry.luma = Some(luma);
        }
    }

    pub fn snapshot(&self, limit: usize) -> Vec<super::compositor::TextureSnapshotEntry> {
        let mut entries: Vec<_> = self
            .textures
            .iter()
            .take(limit)
            .map(
                |(texture_id, texture)| super::compositor::TextureSnapshotEntry {
                    texture_id: texture_id.clone(),
                    width: texture.width,
                    height: texture.height,
                },
            )
            .collect();
        entries.sort_by(|left, right| left.texture_id.cmp(&right.texture_id));
        entries
    }

    pub fn remove(&mut self, id: &str) {
        self.textures.remove(id);
    }

    /// Move a prepared texture to its render id and keep the previous allocation for reuse.
    pub fn promote(&mut self, prepared_id: &str, render_id: String) -> bool {
        let Some(prepared) = self.textures.remove(prepared_id) else {
            return false;
        };
        if let Some(previous) = self.textures.insert(render_id, prepared) {
            self.textures.insert(prepared_id.to_owned(), previous);
        }
        true
    }

    /// Drop every named texture. Session teardown calls this while keeping the
    /// device and the compositor pipelines alive.
    pub fn clear(&mut self) {
        self.textures.clear();
    }
}
