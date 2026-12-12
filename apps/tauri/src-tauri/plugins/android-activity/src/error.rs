pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Tauri(#[from] tauri::Error),
    #[cfg(target_os = "android")]
    #[error(transparent)]
    PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
    #[error("Android export URI was not issued by this plugin: {0}")]
    UnknownExportUri(String),
    #[error("Android media URI was not issued by this plugin: {0}")]
    UnknownMediaUri(String),
    #[error("Android media URI already has a detached file descriptor: {0}")]
    MediaFdAlreadyOpened(String),
    #[error("Android media URI operation is already in progress: {0}")]
    MediaOperationInProgress(String),
    #[error("Android export URI already has a detached file descriptor: {0}")]
    ExportFdAlreadyOpened(String),
    #[error("Android export URI operation is already in progress: {0}")]
    ExportOperationInProgress(String),
    #[error("Android content URI returned invalid descriptor transfer metadata")]
    InvalidTransferredDescriptor,
    #[error("Android activity plugin is unavailable on this platform")]
    Unavailable,
}
