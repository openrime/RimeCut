use super::{desktop_release_advisory, UpdateProgress};
use release_time::{format_description::well_known::Rfc3339, OffsetDateTime};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Write, path::PathBuf, time::Duration};
use tauri::Manager;
use tauri_plugin_http::reqwest::{self, Client, Url};

const MAX_INSTALLER_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub struct InstallerState(tokio::sync::Mutex<Option<PreparedInstaller>>);

struct PreparedInstaller {
    directory: tempfile::TempDir,
    path: PathBuf,
    version: String,
    sha256: String,
}

#[derive(Deserialize)]
struct Notice {
    version: String,
    tag: String,
    pub_date: String,
    platforms: Vec<String>,
    installers: HashMap<String, Installer>,
}

#[derive(Deserialize)]
struct Installer {
    file: String,
    size: u64,
    sha256: String,
}

fn distributor_url(value: &str, allow_http: bool) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "Invalid distributor download URL")?;
    let allowed_scheme = url.scheme() == "https" || (allow_http && url.scheme() == "http");
    if !allowed_scheme
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Automatic installation requires a configured HTTPS distributor".into());
    }
    Ok(url)
}

fn client(allow_http: bool) -> Result<Client, String> {
    Client::builder()
        .user_agent("RimeCut desktop installer")
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let previous_https = attempt.previous().iter().any(|url| url.scheme() == "https");
            let allowed_scheme = attempt.url().scheme() == "https"
                || (allow_http && !previous_https && attempt.url().scheme() == "http");
            if !allowed_scheme || attempt.previous().len() >= 10 {
                attempt.error("Unsafe installer redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|error| format!("Create installer client: {error}"))
}

fn release_tag_timestamp(tag: &str) -> Option<&str> {
    let timestamp = tag
        .strip_prefix("daily-")
        .or_else(|| tag.strip_prefix("build-"))?;
    (timestamp.len() == 12 && timestamp.bytes().all(|c| c.is_ascii_digit())).then_some(timestamp)
}

fn valid_release_tag(tag: &str, version: &str) -> bool {
    tag == format!("v{version}") || release_tag_timestamp(tag).is_some()
}

fn valid_installer_file(notice: &Notice, file: &str, product: &str) -> bool {
    if notice.tag == format!("v{}", notice.version) {
        return file == format!("{product}_{}_x64-setup.exe", notice.version);
    }
    let Some(timestamp) = release_tag_timestamp(&notice.tag) else {
        return false;
    };
    let lower = file.to_ascii_lowercase();
    file.bytes()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        && file
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        && !file.contains("..")
        && lower.contains("setup")
        && lower.contains("x64")
        && file.ends_with(&format!("-{timestamp}.exe"))
}

fn version_base(value: &str) -> Result<[u64; 3], String> {
    let base = value.split('-').next().unwrap_or_default();
    let parts: Vec<_> = base.split('.').collect();
    if parts.len() != 3 {
        return Err("Invalid release version".into());
    }
    let mut result = [0; 3];
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
            return Err("Invalid release version".into());
        }
        result[index] = part.parse().map_err(|_| "Invalid release version")?;
    }
    Ok(result)
}

fn select_installer<'a>(
    notice: &'a Notice,
    requested: &str,
    current: &str,
    built_at: i64,
    product: &str,
) -> Result<&'a Installer, String> {
    let next_base = version_base(&notice.version)?;
    let current_base = version_base(current)?;
    let published = OffsetDateTime::parse(&notice.pub_date, &Rfc3339)
        .map_err(|_| "Invalid release publication date")?
        .unix_timestamp();
    let valid_identity = notice
        .version
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c));
    if notice.version != requested
        || !valid_identity
        || !valid_release_tag(&notice.tag, &notice.version)
        || notice.version == current
        || next_base < current_base
        || (next_base == current_base && published <= built_at)
        || !notice.platforms.iter().any(|p| p == "windows-x86_64")
    {
        return Err("Release changed or is not a newer compatible Windows release".into());
    }
    let installer = notice
        .installers
        .get("windows-x86_64")
        .ok_or("Release has no Windows installer checksum")?;
    if !valid_installer_file(notice, &installer.file, product)
        || installer.size == 0
        || installer.size > MAX_INSTALLER_BYTES
        || installer.sha256.len() != 64
        || !installer.sha256.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err("Invalid Windows installer identity, size or checksum".into());
    }
    Ok(installer)
}

