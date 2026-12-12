use effects::ReadbackResult;
use serde::Serialize;

const MAGIC: &[u8; 4] = b"RCR1";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadbackMetadata<'a> {
    id: &'a str,
    frame_index: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    offset: usize,
    length: usize,
}

/// Small UTF-8 metadata followed by raw readback bytes. Unlike serializing
/// Vec<u8> as JSON numbers, this keeps the native IPC payload near its GPU size.
pub fn encode_readbacks(readbacks: &[ReadbackResult]) -> Result<Vec<u8>, String> {
    let mut offset = 0usize;
    let mut entries = Vec::with_capacity(readbacks.len());
    for readback in readbacks {
        entries.push(ReadbackMetadata {
            id: &readback.id,
            frame_index: readback.frame_index,
            width: readback.width,
            height: readback.height,
            offset,
            length: readback.bytes.len(),
        });
        offset = offset
            .checked_add(readback.bytes.len())
            .ok_or("Readback response size overflow")?;
    }
    let metadata = serde_json::to_vec(&entries).map_err(|error| error.to_string())?;
    let metadata_len = u32::try_from(metadata.len()).map_err(|_| "Readback metadata too large")?;
    let capacity = 8usize
        .checked_add(metadata.len())
        .and_then(|size| size.checked_add(offset))
        .ok_or("Readback response size overflow")?;
    let mut packet = Vec::with_capacity(capacity);
    packet.extend_from_slice(MAGIC);
    packet.extend_from_slice(&metadata_len.to_le_bytes());
    packet.extend_from_slice(&metadata);
    for readback in readbacks {
        packet.extend_from_slice(&readback.bytes);
    }
    Ok(packet)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_preserves_spans_identity_and_optional_geometry() {
        let packet = encode_readbacks(&[
            ReadbackResult {
                id: "灰度".into(),
                bytes: vec![0, 128, 255],
                frame_index: 0x1_0000_0001,
                width: Some(3),
                height: Some(1),
            },
            ReadbackResult {
                id: "state".into(),
                bytes: vec![9, 7],
                frame_index: 8,
                width: None,
                height: None,
            },
        ])
        .expect("encode");
        assert_eq!(&packet[..4], MAGIC);
        let length = u32::from_le_bytes(packet[4..8].try_into().expect("header")) as usize;
        let entries: serde_json::Value =
            serde_json::from_slice(&packet[8..8 + length]).expect("metadata");
        assert_eq!(
            entries[0],
            serde_json::json!({"id":"灰度","frameIndex":4294967297u64,"width":3,"height":1,"offset":0,"length":3})
        );
        assert_eq!(
            entries[1],
            serde_json::json!({"id":"state","frameIndex":8,"offset":3,"length":2})
        );
        assert_eq!(&packet[8 + length..], &[0, 128, 255, 9, 7]);
    }

    #[test]
    fn empty_packet_is_explicit_and_has_no_payload() {
        assert_eq!(encode_readbacks(&[]).expect("empty"), b"RCR1\x02\0\0\0[]");
    }
}
