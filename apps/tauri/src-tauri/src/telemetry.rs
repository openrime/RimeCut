use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use media_telemetry_parser::ExtensionParser;
use media_telemetry_types::transport::encode_transport;
use media_telemetry_types::MediaTelemetry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State};

use crate::native_plugins::{NativePluginRegistry, TelemetryPlugin};

const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const CACHE_VERSION: u32 = 1;
static NEXT_PARTIAL: AtomicU64 = AtomicU64::new(0);
static HOST_SIGNATURE: LazyLock<Result<String, String>> = LazyLock::new(|| {
    #[cfg(target_os = "android")]
    {
        let mut info = std::mem::MaybeUninit::<libc::Dl_info>::uninit();
        // Android's process executable is app_process, not this application's
        // parser. Resolve a static in app_lib to fingerprint the actual module.
        // SAFETY: HOST_SIGNATURE is live and info is writable for dladdr.
        if unsafe { libc::dladdr(std::ptr::addr_of!(HOST_SIGNATURE).cast(), info.as_mut_ptr()) }
            == 0
        {
            return Err("locate telemetry host module: dladdr failed".into());
        }
        // SAFETY: successful dladdr initialized info; the loaded host module
        // retains its non-null, NUL-terminated filename for this call.
        let info = unsafe { info.assume_init() };
        if info.dli_fname.is_null() {
            return Err("locate telemetry host module: missing filename".into());
        }
        let module = unsafe { std::ffi::CStr::from_ptr(info.dli_fname) }
            .to_str()
            .map_err(|error| format!("locate telemetry host module: {error}"))?;
        android_module_signature(module)
    }
    #[cfg(not(target_os = "android"))]
    {
        let executable =
            std::env::current_exe().map_err(|error| format!("locate telemetry host: {error}"))?;
        file_signature(&executable)
    }
});

#[cfg(any(target_os = "android", test))]
fn android_module_signature(module: &str) -> Result<String, String> {
    // Unextracted native libraries are loaded directly from an APK. Hash its
    // bytes instead of treating the linker's APK!/lib/... path as a real file.
    let path = Path::new(module.split_once("!/").map_or(module, |(apk, _)| apk));
    if !path.is_absolute() {
        return Err("locate telemetry host module: filename is not absolute".into());
    }
    file_signature(path)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TelemetryMode {
    Prepare,
    Read,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceFingerprint {
    identity: String,
    file_length: u64,
    modified: String,
    changed: String,
    offset: u64,
    length: u64,
}

enum SourceBacking {
    File(File),
    Recording {
        locator: String,
        reader: Arc<crate::recording::Recording>,
    },
}

struct Source {
    backing: SourceBacking,
    offset: u64,
    length: u64,
}

impl Source {
    fn from_path(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|error| format!("open telemetry source: {error}"))?;
        let length = file
            .metadata()
            .map_err(|error| format!("stat telemetry source: {error}"))?
            .len();
        Ok(Self {
            backing: SourceBacking::File(file),
            offset: 0,
            length,
        })
    }

    fn open(app: &AppHandle, path: &str) -> Result<Self, String> {
        if path.starts_with(crate::recording::RECORDING_PREFIX) {
            let reader = crate::recording::open(app, path)?;
            return Ok(Self {
                length: reader.len(),
                offset: 0,
                backing: SourceBacking::Recording {
                    locator: path.to_owned(),
                    reader,
                },
            });
        }
        if !path.starts_with("content://") {
            return Self::from_path(Path::new(path));
        }
        #[cfg(target_os = "android")]
        {
            use rimecut_android_activity_plugin::AndroidActivityExt;
            use std::os::fd::FromRawFd;
            let descriptor = app
                .android_activity()
                .open_media_descriptor(path)
                .map_err(|error| format!("open telemetry content descriptor: {error}"))?;
            // SAFETY: Android transfers sole ownership of this detached fd to
            // the blocking task. File closes it after the synchronous parser.
            let file = unsafe { File::from_raw_fd(descriptor.raw_fd) };
            let offset = u64::try_from(descriptor.offset)
                .map_err(|_| "telemetry descriptor has a negative offset")?;
            let file_length = file
                .metadata()
                .map_err(|error| format!("stat telemetry content descriptor: {error}"))?
                .len();
            let available = file_length
                .checked_sub(offset)
                .ok_or("telemetry descriptor offset exceeds source length")?;
            let length = if descriptor.length < 0 {
                available
            } else {
                u64::try_from(descriptor.length)
                    .map_err(|_| "telemetry descriptor length overflow")?
            };
            if length > available {
                return Err("telemetry descriptor window exceeds source length".into());
            }
            Ok(Self {
                backing: SourceBacking::File(file),
                offset,
                length,
            })
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = app;
            Err("content URI telemetry is unsupported on this platform".into())
        }
    }

    fn fingerprint(&self) -> Result<SourceFingerprint, String> {
        let file = match &self.backing {
            SourceBacking::File(file) => file,
            SourceBacking::Recording { locator, .. } => {
                return Ok(SourceFingerprint {
                    identity: locator.clone(),
                    file_length: self.length,
                    modified: String::new(),
                    changed: String::new(),
                    offset: 0,
                    length: self.length,
                });
            }
        };
        let metadata = file
            .metadata()
            .map_err(|error| format!("stat telemetry source: {error}"))?;
        let (identity, modified, changed) = file_identity(file, &metadata)?;
        Ok(SourceFingerprint {
            identity,
            file_length: metadata.len(),
            modified,
            changed,
            offset: self.offset,
            length: self.length,
        })
    }

    fn reader(&self) -> BufReader<WindowReader<'_>> {
        BufReader::new(WindowReader {
            source: self,
            position: 0,
        })
    }
}

