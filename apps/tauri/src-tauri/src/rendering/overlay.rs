#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::ffi::c_void;

use gpu::wgpu;

pub struct SurfaceOverlay {
    surface: wgpu::Surface<'static>,
    #[cfg(target_os = "macos")]
    ns_child_view: *mut c_void,
    #[cfg(target_os = "macos")]
    parent_content_view: *mut c_void,
    #[cfg(target_os = "windows")]
    window: OverlayWindow,
    #[cfg(target_os = "windows")]
    configuration: Option<(u32, u32, wgpu::TextureFormat)>,
}

#[cfg(target_os = "windows")]
struct OverlayWindow(windows_sys::Win32::Foundation::HWND);

#[cfg(target_os = "windows")]
impl Drop for OverlayWindow {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
        unsafe { PostMessageW(self.0, WM_CLOSE, 0, 0) };
    }
}

unsafe impl Send for SurfaceOverlay {}
unsafe impl Sync for SurfaceOverlay {}

impl SurfaceOverlay {
    #[cfg(target_os = "windows")]
    pub unsafe fn new(hwnd: *mut c_void, instance: &wgpu::Instance) -> Result<Self, String> {
        use std::sync::Once;
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::System::LibraryLoader::*;
        use windows_sys::Win32::UI::WindowsAndMessaging::*;

        static REGISTERED: Once = Once::new();
        let class_name = wide_str("GPUOverlayWindow");

        REGISTERED.call_once(|| {
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(overlay_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: GetModuleHandleW(std::ptr::null()),
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            RegisterClassW(&wc);
        });

        let parent: HWND = hwnd as HWND;
        let child = CreateWindowExW(
            0,
            class_name.as_ptr(),
            std::ptr::null(),
            WS_CHILD | WS_CLIPSIBLINGS,
            0,
            0,
            1,
            1,
            parent,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        );

        if child.is_null() {
            return Err("Failed to create overlay child window".into());
        }

        let window = OverlayWindow(child);
        let hwnd = std::num::NonZeroIsize::new(child as isize).ok_or("Missing overlay handle")?;
        let target = wgpu::SurfaceTargetUnsafe::RawHandle {
            raw_display_handle: Some(wgpu::rwh::WindowsDisplayHandle::new().into()),
            raw_window_handle: wgpu::rwh::Win32WindowHandle::new(hwnd).into(),
        };
        // The probed D3D12 instance is created without a display. Keep the
        // child window alive in the field dropped after the surface.
        let surface = instance.create_surface_unsafe(target)
            .map_err(|error| format!("Failed to create surface: {error}"))?;

        Ok(Self {
            window,
            configuration: None,
            surface,
        })
    }

    #[cfg(target_os = "macos")]
    pub unsafe fn new(ns_view: *mut c_void, instance: &wgpu::Instance) -> Result<Self, String> {
        use objc::runtime::{Object, BOOL, YES};
        use objc::{class, msg_send, sel, sel_impl};

        let ns_view = ns_view as *mut Object;
        let ns_window: *mut Object = msg_send![ns_view, window];
        let content_view: *mut Object = msg_send![ns_window, contentView];

        let cls = Self::get_or_create_view_class();
        let frame = NSRect {
            origin: NSPoint { x: 0.0, y: 0.0 },
            size: NSSize {
                width: 1.0,
                height: 1.0,
            },
        };

        let child: *mut Object = msg_send![cls, alloc];
        let child: *mut Object = msg_send![child, initWithFrame: frame];
        let _: () = msg_send![child, setWantsLayer: YES];
        let _: () = msg_send![content_view, addSubview: child];

        let handle = RawViewHandle {
            ptr: child as *mut c_void,
        };
        let surface = instance
            .create_surface(wgpu::SurfaceTarget::Window(Box::new(handle)))
            .map_err(|e| format!("Failed to create surface: {e}"))?;

        Ok(Self {
            ns_child_view: child as *mut c_void,
            parent_content_view: content_view as *mut c_void,
            surface,
        })
    }

    #[cfg(target_os = "windows")]
    pub unsafe fn set_position(&self, x: f64, y: f64, width: f64, height: f64) {
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        if width <= 0.0 || height <= 0.0 {
            ShowWindow(self.window.0, SW_HIDE);
            return;
        }
        SetWindowPos(
            self.window.0,
            HWND_TOP as _,
            x as i32,
            y as i32,
            width as i32,
            height as i32,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }

    #[cfg(target_os = "macos")]
    pub unsafe fn set_position(&self, x: f64, y: f64, width: f64, height: f64) {
        use objc::runtime::Object;
        use objc::{msg_send, sel, sel_impl};

        let parent = self.parent_content_view as *mut Object;
        let parent_frame: NSRect = msg_send![parent, frame];
        let flipped_y = parent_frame.size.height - y - height;

        let frame = NSRect {
            origin: NSPoint { x, y: flipped_y },
            size: NSSize { width, height },
        };
        let child = self.ns_child_view as *mut Object;
        let _: () = msg_send![child, setFrame: frame];
    }

    pub fn surface(&self) -> &wgpu::Surface<'static> {
        &self.surface
    }

    #[cfg(target_os = "windows")]
    pub fn present(
        &mut self,
        context: &gpu::GpuContext,
        frame: &wgpu::Texture,
        commands: wgpu::CommandBuffer,
    ) -> Result<(), String> {
        let width = frame.width();
        let height = frame.height();
        let format = match self.configuration {
            Some((w, h, format)) if w == width && h == height => format,
            _ => {
                let format = context.configure_surface(&self.surface, width, height)
                    .map_err(|error| error.to_string())?;
                self.configuration = Some((width, height, format));
                format
            }
        };
        let target = context.acquire_surface_texture(&self.surface).map_err(|error| {
            self.configuration = None;
            error.to_string()
        })?;
        let view = target.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = context.device().create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("preview-surface-blit"),
        });
        context.encode_texture_blit_to_surface_view(
            &mut encoder, frame, &view, format, "preview-surface",
        );
        context.queue().submit([commands, encoder.finish()]);
        target.present();
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn get_or_create_view_class() -> &'static objc::runtime::Class {
        use objc::declare::ClassDecl;
        use objc::runtime::{Class, Object, Sel};
        use objc::{sel, sel_impl};
        use std::sync::Once;

