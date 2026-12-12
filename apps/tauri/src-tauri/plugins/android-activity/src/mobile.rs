use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    os::fd::{FromRawFd, OwnedFd},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::owner::lock_owner;
use crate::Result;

const PLUGIN_IDENTIFIER: &str = "com.rimecut.androidactivity";

pub fn init<R: Runtime, C: serde::de::DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<AndroidActivity<R>> {
    let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "RimecutAndroidActivityPlugin")?;
    Ok(AndroidActivity {
        handle,
        media_grants: Mutex::new(HashMap::new()),
        export_grants: Mutex::new(HashMap::new()),
    })
}

#[derive(Debug)]
pub struct AndroidActivity<R: Runtime> {
    handle: PluginHandle<R>,
    media_grants: Mutex<HashMap<String, MediaGrantState>>,
    export_grants: Mutex<HashMap<String, ExportGrantState>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaPickerRequest {
    token: String,
    multiple: bool,
    mime_types: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaPickerResponse {
    uris: Vec<String>,
    #[serde(default)]
    grants: Vec<MediaGrantMetadata>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaGrantMetadata {
    pub uri: String,
    pub capability_id: String,
    pub grant_disposition: String,
    pub display_name: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<u64>,
}

#[derive(Clone, Debug)]
enum MediaGrantState {
    Selected,
    Opening,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportPickerRequest {
    token: String,
    default_name: String,
    mime_type: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportGrantMetadata {
    pub uri: String,
    pub raw_grant_flags: i32,
    pub held_persisted_flags: i32,
    pub permission_disposition: String,
}

#[derive(Clone, Debug)]
enum ExportGrantState {
    Selected(ExportGrantMetadata),
    Opening(ExportGrantMetadata),
    Opened(ExportGrantMetadata),
    Completing(ExportGrantMetadata),
}

impl ExportGrantState {
    fn metadata(&self) -> &ExportGrantMetadata {
        match self {
            Self::Selected(metadata) | Self::Opening(metadata) | Self::Opened(metadata) => metadata,
            Self::Completing(metadata) => metadata,
        }
    }
}

#[derive(Serialize)]
struct UriRequest<'a> {
    uri: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutputFdResponse {
    detached_fd: i32,
    offset: String,
    length: String,
    ownership: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransferredDescriptor {
    pub raw_fd: i32,
    pub offset: i64,
    pub length: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompleteUriRequest<'a> {
    uri: &'a str,
    delete: bool,
}

impl<R: Runtime> AndroidActivity<R> {
    pub async fn pick_media(&self, multiple: bool, mime_types: Vec<String>) -> Result<Vec<String>> {
        self.pick_media_with_metadata(multiple, mime_types)
            .await
            .map(|grants| grants.into_iter().map(|grant| grant.uri).collect())
    }

    pub async fn pick_media_with_metadata(
        &self,
        multiple: bool,
        mime_types: Vec<String>,
    ) -> Result<Vec<MediaGrantMetadata>> {
        let token = next_picker_token();
        let response: MediaPickerResponse = self
            .handle
            .run_mobile_plugin_async::<MediaPickerResponse>(
                "openMediaPicker",
                MediaPickerRequest {
                    token,
                    multiple,
                    mime_types,
                },
            )
            .await?;
        let selected_grants = if response.grants.is_empty() {
            response
                .uris
                .into_iter()
                .map(|uri| MediaGrantMetadata {
                    capability_id: uri.clone(),
                    grant_disposition: "ephemeral".to_owned(),
                    uri,
                    display_name: None,
                    mime_type: None,
                    size: None,
                })
                .collect()
        } else {
            response.grants
        };
        let mut grant_registry = self.media_grants.lock().unwrap();
        for grant in &selected_grants {
            grant_registry.insert(grant.uri.clone(), MediaGrantState::Selected);
        }
        Ok(selected_grants)
    }

    pub fn open_media_descriptor(&self, uri: &str) -> Result<TransferredDescriptor> {
        let mut restored_persisted_grant = false;
        {
            let mut grants = self.media_grants.lock().unwrap();
            match grants.get(uri) {
                Some(MediaGrantState::Selected) => {
                    grants.insert(uri.to_owned(), MediaGrantState::Opening);
                }
                Some(MediaGrantState::Opening) => {
                    return Err(crate::Error::MediaOperationInProgress(uri.to_owned()));
                }
                None if uri.starts_with("content://") => {
                    // After process restart the in-memory picker registry is empty.
                    // The Kotlin gate remains authoritative and only accepts URIs
                    // for which ContentResolver still reports persisted read access.
                    grants.insert(uri.to_owned(), MediaGrantState::Opening);
                    restored_persisted_grant = true;
                }
                None => return Err(crate::Error::UnknownMediaUri(uri.to_owned())),
            }
        }
        let response = self
            .handle
            .run_mobile_plugin::<OutputFdResponse>("openMediaFileDescriptor", UriRequest { uri });
        let mut grants = self.media_grants.lock().unwrap();
        match response {
            Ok(response) => match parse_transferred_descriptor(response) {
                Ok(descriptor) => {
                    // Each ContentResolver open returns a fresh descriptor. The raw FD
                    // from this operation is still transferred exactly once, while the
                    // URI capability remains available for a later sequential open.
                    grants.insert(uri.to_owned(), MediaGrantState::Selected);
                    Ok(descriptor)
                }
                Err(error) => {
                    if restored_persisted_grant {
                        grants.remove(uri);
                    } else {
                        grants.insert(uri.to_owned(), MediaGrantState::Selected);
                    }
                    Err(error)
                }
            },
            Err(error) => {
                if restored_persisted_grant {
                    grants.remove(uri);
                } else {
                    grants.insert(uri.to_owned(), MediaGrantState::Selected);
                }
                Err(error.into())
            }
        }
    }

    pub async fn pick_export(&self, default_name: String) -> Result<ExportGrantMetadata> {
        self.pick_export_with_mime(default_name, "video/mp4".to_owned())
            .await
    }

    pub async fn pick_export_with_mime(
        &self,
        default_name: String,
        mime_type: String,
    ) -> Result<ExportGrantMetadata> {
        let token = next_picker_token();
        let response: ExportGrantMetadata = self
            .handle
            .run_mobile_plugin_async(
                "openExportPicker",
                ExportPickerRequest {
                    token,
                    default_name,
                    mime_type,
                },
            )
            .await?;
        self.export_grants.lock().unwrap().insert(
            response.uri.clone(),
            ExportGrantState::Selected(response.clone()),
        );
        Ok(response)
    }

    pub fn export_grant(&self, uri: &str) -> Option<ExportGrantMetadata> {
        self.export_grants
            .lock()
            .unwrap()
            .get(uri)
            .map(|grant| grant.metadata().clone())
    }

    pub fn open_output_descriptor(&self, uri: &str) -> Result<TransferredDescriptor> {
        let metadata = {
            let mut grants = self.export_grants.lock().unwrap();
            match grants.get(uri) {
                Some(ExportGrantState::Selected(metadata)) => {
                    let metadata = metadata.clone();
                    grants.insert(uri.to_owned(), ExportGrantState::Opening(metadata.clone()));
                    metadata
                }
                Some(ExportGrantState::Opened(_)) => {
                    return Err(crate::Error::ExportFdAlreadyOpened(uri.to_owned()));
                }
                Some(ExportGrantState::Opening(_) | ExportGrantState::Completing(_)) => {
                    return Err(crate::Error::ExportOperationInProgress(uri.to_owned()));
                }
                None => return Err(crate::Error::UnknownExportUri(uri.to_owned())),
            }
        };
        let response = self
            .handle
            .run_mobile_plugin::<OutputFdResponse>("openOutputFileDescriptor", UriRequest { uri });
        let mut grants = self.export_grants.lock().unwrap();
        match response {
            Ok(response) => match parse_transferred_descriptor(response) {
                Ok(descriptor) => {
                    grants.insert(uri.to_owned(), ExportGrantState::Opened(metadata));
                    Ok(descriptor)
                }
                Err(error) => {
                    grants.insert(uri.to_owned(), ExportGrantState::Selected(metadata));
                    Err(error)
                }
            },
            Err(error) => {
                grants.insert(uri.to_owned(), ExportGrantState::Selected(metadata));
                Err(error.into())
            }
        }
    }

    pub fn open_output_fd(&self, uri: &str) -> Result<i32> {
        self.open_output_descriptor(uri)
            .map(|descriptor| descriptor.raw_fd)
    }

    pub fn complete_output_uri(&self, uri: &str, delete: bool) -> Result<()> {
        let (metadata, fd_was_opened) = {
            let mut grants = self.export_grants.lock().unwrap();
            match grants.get(uri) {
                Some(ExportGrantState::Selected(metadata)) => {
                    let metadata = metadata.clone();
                    grants.insert(
                        uri.to_owned(),
                        ExportGrantState::Completing(metadata.clone()),
                    );
                    (metadata, false)
                }
                Some(ExportGrantState::Opened(metadata)) => {
                    let metadata = metadata.clone();
                    grants.insert(
                        uri.to_owned(),
                        ExportGrantState::Completing(metadata.clone()),
                    );
                    (metadata, true)
                }
                Some(ExportGrantState::Opening(_) | ExportGrantState::Completing(_)) => {
                    return Err(crate::Error::ExportOperationInProgress(uri.to_owned()));
                }
                None => return Err(crate::Error::UnknownExportUri(uri.to_owned())),
            }
        };
        let result = self
            .handle
            .run_mobile_plugin::<()>("completeOutputUri", CompleteUriRequest { uri, delete });
        let mut grants = self.export_grants.lock().unwrap();
        match result {
            Ok(()) => {
                grants.remove(uri);
                Ok(())
            }
            Err(error) => {
                let restored = if fd_was_opened {
                    ExportGrantState::Opened(metadata)
                } else {
                    ExportGrantState::Selected(metadata)
                };
                grants.insert(uri.to_owned(), restored);
                Err(error.into())
            }
        }
    }
}

fn parse_transferred_descriptor(response: OutputFdResponse) -> Result<TransferredDescriptor> {
    if response.detached_fd < 0 {
        return Err(crate::Error::InvalidTransferredDescriptor);
    }
    let parsed = (|| {
        if response.ownership != "transferred-to-consumer" {
            return Err(crate::Error::InvalidTransferredDescriptor);
        }
        let offset = response
            .offset
            .parse::<i64>()
            .map_err(|_| crate::Error::InvalidTransferredDescriptor)?;
        let length = response
            .length
            .parse::<i64>()
            .map_err(|_| crate::Error::InvalidTransferredDescriptor)?;
        if offset < 0 || length < -1 {
            return Err(crate::Error::InvalidTransferredDescriptor);
        }
        Ok(TransferredDescriptor {
            raw_fd: response.detached_fd,
            offset,
            length,
        })
    })();
    if parsed.is_err() {
        // SAFETY: Kotlin detached this valid descriptor and transferred its sole ownership here.
        drop(unsafe { OwnedFd::from_raw_fd(response.detached_fd) });
    }
    parsed
}

fn next_picker_token() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    static PROCESS_NONCE: OnceLock<u64> = OnceLock::new();
    let nonce = *PROCESS_NONCE.get_or_init(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64
    });
    format!(
        "{:016x}{:016x}",
        nonce,
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

fn read_jni_string(raw_env: *mut jni_sys::JNIEnv, raw_value: jni_sys::jstring) -> Option<String> {
    if raw_env.is_null() || raw_value.is_null() {
        return None;
    }
    let mut env = unsafe { jni::JNIEnv::from_raw(raw_env.cast()) }.ok()?;
    let value = unsafe { jni::objects::JString::from_raw(raw_value.cast()) };
    env.get_string(&value).ok().map(String::from)
}

static ANDROID_APPLICATION_CONTEXT: OnceLock<jni::objects::GlobalRef> = OnceLock::new();

fn initialize_ndk_context(
    raw_env: *mut jni_sys::JNIEnv,
    raw_context: jni_sys::jobject,
) -> std::result::Result<(), String> {
    if ANDROID_APPLICATION_CONTEXT.get().is_some() {
        return Ok(());
    }
    if raw_env.is_null() || raw_context.is_null() {
        return Err("Android application context is unavailable".to_owned());
    }

    let env = unsafe { jni::JNIEnv::from_raw(raw_env.cast()) }
        .map_err(|error| format!("invalid JNI environment: {error}"))?;
    let context = unsafe { jni::objects::JObject::from_raw(raw_context.cast()) };
    let global_context = env
        .new_global_ref(&context)
        .map_err(|error| format!("could not retain Android application context: {error}"))?;
    let vm = env
        .get_java_vm()
        .map_err(|error| format!("could not access Android JavaVM: {error}"))?;

    if ANDROID_APPLICATION_CONTEXT.set(global_context).is_err() {
        return Ok(());
    }
    let retained_context = ANDROID_APPLICATION_CONTEXT
        .get()
        .ok_or_else(|| "Android application context was not retained".to_owned())?;
    unsafe {
        ndk_context::initialize_android_context(
            vm.get_java_vm_pointer().cast(),
            retained_context.as_obj().as_raw().cast(),
        );
    }
    eprintln!("[android-activity] ndk context initialized");
    Ok(())
}

#[no_mangle]
pub extern "system" fn Java_com_rimecut_androidactivity_RimecutAndroidActivityPlugin_nativeActivityLifecycle(
    raw_env: *mut jni_sys::JNIEnv,
    _plugin: jni_sys::jobject,
    raw_context: jni_sys::jobject,
    raw_event: jni_sys::jstring,
    generation: jni_sys::jlong,
    changing_configurations: jni_sys::jboolean,
) {
    let Some(event) = read_jni_string(raw_env, raw_event) else {
        return;
    };
    if event == "load" {
        if let Err(error) = initialize_ndk_context(raw_env, raw_context) {
            eprintln!("[android-activity] ndk context initialization failed: {error}");
            return;
        }
    }
    lock_owner().lifecycle(&event, generation, changing_configurations != 0);
}

#[no_mangle]
pub extern "system" fn Java_com_rimecut_androidactivity_RimecutAndroidActivityPlugin_nativeBeginPicker(
    raw_env: *mut jni_sys::JNIEnv,
    _plugin: jni_sys::jobject,
    raw_token: jni_sys::jstring,
    generation: jni_sys::jlong,
) -> jni_sys::jboolean {
    read_jni_string(raw_env, raw_token)
        .map(|token| lock_owner().begin_picker(token, generation) as jni_sys::jboolean)
        .unwrap_or(0)
}

#[no_mangle]
pub extern "system" fn Java_com_rimecut_androidactivity_RimecutAndroidActivityPlugin_nativePickerCancelled(
    raw_env: *mut jni_sys::JNIEnv,
    _plugin: jni_sys::jobject,
    raw_token: jni_sys::jstring,
    generation: jni_sys::jlong,
) {
    if let Some(token) = read_jni_string(raw_env, raw_token) {
        lock_owner().cancel_picker(&token, generation);
    }
}

#[no_mangle]
pub extern "system" fn Java_com_rimecut_androidactivity_RimecutAndroidActivityPlugin_nativePickerResult(
    raw_env: *mut jni_sys::JNIEnv,
    _plugin: jni_sys::jobject,
    raw_token: jni_sys::jstring,
    generation: jni_sys::jlong,
) -> jni_sys::jboolean {
    read_jni_string(raw_env, raw_token)
        .map(|token| lock_owner().deliver_picker(&token, generation) as jni_sys::jboolean)
        .unwrap_or(0)
}

#[no_mangle]
pub extern "system" fn Java_com_rimecut_androidactivity_RimecutAndroidActivityPlugin_nativeClaimPendingPicker(
    raw_env: *mut jni_sys::JNIEnv,
    _plugin: jni_sys::jobject,
    generation: jni_sys::jlong,
) -> jni_sys::jstring {
    let Some(token) = lock_owner().claim_activity_lost(generation) else {
        return std::ptr::null_mut();
    };
    if raw_env.is_null() {
        return std::ptr::null_mut();
    }
    let Ok(env) = (unsafe { jni::JNIEnv::from_raw(raw_env.cast()) }) else {
        return std::ptr::null_mut();
    };
    env.new_string(token)
        .map(jni::objects::JString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}