fn file_identity(file: &File, metadata: &Metadata) -> Result<(String, String, String), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = file;
        Ok((
            format!("{}:{}", metadata.dev(), metadata.ino()),
            format!("{}:{}", metadata.mtime(), metadata.mtime_nsec()),
            format!("{}:{}", metadata.ctime(), metadata.ctime_nsec()),
        ))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: file owns a live OS handle and info is writable for the call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) } == 0
        {
            return Err(format!(
                "identify telemetry source: {}",
                io::Error::last_os_error()
            ));
        }
        // SAFETY: the successful OS call initialized every field above.
        let info = unsafe { info.assume_init() };
        Ok((
            format!(
                "{}:{:08x}{:08x}",
                info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
            ),
            metadata.last_write_time().to_string(),
            metadata.creation_time().to_string(),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (file, metadata);
        Err("telemetry source identity is unsupported on this platform".into())
    }
}

struct WindowReader<'a> {
    source: &'a Source,
    position: u64,
}

impl Read for WindowReader<'_> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let length =
            (output.len() as u64).min(self.source.length.saturating_sub(self.position)) as usize;
        if length == 0 {
            return Ok(0);
        }
        let offset = self
            .source
            .offset
            .checked_add(self.position)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "telemetry window offset overflow",
                )
            })?;
        let count = match &self.source.backing {
            SourceBacking::Recording { reader, .. } => {
                reader.read_at(offset, &mut output[..length])?
            }
            SourceBacking::File(file) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::FileExt;
                    file.read_at(&mut output[..length], offset)?
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::FileExt;
                    file.seek_read(&mut output[..length], offset)?
                }
                #[cfg(not(any(unix, windows)))]
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "telemetry positional reads are unsupported",
                ));
            }
        };
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for WindowReader<'_> {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        let position = match position {
            SeekFrom::Start(value) => i128::from(value),
            SeekFrom::Current(value) => i128::from(self.position) + i128::from(value),
            SeekFrom::End(value) => i128::from(self.source.length) + i128::from(value),
        };
        if position < 0 || position > i128::from(self.source.length) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "seek outside telemetry source window",
            ));
        }
        self.position = position as u64;
        Ok(self.position)
    }
}

