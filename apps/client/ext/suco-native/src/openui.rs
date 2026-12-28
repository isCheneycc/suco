//! macOS AppKit / SwiftUI native component hosting official OpenUI (`OpenUIView` + `IntelligentUI`).
//! Bridges NSH's `#[native_components(macos)]` trait into `SucoOpenUIMacOS` via C ABI with
//! transparent atomic snapshot passthrough and explicit typed bridge error reporting.

use std::ffi::{c_char, c_void};
use std::rc::Rc;
use std::slice;

use nsh_core::{FocusDirection, JsonValue};
use nsh_platform_macos::{
    ComponentContext, Components, NativeComponent, objc2::rc::Retained, objc2_app_kit::NSView,
};

pub const COMPONENT_NAME: &str = "suco/openui";
pub const BRIDGE_ERROR_EVENT: &str = "bridgeError";

type SizeCallback = extern "C" fn(user_data: *mut c_void, width: f32, height: f32);
type EventCallback = extern "C" fn(
    user_data: *mut c_void,
    name_ptr: *const c_char,
    name_len: usize,
    json_ptr: *const c_char,
    json_len: usize,
);

unsafe extern "C" {
    fn suco_openui_create(
        user_data: *mut c_void,
        on_size: Option<SizeCallback>,
        on_event: Option<EventCallback>,
    ) -> *mut c_void;
    fn suco_openui_get_view(handle: *mut c_void) -> *mut c_void;
    fn suco_openui_update_snapshot(handle: *mut c_void, json_ptr: *const u8, json_len: usize);
    fn suco_openui_command(handle: *mut c_void, name_ptr: *const u8, name_len: usize);
    fn suco_openui_focus(handle: *mut c_void, backward: bool) -> bool;
    fn suco_openui_blur(handle: *mut c_void);
    fn suco_openui_destroy(handle: *mut c_void);
    fn suco_openui_copy_spec_json(out_len: *mut usize) -> *mut c_char;
    fn suco_openui_free_string(ptr: *mut c_char);
}

fn make_bridge_error_payload(code: &str, event_name: Option<&str>, message: String) -> JsonValue {
    let mut obj = serde_json::Map::new();
    obj.insert("source".to_string(), JsonValue::String("bridge".to_string()));
    obj.insert("code".to_string(), JsonValue::String(code.to_string()));
    if let Some(event_name) = event_name {
        obj.insert(
            "eventName".to_string(),
            JsonValue::String(event_name.to_string()),
        );
    }
    obj.insert("message".to_string(), JsonValue::String(message));
    JsonValue::Object(obj)
}

/// Decodes a Swift-emitted event `(name_bytes, json_bytes)` into an NSH `(event_name, payload)`
/// pair. Never silently falls back to `JsonValue::Null`: UTF-8 or JSON decode failures emit a
/// structured `bridgeError` event instead.
fn decode_swift_event(name_bytes: &[u8], json_bytes: &[u8]) -> (String, JsonValue) {
    let name = match std::str::from_utf8(name_bytes) {
        Ok(valid) if !valid.is_empty() => valid,
        Ok(_) => {
            return (
                BRIDGE_ERROR_EVENT.to_string(),
                make_bridge_error_payload(
                    "invalid_event_name",
                    None,
                    "Swift OpenUI bridge emitted an empty event name".to_string(),
                ),
            );
        }
        Err(err) => {
            return (
                BRIDGE_ERROR_EVENT.to_string(),
                make_bridge_error_payload(
                    "invalid_event_name",
                    None,
                    format!("Swift OpenUI bridge emitted non-UTF-8 event name: {err}"),
                ),
            );
        }
    };

    match serde_json::from_slice::<JsonValue>(json_bytes) {
        Ok(payload) => (name.to_string(), payload),
        Err(err) => (
            BRIDGE_ERROR_EVENT.to_string(),
            make_bridge_error_payload(
                "invalid_event_json",
                Some(name),
                format!("Failed to decode Swift OpenUI event JSON for `{name}`: {err}"),
            ),
        ),
    }
}

extern "C" fn on_swift_size(user_data: *mut c_void, width: f32, height: f32) {
    if user_data.is_null() {
        return;
    }
    // SAFETY: `user_data` points to `ComponentContext` owned by `SucoOpenUiComponent` and remains
    // valid until after `suco_openui_destroy` clears callbacks on the main thread.
    let ctx = unsafe { &*(user_data as *const ComponentContext) };
    let w = if width.is_finite() && width >= 0.0 {
        width
    } else {
        0.0
    };
    let h = if height.is_finite() && height >= 0.0 {
        height
    } else {
        0.0
    };
    ctx.set_size(w, h);
}

extern "C" fn on_swift_event(
    user_data: *mut c_void,
    name_ptr: *const c_char,
    name_len: usize,
    json_ptr: *const c_char,
    json_len: usize,
) {
    if user_data.is_null() {
        return;
    }
    // SAFETY: Swift invokes this synchronously on `@MainActor` while the C string buffers and
    // `user_data` are alive; `suco_openui_destroy` detaches `user_data` before Rust frees it.
    let ctx = unsafe { &*(user_data as *const ComponentContext) };
    if name_ptr.is_null() || json_ptr.is_null() {
        ctx.emit(
            BRIDGE_ERROR_EVENT,
            make_bridge_error_payload(
                "null_event_buffer",
                None,
                "Swift OpenUI bridge invoked event callback with null buffer".to_string(),
            ),
        );
        return;
    }
    let name_bytes = unsafe { slice::from_raw_parts(name_ptr as *const u8, name_len) };
    let json_bytes = unsafe { slice::from_raw_parts(json_ptr as *const u8, json_len) };
    let (event_name, payload) = decode_swift_event(name_bytes, json_bytes);
    ctx.emit(&event_name, payload);
}

