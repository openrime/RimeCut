use serde::Serialize;
use serde_json::Value;
use std::env;
#[cfg(target_os = "android")]
use std::ffi::CString;
use std::fs;
#[cfg(target_os = "android")]
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(target_os = "android")]
use std::ptr::NonNull;
#[cfg(target_os = "android")]
use std::sync::OnceLock;
use tauri::Manager;

const MAX_PLUGIN_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
#[cfg(target_os = "android")]
const MAX_BUNDLED_PLUGIN_ASSET_BYTES: usize = 64 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPlugin {
    manifest: Value,
    entry_path: String,
    root_path: String,
}

#[tauri::command]
pub fn discover_plugins(app: tauri::AppHandle) -> Result<Vec<DiscoveredPlugin>, String> {
    discover_plugins_uncached(&app)
}

fn discover_plugins_uncached(app: &tauri::AppHandle) -> Result<Vec<DiscoveredPlugin>, String> {
    let mut plugins = Vec::new();
    for directory in plugin_search_paths(app) {
        plugins.extend(scan_directory(&directory));
    }
    Ok(plugins)
}

pub(crate) const ALLOW_UNTRUSTED_PLUGINS_ENV: &str = "RIMECUT_ALLOW_UNTRUSTED_PLUGINS";

pub(crate) fn allow_external_plugin_dir_override() -> bool {
    cfg!(debug_assertions)
        || env::var(ALLOW_UNTRUSTED_PLUGINS_ENV).as_deref() == Ok("1")
        || env::var("RIMECUT_E2E_WEBDRIVER").as_deref() == Ok("1")
}

pub(crate) fn allow_user_home_plugin_dir() -> bool {
    env::var(ALLOW_UNTRUSTED_PLUGINS_ENV).as_deref() == Ok("1")
}

pub(crate) fn plugin_search_paths(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut search_paths = Vec::new();
    if allow_external_plugin_dir_override() {
        if let Some(paths) = env::var_os("RIMECUT_PLUGINS_DIR") {
            search_paths.extend(env::split_paths(&paths));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        search_paths.push(resource_dir.join("plugins"));
    }
    #[cfg(target_os = "android")]
    match extract_android_bundled_plugins(app) {
        Ok(directory) => search_paths.push(directory),
        Err(error) => eprintln!("[plugins] could not extract Android plugin assets: {error}"),
    }
    if let Ok(executable) = env::current_exe() {
        if let Some(bundled_plugins) = bundled_plugin_search_path(&executable) {
            search_paths.push(bundled_plugins);
        }
    }
    if allow_user_home_plugin_dir() {
        if let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")) {
            search_paths.push(PathBuf::from(home).join(".rimecut").join("plugins"));
        }
    }
    search_paths.dedup();
    search_paths
}

/// Native dynamic libraries (`Library::new`) default to app-bundled plugin
/// directories only. External `RIMECUT_PLUGINS_DIR` requires a debug build,
/// E2E mode, or explicit `RIMECUT_ALLOW_UNTRUSTED_PLUGINS=1`, while user-home
/// `~/.rimecut/plugins` always requires explicit `RIMECUT_ALLOW_UNTRUSTED_PLUGINS=1`.
pub(crate) fn native_plugin_search_paths(app: &tauri::AppHandle) -> Vec<PathBuf> {
    plugin_search_paths(app)
}

#[cfg(target_os = "android")]
fn extract_android_bundled_plugins(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    static CACHE: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    CACHE
        .get_or_init(|| extract_android_bundled_plugins_uncached(app))
        .clone()
}

