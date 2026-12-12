//! Versioned, synchronous telemetry extension boundary. This is independent of
//! the GPU/codec plugin descriptor; existing native plugin ABI layouts do not change.

use std::ffi::c_void;
use std::io::{self, Read, Seek, SeekFrom};
use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::rc::Rc;

pub const TELEMETRY_SOURCE_ABI_VERSION: u32 = 1;
pub const TELEMETRY_EXTENSION_ABI_VERSION: u32 = 1;
pub const TELEMETRY_EXTENSION_ENTRY_SYMBOL: &[u8] = b"rimecut_telemetry_extension_v1\0";
pub const TELEMETRY_PARSE_OK: u32 = 0;
pub const TELEMETRY_PARSE_UNSUPPORTED: u32 = 1;
pub const TELEMETRY_PARSE_MALFORMED: u32 = 2;
pub const TELEMETRY_PARSE_IO_ERROR: u32 = 3;

/// Only UNSUPPORTED permits the host parser to try another implementation.
/// OK contains a versioned RMT1 telemetry transport; errors contain a UTF-8 diagnostic.
/// Each nonempty output must be returned to this extension's free_buffer once.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct TelemetryParseResultV1 {
    pub status: u32,
    pub output: crate::OwnedBytes,
}

/// No pending state: sources, callbacks and borrowed names cannot escape this
/// invocation. The host may run the entire synchronous call on its worker pool.
pub type TelemetryParseFn = unsafe extern "C" fn(
    source: TelemetrySourceV1,
    name: crate::ByteSlice,
) -> TelemetryParseResultV1;
pub type TelemetryExtensionEntryFn = unsafe extern "C" fn() -> TelemetryExtensionV1;

/// Optional additional entry in a library loaded by the native plugin loader.
/// Does not change NativePluginDescriptorV4 or NativeHostV2 layouts.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct TelemetryExtensionV1 {
    pub abi_version: u32,
    pub parse: TelemetryParseFn,
    pub free_buffer: crate::NativePluginFreeFn,
}
pub const TELEMETRY_READ_OK: u32 = 0;
pub const TELEMETRY_READ_OUT_OF_BOUNDS: u32 = 1;
pub const TELEMETRY_READ_IO_ERROR: u32 = 2;

/// Reads exactly `length` bytes into caller-owned storage. No allocation crosses
/// the boundary. The callback must not retain `destination` or unwind.
pub type TelemetryReadAtFn = unsafe extern "C" fn(
    context: *mut c_void,
    offset: u64,
    destination: *mut u8,
    length: usize,
) -> u32;

/// Borrowed for one synchronous extension invocation, on the invoking thread.
/// The host retains the reader and access permission until invocation returns.
/// Copies of this descriptor do not extend that lifetime or allow concurrent use.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct TelemetrySourceV1 {
    pub abi_version: u32,
    pub context: *mut c_void,
    pub size: u64,
    pub read_at: TelemetryReadAtFn,
}

/// Host-owned storage. Must not move while a borrowed descriptor is in use.
pub struct HostTelemetrySource<R> {
    reader: R,
    size: u64,
}

impl<R: Read + Seek> HostTelemetrySource<R> {
    pub fn new(reader: R, size: u64) -> Self {
        Self { reader, size }
    }

    /// The descriptor is valid only while `self` stays at this address. The
    /// caller must serialize access and not otherwise use `self` during calls.
    pub fn descriptor(&mut self) -> TelemetrySourceV1 {
        TelemetrySourceV1 {
            abi_version: TELEMETRY_SOURCE_ABI_VERSION,
            context: std::ptr::from_mut(self).cast(),
            size: self.size,
            read_at: read_at::<R>,
        }
    }
}

unsafe extern "C" fn read_at<R: Read + Seek>(
    context: *mut c_void,
    offset: u64,
    destination: *mut u8,
    length: usize,
) -> u32 {
    if context.is_null() || (length != 0 && destination.is_null()) || length > isize::MAX as usize {
        return TELEMETRY_READ_OUT_OF_BOUNDS;
    }
    // SAFETY: the descriptor contract requires a live, immovable source with
    // exclusive access during this synchronous callback.
    let source = unsafe { &mut *context.cast::<HostTelemetrySource<R>>() };
    let Ok(length_u64) = u64::try_from(length) else {
        return TELEMETRY_READ_OUT_OF_BOUNDS;
    };
    if offset
        .checked_add(length_u64)
        .is_none_or(|end| end > source.size)
    {
        return TELEMETRY_READ_OUT_OF_BOUNDS;
    }
    if length == 0 {
        return TELEMETRY_READ_OK;
    }
    // SAFETY: the caller provides writable storage for length bytes for this
    // callback only. Non-null and representable length were checked above.
    let output = unsafe { std::slice::from_raw_parts_mut(destination, length) };
    match catch_unwind(AssertUnwindSafe(|| {
        source.reader.seek(SeekFrom::Start(offset))?;
        source.reader.read_exact(output)
    })) {
        Ok(Ok(())) => TELEMETRY_READ_OK,
        _ => TELEMETRY_READ_IO_ERROR,
    }
}

/// Plugin-side `Read + Seek` adapter. Deliberately !Send/!Sync: borrowed reader
/// callbacks run only on the invoking thread and cannot escape into background work.
pub struct TelemetryReader {
    source: TelemetrySourceV1,
    position: u64,
    _thread_bound: PhantomData<Rc<()>>,
}