fn source_brands(source: &Source) -> Result<Vec<[u8; 4]>, String> {
    let mut reader = source.reader();
    let mut position = 0u64;
    while source.length.saturating_sub(position) >= 8 {
        reader
            .seek(SeekFrom::Start(position))
            .map_err(|error| error.to_string())?;
        let mut header = [0u8; 8];
        reader
            .read_exact(&mut header)
            .map_err(|error| format!("read telemetry source brand: {error}"))?;
        let mut size = u64::from(u32::from_be_bytes([
            header[0], header[1], header[2], header[3],
        ]));
        let mut header_length = 8u64;
        if size == 1 {
            let mut extended = [0u8; 8];
            reader
                .read_exact(&mut extended)
                .map_err(|error| format!("read telemetry extended box: {error}"))?;
            size = u64::from_be_bytes(extended);
            header_length = 16;
        }
        if size < header_length || size > source.length - position {
            return Ok(Vec::new());
        }
        match &header[4..8] {
            b"ftyp" => {
                let payload = size - header_length;
                if payload < 8 || payload % 4 != 0 || payload > 1024 * 1024 {
                    return Err("invalid telemetry source ftyp box".into());
                }
                let mut brands = Vec::with_capacity((payload / 4 - 1) as usize);
                let mut brand = [0u8; 4];
                reader
                    .read_exact(&mut brand)
                    .map_err(|error| error.to_string())?;
                brands.push(brand);
                reader
                    .seek(SeekFrom::Current(4))
                    .map_err(|error| error.to_string())?;
                for _ in 0..(payload - 8) / 4 {
                    reader
                        .read_exact(&mut brand)
                        .map_err(|error| error.to_string())?;
                    brands.push(brand);
                }
                return Ok(brands);
            }
            b"free" | b"skip" | b"wide" => position += size,
            _ => return Ok(Vec::new()),
        }
    }
    Ok(Vec::new())
}

fn parse_source(
    source: &Source,
    registry: &Arc<NativePluginRegistry>,
    plugin: Option<&TelemetryPlugin>,
) -> Result<MediaTelemetry, String> {
    let size = usize::try_from(source.length)
        .map_err(|_| "telemetry source exceeds this platform's address space")?;
    let mut reader = source.reader();
    // Only the selected brand's extension runs. Its required adapter preserves
    // malformed/unclaimed errors instead of falling through to standard parsing.
    let extensions = plugin
        .map(|plugin| registry.telemetry_extensions(Some(&plugin.id)))
        .transpose()?
        .unwrap_or_default();
    let borrowed: Vec<&dyn ExtensionParser> = extensions
        .iter()
        .map(|extension| extension as &dyn ExtensionParser)
        .collect();
    media_telemetry_parser::parse_from_reader(&mut reader, size, &borrowed)
        .map_err(|error| format!("parse media telemetry: {error:?}"))
}

pub(crate) fn file_signature(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|error| format!("open telemetry parser signature: {error}"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("read telemetry parser signature: {error}"))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn cache_identity(source: &SourceFingerprint, signature: &str) -> Result<String, String> {
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(source).map_err(|error| error.to_string())?);
    digest.update(signature.as_bytes());
    Ok(format!("{:x}", digest.finalize()))
}

