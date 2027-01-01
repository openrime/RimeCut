mod desktop_updater;
// Force NVIDIA Optimus and AMD PowerXpress to route to the discrete GPU.
// These PE export symbols are checked by the driver at process startup.
#[cfg(target_os = "windows")]
#[no_mangle]
#[used]
pub static NvOptimusEnablement: u32 = 1;

#[cfg(target_os = "windows")]
#[no_mangle]
#[used]
pub static AmdPowerXpressRequestHighPerformance: u32 = 1;

mod android_io;
pub mod authorized_paths;
pub mod headless;
mod native_plugins;
mod network_source;
pub mod plugins;
mod recording;
pub mod rendering;
mod telemetry;

use rendering::commands;
use rendering::state::RenderState;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;

const E2E_ISOLATION_ENV: &str = "RIMECUT_E2E_ISOLATION";
const E2E_DATA_DIR_ENV: &str = "RIMECUT_DATA_DIR";
// Explicit browser arguments replace the Wry defaults for this WebView.
#[cfg(any(target_os = "windows", test))]
const WEBVIEW2_DEFAULT_BROWSER_ARGUMENTS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";
#[cfg(any(target_os = "windows", test))]
const PLATFORM_HEVC_ENCODER_FEATURE: &str = "PlatformHEVCEncoderSupport";
#[cfg(any(target_os = "windows", test))]
const WEBVIEW_TEXTURE_STREAM_FEATURE: &str = "msWebView2TextureStream";
#[cfg(any(target_os = "windows", test))]
const FORCE_HIGH_PERFORMANCE_GPU_SWITCH: &str = "--force_high_performance_gpu";

#[cfg(any(target_os = "windows", test))]
fn webview2_browser_arguments(existing: Option<&str>, proxy: Option<&tauri::Url>) -> String {
    let mut arguments = existing
        .unwrap_or(WEBVIEW2_DEFAULT_BROWSER_ARGUMENTS)
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if let (None, Some(proxy)) = (existing, proxy) {
        let host = proxy
            .host()
            .map(|host| host.to_string())
            .unwrap_or_default();
        let port = proxy
            .port()
            .map(|port| port.to_string())
            .unwrap_or_default();
        arguments.push(format!("--proxy-server={}://{host}:{port}", proxy.scheme()));
    }
    let required_features = [
        PLATFORM_HEVC_ENCODER_FEATURE,
        WEBVIEW_TEXTURE_STREAM_FEATURE,
    ];
    if let Some(argument) = arguments
        .iter_mut()
        .find(|argument| argument.starts_with("--enable-features="))
    {
        for required in required_features {
            let features = argument
                .strip_prefix("--enable-features=")
                .unwrap_or_default();
            if !features.split(',').any(|feature| feature == required) {
                if !features.is_empty() {
                    argument.push(',');
                }
                argument.push_str(required);
            }
        }
    } else {
        arguments.push(format!("--enable-features={}", required_features.join(",")));
    }
    // Ask Chromium's GPU process to open its D3D11 device on the
    // high-performance adapter (`DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE`).
    // On hybrid laptops this routes MediaFoundation HEVC/H.264 encoding to
    // the discrete GPU (e.g. NVENC) — required for 4K60 and 8K encode paths
    // that the integrated GPU does not expose. Independent of Windows'
    // per-app graphics settings and NVIDIA Control Panel rules.
    if !arguments
        .iter()
        .any(|a| a == FORCE_HIGH_PERFORMANCE_GPU_SWITCH)
    {
        arguments.push(FORCE_HIGH_PERFORMANCE_GPU_SWITCH.to_owned());
    }
    arguments.join(" ")
}
const E2E_WEBDRIVER_ENV: &str = "RIMECUT_E2E_WEBDRIVER";
/// App-owned, export-only staging directory under the persistent data dir.
/// Native `pool` exports encode here; the transport commits the bytes to
/// browser OPFS and releases the stage.
const EXPORT_STAGE_DIRECTORY: &str = "pool";

fn should_enable_e2e_webdriver(feature_enabled: bool, is_android: bool, requested: bool) -> bool {
    feature_enabled && (is_android || requested)
}
fn should_install_webdriver_plugin(e2e_webdriver: bool) -> bool {
    e2e_webdriver
}

fn e2e_webdriver_enabled() -> bool {
    should_enable_e2e_webdriver(
        cfg!(feature = "e2e-webdriver"),
        cfg!(target_os = "android"),
        std::env::var(E2E_WEBDRIVER_ENV).as_deref() == Ok("1"),
    )
}

fn e2e_isolation_enabled() -> bool {
    std::env::var(E2E_ISOLATION_ENV).as_deref() == Ok("1")
}