#[cfg(target_os = "android")]
fn extract_android_bundled_plugins_uncached(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use jni::objects::JObject;
    use jni::JavaVM;
    use ndk::asset::AssetManager;

    let output = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("bundled-plugins");
    match fs::remove_dir_all(&output) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("clear plugin cache: {error}")),
    }
    fs::create_dir_all(&output).map_err(|error| format!("create plugin cache: {error}"))?;

    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
        .map_err(|error| format!("access Android VM: {error}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("attach Android VM thread: {error}"))?;
    let context_object = unsafe { JObject::from_raw(context.context().cast()) };
    let assets_object = env
        .call_method(
            &context_object,
            "getAssets",
            "()Landroid/content/res/AssetManager;",
            &[],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("get Android AssetManager: {error}"))?;
    let manager_ptr = unsafe {
        ndk_sys::AAssetManager_fromJava(
            env.get_native_interface().cast(),
            assets_object.as_raw().cast(),
        )
    };
    let manager_ptr = NonNull::new(manager_ptr)
        .ok_or_else(|| "Android AssetManager pointer is null".to_owned())?;
    let manager = unsafe { AssetManager::from_ptr(manager_ptr) };
    extract_android_asset_directory(&mut env, &assets_object, &manager, "plugins", &output)?;
    Ok(output)
}

#[cfg(target_os = "android")]
fn extract_android_asset_directory(
    env: &mut jni::JNIEnv<'_>,
    assets_object: &jni::objects::JObject<'_>,
    manager: &ndk::asset::AssetManager,
    asset_directory: &str,
    output_directory: &Path,
) -> Result<(), String> {
    use jni::objects::{JObject, JObjectArray, JString, JValue};

    let directory_name = env
        .new_string(asset_directory)
        .map_err(|error| format!("create Android asset directory name: {error}"))?;
    let directory_name = JObject::from(directory_name);
    let entries = env
        .call_method(
            assets_object,
            "list",
            "(Ljava/lang/String;)[Ljava/lang/String;",
            &[JValue::Object(&directory_name)],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("list Android asset directory {asset_directory}: {error}"))?;
    let entries = JObjectArray::from(entries);
    let entry_count = env
        .get_array_length(&entries)
        .map_err(|error| format!("read Android asset directory {asset_directory}: {error}"))?;
    for index in 0..entry_count {
        let name_object = env
            .get_object_array_element(&entries, index)
            .map_err(|error| format!("read Android asset name: {error}"))?;
        let name = JString::from(name_object);
        let name = env
            .get_string(&name)
            .map(String::from)
            .map_err(|error| format!("decode Android asset name: {error}"))?;
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
            return Err(format!("unsafe Android asset name: {name}"));
        }
        let asset_path = format!("{asset_directory}/{name}");
        let asset_name = CString::new(asset_path.as_str())
            .map_err(|_| format!("invalid Android asset path: {asset_path}"))?;
        if let Some(asset) = manager.open(&asset_name) {
            let length = asset.length();
            if length > MAX_BUNDLED_PLUGIN_ASSET_BYTES {
                return Err(format!("Android plugin asset is too large: {asset_path}"));
            }
            let mut bytes = Vec::with_capacity(length);
            asset
                .take((MAX_BUNDLED_PLUGIN_ASSET_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|error| format!("read Android asset {asset_path}: {error}"))?;
            if bytes.len() > MAX_BUNDLED_PLUGIN_ASSET_BYTES {
                return Err(format!("Android plugin asset exceeded limit: {asset_path}"));
            }
            fs::write(output_directory.join(&name), bytes)
                .map_err(|error| format!("write Android asset {asset_path}: {error}"))?;
        } else {
            let child_output = output_directory.join(&name);
            fs::create_dir_all(&child_output)
                .map_err(|error| format!("create Android asset directory {asset_path}: {error}"))?;
            extract_android_asset_directory(
                env,
                assets_object,
                manager,
                &asset_path,
                &child_output,
            )?;
        }
    }
    Ok(())
}

fn bundled_plugin_search_path(executable: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        executable
            .parent()?
            .parent()
            .map(|contents| contents.join("Resources").join("plugins"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        executable
            .parent()
            .map(|directory| directory.join("plugins"))
    }
}

fn scan_directory(directory: &Path) -> Vec<DiscoveredPlugin> {
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    paths.sort();
    paths.iter().filter_map(|path| scan_plugin(path)).collect()
}

fn scan_plugin(plugin_dir: &Path) -> Option<DiscoveredPlugin> {
    if !plugin_dir.is_dir() {
        return None;
    }
    let package_path = plugin_dir.join("package.json");
    let package: Value = serde_json::from_slice(&fs::read(package_path).ok()?).ok()?;
    let manifest = package.get("rimecut-plugin")?.clone();
    let entry = package.get("main")?.as_str()?;
    let relative_entry = Path::new(entry);
    if relative_entry.is_absolute()
        || relative_entry
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return None;
    }

    let canonical_dir = plugin_dir.canonicalize().ok()?;
    let entry_path = canonical_dir.join(relative_entry).canonicalize().ok()?;
    if !entry_path.starts_with(&canonical_dir) || !entry_path.is_file() {
        return None;
    }
    if fs::metadata(&entry_path).ok()?.len() > MAX_PLUGIN_ENTRY_BYTES {
        return None;
    }

    Some(DiscoveredPlugin {
        manifest,
        entry_path: entry_path.to_string_lossy().into_owned(),
        root_path: canonical_dir.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_directory(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        env::temp_dir().join(format!("rimecut-plugin-{name}-{nonce}"))
    }

    #[test]
    fn resolves_bundled_plugins_from_executable() {
        #[cfg(target_os = "macos")]
        {
            let executable = Path::new("/Applications/RimeCut.app/Contents/MacOS/rimecut");
            assert_eq!(
                bundled_plugin_search_path(executable),
                Some(PathBuf::from(
                    "/Applications/RimeCut.app/Contents/Resources/plugins"
                ))
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            let executable = Path::new("/opt/rimecut/rimecut");
            assert_eq!(
                bundled_plugin_search_path(executable),
                Some(PathBuf::from("/opt/rimecut/plugins"))
            );
        }
    }

    #[test]
    fn discovers_manifest_and_entry_inside_plugin_directory() {
        let root = test_directory("valid");
        let plugin = root.join("example");
        fs::create_dir_all(plugin.join("dist")).expect("create plugin directory");
        fs::write(plugin.join("dist/index.js"), "export default {};").expect("write entry");
        fs::write(
            plugin.join("package.json"),
			r#"{"main":"dist/index.js","rimecut-plugin":{"id":"example","type":"content","apiVersion":"^0.5.0"}}"#,
        )
        .expect("write package");

        let discovered = scan_directory(&root);
        assert_eq!(discovered.len(), 1);
        let canonical_plugin = plugin.canonicalize().expect("canonical plugin path");
        assert_eq!(discovered[0].manifest["id"], "example");
        assert_eq!(
            Path::new(&discovered[0].entry_path)
                .file_name()
                .and_then(|name| name.to_str()),
            Some("index.js"),
        );
        assert_eq!(discovered[0].root_path, canonical_plugin.to_string_lossy());
        fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn rejects_entry_path_traversal() {
        let root = test_directory("traversal");
        let plugin = root.join("example");
        fs::create_dir_all(&plugin).expect("create plugin directory");
        fs::write(root.join("outside.js"), "export default {};").expect("write outside entry");
        fs::write(
            plugin.join("package.json"),
			r#"{"main":"../outside.js","rimecut-plugin":{"id":"example","type":"content","apiVersion":"^0.5.0"}}"#,
        )
        .expect("write package");

        assert!(scan_directory(&root).is_empty());
        fs::remove_dir_all(root).expect("remove test directory");
    }
}
