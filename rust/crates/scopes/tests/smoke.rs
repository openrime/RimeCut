//! Smoke tests for the `scopes` crate.
//!
//! These are contract tests: they guarantee (a) the `oximedia-scopes` version
//! we pin still exposes the two v1 kinds and (b) our RGBA→RGB24 adapter
//! doesn't panic or misalign for representative frame sizes. They are pure
//! CPU, deterministic, and safe to run in CI without a GPU.

use scopes::{OximediaAnalyzer, ScopeAnalyzer, ScopeConfig, ScopeError, ScopeKind};

/// Synthesise an RGBA frame with a diagonal gradient — non-trivial content
/// so both waveform and vectorscope have something to draw.
fn synth_rgba_frame(width: u32, height: u32) -> Vec<u8> {
    let mut data = Vec::with_capacity((width * height * 4) as usize);
    for y in 0..height {
        for x in 0..width {
            data.push(((x * 255) / width.max(1)) as u8); // R: horizontal ramp
            data.push(((y * 255) / height.max(1)) as u8); // G: vertical ramp
            data.push(((x + y) * 255 / (width + height).max(1)) as u8); // B: diagonal
            data.push(255); // A: opaque
        }
    }
    data
}

fn any_non_black(data: &[u8]) -> bool {
    data.chunks_exact(4)
        .any(|p| p[0] > 0 || p[1] > 0 || p[2] > 0)
}

#[test]
fn analyzer_produces_expected_rgb_parade_shape() {
    let analyzer = OximediaAnalyzer::new(ScopeConfig::default());
    let frame = synth_rgba_frame(64, 64);
    let scope = analyzer
        .analyze(&frame, 64, 64, ScopeKind::WaveformRgbParade)
        .expect("analyze rgb parade");

    // Default scope config = 320x320 RGBA8
    assert_eq!(scope.width, 320);
    assert_eq!(scope.height, 320);
    assert_eq!(scope.data.len(), (320 * 320 * 4) as usize);
    assert_eq!(scope.kind, ScopeKind::WaveformRgbParade);
    assert!(any_non_black(&scope.data), "parade rendered no content");
}

#[test]
fn analyzer_produces_expected_vectorscope_shape() {
    let analyzer = OximediaAnalyzer::new(ScopeConfig::default());
    let frame = synth_rgba_frame(64, 64);
    let scope = analyzer
        .analyze(&frame, 64, 64, ScopeKind::Vectorscope)
        .expect("analyze vectorscope");

    assert_eq!(scope.width, 320);
    assert_eq!(scope.height, 320);
    assert_eq!(scope.data.len(), (320 * 320 * 4) as usize);
    assert_eq!(scope.kind, ScopeKind::Vectorscope);
    assert!(
        any_non_black(&scope.data),
        "vectorscope rendered no content"
    );
}

#[test]
fn analyzer_rejects_too_small_frame() {
    let analyzer = OximediaAnalyzer::new(ScopeConfig::default());
    let tiny = vec![0u8; 10]; // claims 64x64 but only 10 bytes
    let result = analyzer.analyze(&tiny, 64, 64, ScopeKind::WaveformRgbParade);
    match result {
        Err(ScopeError::FrameTooSmall {
            expected,
            got,
            width,
            height,
        }) => {
            assert_eq!(expected, 64 * 64 * 4);
            assert_eq!(got, 10);
            assert_eq!(width, 64);
            assert_eq!(height, 64);
        }
        other => panic!("expected FrameTooSmall, got {other:?}"),
    }
}

#[test]
fn analyzer_accepts_extra_trailing_bytes() {
    // `copy_texture_to_buffer` may leave row-alignment padding at the end.
    let analyzer = OximediaAnalyzer::new(ScopeConfig::default());
    let mut frame = synth_rgba_frame(32, 32);
    frame.extend_from_slice(&[0u8; 64]); // simulate trailing padding
    let scope = analyzer
        .analyze(&frame, 32, 32, ScopeKind::WaveformRgbParade)
        .expect("padded frame should analyze cleanly");
    assert!(any_non_black(&scope.data));
}

#[test]
fn custom_config_changes_output_size() {
    let analyzer = OximediaAnalyzer::new(ScopeConfig {
        width: 256,
        height: 256,
        show_graticule: false,
        show_labels: false,
    });
    let frame = synth_rgba_frame(64, 64);
    let scope = analyzer
        .analyze(&frame, 64, 64, ScopeKind::Vectorscope)
        .expect("analyze at 256x256");
    assert_eq!(scope.width, 256);
    assert_eq!(scope.height, 256);
    assert_eq!(scope.data.len(), (256 * 256 * 4) as usize);
}
