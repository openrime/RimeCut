use rimecut_headless::OpaqueFrameHandle;
use rimecut_headless::{
    InProcessReadbackProvider, ReadbackPixelFormat, ReadbackRequest, SharedMemoryTransportKind,
};

#[test]
fn in_process_readback_maps_and_releases_without_ipc_bytes() {
    let provider = InProcessReadbackProvider::new(1024 * 1024);
    let handle = OpaqueFrameHandle {
        frame_id: "frame-1".into(),
        owner_provider_id: "org.rimecut.web-codec".into(),
        handle_kind: "webgpu-texture".into(),
        handle_version: 1,
        width: 2,
        height: 2,
        pts_us: 0,
        sample_index: 0,
        lifetime_token: "life-1".into(),
        compatible_capabilities: vec!["render.compositor/v1".into()],
        gpu_interop: "webgpu".into(),
    };
    let buffer = provider
        .request(ReadbackRequest {
            handle,
            format: ReadbackPixelFormat::Rgba8unorm,
            crop: None,
            row_alignment: None,
        })
        .expect("allocate shared buffer");
    assert_eq!(buffer.byte_length, 16);
    assert_eq!(
        buffer.transport.kind(),
        SharedMemoryTransportKind::InProcessArraybuffer
    );
    let mapped = provider.map(&buffer.buffer_id).expect("map buffer");
    assert_eq!(mapped.len(), 16);
    provider.release(&buffer.buffer_id).expect("release buffer");
    assert!(provider.map(&buffer.buffer_id).is_err());
}
