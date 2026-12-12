//! Block-cached `Read + Seek` over a JavaScript `File` via synchronous
//! callback.
//!
//! The JS side (running in a Web Worker) provides a `readAt(offset, length)`
//! function that calls `FileReaderSync.readAsArrayBuffer(file.slice(…))`.
//! This struct caches recently-read 1 MiB blocks so that sequential reads
//! within the same region don't cross the WASM↔JS boundary repeatedly.
//!
//! Typical telemetry parse of a 3 GB DJI .osv touches ~10–50 MB (moov atom +
//! metadata tracks), resulting in 10–50 JS callbacks instead of a single 3 GB
//! `file.arrayBuffer()`.

use std::collections::BTreeMap;
use std::io::{self, Read, Seek, SeekFrom};

use js_sys::{Function, Uint8Array};
use wasm_bindgen::JsValue;

/// 1 MiB block size — large enough to amortize cross-boundary overhead,
/// small enough that individual reads are fast.
const BLOCK_SIZE: u64 = 1 << 20;

/// Maximum cached blocks. 32 blocks × 1 MiB = 32 MiB ceiling.
const MAX_CACHE_BLOCKS: usize = 32;

pub(crate) struct JsFileReader {
    /// JS callback: `(offset: number, length: number) => Uint8Array`.
    read_fn: Function,
    file_size: u64,
    position: u64,
    /// Block index → data. BTreeMap so eviction of the oldest index is O(1).
    cache: BTreeMap<u64, Box<[u8]>>,
    /// FIFO insertion order for LRU eviction.
    insert_order: Vec<u64>,
}

impl JsFileReader {
    pub fn new(read_fn: Function, file_size: u64) -> Self {
        Self {
            read_fn,
            file_size,
            position: 0,
            cache: BTreeMap::new(),
            insert_order: Vec::with_capacity(MAX_CACHE_BLOCKS),
        }
    }

    /// Ensure the block at `block_idx` is in cache, fetching from JS if not.
    fn ensure_block(&mut self, block_idx: u64) -> io::Result<()> {
        if self.cache.contains_key(&block_idx) {
            return Ok(());
        }

        // Evict oldest if at capacity.
        while self.cache.len() >= MAX_CACHE_BLOCKS {
            if let Some(oldest) = self.insert_order.first().copied() {
                self.insert_order.remove(0);
                self.cache.remove(&oldest);
            }
        }

        let offset = block_idx * BLOCK_SIZE;
        let length = (self.file_size - offset).min(BLOCK_SIZE);

        let js_offset = JsValue::from_f64(offset as f64);
        let js_length = JsValue::from_f64(length as f64);

        let result = self
            .read_fn
            .call2(&JsValue::NULL, &js_offset, &js_length)
            .map_err(|e| {
                io::Error::new(
                    io::ErrorKind::Other,
                    format!("JS readAt callback failed: {e:?}"),
                )
            })?;

        let array = Uint8Array::new(&result);
        let mut data = vec![0u8; array.length() as usize];
        array.copy_to(&mut data);

        self.cache.insert(block_idx, data.into_boxed_slice());
        self.insert_order.push(block_idx);
        Ok(())
    }
}

impl Read for JsFileReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let remaining = self.file_size.saturating_sub(self.position) as usize;
        if remaining == 0 {
            return Ok(0);
        }
        // Fill the entire buffer (or up to EOF), reading across block
        // boundaries. Many parsers call `read()` instead of `read_exact()`
        // and assume the full amount is returned — matching `Cursor` behavior.
        let target = buf.len().min(remaining);
        let mut filled = 0;

        while filled < target {
            let block_idx = self.position / BLOCK_SIZE;
            let offset_in_block = (self.position % BLOCK_SIZE) as usize;

            self.ensure_block(block_idx)?;
            let block = self.cache.get(&block_idx).unwrap();
            let avail = block.len() - offset_in_block;
            let n = (target - filled).min(avail);

            buf[filled..filled + n].copy_from_slice(&block[offset_in_block..offset_in_block + n]);
            filled += n;
            self.position += n as u64;
        }

        Ok(filled)
    }
}

impl Seek for JsFileReader {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let new_pos = match pos {
            SeekFrom::Start(n) => n as i64,
            SeekFrom::End(n) => self.file_size as i64 + n,
            SeekFrom::Current(n) => self.position as i64 + n,
        };

        if new_pos < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "seek to negative position",
            ));
        }

        self.position = new_pos as u64;
        Ok(self.position)
    }
}