async fn manifest(client: &Client, endpoint: Url) -> Result<Notice, String> {
    let mut response = client
        .get(endpoint)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Read release metadata: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Read release metadata: {e}"))?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Read release metadata: {e}"))?
    {
        if bytes.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err("Release metadata is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("Parse release metadata: {e}"))
}

pub async fn download(
    app: tauri::AppHandle,
    version: String,
    progress: tauri::ipc::Channel<UpdateProgress>,
) -> Result<(), String> {
    let state = app.state::<InstallerState>();
    let mut prepared = state
        .0
        .try_lock()
        .map_err(|_| "Another installer operation is running")?;
    *prepared = None;
    let config =
        desktop_release_advisory(app.clone())?.ok_or("This build does not support updates")?;
    if config.platform != "windows-x86_64" {
        return Err("Unsupported installer platform".into());
    }
    let endpoint = distributor_url(&config.endpoint, config.allow_http)?;
    let mut base = distributor_url(
        config
            .download_base_url
            .as_deref()
            .ok_or("No distributor download URL configured")?,
        config.allow_http,
    )?;
    if endpoint.scheme() == "https" && base.scheme() != "https" {
        return Err("Automatic installation requires a configured HTTPS distributor".into());
    }
    let client = client(config.allow_http && endpoint.scheme() == "http")?;
    let notice = manifest(&client, endpoint).await?;
    let installer = select_installer(
        &notice,
        &version,
        &app.package_info().version.to_string(),
        config.built_at,
        app.config().product_name.as_deref().unwrap_or("RimeCut"),
    )?;
    base.path_segments_mut()
        .map_err(|_| "Invalid download base URL")?
        .pop_if_empty()
        .push(&notice.tag)
        .push(&installer.file);
    let directory = tempfile::Builder::new()
        .prefix("rimecut-update-")
        .tempdir()
        .map_err(|e| format!("Create installer staging directory: {e}"))?;
    let path = directory.path().join("setup.exe");
    write_installer(&client, base, &path, installer, |update| {
        let _ = progress.send(update);
    })
    .await?;
    *prepared = Some(PreparedInstaller {
        directory,
        path,
        version,
        sha256: installer.sha256.clone(),
    });
    Ok(())
}

async fn write_installer(
    client: &Client,
    url: Url,
    path: &std::path::Path,
    installer: &Installer,
    mut report: impl FnMut(UpdateProgress),
) -> Result<(), String> {
    let mut file = std::fs::File::create(path).map_err(|e| format!("Create installer: {e}"))?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Download installer: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Download installer: {e}"))?;
    let mut received = 0u64;
    let mut digest = Sha256::new();
    let mut reported = std::time::Instant::now();
    report(UpdateProgress {
        received,
        total: installer.size,
    });
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Download installer: {e}"))?
    {
        received += chunk.len() as u64;
        if received > installer.size {
            return Err("Installer exceeded its declared size".into());
        }
        digest.update(&chunk);
        file.write_all(&chunk)
            .map_err(|e| format!("Write installer: {e}"))?;
        if reported.elapsed() >= Duration::from_millis(200) || received == installer.size {
            report(UpdateProgress {
                received,
                total: installer.size,
            });
            reported = std::time::Instant::now();
        }
    }
    if received != installer.size
        || !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(&installer.sha256)
    {
        return Err("Installer size or SHA-256 verification failed".into());
    }
    file.sync_all()
        .map_err(|e| format!("Persist installer: {e}"))?;
    drop(file);
    Ok(())
}

pub async fn install(app: tauri::AppHandle, version: String) -> Result<(), String> {
    let state = app.state::<InstallerState>();
    let mut slot = state
        .0
        .try_lock()
        .map_err(|_| "Another installer operation is running")?;
    let prepared = slot
        .as_ref()
        .filter(|p| p.version == version)
        .ok_or("Download and verify this installer first")?;
    let directory = prepared.directory.path().to_owned();
    let installer = prepared.path.clone();
    let sha256 = prepared.sha256.clone();
    let destination = std::env::current_exe()
        .map_err(|e| format!("Locate running application: {e}"))?
        .parent()
        .ok_or("Application has no install directory")?
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        start_helper(directory, installer, destination, sha256)
    })
    .await
    .map_err(|e| format!("Start installer helper: {e}"))??;
    // The acknowledged helper now owns staging cleanup after this process exits.
    if let Some(prepared) = slot.take() {
        let _ = prepared.directory.keep();
    }
    app.exit(0);
    Ok(())
}