impl TelemetryReader {
    /// # Safety
    /// The source context and callback must remain valid, with exclusive reader
    /// access, for this adapter's entire lifetime. The adapter must be dropped
    /// before the synchronous invocation returns. Callback code must not unwind.
    pub unsafe fn new(source: TelemetrySourceV1) -> io::Result<Self> {
        if source.abi_version != TELEMETRY_SOURCE_ABI_VERSION || source.context.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "incompatible telemetry source",
            ));
        }
        Ok(Self {
            source,
            position: 0,
            _thread_bound: PhantomData,
        })
    }
}

impl Read for TelemetryReader {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let available = self.source.size.saturating_sub(self.position);
        let count = output
            .len()
            .min(usize::try_from(available).unwrap_or(usize::MAX));
        if count == 0 {
            return Ok(0);
        }
        // SAFETY: constructor requires live source and serialized use; output is
        // writable for count bytes and is not retained by the callback.
        let status = unsafe {
            (self.source.read_at)(
                self.source.context,
                self.position,
                output.as_mut_ptr(),
                count,
            )
        };
        if status != TELEMETRY_READ_OK {
            return Err(io::Error::other(format!(
                "telemetry source read failed (status {status})"
            )));
        }
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for TelemetryReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let next = match from {
            SeekFrom::Start(position) => Some(position),
            SeekFrom::End(delta) => self.source.size.checked_add_signed(delta),
            SeekFrom::Current(delta) => self.position.checked_add_signed(delta),
        }
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "telemetry seek out of range")
        })?;
        self.position = next;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read, Seek, SeekFrom};

    #[test]
    fn reader_uses_host_ranges_and_preserves_seek_semantics() {
        let mut source = HostTelemetrySource::new(Cursor::new(vec![10, 20, 30, 40]), 4);
        let descriptor = source.descriptor();
        // SAFETY: source outlives this adapter and calls are serialized in this scope.
        let mut reader = unsafe { TelemetryReader::new(descriptor) }.unwrap();
        let mut bytes = [0; 2];
        reader.read_exact(&mut bytes).unwrap();
        assert_eq!(bytes, [10, 20]);
        assert_eq!(reader.seek(SeekFrom::End(-1)).unwrap(), 3);
        assert_eq!(reader.read(&mut bytes).unwrap(), 1);
        assert_eq!(bytes[0], 40);
        assert_eq!(reader.read(&mut bytes).unwrap(), 0);
        assert!(reader.seek(SeekFrom::Current(-5)).is_err());
        assert_eq!(reader.stream_position().unwrap(), 4);
    }

    #[test]
    fn callback_contains_host_reader_panics() {
        struct PanickingReader;
        impl Read for PanickingReader {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                panic!("host reader panic");
            }
        }
        impl Seek for PanickingReader {
            fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
                Ok(0)
            }
        }
        let mut source = HostTelemetrySource::new(PanickingReader, 1);
        // SAFETY: source stays live and callbacks are serialized until reader drops.
        let mut reader = unsafe { TelemetryReader::new(source.descriptor()) }.unwrap();
        assert!(reader.read(&mut [0]).is_err());
    }

    #[test]
    fn callback_rejects_overflow_and_handles_empty_reads() {
        let mut source = HostTelemetrySource::new(Cursor::new(Vec::<u8>::new()), u64::MAX);
        let descriptor = source.descriptor();
        let mut byte = 5;
        // SAFETY: context is live and destination has room for the requested byte.
        assert_eq!(
            unsafe { (descriptor.read_at)(descriptor.context, u64::MAX, &mut byte, 1) },
            TELEMETRY_READ_OUT_OF_BOUNDS
        );
        assert_eq!(byte, 5);
        // SAFETY: zero bytes require no destination storage; context is live.
        assert_eq!(
            unsafe { (descriptor.read_at)(descriptor.context, u64::MAX, std::ptr::null_mut(), 0) },
            TELEMETRY_READ_OK
        );
    }

    #[test]
    fn reader_rejects_incompatible_descriptors() {
        let mut source = HostTelemetrySource::new(Cursor::new(vec![1]), 1);
        let mut descriptor = source.descriptor();
        descriptor.abi_version += 1;
        // SAFETY: source remains live; invalid version must be rejected before callback use.
        assert!(unsafe { TelemetryReader::new(descriptor) }.is_err());
    }

    #[test]
    fn callback_rejects_out_of_bounds_without_touching_destination() {
        let mut source = HostTelemetrySource::new(Cursor::new(vec![1, 2]), 2);
        let descriptor = source.descriptor();
        let mut destination = [99; 2];
        // SAFETY: descriptor context and writable destination are live for this call.
        let status =
            unsafe { (descriptor.read_at)(descriptor.context, 1, destination.as_mut_ptr(), 2) };
        assert_eq!(status, TELEMETRY_READ_OUT_OF_BOUNDS);
        assert_eq!(destination, [99, 99]);
    }

    #[test]
    fn callback_io_errors_do_not_become_eof_or_success() {
        let mut source = HostTelemetrySource::new(Cursor::new(vec![1]), 2);
        // SAFETY: source outlives adapter; declared size intentionally exceeds actual data.
        let mut reader = unsafe { TelemetryReader::new(source.descriptor()) }.unwrap();
        assert!(reader.read_exact(&mut [0; 2]).is_err());
    }

    #[test]
    fn seek_allows_past_eof_but_never_reads_outside_source() {
        let mut source = HostTelemetrySource::new(Cursor::new(vec![1]), 1);
        // SAFETY: source outlives adapter and calls remain serialized.
        let mut reader = unsafe { TelemetryReader::new(source.descriptor()) }.unwrap();
        assert_eq!(reader.seek(SeekFrom::Start(u64::MAX)).unwrap(), u64::MAX);
        assert_eq!(reader.read(&mut [0]).unwrap(), 0);
        assert!(reader.seek(SeekFrom::Current(1)).is_err());
        assert_eq!(reader.stream_position().unwrap(), u64::MAX);
    }
}