fn e2e_data_dir() -> Result<PathBuf, String> {
    let path = std::env::var_os(E2E_DATA_DIR_ENV)
        .ok_or_else(|| format!("{E2E_DATA_DIR_ENV} is required in E2E mode"))?;
    let path = PathBuf::from(path);
    if path.as_os_str().is_empty() || !path.is_absolute() {
        return Err(format!("{E2E_DATA_DIR_ENV} must be an absolute path"));
    }
    Ok(path)
}

#[cfg(any(target_os = "macos", target_os = "ios", test))]
fn webview_data_store_identifier(path: &Path) -> [u8; 16] {
    use std::hash::{Hash, Hasher};

    let mut first = std::collections::hash_map::DefaultHasher::new();
    "rimecut-e2e-webview-1".hash(&mut first);
    path.hash(&mut first);

    let mut second = std::collections::hash_map::DefaultHasher::new();
    "rimecut-e2e-webview-2".hash(&mut second);
    path.hash(&mut second);

    let mut identifier = [0; 16];
    identifier[..8].copy_from_slice(&first.finish().to_be_bytes());
    identifier[8..].copy_from_slice(&second.finish().to_be_bytes());
    identifier
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let e2e_webdriver = e2e_webdriver_enabled();
    let e2e_isolation = e2e_isolation_enabled();
    let _e2e_root = e2e_isolation.then(|| {
        e2e_data_dir().unwrap_or_else(|error| panic!("invalid E2E configuration: {error}"))
    });
    let mut context = tauri::generate_context!();
    #[cfg(target_os = "windows")]
    for window in &mut context.config_mut().app.windows {
        // Configure WebView2 at creation, including when the host is elevated.
        window.additional_browser_args = Some(webview2_browser_arguments(
            window.additional_browser_args.as_deref(),
            window.proxy_url.as_ref(),
        ));
    }
    let e2e_window_config = if e2e_isolation {
        context.config_mut().app.windows.first_mut().map(|config| {
            config.create = false;
            config.clone()
        })
    } else {
        None
    };

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(target_os = "android")]
    {
        builder = builder.plugin(rimecut_android_activity_plugin::init());
    }

    #[cfg(target_os = "windows")]
    {
        builder = builder.manage(desktop_updater::InstallerState::default());
    }

    if should_install_webdriver_plugin(e2e_webdriver) {
        builder = builder.plugin(tauri_plugin_webdriver::init());
    }

    builder
        .manage(authorized_paths::AuthorizedPathRegistry::default())
        .manage(RenderState::new())
        .manage(recording::RecordingCache::default())
        .manage(network_source::NetworkSourceState::default())
        .invoke_handler({
            let commands: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                desktop_updater::desktop_release_advisory,
                desktop_updater::desktop_download_update,
                desktop_updater::desktop_install_update,
                authorized_paths::dialog_pick_save_path,
                authorized_paths::media_authorize_project_paths,
                commands::media_persist_file,
                commands::media_source_size,
                commands::media_read_range,
                commands::media_read_ranges,
                network_source::network_source_list_configs,
                network_source::network_source_save_config,
                network_source::network_source_remove_config,
                network_source::network_source_test_connection,
                network_source::network_source_list_dir,
                network_source::network_source_download_file,
                network_source::network_source_download_direct,
                telemetry::media_extract_telemetry,
                recording::media_plan_recordings,
                android_io::android_pick_media,
                android_io::android_pick_export,
                android_io::android_media_source_size,
                android_io::android_read_media_range,
                android_io::android_write_export_buffer,
                commands::media_allow_path,
                commands::e2e_resolve_fixture,
                commands::gpu_register_shader,
                commands::gpu_supports_storage_buffers,
                commands::gpu_init,
                commands::gpu_runtime_epoch,
                commands::gpu_preview_stream_open,
                commands::gpu_preview_stream_present,
                commands::gpu_preview_stream_close,
                commands::gpu_texture_snapshot,
                commands::gpu_upload_texture,
                commands::gpu_upload_texture_bin,
                commands::texture_load_image,
                commands::gpu_release_texture,
                commands::gpu_render_frame,
                commands::gpu_read_texture_rgba,
                commands::gpu_sample_output_tap,
                commands::gpu_upload_lut3d_texture,
                commands::gpu_run_program_passes,
                commands::gpu_set_analysis_luma,
                commands::gpu_reset_program_resources,
                commands::gpu_trim_transient_pools,
                commands::gpu_release_session_resources,
                commands::gpu_drain_native_publications,
                commands::gpu_has_surface,
                commands::gpu_render_frame_surface,
                commands::gpu_position_surface,
                commands::gpu_apply_effect,
                commands::gpu_apply_mask_feather,
                native_plugins::native_plugin_invoke,
                native_plugins::native_plugin_invoke_binary,
                native_plugins::native_plugin_invoke_binary_base64,
                native_plugins::native_plugin_invoke_d3d12_program,
                native_plugins::native_plugin_status,
                native_plugins::persist_codec_diagnostics,
                plugins::discover_plugins,
                headless::headless_api_version,
                headless::headless_list_capabilities,
                headless::headless_attach_surface,
                headless::headless_detach_surface,
                headless::headless_snapshot,
                headless::headless_open_media,
                headless::headless_close_media,
                headless::headless_update_media_metadata,
                headless::headless_release_frame,
                headless::headless_select_provider,
                headless::headless_execute_edit,
                headless::headless_undo_edit,
                headless::headless_redo_edit,
                headless::headless_begin_edit_group,
                headless::headless_end_edit_group,
                headless::headless_apply,
                headless::headless_render,
                headless::headless_export_start,
                headless::headless_export_result,
                headless::headless_export_cancel,
                headless::headless_export_progress,
                headless::headless_export_stage,
                headless::headless_export_stage_release,
                headless::export_output::export_write_file_buffer,
                headless::export_output::headless_prepare_export_stage_path,
                headless::export_output::headless_deliver_staged_export,
                headless::export_output::headless_discard_staged_export,
                headless::headless_describe,
                headless::headless_dispose,
                headless::headless_list_sessions,
                headless::headless_drain_events,
                headless::headless_register_worker_providers,
                headless::headless_complete_worker_provider,
                headless::headless_complete_export_audio,
                headless::headless_complete_export_frame,
                headless::headless_export_decode_frame,
            ];
            move |invoke| {
                if invoke.message.command() == "headless_open_session" {
                    headless::headless_open_session(invoke);
                    true
                } else {
                    commands(invoke)
                }
            }
        })
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                headless::dispose_webview_sessions(webview.app_handle(), webview.label());
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                headless::dispose_webview_sessions(window.app_handle(), window.label());
            }
        })
        .setup(move |app| {
            let headless_runtime = headless::HeadlessRuntime::new()?;
            app.manage(headless_runtime);
            let native_registry =
                Arc::new(native_plugins::NativePluginRegistry::discover(app.handle()));
            app.manage(native_registry.clone());
            let headless = app.state::<headless::HeadlessRuntime>();
            headless.attach_native_registry(native_registry)?;
            headless.attach_emitter(app.handle().clone());
            headless.attach_render_state(app.state::<RenderState>().inner().clone());
            // Export-only staging root for native `pool` destinations. The
            // transport commits these bytes to browser OPFS; nothing else
            // reads this directory, so it is not a second media store.
            let data_dir = commands::persistent_data_dir(app.handle())
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            let stage_root = data_dir.join(EXPORT_STAGE_DIRECTORY);
            let swept = headless::export_output::sweep_stale_export_stage_files(&stage_root);
            if swept > 0 {
                eprintln!("[export] swept {swept} orphaned staged export file(s)");
            }
            headless.attach_export_stage_root(stage_root.clone());

            let cache_dir = app.path().app_cache_dir().ok();
            let e2e_fixtures_dir = if e2e_webdriver {
                std::env::var_os("RIMECUT_E2E_FIXTURES").map(PathBuf::from)
            } else {
                None
            };
            let auth_registry = app.state::<authorized_paths::AuthorizedPathRegistry>();
            let restored_paths =
                auth_registry.configure(data_dir, cache_dir, stage_root, e2e_fixtures_dir);
            auth_registry.restore_scopes(app.handle(), &restored_paths);
            if cfg!(debug_assertions) || e2e_webdriver {
                for env_key in [
                    "VITE_RIMECUT_CAPTURE_MEDIA_PATH",
                    "RIMECUT_CAPTURE_MEDIA_PATH",
                ] {
                    if let Some(raw_path) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
                        let _ = auth_registry.grant_read(
                            Some(app.handle()),
                            Path::new(&raw_path),
                            false,
                        );
                    }
                }
            }
            headless.attach_authorized_paths(auth_registry.inner().clone());
            app.state::<RenderState>()
                .attach_authorized_paths(auth_registry.inner().clone());

            // Plugin roots are resolved at runtime (RIMECUT_PLUGINS_DIR in dev,
            // resource dir when bundled), so the compile-time
            // `assetProtocol.scope` globs in tauri.conf.json cannot cover them.
            // Without this every plugin-owned WASM asset read is a 403.
            let asset_scope = app.asset_protocol_scope();
            for directory in plugins::plugin_search_paths(app.handle()) {
                if let Err(error) = asset_scope.allow_directory(&directory, true) {
                    eprintln!(
                        "[plugins] could not allow asset scope {}: {error}",
                        directory.display()
                    );
                }
            }

            if let Some(window_config) = &e2e_window_config {
                let window_builder =
                    tauri::WebviewWindowBuilder::from_config(app.handle(), window_config)?;
                #[cfg(target_os = "windows")]
                let window_builder = if let Some(root) = &_e2e_root {
                    window_builder.data_directory(root.join("webview"))
                } else {
                    window_builder
                };
                #[cfg(any(target_os = "macos", target_os = "ios"))]
                let window_builder = if let Some(root) = &_e2e_root {
                    window_builder.data_store_identifier(webview_data_store_identifier(root))
                } else {
                    window_builder
                };
                window_builder.build()?;
            }

            // E2E test mode: position window on virtual display.
            if let Ok(offset) = std::env::var("DISPLAY_OFFSET") {
                if let Ok(x) = offset.parse::<i32>() {
                    for window in app.webview_windows().values() {
                        let _ = window.set_position(tauri::LogicalPosition::new(x as f64, 0.0));
                    }
                }
            }
            Ok(())
        })
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{
        should_enable_e2e_webdriver, should_install_webdriver_plugin, webview2_browser_arguments,
        webview_data_store_identifier, WEBVIEW2_DEFAULT_BROWSER_ARGUMENTS,
    };
    use std::path::Path;

    #[test]
    fn debug_build_does_not_start_webdriver_without_e2e_opt_in() {
        assert!(!should_install_webdriver_plugin(false));
        assert!(should_install_webdriver_plugin(true));
    }

    #[test]
    fn release_webdriver_requires_runtime_opt_in_except_on_android() {
        assert!(!should_enable_e2e_webdriver(true, false, false));
        assert!(should_enable_e2e_webdriver(true, false, true));
        assert!(should_enable_e2e_webdriver(true, true, false));
        assert!(!should_enable_e2e_webdriver(false, true, true));
    }

    #[test]
    fn webview_store_identifier_is_stable_and_path_specific() {
        let first = webview_data_store_identifier(Path::new("/tmp/rimecut-e2e-a"));
        assert_eq!(
            first,
            webview_data_store_identifier(Path::new("/tmp/rimecut-e2e-a"))
        );
        assert_ne!(
            first,
            webview_data_store_identifier(Path::new("/tmp/rimecut-e2e-b"))
        );
        assert_ne!(first, [0; 16]);
    }

    #[test]
    fn webview_browser_arguments_enable_native_media_without_dropping_existing_flags() {
        assert_eq!(
            webview2_browser_arguments(None, None),
            format!("{WEBVIEW2_DEFAULT_BROWSER_ARGUMENTS} --enable-features=PlatformHEVCEncoderSupport,msWebView2TextureStream --force_high_performance_gpu")
        );
        assert_eq!(
            webview2_browser_arguments(Some("--disable-gpu-vsync"), None),
            "--disable-gpu-vsync --enable-features=PlatformHEVCEncoderSupport,msWebView2TextureStream --force_high_performance_gpu"
        );
    }

    #[test]
    fn webview_browser_arguments_merge_native_media_into_existing_features() {
        assert_eq!(
            webview2_browser_arguments(Some("--enable-features=Foo"), None),
            "--enable-features=Foo,PlatformHEVCEncoderSupport,msWebView2TextureStream --force_high_performance_gpu"
        );
        assert_eq!(
            webview2_browser_arguments(
                Some("--enable-features=Foo,PlatformHEVCEncoderSupport --disable-gpu-vsync"),
                None,
            ),
            "--enable-features=Foo,PlatformHEVCEncoderSupport,msWebView2TextureStream --disable-gpu-vsync --force_high_performance_gpu"
        );
        assert_eq!(
            webview2_browser_arguments(Some("--enable-features=msWebView2TextureStream"), None),
            "--enable-features=msWebView2TextureStream,PlatformHEVCEncoderSupport --force_high_performance_gpu"
        );
        assert_eq!(
            webview2_browser_arguments(Some("--enable-features="), None),
            "--enable-features=PlatformHEVCEncoderSupport,msWebView2TextureStream --force_high_performance_gpu"
        );
    }

    #[test]
    fn webview_browser_arguments_are_idempotent() {
        let already_configured =
            "--enable-features=PlatformHEVCEncoderSupport,msWebView2TextureStream --force_high_performance_gpu";
        assert_eq!(
            webview2_browser_arguments(Some(already_configured), None),
            already_configured
        );
    }
}