struct SucoOpenUiComponent {
    handle: *mut c_void,
    view: Retained<NSView>,
    ctx_ptr: *mut ComponentContext,
}

impl SucoOpenUiComponent {
    fn new(ctx: ComponentContext) -> Self {
        let ctx_ptr = Box::into_raw(Box::new(ctx));
        // SAFETY: `NativeComponent` factories run on macOS main thread (`@MainActor`).
        let handle = unsafe {
            suco_openui_create(
                ctx_ptr as *mut c_void,
                Some(on_swift_size),
                Some(on_swift_event),
            )
        };
        let raw_view = unsafe { suco_openui_get_view(handle) } as *mut NSView;
        // SAFETY: `suco_openui_get_view` returns an unretained live `NSView *` owned by `handle`;
        // `Retained::retain` increments its ObjC retain count cleanly.
        let view = unsafe { Retained::retain(raw_view) }.expect("SucoOpenUI returned null NSView");
        Self {
            handle,
            view,
            ctx_ptr,
        }
    }
}

impl NativeComponent for SucoOpenUiComponent {
    fn view(&self) -> Retained<NSView> {
        self.view.clone()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name != "snapshot" {
            return;
        }
        let bytes = match value {
            Some(v) => match serde_json::to_vec(v) {
                Ok(encoded) => encoded,
                Err(err) => {
                    // SAFETY: `ctx_ptr` is alive until `Drop`.
                    let ctx = unsafe { &*self.ctx_ptr };
                    ctx.emit(
                        BRIDGE_ERROR_EVENT,
                        make_bridge_error_payload(
                            "snapshot_encode_failed",
                            None,
                            format!("Failed to serialize OpenUI snapshot prop: {err}"),
                        ),
                    );
                    b"null".to_vec()
                }
            },
            None => b"null".to_vec(),
        };
        // SAFETY: Main thread; `handle` is live until `Drop`.
        unsafe {
            suco_openui_update_snapshot(self.handle, bytes.as_ptr(), bytes.len());
        }
    }

    fn command(&mut self, name: &str, _args: &JsonValue) {
        if name != "remeasure" {
            return;
        }
        // SAFETY: Main thread; `handle` is live until `Drop`.
        unsafe {
            suco_openui_command(self.handle, name.as_ptr(), name.len());
        }
    }

    fn focus(&mut self, direction: FocusDirection) -> bool {
        let backward = matches!(direction, FocusDirection::Backward);
        // SAFETY: Main thread; `handle` is live until `Drop`.
        unsafe { suco_openui_focus(self.handle, backward) }
    }

    fn blur(&mut self) {
        // SAFETY: Main thread; `handle` is live until `Drop`.
        unsafe {
            suco_openui_blur(self.handle);
        }
    }
}

impl Drop for SucoOpenUiComponent {
    fn drop(&mut self) {
        // SAFETY: Destroy Swift instance FIRST so `userData` is cleared on main thread before
        // reclaiming the boxed `ComponentContext`.
        unsafe {
            suco_openui_destroy(self.handle);
            drop(Box::from_raw(self.ctx_ptr));
        }
    }
}

pub fn register(components: &Components) {
    components.register(
        COMPONENT_NAME,
        Rc::new(|ctx| Box::new(SucoOpenUiComponent::new(ctx))),
    );
}

/// Returns the active Intelligent UI library spec JSON with disallowed components excluded.
pub fn exported_spec_json() -> String {
    let mut len: usize = 0;
    // SAFETY: `suco_openui_copy_spec_json` allocates a NUL-terminated UTF-8 buffer owned by caller
    // and freed with `suco_openui_free_string`.
    let ptr = unsafe { suco_openui_copy_spec_json(&mut len) };
    if ptr.is_null() {
        return String::new();
    }
    let bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len) };
    let text = String::from_utf8_lossy(bytes).into_owned();
    unsafe { suco_openui_free_string(ptr) };
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exported_spec_excludes_image_and_contains_intelligent_ui_components() {
        let json = exported_spec_json();
        let parsed: JsonValue = serde_json::from_str(&json).expect("valid spec JSON");
        let components = parsed
            .get("components")
            .and_then(JsonValue::as_object)
            .expect("components object");
        assert!(!components.contains_key("Image"));
        assert!(components.contains_key("Col"));
        assert!(components.contains_key("Card"));
        assert!(components.contains_key("Chart"));
        assert!(components.contains_key("Svg"));
    }

    #[test]
    fn decode_swift_event_emits_typed_bridge_error_instead_of_null() {
        let (ok_name, ok_payload) = decode_swift_event(b"status", br#"{"state":"accepted"}"#);
        assert_eq!(ok_name, "status");
        assert_eq!(
            ok_payload.get("state").and_then(JsonValue::as_str),
            Some("accepted")
        );

        let (err_name, err_payload) = decode_swift_event(b"status", b"{not valid json");
        assert_eq!(err_name, BRIDGE_ERROR_EVENT);
        assert_eq!(
            err_payload.get("source").and_then(JsonValue::as_str),
            Some("bridge")
        );
        assert_eq!(
            err_payload.get("code").and_then(JsonValue::as_str),
            Some("invalid_event_json")
        );
        assert_eq!(
            err_payload.get("eventName").and_then(JsonValue::as_str),
            Some("status")
        );

        let (bad_name_event, bad_name_payload) = decode_swift_event(&[0xff, 0xfe], b"{}");
        assert_eq!(bad_name_event, BRIDGE_ERROR_EVENT);
        assert_eq!(
            bad_name_payload.get("code").and_then(JsonValue::as_str),
            Some("invalid_event_name")
        );
    }
}