        static REGISTER: Once = Once::new();
        REGISTER.call_once(|| {
            let superclass = Class::get("NSView").unwrap();
            let mut decl = ClassDecl::new("GPUOverlayView", superclass).unwrap();
            extern "C" fn hit_test(_this: &Object, _sel: Sel, _point: NSPoint) -> *mut Object {
                std::ptr::null_mut()
            }
            unsafe {
                decl.add_method(
                    sel!(hitTest:),
                    hit_test as extern "C" fn(&Object, Sel, NSPoint) -> *mut Object,
                );
            }
            decl.register();
        });
        Class::get("GPUOverlayView").unwrap()
    }
}

#[cfg(target_os = "macos")]
impl Drop for SurfaceOverlay {
    fn drop(&mut self) {
        unsafe {
            use objc::runtime::Object;
            use objc::{msg_send, sel, sel_impl};
            let child = self.ns_child_view as *mut Object;
            let _: () = msg_send![child, removeFromSuperview];
        }
    }
}

// ── Windows helpers ──────────────────────────────────────────────────────

#[cfg(target_os = "windows")]
fn wide_str(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn overlay_wnd_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: usize,
    lparam: isize,
) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    const HTTRANSPARENT: isize = -1;
    if msg == WM_NCHITTEST {
        return HTTRANSPARENT;
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

// ── macOS helpers ────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct NSPoint {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
unsafe impl objc::Encode for NSPoint {
    fn encode() -> objc::Encoding {
        unsafe { objc::Encoding::from_str("{CGPoint=dd}") }
    }
}

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct NSSize {
    width: f64,
    height: f64,
}

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct NSRect {
    origin: NSPoint,
    size: NSSize,
}

// ── Raw window handle wrapper for wgpu Surface ──────────────────────────

#[cfg(target_os = "macos")]
struct RawViewHandle {
    ptr: *mut c_void,
}

#[cfg(target_os = "macos")]
unsafe impl Send for RawViewHandle {}
#[cfg(target_os = "macos")]
unsafe impl Sync for RawViewHandle {}

#[cfg(target_os = "macos")]
impl wgpu::rwh::HasWindowHandle for RawViewHandle {
    fn window_handle(&self) -> Result<wgpu::rwh::WindowHandle<'_>, wgpu::rwh::HandleError> {
        let ptr = std::ptr::NonNull::new(self.ptr).ok_or(wgpu::rwh::HandleError::Unavailable)?;
        let handle = wgpu::rwh::AppKitWindowHandle::new(ptr);
        Ok(unsafe { wgpu::rwh::WindowHandle::borrow_raw(handle.into()) })
    }
}

#[cfg(target_os = "macos")]
impl wgpu::rwh::HasDisplayHandle for RawViewHandle {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        let handle = wgpu::rwh::AppKitDisplayHandle::new();
        Ok(unsafe { wgpu::rwh::DisplayHandle::borrow_raw(handle.into()) })
    }
}
