//! Suco's native file operations and process memory telemetry.
//! TypeScript declarations are generated into `.nsh/types/suco-native.d.ts`.

mod clipboard;
mod local_image;
mod markdown;
#[cfg(target_os = "macos")]
mod openui;
mod thumbnail;
mod verified;

pub use local_image::LocalImageRead;

use nsh_core::prelude::*;

#[native_module("suco-native")]
fn native(registry: &mut Registry) {
    registry.class::<markdown::ReplyMarkdown>();
    registry.module::<clipboard::ImageClipboard>();
    registry.module::<thumbnail::ImageThumbnail>();
    registry.module::<Files>();
    registry.module::<Memory>();
    registry.module::<OpenUiRuntime>();
}

#[cfg(target_os = "macos")]
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    openui::register(components);
}

/// Native OpenUI runtime availability and active library spec inspection.
#[module]
pub struct OpenUiRuntime;

#[module]
impl OpenUiRuntime {
    /// Returns true when the native SwiftUI OpenUI renderer (`suco/openui`) is registered on this platform.
    pub fn available() -> bool {
        cfg!(target_os = "macos")
    }

    /// Returns the active Intelligent UI LibrarySpec JSON (excluding disallowed components), or an empty string when unavailable.
    pub fn spec_json() -> String {
        #[cfg(target_os = "macos")]
        {
            openui::exported_spec_json()
        }
        #[cfg(not(target_os = "macos"))]
        {
            String::new()
        }
    }
}

/// Files on this computer, opened outside the app.
#[module]
pub struct Files;

#[module]
impl Files {
    /// Opens the file or folder at `path` (absolute) with the app macOS gives it (Finder for a folder), as
    /// `open` does: `openUrl` of NSH takes no `file:` URL. Fails with the reason when it does not exist or will not
    /// open.
    pub async fn open(path: String) -> Result<(), String> {
        open_target(path, false).await
    }

    /// Selects an existing file or directory in Finder.
    pub async fn reveal(path: String) -> Result<(), String> {
        open_target(path, true).await
    }

    /// Reads a local raster image file up to `max_bytes`, sniffing PNG/JPEG/GIF/WebP magic bytes off the UI thread.
    pub async fn read_image(path: String, max_bytes: u32) -> Result<LocalImageRead, String> {
        blocking(move || local_image::read_local_image(&path, max_bytes))
            .await
            .map_err(|error| format!("read_image task failed: {error}"))?
    }

    /// Checks every Host-bound file immediately before launch. Returns a failure code or null on success.
    pub async fn open_resource(
        path: String,
        evidence: String,
        action: String,
        line: Option<u32>,
    ) -> Result<Option<String>, String> {
        blocking(move || {
            let files: Vec<verified::Evidence> =
                serde_json::from_str(&evidence).map_err(|e| e.to_string())?;
            let target = match action.as_str() {
                "reveal" | "system" => path.clone(),
                editor => verified::editor_url(editor, &path, line)?,
            };
            if let Some(reason) = verified::failure(&path, &files)? {
                return Ok(Some(reason));
            }
            launch(&target, action == "reveal")?;
            Ok(None)
        })
        .await
        .map_err(|error| format!("resource task failed: {error}"))?
    }
}

/// Process memory telemetry.
#[module]
pub struct Memory;

#[module]
impl Memory {
    /// Returns this process's physical memory footprint in bytes (macOS `ri_phys_footprint`),
    /// or `null` on platforms where it is unavailable.
    pub fn footprint() -> Result<Option<f64>, String> {
        read_phys_footprint()
    }
}

#[cfg(target_os = "macos")]
fn read_phys_footprint() -> Result<Option<f64>, String> {
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V2,
            (&mut info as *mut libc::rusage_info_v2).cast::<libc::rusage_info_t>(),
        )
    };
    if rc != 0 {
        return Err(format!(
            "proc_pid_rusage failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(Some(info.ri_phys_footprint as f64))
}

#[cfg(not(target_os = "macos"))]
fn read_phys_footprint() -> Result<Option<f64>, String> {
    Ok(None)
}

async fn open_target(path: String, reveal: bool) -> Result<(), String> {
    blocking(move || {
        validate_open_target(&path, reveal)?;
        launch(&path, reveal)
    })
    .await
    .map_err(|error| format!("open task failed: {error}"))?
}

fn format_target_io_error(error: std::io::Error) -> String {
    if matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    ) {
        format!("target not found: {error}")
    } else {
        format!("cannot access target: {error}")
    }
}

fn validate_open_target(path: &str, reveal: bool) -> Result<(), String> {
    let target = std::path::Path::new(path);
    if !target.is_absolute() {
        return Err("expected an absolute path".to_string());
    }
    let info = target.symlink_metadata().map_err(format_target_io_error)?;
    if reveal {
        if !(info.is_file() || info.is_dir() || info.is_symlink()) {
            return Err("expected a file or directory".to_string());
        }
        return Ok(());
    }
    if info.is_symlink() {
        let resolved = target.metadata().map_err(format_target_io_error)?;
        if !(resolved.is_file() || resolved.is_dir()) {
            return Err("expected a file or directory".to_string());
        }
        return Ok(());
    }
    if !(info.is_file() || info.is_dir()) {
        return Err("expected a file or directory".to_string());
    }
    Ok(())
}

fn launch(target: &str, reveal: bool) -> Result<(), String> {
    let mut command = std::process::Command::new("/usr/bin/open");
    if reveal {
        command.arg("-R");
    }
    let output = command
        .arg("--")
        .arg(target)
        .output()
        .map_err(|error| format!("open could not start: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "open failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn validate_open_target_handles_files_dirs_and_symlinks() {
        let dir = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("suco-open-target-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let file = dir.join("note.md");
        fs::write(&file, b"hi").unwrap();
        let file_link = dir.join("note-link.md");
        let dir_link = dir.join("sub-link");
        let broken_link = dir.join("broken-link.md");
        symlink(&file, &file_link).unwrap();
        symlink(dir.join("sub"), &dir_link).unwrap();
        symlink(dir.join("missing.md"), &broken_link).unwrap();

        assert!(validate_open_target(file.to_str().unwrap(), false).is_ok());
        assert!(validate_open_target(file.to_str().unwrap(), true).is_ok());
        assert!(validate_open_target(dir.join("sub").to_str().unwrap(), false).is_ok());
        assert!(validate_open_target(dir.join("sub").to_str().unwrap(), true).is_ok());
        assert!(validate_open_target(file_link.to_str().unwrap(), false).is_ok());
        assert!(validate_open_target(file_link.to_str().unwrap(), true).is_ok());
        assert!(validate_open_target(dir_link.to_str().unwrap(), false).is_ok());
        assert!(validate_open_target(dir_link.to_str().unwrap(), true).is_ok());
        assert!(validate_open_target(broken_link.to_str().unwrap(), true).is_ok());
        assert!(validate_open_target(broken_link.to_str().unwrap(), false).is_err());
        assert!(validate_open_target(dir.join("absent.md").to_str().unwrap(), true).is_err());
        assert!(validate_open_target("relative/path.md", true).is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn memory_footprint_returns_positive_bytes_on_macos() {
        let bytes = Memory::footprint().expect("proc_pid_rusage should succeed on macOS");
        assert!(
            matches!(bytes, Some(value) if value.is_finite() && value > 0.0),
            "expected Some(bytes > 0), got {bytes:?}"
        );
    }
}
