//! Adapter from the versioned C extension boundary to the existing dispatcher.

use media_telemetry_types::MediaTelemetry;
use rimecut_plugin_api::telemetry::{
    HostTelemetrySource, TELEMETRY_EXTENSION_ABI_VERSION, TELEMETRY_PARSE_IO_ERROR,
    TELEMETRY_PARSE_MALFORMED, TELEMETRY_PARSE_OK, TELEMETRY_PARSE_UNSUPPORTED,
    TelemetryExtensionV1,
};
use rimecut_plugin_api::{ByteSlice, OwnedBytes};

use crate::{ExtensionParser, ParseError, ReadSeek};

/// The caller keeps the allocating library loaded for this adapter's lifetime.
/// Function pointers refer to immutable plugin code; source contexts are created
/// per synchronous invocation and never stored in this adapter.
pub struct NativeTelemetryExtension<'library> {
    descriptor: TelemetryExtensionV1,
    required: bool,
    _library: std::marker::PhantomData<&'library ()>,
}

impl<'library> NativeTelemetryExtension<'library> {
    /// # Safety
    /// All descriptor callbacks must implement the versioned ABI and remain
    /// loaded for this adapter's lifetime, including until result buffers free.
    pub unsafe fn new<T: ?Sized>(
        descriptor: TelemetryExtensionV1,
        _owner: &'library T,
    ) -> Result<Self, ParseError> {
        if descriptor.abi_version != TELEMETRY_EXTENSION_ABI_VERSION {
            return Err(ParseError::MalformedData(
                "incompatible native telemetry extension ABI".into(),
            ));
        }
        Ok(Self {
            descriptor,
            required: false,
            _library: std::marker::PhantomData,
        })
    }

    /// Used only after the caller explicitly selected this extension for a
    /// recognized private format. Unclaimed must not fall through to upstream.
    pub fn required(mut self) -> Self {
        self.required = true;
        self
    }
}

struct ResultBuffer {
    bytes: OwnedBytes,
    free: rimecut_plugin_api::NativePluginFreeFn,
}

impl Drop for ResultBuffer {
    fn drop(&mut self) {
        // SAFETY: the extension constructor requires a live library and matching
        // allocator. This guard is the sole owner of the returned buffer.
        unsafe { (self.free)(self.bytes) };
    }
}

