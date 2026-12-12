mod error;
#[cfg(target_os = "android")]
mod mobile;
#[cfg(any(target_os = "android", test))]
mod owner;

#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub use error::{Error, Result};
#[cfg(target_os = "android")]
pub use mobile::{AndroidActivity, ExportGrantMetadata, MediaGrantMetadata};

#[cfg(target_os = "android")]
pub trait AndroidActivityExt<R: Runtime> {
    fn android_activity(&self) -> &AndroidActivity<R>;
}

#[cfg(target_os = "android")]
impl<R: Runtime, T: Manager<R>> AndroidActivityExt<R> for T {
    fn android_activity(&self) -> &AndroidActivity<R> {
        self.state::<AndroidActivity<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("android-activity")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            app.manage(mobile::init(app, api)?);
            #[cfg(not(target_os = "android"))]
            let _ = (app, api);
            Ok(())
        })
        .build()
}