fn verify_source(
    source: &Source,
    expected: &SourceFingerprint,
    reopen: impl FnOnce() -> Result<Source, String>,
) -> Result<(), String> {
    if source.fingerprint()? != *expected || reopen()?.fingerprint()? != *expected {
        return Err("telemetry source changed during extraction; prepare it again".into());
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    imu: usize,
    quaternions: usize,
    stabilization_targets: usize,
    current_orientations: usize,
    magnetometer: usize,
    gps: usize,
    exposure: usize,
    frame_exposure: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Timings {
    parse_ms: f64,
    encode_ms: f64,
    total_ms: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GpsBounds {
    min_lat: f64,
    max_lat: f64,
    min_lon: f64,
    max_lon: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreparedTelemetry {
    telemetry: MediaTelemetry,
    counts: Counts,
    gps_bounds: Option<GpsBounds>,
    byte_length: u64,
    token: String,
    cache_hit: bool,
    timings: Timings,
    source_fingerprint: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    source: SourceFingerprint,
    parser_signature: String,
    transport_file: String,
    prepared: PreparedTelemetry,
}

fn retain_endpoints<T>(samples: &mut Vec<T>) {
    if samples.len() > 2 {
        if let Some(last) = samples.pop() {
            samples.truncate(1);
            samples.push(last);
            samples.shrink_to_fit();
        }
    }
}

fn summarize(
    mut telemetry: MediaTelemetry,
    byte_length: u64,
    token: String,
    fingerprint: &SourceFingerprint,
    timings: Timings,
) -> Result<PreparedTelemetry, String> {
    let counts = Counts {
        imu: telemetry.imu_samples.len(),
        quaternions: telemetry.quaternions.len(),
        stabilization_targets: telemetry.stabilization_targets.len(),
        current_orientations: telemetry.current_orientations.len(),
        magnetometer: telemetry.magnetometer.len(),
        gps: telemetry.gps_track.len(),
        exposure: telemetry.exposure_track.len(),
        frame_exposure: telemetry.frame_exposure.len(),
    };
    let mut gps_bounds: Option<GpsBounds> = None;
    for point in &telemetry.gps_track {
        if !point.lat.is_finite() || !point.lon.is_finite() {
            continue;
        }
        if let Some(bounds) = gps_bounds.as_mut() {
            bounds.min_lat = bounds.min_lat.min(point.lat);
            bounds.max_lat = bounds.max_lat.max(point.lat);
            bounds.min_lon = bounds.min_lon.min(point.lon);
            bounds.max_lon = bounds.max_lon.max(point.lon);
        } else {
            gps_bounds = Some(GpsBounds {
                min_lat: point.lat,
                max_lat: point.lat,
                min_lon: point.lon,
                max_lon: point.lon,
            });
        }
    }
    retain_endpoints(&mut telemetry.imu_samples);
    retain_endpoints(&mut telemetry.quaternions);
    retain_endpoints(&mut telemetry.stabilization_targets);
    retain_endpoints(&mut telemetry.current_orientations);
    retain_endpoints(&mut telemetry.magnetometer);
    retain_endpoints(&mut telemetry.gps_track);
    retain_endpoints(&mut telemetry.exposure_track);
    retain_endpoints(&mut telemetry.frame_exposure);
    Ok(PreparedTelemetry {
        telemetry,
        counts,
        gps_bounds,
        byte_length,
        token,
        cache_hit: false,
        timings,
        source_fingerprint: hash_bytes(
            &serde_json::to_vec(fingerprint).map_err(|error| error.to_string())?,
        ),
    })
}

fn valid_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn load_manifest(
    root: &Path,
    token: &str,
    source: &SourceFingerprint,
    signature: &str,
) -> Result<Option<Manifest>, String> {
    let bytes = match fs::read(root.join(format!("{token}.json"))) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("read telemetry cache manifest: {error}")),
    };
    let manifest: Manifest = match serde_json::from_slice(&bytes) {
        Ok(manifest) => manifest,
        Err(_) => return Ok(None),
    };
    if manifest.version != CACHE_VERSION
        || manifest.source != *source
        || manifest.parser_signature != signature
        || manifest.prepared.token != token
        || !manifest.transport_file.starts_with(&format!("{token}."))
        || !manifest.transport_file.ends_with(".bin")
        || !manifest
            .transport_file
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return Ok(None);
    }
    let metadata = match fs::metadata(root.join(&manifest.transport_file)) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("stat telemetry cache transport: {error}")),
    };
    if !metadata.is_file() || metadata.len() != manifest.prepared.byte_length {
        return Ok(None);
    }
    Ok(Some(manifest))
}

