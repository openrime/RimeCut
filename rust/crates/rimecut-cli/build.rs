//! Optional compile-time export resources for single-executable distributions.
use std::{
    env,
    error::Error,
    fs,
    path::{Path, PathBuf},
};

fn collect(
    root: &Path,
    directory: &Path,
    entries: &mut Vec<(String, PathBuf)>,
) -> Result<(), Box<dyn Error>> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Err("export bundle must not contain symlinks".into());
        }
        if kind.is_dir() {
            collect(root, &entry.path(), entries)?;
        } else if kind.is_file() {
            entries.push((
                entry
                    .path()
                    .strip_prefix(root)?
                    .to_string_lossy()
                    .replace('\\', "/"),
                entry.path(),
            ));
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo:rerun-if-env-changed=RIMECUT_CLI_EXPORT_BUNDLE");
    let mut entries = Vec::new();
    if let Some(root) = env::var_os("RIMECUT_CLI_EXPORT_BUNDLE") {
        let root = fs::canonicalize(root)?;
        collect(&root, &root, &mut entries)?;
        let manifest = fs::read_to_string(root.join("embed-assets.txt")).map_err(|e| {
            format!("export bundle missing embed-assets.txt; rebuild the bundle: {e}")
        })?;
        for required in [
            "index.html",
            "export-bundle.js",
            "vendor/rimecut-wasm/rimecut_wasm_bg.wasm",
            "vendor/rimecut-wasm/rimecut_wasm.js",
            "vendor/rimecut-wasm/rimecut_wasm_bg.js",
        ]
        .into_iter()
        .chain(manifest.lines().filter(|line| !line.is_empty()))
        {
            if !entries.iter().any(|(name, _)| name == required) {
                return Err(format!("export bundle missing required asset: {required}").into());
            }
        }
        println!("cargo:rerun-if-changed={}", root.display());
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut source = String::from(
        "pub fn embedded_export_asset(path: &str) -> Option<&'static [u8]> { match path {\n",
    );
    for (name, path) in entries {
        println!("cargo:rerun-if-changed={}", path.display());
        source.push_str(&format!(
            "{name:?} => Some(include_bytes!({:?})),\n",
            path.to_string_lossy()
        ));
    }
    source.push_str("_ => None, } }\n");
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").ok_or("OUT_DIR missing")?).join("export_assets.rs"),
        source,
    )?;
    Ok(())
}
