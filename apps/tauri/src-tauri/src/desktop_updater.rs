#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAdvisoryConfig {
    endpoint: String,
    release_base_url: String,
    built_at: i64,
    platform: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DistributorSettings {
    endpoint: String,
    release_base_url: String,
}

fn distributor_settings(value: Option<&serde_json::Value>) -> Result<DistributorSettings, String> {
    match value {
        Some(value) => serde_json::from_value(value.clone())
            .map_err(|_| "Invalid distributor release advisory configuration".into()),
        None => Ok(DistributorSettings {
            endpoint: "https://github.com/openrime/rimecut/releases/latest/download/latest.json"
                .into(),
            release_base_url: "https://github.com/openrime/rimecut/releases/tag".into(),
        }),
    }
}

#[tauri::command]
pub fn desktop_release_advisory(
    app: tauri::AppHandle,
) -> Result<Option<ReleaseAdvisoryConfig>, String> {
    let Some(built_at) = option_env!("RIMECUT_UPDATE_BUILT_AT")
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
    else {
        return Ok(None);
    };
    let platform = if cfg!(target_os = "windows") && cfg!(target_arch = "x86_64") {
        "windows-x86_64"
    } else if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        "darwin-aarch64"
    } else {
        return Ok(None);
    };
    let config = app.config();
    let advisory = distributor_settings(config.plugins.0.get("release-advisory"))?;
    Ok(Some(ReleaseAdvisoryConfig {
        endpoint: advisory.endpoint,
        release_base_url: advisory.release_base_url,
        built_at,
        platform: platform.into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::distributor_settings;

    #[test]
    fn distributor_config_never_silently_falls_back_to_public_when_malformed() {
        assert!(distributor_settings(Some(
            &serde_json::json!({"endpoint":"http://gitlab.invalid/latest.json"})
        ))
        .is_err());
        let configured = distributor_settings(Some(
            &serde_json::json!({"endpoint":"http://gitlab.invalid/latest.json", "releaseBaseUrl":"http://gitlab.invalid/project/-/releases"}),
        ));
        assert!(configured
            .is_ok_and(|settings| settings.endpoint == "http://gitlab.invalid/latest.json"));
        assert!(distributor_settings(None).is_ok_and(|settings| settings
            .endpoint
            .starts_with("https://github.com/openrime/")));
    }
}