struct PendingFile {
    path: PathBuf,
    committed: bool,
}
impl Drop for PendingFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn write_partial(path: PathBuf, bytes: &[u8]) -> Result<PendingFile, String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| format!("create telemetry cache partial: {error}"))?;
    let pending = PendingFile {
        path,
        committed: false,
    };
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("write telemetry cache partial: {error}"))?;
    Ok(pending)
}

fn publish_cache(
    root: &Path,
    mut manifest: Manifest,
    transport: &[u8],
) -> Result<Manifest, String> {
    fs::create_dir_all(root)
        .map_err(|error| format!("create telemetry cache directory: {error}"))?;
    let nonce = format!(
        "{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos(),
        NEXT_PARTIAL.fetch_add(1, Ordering::Relaxed)
    );
    let token = &manifest.prepared.token;
    manifest.transport_file = format!("{token}.{nonce}.bin");
    let mut data = write_partial(
        root.join(format!(".{token}.{nonce}.bin.partial")),
        transport,
    )?;
    let data_path = root.join(&manifest.transport_file);
    fs::rename(&data.path, &data_path)
        .map_err(|error| format!("publish telemetry transport: {error}"))?;
    data.path = data_path;
    let bytes = serde_json::to_vec(&manifest)
        .map_err(|error| format!("encode telemetry cache manifest: {error}"))?;
    let mut commit = write_partial(root.join(format!(".{token}.{nonce}.json.partial")), &bytes)?;
    let destination = root.join(format!("{token}.json"));
    if let Err(error) = fs::rename(&commit.path, &destination) {
        // Windows does not replace an existing destination. A concurrent
        // complete publication wins; an invalid manifest can be discarded.
        if let Some(existing) =
            load_manifest(root, token, &manifest.source, &manifest.parser_signature)?
        {
            return Ok(existing);
        }
        if !destination.exists() {
            return Err(format!("commit telemetry cache manifest: {error}"));
        }
        fs::remove_file(&destination)
            .map_err(|error| format!("remove invalid telemetry cache manifest: {error}"))?;
        fs::rename(&commit.path, &destination)
            .map_err(|error| format!("commit telemetry cache manifest: {error}"))?;
    }
    commit.committed = true;
    data.committed = true;
    #[cfg(unix)]
    File::open(root)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("sync telemetry cache directory: {error}"))?;
    Ok(manifest)
}

fn prepare_cached(
    root: &Path,
    source: &SourceFingerprint,
    signature: &str,
    parse: impl FnOnce() -> Result<MediaTelemetry, String>,
    validate: impl Fn() -> Result<(), String>,
) -> Result<PreparedTelemetry, String> {
    let started = Instant::now();
    let token = cache_identity(source, signature)?;
    if let Some(mut manifest) = load_manifest(root, &token, source, signature)? {
        validate()?;
        manifest.prepared.cache_hit = true;
        manifest.prepared.timings = Timings {
            parse_ms: 0.0,
            encode_ms: 0.0,
            total_ms: started.elapsed().as_secs_f64() * 1000.0,
        };
        return Ok(manifest.prepared);
    }
    let parse_started = Instant::now();
    let telemetry = parse()?;
    let parse_ms = parse_started.elapsed().as_secs_f64() * 1000.0;
    validate()?;
    let encode_started = Instant::now();
    let transport = encode_transport(&telemetry)?;
    let encode_ms = encode_started.elapsed().as_secs_f64() * 1000.0;
    let prepared = summarize(
        telemetry,
        transport.len() as u64,
        token,
        source,
        Timings {
            parse_ms,
            encode_ms,
            total_ms: 0.0,
        },
    )?;
    validate()?;
    let manifest = Manifest {
        version: CACHE_VERSION,
        source: source.clone(),
        parser_signature: signature.to_owned(),
        transport_file: String::new(),
        prepared,
    };
    let mut prepared = publish_cache(root, manifest, &transport)?.prepared;
    prepared.timings.total_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(prepared)
}

