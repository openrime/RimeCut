#[cfg(target_os = "windows")]
const COMMON_CONTROLS_V6_MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*" />
    </dependentAssembly>
  </dependency>
</assembly>
"#;

fn msvc_atl_library_dir() -> Option<std::path::PathBuf> {
    let architecture = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => "x64",
        Ok("x86") => "x86",
        Ok("aarch64") => "arm64",
        _ => return None,
    };
    let mut roots = Vec::new();
    let mut toolset_dirs = Vec::new();
    if let Some(value) = std::env::var_os("VCToolsInstallDir") {
        toolset_dirs.push(std::path::PathBuf::from(value));
    }
    if let Some(value) = std::env::var_os("VCINSTALLDIR") {
        roots.push(std::path::PathBuf::from(value).join("Tools/MSVC"));
    }
    if let Some(value) = std::env::var_os("VSINSTALLDIR") {
        roots.push(std::path::PathBuf::from(value).join("VC/Tools/MSVC"));
    }
    for variable in ["ProgramFiles(x86)", "ProgramFiles"] {
        let Some(value) = std::env::var_os(variable) else {
            continue;
        };
        let installations = std::path::PathBuf::from(value).join("Microsoft Visual Studio");
        let Ok(years) = std::fs::read_dir(installations) else {
            continue;
        };
        for year in years.flatten() {
            let Ok(editions) = std::fs::read_dir(year.path()) else {
                continue;
            };
            for edition in editions.flatten() {
                roots.push(edition.path().join("VC/Tools/MSVC"));
            }
        }
    }
    if let Some(value) = std::env::var_os("LIB") {
        for library_dir in std::env::split_paths(&value) {
            let Some(architecture_dir) = library_dir.file_name() else {
                continue;
            };
            if architecture_dir != architecture {
                continue;
            }
            let Some(lib_dir) = library_dir.parent() else {
                continue;
            };
            if lib_dir.file_name().is_some_and(|name| name == "lib") {
                if let Some(toolset_dir) = lib_dir.parent() {
                    toolset_dirs.push(toolset_dir.to_path_buf());
                }
            }
        }
    }

    let mut candidates = Vec::new();
    for toolset_dir in toolset_dirs {
        if !candidates.contains(&toolset_dir) {
            candidates.push(toolset_dir);
        }
    }
    for root in roots {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        let mut siblings = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect::<Vec<_>>();
        siblings.sort_by(|left, right| right.file_name().cmp(&left.file_name()));
        for sibling in siblings {
            if !candidates.contains(&sibling) {
                candidates.push(sibling);
            }
        }
    }

    candidates.into_iter().find_map(|toolset_dir| {
        let library_dir = toolset_dir.join("atlmfc").join("lib").join(architecture);
        library_dir
            .join("atls.lib")
            .is_file()
            .then_some(library_dir)
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-env-changed=RIMECUT_UPDATE_BUILT_AT");
    for variable in [
        "CARGO_CFG_TARGET_ARCH",
        "CARGO_CFG_TARGET_ENV",
        "CARGO_CFG_TARGET_OS",
        "LIB",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "VCINSTALLDIR",
        "VCToolsInstallDir",
        "VSINSTALLDIR",
    ] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        if let Some(library_dir) = msvc_atl_library_dir() {
            println!("cargo:rustc-link-search=native={}", library_dir.display());
            println!(
                "cargo:rerun-if-changed={}",
                library_dir.join("atls.lib").display()
            );
        } else {
            println!("cargo:warning=MSVC ATL library atls.lib was not found for the target architecture; native dependencies that require ATL may fail to link");
        }
    }
    #[cfg(target_os = "windows")]
    {
        let attributes = tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attributes)?;
        let manifest =
            std::path::PathBuf::from(std::env::var("OUT_DIR")?).join("common-controls-v6.manifest");
        std::fs::write(&manifest, COMMON_CONTROLS_V6_MANIFEST)?;
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
    #[cfg(not(target_os = "windows"))]
    tauri_build::build();
    Ok(())
}
