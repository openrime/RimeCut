//! Native source resolver for imported recordings backed by read-only files.
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufReader, Read, Write},
    path::PathBuf,
    sync::Arc,
    time::SystemTime,
};

use parking_lot::Mutex;
use rimecut_plugin_api::{
    recording::{RecordingGroupV1, RecordingPatchV1, MAX_RECORDING_INPUTS},
    telemetry::HostTelemetrySource,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};

use crate::{
    authorized_paths::AuthorizedPathRegistry, native_plugins::NativePluginRegistry,
    rendering::commands::persistent_data_dir,
};

pub const RECORDING_PREFIX: &str = "recording://";
pub(crate) const MAX_INDEX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    path: PathBuf,
    length: u64,
    modified: SystemTime,
}

impl Input {
    fn open(path: PathBuf) -> io::Result<(Self, File)> {
        let file = File::open(&path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(invalid("recording source is not a file"));
        }
        Ok((
            Self {
                path,
                length: meta.len(),
                modified: meta.modified()?,
            },
            file,
        ))
    }
}

#[derive(Deserialize, Serialize)]
struct Manifest {
    layout: RecordingGroupV1,
    inputs: Vec<Input>,
}

struct Part {
    file: Mutex<File>,
    start: u64,
    length: u64,
    patches: Vec<RecordingPatchV1>,
}

pub struct Recording {
    prefix: Vec<u8>,
    parts: Vec<Part>,
    index: Vec<u8>,
    index_start: u64,
    length: u64,
}

#[derive(Default)]
pub struct RecordingCache(Mutex<HashMap<String, Arc<Recording>>>);

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

impl Recording {
    fn open(manifest: Manifest) -> io::Result<Self> {
        let Manifest { layout, inputs } = manifest;
        let mut parts = Vec::with_capacity(layout.sources.len());
        let mut start = layout.prefix.len() as u64;
        for source in layout.sources {
            let input = inputs
                .get(source.input_index)
                .ok_or_else(|| invalid("recording source index out of range"))?;
            let (observed, file) = Input::open(input.path.clone()).map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("open recording segment {}: {error}", input.path.display()),
                )
            })?;
            if input.length != source.length
                || observed.length != input.length
                || observed.modified != input.modified
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("recording segment changed: {}", input.path.display()),
                ));
            }
            if source.patches.iter().any(|patch| {
                patch
                    .offset
                    .checked_add(patch.bytes.len() as u64)
                    .is_none_or(|end| end > source.length)
            }) || source
                .patches
                .windows(2)
                .any(|w| w[0].offset + 8 > w[1].offset)
            {
                return Err(invalid("recording metadata patch is invalid"));
            }
            parts.push(Part {
                file: Mutex::new(file),
                start,
                length: source.length,
                patches: source.patches,
            });
            start = start
                .checked_add(source.length)
                .ok_or_else(|| invalid("recording length overflow"))?;
        }
        let length = start
            .checked_add(layout.index.len() as u64)
            .ok_or_else(|| invalid("recording index overflow"))?;
        Ok(Self {
            prefix: layout.prefix,
            parts,
            index: layout.index,
            index_start: start,
            length,
        })
    }

    pub fn len(&self) -> u64 {
        self.length
    }

    /// A single positioned read, clipped at the current extent boundary.
    /// Read callers can fill larger windows by iterating across extents.
    pub fn read_at(&self, position: u64, output: &mut [u8]) -> io::Result<usize> {
        if position >= self.length || output.is_empty() {
            return Ok(0);
        }
        if position < self.prefix.len() as u64 {
            return (&self.prefix[position as usize..]).read(output);
        }
        if position >= self.index_start {
            return (&self.index[(position - self.index_start) as usize..]).read(output);
        }
        let part_index = self.parts.partition_point(|part| part.start <= position) - 1;
        let part = &self.parts[part_index];
        let offset = position - part.start;
        let size = (output.len() as u64).min(part.length - offset) as usize;
        let output = &mut output[..size];
        #[cfg(windows)]
        let count = {
            use std::os::windows::fs::FileExt;
            part.file.lock().seek_read(output, offset)?
        };
        #[cfg(unix)]
        let count = {
            use std::os::unix::fs::FileExt;
            part.file.lock().read_at(output, offset)?
        };
        if count == 0 {
            return Err(invalid("recording segment ended within an indexed range"));
        }
        let end = offset + count as u64;
        let first = part
            .patches
            .partition_point(|patch| patch.offset + 8 <= offset);
        for patch in part.patches[first..]
            .iter()
            .take_while(|patch| patch.offset < end)
        {
            let start = patch.offset.max(offset);
            let patch_end = (patch.offset + 8).min(end);
            output[(start - offset) as usize..(patch_end - offset) as usize].copy_from_slice(
                &patch.bytes[(start - patch.offset) as usize..(patch_end - patch.offset) as usize],
            );
        }
        Ok(count)
    }
}