fn start_helper(
    directory: PathBuf,
    installer: PathBuf,
    destination: PathBuf,
    sha256: String,
) -> Result<(), String> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::Instant,
    };
    let script = directory.join("install.ps1");
    let ready = directory.join("helper.ready");
    // Remove an acknowledgement left by a failed previous handoff before retrying.
    if ready.exists() {
        std::fs::remove_file(&ready).map_err(|e| format!("Reset installer helper: {e}"))?;
    }
    std::fs::write(&script, include_str!("install.ps1"))
        .map_err(|e| format!("Write installer helper: {e}"))?;
    let system_root =
        std::env::var_os("SystemRoot").ok_or("Windows system directory is unavailable")?;
    let powershell =
        PathBuf::from(system_root).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut child = Command::new(powershell)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(script)
        .arg("-Installer")
        .arg(installer)
        .arg("-Staging")
        .arg(&directory)
        .arg("-ParentId")
        .arg(std::process::id().to_string())
        .arg("-Digest")
        .arg(sha256)
        .arg("-Destination")
        .arg(destination)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x08000000 | 0x00000200) // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        .spawn()
        .map_err(|e| format!("Launch installer helper: {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if child
            .try_wait()
            .map_err(|e| format!("Check installer helper: {e}"))?
            .is_some()
        {
            return Err("Installer helper exited before handoff".into());
        }
        if std::fs::read_to_string(&ready).is_ok_and(|pid| pid.trim() == child.id().to_string()) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    child
        .kill()
        .map_err(|e| format!("Stop unresponsive installer helper: {e}"))?;
    child
        .wait()
        .map_err(|e| format!("Reap installer helper: {e}"))?;
    Err("Installer helper did not acknowledge readiness".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice() -> Notice {
        serde_json::from_value(serde_json::json!({
            "version": "0.1.15-build2", "tag": "v0.1.15-build2",
            "pub_date": "2026-12-14T00:00:00Z", "platforms": ["windows-x86_64"],
            "installers": { "windows-x86_64": { "file": "RimeCut_0.1.15-build2_x64-setup.exe", "size": 42, "sha256": "a".repeat(64) } }
        })).expect("valid fixture")
    }

    #[test]
    fn rejects_changed_old_or_untrusted_installer_metadata() {
        let mut value = notice();
        let select = |n: &Notice| {
            select_installer(n, "0.1.15-build2", "0.1.15-build1", 1, "RimeCut").is_ok()
        };
        assert!(select(&value));
        assert!(select_installer(&value, "0.1.15-other", "0.1.15-build1", 1, "RimeCut").is_err());
        assert!(select_installer(&value, &value.version, "0.1.16", 1, "RimeCut").is_err());
        assert!(
            select_installer(&value, &value.version, "0.1.15-build1", i64::MAX, "RimeCut").is_err()
        );
        value.installers.get_mut("windows-x86_64").unwrap().file = "../../evil.exe".into();
        assert!(!select(&value));
        value = notice();
        value.installers.get_mut("windows-x86_64").unwrap().sha256 = "bad".into();
        assert!(!select(&value));
        value = notice();
        value.installers.get_mut("windows-x86_64").unwrap().size = MAX_INSTALLER_BYTES + 1;
        assert!(!select(&value));
        value = notice();
        value.installers.get_mut("windows-x86_64").unwrap().file =
            "RimeCut-Setup-x64-202612140000.exe".into();
        assert!(!select(&value));

        for tag in ["daily-202612140000", "build-202612140000"] {
            value = notice();
            value.tag = tag.into();
            value.installers.get_mut("windows-x86_64").unwrap().file =
                "RimeCut-Setup-x64-202612140000.exe".into();
            assert!(select(&value));
            for bad_file in [
                "RimeCut-Setup-x64-202612140001.exe",
                "rimecut-cli-x64-202612140000.exe",
                "RimeCut-Setup-aarch64-202612140000.exe",
                "../../RimeCut-Setup-x64-202612140000.exe",
            ] {
                value.installers.get_mut("windows-x86_64").unwrap().file = bad_file.into();
                assert!(!select(&value), "unexpectedly accepted {bad_file}");
            }
        }

        assert!(distributor_url("http://example.test/download", false).is_err());
        assert!(distributor_url("http://example.test/download", true).is_ok());
        assert!(distributor_url("http://user:password@example.test/download", true).is_err());
        assert!(distributor_url("http://example.test/download?q=1", true).is_err());
        assert!(distributor_url("https://user:password@example.test/download", false).is_err());
        assert!(distributor_url("https://example.test/download", false).is_ok());
    }

    #[test]
    fn real_transfers_verify_bytes_size_and_checksum_before_readiness() {
        use std::{io::Read, net::TcpListener};
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        for (expected_size, correct_digest, expected_success) in [
            (9, true, true),
            (9, false, false),
            (8, true, false),
            (10, true, false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = Url::parse(&format!(
                "http://{}/setup.exe",
                listener.local_addr().unwrap()
            ))
            .unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = [0u8; 4096];
                stream.read(&mut request).unwrap();
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ninstaller").unwrap();
            });
            let directory = tempfile::tempdir().unwrap();
            let installer = Installer {
                file: "setup.exe".into(),
                size: expected_size,
                sha256: if correct_digest {
                    format!("{:x}", Sha256::digest(b"installer"))
                } else {
                    "0".repeat(64)
                },
            };
            let mut progress = Vec::new();
            let result = runtime.block_on(write_installer(
                &Client::builder().no_proxy().build().unwrap(),
                url,
                &directory.path().join("setup.exe"),
                &installer,
                |update| progress.push(update),
            ));
            server.join().unwrap();
            assert_eq!(
                result.is_ok(),
                expected_success,
                "size={expected_size}, correct_digest={correct_digest}: {result:?}"
            );
            if expected_success {
                assert_eq!(
                    std::fs::read(directory.path().join("setup.exe")).unwrap(),
                    b"installer"
                );
                assert_eq!(progress.last().unwrap().received, 9);
            }
        }
    }
}
