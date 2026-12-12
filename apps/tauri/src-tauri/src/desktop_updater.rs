#[tauri::command]
pub fn desktop_updates_enabled() -> bool {
    cfg!(desktop)
        && option_env!("RIMECUT_UPDATE_BUILT_AT")
            .and_then(|value| value.parse::<i64>().ok())
            .is_some_and(|value| value > 0)
}

#[cfg(desktop)]
fn should_update(
    local_base: (u64, u64, u64),
    remote_base: (u64, u64, u64),
    different: bool,
    local_date: Option<i64>,
    remote_date: Option<i64>,
) -> bool {
    different
        && (remote_base > local_base
            || (remote_base == local_base
                && remote_date
                    .zip(local_date)
                    .is_some_and(|(remote, local)| remote > local)))
}

#[cfg(desktop)]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config> {
    tauri_plugin_updater::Builder::new()
        .default_version_comparator(|current, release| {
            let local_base = (current.major, current.minor, current.patch);
            let remote_base = (
                release.version.major,
                release.version.minor,
                release.version.patch,
            );
            let built_at =
                option_env!("RIMECUT_UPDATE_BUILT_AT").and_then(|value| value.parse::<i64>().ok());
            should_update(
                local_base,
                remote_base,
                release.version != current,
                built_at,
                release.pub_date.map(|date| date.unix_timestamp()),
            )
        })
        .build()
}

#[cfg(all(test, desktop))]
mod tests {
    use super::should_update;

    #[test]
    fn same_base_uses_time_and_identity_instead_of_hash_order() {
        let base = (0, 1, 15);
        assert!(should_update(base, base, true, Some(100), Some(101)));
        assert!(!should_update(base, base, true, Some(100), Some(99)));
        assert!(!should_update(base, base, false, Some(100), Some(101)));
        assert!(!should_update(base, base, true, None, Some(101)));
        assert!(!should_update(base, base, true, Some(100), None));
        assert!(!should_update(base, (0, 1, 14), true, Some(100), Some(101)));
        assert!(should_update(base, (0, 1, 16), true, Some(100), Some(99)));
    }
}
