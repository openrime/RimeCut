use std::io::{Read, Seek};

use media_telemetry_types::MediaTelemetry;

use crate::ParseError;

pub trait ReadSeek: Read + Seek {}

impl<T: Read + Seek + ?Sized> ReadSeek for T {}

pub trait ExtensionParser: Send + Sync {
    fn try_parse(&self, data: &[u8], filepath: &str) -> Result<MediaTelemetry, ParseError>;

    fn try_parse_reader(
        &self,
        _reader: &mut dyn ReadSeek,
        _file_size: u64,
        _filepath: &str,
    ) -> Result<MediaTelemetry, ParseError> {
        Err(ParseError::UnsupportedFormat)
    }
}
