//! Compile with RIMECUT_CLI_EXPORT_BUNDLE pointing at a built export bundle.
#[test]
fn embedded_bundle_is_available_without_a_runtime_directory() {
    if std::env::var_os("RIMECUT_CLI_EXPORT_BUNDLE").is_none() {
        return;
    }
    assert!(rimecut_cli::embedded_export_asset("index.html").is_some());
    assert!(rimecut_cli::embedded_export_asset("export-bundle.js").is_some());
    assert!(
        rimecut_cli::embedded_export_asset("vendor/rimecut-wasm/rimecut_wasm_bg.wasm").is_some()
    );
    assert!(rimecut_cli::embedded_export_asset("../index.html").is_none());
    assert!(rimecut_cli::embedded_export_asset("missing.js").is_none());
}