fn read_cached(
    root: &Path,
    source: &SourceFingerprint,
    signature: &str,
    token: &str,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>, String> {
    if !valid_token(token) {
        return Err("invalid telemetry cache token".into());
    }
    if cache_identity(source, signature)? != token {
        return Err(
            "telemetry cache token expired: source or parser changed; prepare it again".into(),
        );
    }
    if length > MAX_READ_BYTES {
        return Err("telemetry read exceeds 4 MiB limit".into());
    }
    let manifest = load_manifest(root, token, source, signature)?
        .ok_or("telemetry cache entry is unavailable; prepare it again")?;
    let end = offset
        .checked_add(length)
        .ok_or("telemetry cache range overflow")?;
    if end > manifest.prepared.byte_length {
        return Err("telemetry cache range exceeds transport length".into());
    }
    let mut file = File::open(root.join(manifest.transport_file))
        .map_err(|error| format!("open telemetry cache transport: {error}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek telemetry cache transport: {error}"))?;
    let mut bytes = vec![0u8; length as usize];
    file.read_exact(&mut bytes)
        .map_err(|error| format!("read telemetry cache transport: {error}"))?;
    Ok(bytes)
}

#[tauri::command]
pub async fn media_extract_telemetry(
    app: AppHandle,
    auth: State<'_, crate::authorized_paths::AuthorizedPathRegistry>,
    state: State<'_, Arc<NativePluginRegistry>>,
    path: String,
    mode: Option<TelemetryMode>,
    offset: Option<u64>,
    length: Option<u64>,
    token: Option<String>,
    required_brand: Option<String>,
) -> Result<Response, String> {
    let registry = Arc::clone(state.inner());
    let auth = auth.inner().clone();
    // Opening, parsing and closing all happen in this owned blocking task.
    // Cancelling the JS waiter cannot close a File still borrowed by a DLL.
    tauri::async_runtime::spawn_blocking(move || {
        let path = if !path.starts_with("content://")
            && !path.starts_with(crate::recording::RECORDING_PREFIX)
        {
            let authorized = auth.require_read(&app, Path::new(&path))?;
            crate::authorized_paths::plain_display_path(&authorized)
        } else {
            path
        };
        let source = Source::open(&app, &path)?;
        let fingerprint = source.fingerprint()?;
        let brands = source_brands(&source)?;
        let selection = if let Some(required) = required_brand.as_ref() {
            let brand: [u8; 4] = required
                .as_bytes()
                .try_into()
                .map_err(|_| "requiredBrand must contain four ASCII bytes")?;
            if !brand.iter().all(|byte| (b' '..=b'~').contains(byte)) {
                return Err("requiredBrand must contain four printable ASCII bytes".into());
            }
            if !brands.contains(&brand) {
                return Err("telemetry source does not contain requiredBrand".into());
            }
            vec![brand]
        } else {
            brands
        };
        let plugin = registry.telemetry_plugin_for_brands(&selection)?;
        if (required_brand.is_some() || selection.contains(b"rimv")) && plugin.is_none() {
            return Err(format!(
                "required native telemetry parser is unavailable for brand {}",
                required_brand.as_deref().unwrap_or("rimv")
            ));
        }
        let host_signature = HOST_SIGNATURE.as_ref().map_err(Clone::clone)?;
        let signature = format!(
            "telemetry-cache-{CACHE_VERSION}:{host_signature}:{}",
            plugin
                .as_ref()
                .map(|plugin| plugin.signature.as_str())
                .unwrap_or("standard")
        );
        let root = app
            .path()
            .app_cache_dir()
            .map_err(|error| format!("resolve telemetry app cache: {error}"))?
            .join("telemetry-v1");
        let validate = || verify_source(&source, &fingerprint, || Source::open(&app, &path));
        match mode.unwrap_or(TelemetryMode::Prepare) {
            TelemetryMode::Prepare => {
                let prepared = prepare_cached(
                    &root,
                    &fingerprint,
                    &signature,
                    || parse_source(&source, &registry, plugin.as_ref()),
                    validate,
                )?;
                serde_json::to_vec(&prepared)
                    .map(Response::new)
                    .map_err(|error| format!("encode telemetry prepare response: {error}"))
            }
            TelemetryMode::Read => {
                let token = token.as_deref().ok_or("telemetry read requires token")?;
                let offset = offset.ok_or("telemetry read requires offset")?;
                let length = length.ok_or("telemetry read requires length")?;
                validate()?;
                let bytes = read_cached(&root, &fingerprint, &signature, token, offset, length)?;
                validate()?;
                Ok(Response::new(bytes))
            }
        }
    })
    .await
    .map_err(|error| format!("telemetry extraction thread failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use media_telemetry_types::{GpsPoint, ImuSample};

    fn directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "rimecut-telemetry-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT_PARTIAL.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn sample_telemetry() -> MediaTelemetry {
        let mut telemetry = MediaTelemetry::default();
        telemetry.imu_samples = (0..3)
            .map(|timestamp_us| ImuSample {
                timestamp_us,
                gyro: [1.0; 3],
                accel: [2.0; 3],
            })
            .collect();
        telemetry.gps_track = [(2.0, 3.0), (-4.0, 10.0), (5.0, -2.0)]
            .into_iter()
            .enumerate()
            .map(|(index, (lat, lon))| GpsPoint {
                timestamp_us: index as i64,
                lat,
                lon,
                alt: 0.0,
                speed: None,
                dop: None,
                is_acquired: true,
            })
            .collect();
        telemetry
    }

    #[test]
    fn android_host_signature_tracks_module_and_apk_bytes_and_fails_closed() {
        let root = directory();
        for (filename, suffix) in [
            ("libapp_lib.so", ""),
            ("base.apk", "!/lib/arm64-v8a/libapp_lib.so"),
        ] {
            let path = root.join(filename);
            let module = format!("{}{suffix}", path.display());
            fs::write(&path, b"first-app-build").unwrap();
            let first = android_module_signature(&module).unwrap();
            assert_eq!(first, hash_bytes(b"first-app-build"));
            fs::write(&path, b"other-app-build").unwrap();
            let rebuilt = android_module_signature(&module).unwrap();
            assert_eq!(rebuilt, hash_bytes(b"other-app-build"));
            assert_ne!(first, rebuilt);
            fs::remove_file(&path).unwrap();
            assert!(android_module_signature(&module).is_err());
        }
        assert!(android_module_signature("libapp_lib.so").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cache_reuses_parse_and_bounds_chunks_tokens_and_signatures() {
        let root = directory();
        let path = root.join("source.mp4");
        fs::write(&path, b"source").unwrap();
        let source = Source::from_path(&path).unwrap();
        let fingerprint = source.fingerprint().unwrap();
        let cache = root.join("cache");
        let validate = || verify_source(&source, &fingerprint, || Source::from_path(&path));
        let prepared = prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || Ok(sample_telemetry()),
            validate,
        )
        .unwrap();
        assert!(!prepared.cache_hit);
        assert_eq!(prepared.counts.imu, 3);
        assert_eq!(prepared.telemetry.imu_samples.len(), 2);
        let bounds = prepared.gps_bounds.unwrap();
        assert_eq!(
            (
                bounds.min_lat,
                bounds.max_lat,
                bounds.min_lon,
                bounds.max_lon
            ),
            (-4.0, 5.0, -2.0, 10.0)
        );
        let cached = prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || panic!("cache hit must not parse"),
            validate,
        )
        .unwrap();
        assert!(cached.cache_hit);
        let bytes = read_cached(
            &cache,
            &fingerprint,
            "standard",
            &cached.token,
            0,
            cached.byte_length,
        )
        .unwrap();
        let decoded = media_telemetry_types::transport::decode_transport(&bytes).unwrap();
        assert_eq!(decoded.imu_samples.len(), 3);
        assert_eq!(
            read_cached(&cache, &fingerprint, "standard", &cached.token, 1, 3).unwrap(),
            bytes[1..4]
        );
        assert!(read_cached(
            &cache,
            &fingerprint,
            "standard",
            &cached.token,
            0,
            MAX_READ_BYTES + 1
        )
        .is_err());
        assert!(read_cached(&cache, &fingerprint, "standard", &cached.token, u64::MAX, 2).is_err());
        assert!(read_cached(
            &cache,
            &fingerprint,
            "standard",
            &cached.token,
            cached.byte_length,
            1
        )
        .is_err());
        assert!(read_cached(&cache, &fingerprint, "standard", "../bad", 0, 1).is_err());
        assert!(read_cached(
            &cache,
            &fingerprint,
            "different-parser",
            &cached.token,
            0,
            1
        )
        .is_err());
        assert_ne!(
            cache_identity(&fingerprint, "different-parser").unwrap(),
            cached.token
        );
        let manifest_path = cache.join(format!("{}.json", cached.token));
        let manifest: Manifest =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        fs::write(cache.join(&manifest.transport_file), b"incomplete").unwrap();
        assert!(read_cached(&cache, &fingerprint, "standard", &cached.token, 0, 1).is_err());
        let repaired = prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || Ok(sample_telemetry()),
            validate,
        )
        .unwrap();
        assert!(!repaired.cache_hit);
        assert_eq!(repaired.token, cached.token);
        fs::write(&manifest_path, b"partial manifest").unwrap();
        assert!(read_cached(&cache, &fingerprint, "standard", &cached.token, 0, 1).is_err());
        assert!(prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || Ok(sample_telemetry()),
            validate
        )
        .is_ok());
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_identity_and_mutation_prevent_stale_cache_publication() {
        let root = directory();
        let path = root.join("source.mp4");
        let replacement = root.join("replacement.mp4");
        fs::write(&path, b"same-size").unwrap();
        fs::write(&replacement, b"same-size").unwrap();
        let source = Source::from_path(&path).unwrap();
        let other = Source::from_path(&replacement).unwrap();
        let fingerprint = source.fingerprint().unwrap();
        assert_ne!(fingerprint.identity, other.fingerprint().unwrap().identity);
        assert!(verify_source(&source, &fingerprint, || Source::from_path(&replacement)).is_err());
        assert_ne!(
            cache_identity(&fingerprint, "standard").unwrap(),
            cache_identity(&other.fingerprint().unwrap(), "standard").unwrap()
        );
        let cache = root.join("cache");
        let result = prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || {
                OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .unwrap()
                    .write_all(b"changed")
                    .unwrap();
                Ok(sample_telemetry())
            },
            || verify_source(&source, &fingerprint, || Source::from_path(&path)),
        );
        assert!(result.err().unwrap().contains("source changed"));
        assert!(!cache.exists());
        let failed = prepare_cached(
            &cache,
            &fingerprint,
            "standard",
            || Err("parser failed".into()),
            || Ok(()),
        );
        assert!(failed.err().unwrap().contains("parser failed"));
        assert!(!cache.exists());
        drop((source, other));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn brand_probe_and_reader_stay_inside_descriptor_window() {
        let root = directory();
        let path = root.join("source.bin");
        let mut bytes = b"outside".to_vec();
        bytes.extend_from_slice(&20u32.to_be_bytes());
        bytes.extend_from_slice(b"ftyprimv\0\0\0\0isom");
        bytes.extend_from_slice(b"after");
        fs::write(&path, bytes).unwrap();
        let mut source = Source::from_path(&path).unwrap();
        source.offset = 7;
        source.length = 20;
        assert_eq!(source_brands(&source).unwrap(), vec![*b"rimv", *b"isom"]);
        let mut reader = source.reader();
        assert_eq!(reader.seek(SeekFrom::End(-4)).unwrap(), 16);
        let mut end = Vec::new();
        reader.read_to_end(&mut end).unwrap();
        assert_eq!(end, b"isom");
        assert!(reader.seek(SeekFrom::End(1)).is_err());
        drop(reader);
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }
}