fn id_from_locator(locator: &str) -> Result<&str, String> {
    let (id, name) = locator
        .strip_prefix(RECORDING_PREFIX)
        .and_then(|value| value.split_once('/'))
        .ok_or("invalid recording locator")?;
    if id.len() != 64
        || !id.bytes().all(|character| character.is_ascii_hexdigit())
        || name.is_empty()
        || name.contains(['/', '\\'])
    {
        return Err("invalid recording locator".into());
    }
    Ok(id)
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(persistent_data_dir(app)?.join("recordings-v1"))
}

pub fn open(app: &AppHandle, locator: &str) -> Result<Arc<Recording>, String> {
    let id = id_from_locator(locator)?;
    let state = app.state::<RecordingCache>();
    if let Some(recording) = state.0.lock().get(id).cloned() {
        return Ok(recording);
    }
    let data = fs::read(root(app)?.join(format!("{id}.json")))
        .map_err(|error| format!("open recording index: {error}"))?;
    if data.len() as u64 > MAX_INDEX_BYTES || format!("{:x}", Sha256::digest(&data)) != id {
        return Err("recording index is corrupt".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&data).map_err(|error| format!("read recording index: {error}"))?;
    let recording = Arc::new(Recording::open(manifest).map_err(|error| error.to_string())?);
    // Bound the file-descriptor cache. Open readers hold an Arc after eviction.
    let mut cache = state.0.lock();
    if cache.len() >= 3 {
        cache.clear();
    }
    cache.insert(id.to_owned(), Arc::clone(&recording));
    Ok(recording)
}

impl Recording {
    pub fn read_exact_at(&self, start: u64, data: &mut [u8]) -> Result<(), String> {
        let mut filled = 0;
        while filled < data.len() {
            let count = self
                .read_at(start + filled as u64, &mut data[filled..])
                .map_err(|error| error.to_string())?;
            if count == 0 {
                return Err("recording range ended early".into());
            }
            filled += count;
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedRecording {
    locator: String,
    paths: Vec<PathBuf>,
}

#[tauri::command]
pub async fn media_plan_recordings(
    app: AppHandle,
    auth: State<'_, AuthorizedPathRegistry>,
    registry: State<'_, Arc<NativePluginRegistry>>,
    paths: Vec<PathBuf>,
) -> Result<Vec<ImportedRecording>, String> {
    if paths.len() < 2 {
        return Ok(Vec::new());
    }
    if paths.len() > MAX_RECORDING_INPUTS {
        return Err("too many sources in a recording import".into());
    }
    let auth = auth.inner().clone();
    let registry = Arc::clone(registry.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let mut inputs = Vec::with_capacity(paths.len());
        let mut readers = Vec::with_capacity(paths.len());
        for path in paths {
            let authorized = auth
                .require_read(&app, &path)
                .map_err(|_| "recording planning requires file-picker authorization".to_owned())?;
            let (input, file) = Input::open(authorized).map_err(|error| error.to_string())?;
            readers.push(HostTelemetrySource::new(BufReader::new(file), input.length));
            inputs.push(input);
        }
        let descriptors = readers
            .iter_mut()
            .map(HostTelemetrySource::descriptor)
            .collect::<Vec<_>>();
        let layouts = registry.plan_recordings(&descriptors)?;
        let mut claimed = HashSet::new();
        let mut assets = Vec::with_capacity(layouts.len());
        for mut layout in layouts {
            if layout.sources.len() < 2 {
                return Err("a continuous recording must contain multiple inputs".into());
            }
            let original_inputs = layout
                .sources
                .iter_mut()
                .enumerate()
                .map(|(local, source)| {
                    let index = std::mem::replace(&mut source.input_index, local);
                    let entry = inputs.get(index).ok_or("bad recording source index")?;
                    if !claimed.insert(index) {
                        return Err("multiple recordings claim the same source");
                    }
                    Ok(entry.clone())
                })
                .collect::<Result<Vec<_>, &str>>()?;
            let paths = original_inputs
                .iter()
                .map(|input| input.path.clone())
                .collect();
            let stem = original_inputs[0]
                .path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or("recording");
            let name = format!("{} (+{}).mp4", stem, original_inputs.len() - 1);
            let manifest = Manifest {
                layout,
                inputs: original_inputs,
            };
            let data = serde_json::to_vec(&manifest).map_err(|error| error.to_string())?;
            if data.len() as u64 > MAX_INDEX_BYTES {
                return Err("recording index exceeds the supported size".into());
            }
            // Validate all ranges and timestamps before publishing a reusable index.
            Recording::open(manifest).map_err(|error| error.to_string())?;
            let id = format!("{:x}", Sha256::digest(&data));
            let root = root(&app)?;
            fs::create_dir_all(&root).map_err(|error| error.to_string())?;
            let path = root.join(format!("{id}.json"));
            if !path.is_file() {
                let mut pending =
                    tempfile::NamedTempFile::new_in(&root).map_err(|error| error.to_string())?;
                pending
                    .write_all(&data)
                    .map_err(|error| error.to_string())?;
                match pending.persist_noclobber(path) {
                    Ok(_) => (),
                    Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(error) => return Err(error.to_string()),
                }
            }
            assets.push(ImportedRecording {
                locator: format!("{RECORDING_PREFIX}{id}/{name}"),
                paths,
            });
        }
        Ok(assets)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_plugin_api::recording::{RecordingGroupV1, RecordingSourceV1};

    #[test]
    fn reads_virtual_bytes_and_applies_only_overlapping_metadata_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.mp4");
        let second = dir.path().join("second.mp4");
        fs::write(&first, b"0123456789").unwrap();
        fs::write(&second, b"next").unwrap();
        let inputs = vec![
            Input::open(first).unwrap().0,
            Input::open(second).unwrap().0,
        ];
        let reader = Recording::open(Manifest {
            inputs,
            layout: RecordingGroupV1 {
                prefix: b"head".to_vec(),
                index: b"end".to_vec(),
                sources: vec![
                    RecordingSourceV1 {
                        input_index: 0,
                        length: 10,
                        patches: vec![RecordingPatchV1 {
                            offset: 1,
                            bytes: *b"abcdefgh",
                        }],
                    },
                    RecordingSourceV1 {
                        input_index: 1,
                        length: 4,
                        patches: vec![],
                    },
                ],
            },
        })
        .unwrap();
        assert_eq!(reader.len(), 21);
        let mut sample = [0; 10];
        assert_eq!(reader.read_at(3, &mut sample).unwrap(), 1);
        assert_eq!(&sample[..1], b"d");
        assert_eq!(reader.read_at(11, &mut sample).unwrap(), 3);
        assert_eq!(&sample[..3], b"gh9");
        assert_eq!(reader.read_at(14, &mut sample).unwrap(), 4);
        assert_eq!(&sample[..4], b"next");
        assert_eq!(reader.read_at(18, &mut sample).unwrap(), 3);
        assert_eq!(&sample[..3], b"end");
        assert_eq!(reader.read_at(21, &mut sample).unwrap(), 0);
    }
}