impl ExtensionParser for NativeTelemetryExtension<'_> {
    fn try_parse(&self, data: &[u8], filepath: &str) -> Result<MediaTelemetry, ParseError> {
        self.try_parse_reader(&mut std::io::Cursor::new(data), data.len() as u64, filepath)
    }

    fn try_parse_reader(
        &self,
        reader: &mut dyn ReadSeek,
        file_size: u64,
        filepath: &str,
    ) -> Result<MediaTelemetry, ParseError> {
        let mut source = HostTelemetrySource::new(reader, file_size);
        // SAFETY: source is immovable until synchronous parse returns. The ABI
        // prohibits retaining callbacks/context and the library stays loaded.
        let result = unsafe {
            (self.descriptor.parse)(
                source.descriptor(),
                ByteSlice {
                    ptr: filepath.as_ptr(),
                    len: filepath.len(),
                },
            )
        };
        if !result.output.is_valid() || result.output.len > isize::MAX as usize {
            // Invalid ownership descriptors cannot be safely read or reclaimed.
            return Err(ParseError::MalformedData(
                "native telemetry extension returned invalid output".into(),
            ));
        }
        let output = ResultBuffer {
            bytes: result.output,
            free: self.descriptor.free_buffer,
        };
        let bytes = if output.bytes.len == 0 {
            &[][..]
        } else {
            // SAFETY: validated result descriptor belongs to the live extension;
            // guard frees it only after parsing or copying the diagnostic.
            unsafe { std::slice::from_raw_parts(output.bytes.ptr, output.bytes.len) }
        };
        match result.status {
            TELEMETRY_PARSE_OK => media_telemetry_types::transport::decode_transport(bytes)
                .map_err(|error| {
                    ParseError::MalformedData(format!("invalid native telemetry output: {error}"))
                }),
            TELEMETRY_PARSE_UNSUPPORTED if self.required => Err(ParseError::MalformedData(
                "required telemetry extension did not recognize the source".into(),
            )),
            TELEMETRY_PARSE_UNSUPPORTED => Err(ParseError::UnsupportedFormat),
            TELEMETRY_PARSE_MALFORMED => Err(ParseError::MalformedData(
                String::from_utf8_lossy(bytes).into_owned(),
            )),
            TELEMETRY_PARSE_IO_ERROR => Err(ParseError::Io(std::io::Error::other(
                String::from_utf8_lossy(bytes).into_owned(),
            ))),
            status => Err(ParseError::MalformedData(format!(
                "unknown native telemetry status {status}"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_plugin_api::telemetry::{
        TelemetryParseResultV1, TelemetryReader, TelemetrySourceV1,
    };
    use std::io::Read;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static FREES: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "C" fn parse(source: TelemetrySourceV1, _: ByteSlice) -> TelemetryParseResultV1 {
        // SAFETY: adapter lends a live exclusive source until this call returns.
        let Ok(mut reader) = (unsafe { TelemetryReader::new(source) }) else {
            return TelemetryParseResultV1 {
                status: TELEMETRY_PARSE_IO_ERROR,
                output: OwnedBytes::empty(),
            };
        };
        let mut bytes = [0; 3];
        if reader.read_exact(&mut bytes).is_err() {
            return TelemetryParseResultV1 {
                status: TELEMETRY_PARSE_IO_ERROR,
                output: OwnedBytes::from_vec(b"read failed".to_vec()),
            };
        }
        let (status, output) = match &bytes {
            b"yes" => (
                TELEMETRY_PARSE_OK,
                media_telemetry_types::transport::encode_transport(&MediaTelemetry {
                    camera_brand: Some("reader-extension".into()),
                    ..Default::default()
                })
                .unwrap(),
            ),
            b"bad" => (TELEMETRY_PARSE_MALFORMED, b"claimed but corrupt".to_vec()),
            b"err" => (TELEMETRY_PARSE_OK, b"not JSON".to_vec()),
            b"new" => (99, b"unknown status".to_vec()),
            _ => (TELEMETRY_PARSE_UNSUPPORTED, Vec::new()),
        };
        TelemetryParseResultV1 {
            status,
            output: OwnedBytes::from_vec(output),
        }
    }

    unsafe extern "C" fn free(bytes: OwnedBytes) {
        FREES.fetch_add(1, Ordering::SeqCst);
        // SAFETY: allocation originates above; adapter calls this exactly once.
        unsafe { bytes.reclaim() };
    }

    #[test]
    fn dispatches_host_reader_preserves_errors_and_frees_each_result() {
        // SAFETY: test callbacks are process-lifetime functions implementing V1.
        let extension = unsafe {
            NativeTelemetryExtension::new(
                TelemetryExtensionV1 {
                    abi_version: TELEMETRY_EXTENSION_ABI_VERSION,
                    parse,
                    free_buffer: free,
                },
                &(),
            )
        }
        .unwrap();
        let telemetry =
            crate::parse_from_reader(&mut std::io::Cursor::new(b"yes"), 3, &[&extension]).unwrap();
        assert_eq!(telemetry.camera_brand.as_deref(), Some("reader-extension"));
        assert!(matches!(
            extension.try_parse(b"no!", ""),
            Err(ParseError::UnsupportedFormat)
        ));
        assert!(
            matches!(crate::parse_from_reader(&mut std::io::Cursor::new(b"bad"), 3, &[&extension]), Err(ParseError::MalformedData(message)) if message == "claimed but corrupt")
        );
        assert!(matches!(
            extension.try_parse(b"", ""),
            Err(ParseError::Io(_))
        ));
        assert!(matches!(
            extension.try_parse(b"err", ""),
            Err(ParseError::MalformedData(_))
        ));
        assert!(matches!(
            extension.try_parse(b"new", ""),
            Err(ParseError::MalformedData(_))
        ));
        let required = extension.required();
        assert!(matches!(
            required.try_parse(b"no!", ""),
            Err(ParseError::MalformedData(_))
        ));
        assert_eq!(FREES.load(Ordering::SeqCst), 7);
    }
}
