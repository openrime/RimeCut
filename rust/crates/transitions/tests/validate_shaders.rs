#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn validate_all_wgsl_shaders() {
        let shaders_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/shaders");

        let mut failures: Vec<(String, String)> = Vec::new();
        let mut count = 0;

        for entry in fs::read_dir(&shaders_dir).expect("failed to read shaders directory") {
            let entry = entry.expect("failed to read dir entry");
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("wgsl") {
                continue;
            }

            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let source =
                fs::read_to_string(&path).unwrap_or_else(|e| panic!("failed to read {name}: {e}"));

            if let Err(err) = naga::front::wgsl::parse_str(&source) {
                failures.push((name, err.emit_to_string(&source)));
            }
            count += 1;
        }

        if !failures.is_empty() {
            let mut msg = format!(
                "{} of {} shaders failed WGSL validation:\n",
                failures.len(),
                count
            );
            for (name, err) in &failures {
                msg.push_str(&format!("\n--- {name} ---\n{err}\n"));
            }
            panic!("{msg}");
        }

        assert!(count > 100, "expected 100+ shaders, found {count}");
    }
}
