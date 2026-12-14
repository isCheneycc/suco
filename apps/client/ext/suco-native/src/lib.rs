//! Suco's own Rust (an nshm of the app's, `nsh.json` `"dependencies"`): desktop abilities the TSX API of NSH 0.8.1
//! does not have. Its TypeScript declarations are generated into `.nsh/types/suco-native.d.ts`.

mod verified;

use nsh_core::file_dialog::OpenDialog;
use nsh_core::prelude::*;

#[native_module("suco-native")]
fn native(registry: &mut Registry) {
    registry.module::<Folders>();
    registry.module::<Files>();
}

/// Folders on this computer.
#[module]
pub struct Folders;

#[module]
impl Folders {
    /// Shows the system's folder chooser (NSOpenPanel on macOS) with `title` and the confirm button's `button`:
    /// the folder picked, `null` when cancelled; fails with the reason when the chooser cannot show.
    pub async fn pick(title: String, button: String) -> Result<Option<String>, String> {
        let picked = pick_paths(OpenDialog::folders().title(title).button_label(button)).await?;
        Ok(picked
            .and_then(|paths| paths.into_iter().next())
            .map(|path| path.to_string_lossy().into_owned()))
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

    /// Checks every Host-bound file immediately before launch. Returns a failure code or null on success.
    pub async fn open_resource(
        path: String,
        evidence: String,
        action: String,
    ) -> Result<Option<String>, String> {
        blocking(move || {
            let files: Vec<verified::Evidence> =
                serde_json::from_str(&evidence).map_err(|e| e.to_string())?;
            let target = match action.as_str() {
                "reveal" | "system" => path.clone(),
                editor => verified::editor_url(editor, &path)?,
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

async fn open_target(path: String, reveal: bool) -> Result<(), String> {
    blocking(move || {
        let target = std::path::Path::new(&path);
        if !target.is_absolute() {
            return Err("expected an absolute path".to_string());
        }
        let info = target
            .symlink_metadata()
            .map_err(|error| format!("cannot locate target: {error}"))?;
        if !(info.is_file() || info.is_dir()) {
            return Err("expected a file or directory".to_string());
        }
        launch(&path, reveal)
    })
    .await
    .map_err(|error| format!("open task failed: {error}"))?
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
