const COMMANDS: &[&str] = &[
    "openMediaPicker",
    "openMediaFileDescriptor",
    "openExportPicker",
    "openOutputFileDescriptor",
    "completeOutputUri",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .try_build()
        .expect("failed to build Android activity plugin bindings");
}
