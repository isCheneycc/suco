//! Bounded, non-blocking local raster image reading for Suco's built-in image lightbox.
//! Follows regular symlinks (Host `files.resolve` is the single source of truth for path boundaries),
//! enforces regular-file checks, byte limits, and 12-byte raster magic sniffing (PNG/JPEG/GIF/WebP).

use nsh_core::prelude::*;
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

/// Result of reading a local image file on disk.
#[derive(Clone, Debug, JsObject)]
pub struct LocalImageRead {
    /// Outcome status:
    /// `"ok" | "missing" | "not_file" | "too_large" | "unsupported" | "permission_denied" | "io_error"`
    pub status: String,
    #[prop(nullable)]
    pub mime: Option<String>,
    #[prop(nullable)]
    pub size: Option<u64>,
    #[prop(nullable)]
    pub bytes: Option<Vec<u8>>,
    #[prop(nullable)]
    pub message: Option<String>,
    #[prop(nullable)]
    pub resolved_path: Option<String>,
}

impl LocalImageRead {
    fn status_only(status: &str) -> Self {
        Self {
            status: status.to_string(),
            mime: None,
            size: None,
            bytes: None,
            message: None,
            resolved_path: None,
        }
    }

    fn io_error(error: std::io::Error) -> Self {
        Self {
            status: "io_error".to_string(),
            mime: None,
            size: None,
            bytes: None,
            message: Some(error.to_string()),
            resolved_path: None,
        }
    }
}

/// Sniffs supported raster image MIME types using the exact same 12-byte magic signatures as `packages/shared/src/image.ts`.
pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 4 && bytes[0..4] == [0x89, 0x50, 0x4E, 0x47] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 4 && bytes[0..4] == [0x47, 0x49, 0x46, 0x38] {
        return Some("image/gif");
    }
    if bytes.len() >= 12
        && bytes[0..4] == [0x52, 0x49, 0x46, 0x46]
        && bytes[8..12] == [0x57, 0x45, 0x42, 0x50]
    {
        return Some("image/webp");
    }
    None
}

fn classify_open_error(error: std::io::Error) -> LocalImageRead {
    match error.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => LocalImageRead::status_only("missing"),
        ErrorKind::PermissionDenied => LocalImageRead::status_only("permission_denied"),
        ErrorKind::IsADirectory => LocalImageRead::status_only("not_file"),
        _ => {
            #[cfg(unix)]
            if matches!(
                error.raw_os_error(),
                Some(libc::EOPNOTSUPP) | Some(libc::ENXIO)
            ) {
                return LocalImageRead::status_only("not_file");
            }
            LocalImageRead::io_error(error)
        }
    }
}

pub fn read_local_image(path: &str, max_bytes: u32) -> Result<LocalImageRead, String> {
    if path.is_empty() || path.contains('\0') || !Path::new(path).is_absolute() {
        return Err("expected an absolute path".to_string());
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NONBLOCK);

    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) => return Ok(classify_open_error(error)),
    };

    let meta = match file.metadata() {
        Ok(meta) => meta,
        Err(error) => return Ok(classify_open_error(error)),
    };

    if !meta.is_file() {
        return Ok(LocalImageRead::status_only("not_file"));
    }

    let resolved_path = std::fs::canonicalize(path)
        .ok()
        .and_then(|p| p.to_str().map(str::to_string));

    let limit = max_bytes as u64;
    if meta.len() > limit {
        return Ok(LocalImageRead {
            status: "too_large".to_string(),
            mime: None,
            size: Some(meta.len()),
            bytes: None,
            message: None,
            resolved_path,
        });
    }

    let initial_cap = (meta.len() as usize)
        .min(max_bytes as usize)
        .min(1024 * 1024);
    let mut buf = Vec::with_capacity(initial_cap);
    if let Err(error) = (&file).take(limit.saturating_add(1)).read_to_end(&mut buf) {
        return Ok(classify_open_error(error));
    }

    if buf.len() > max_bytes as usize {
        return Ok(LocalImageRead {
            status: "too_large".to_string(),
            mime: None,
            size: Some(buf.len() as u64),
            bytes: None,
            message: None,
            resolved_path,
        });
    }

    let Some(mime) = sniff_image_mime(&buf) else {
        return Ok(LocalImageRead {
            status: "unsupported".to_string(),
            mime: None,
            size: Some(buf.len() as u64),
            bytes: None,
            message: None,
            resolved_path,
        });
    };

    Ok(LocalImageRead {
        status: "ok".to_string(),
        mime: Some(mime.to_string()),
        size: Some(buf.len() as u64),
        bytes: Some(buf),
        message: None,
        resolved_path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
                "suco-local-image-{label}-{}-{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn reads_valid_png_jpeg_gif_and_webp() {
        let dir = TempDir::new("formats");
        let cases: [(&str, &[u8], &str); 4] = [
            ("a.png", b"\x89PNG\r\n\x1a\npayload", "image/png"),
            ("b.jpg", b"\xFF\xD8\xFF\xE0jpegdata", "image/jpeg"),
            ("c.gif", b"GIF89agifdata", "image/gif"),
            ("d.webp", b"RIFF\x10\x00\x00\x00WEBPVP8 ", "image/webp"),
        ];

        for (name, bytes, expected_mime) in cases {
            let file = dir.path.join(name);
            fs::write(&file, bytes).unwrap();
            let res = read_local_image(file.to_str().unwrap(), 1024).unwrap();
            assert_eq!(res.status, "ok", "{name}");
            assert_eq!(res.mime.as_deref(), Some(expected_mime), "{name}");
            assert_eq!(res.size, Some(bytes.len() as u64), "{name}");
            assert_eq!(res.bytes.as_deref(), Some(bytes), "{name}");
            assert!(res.message.is_none(), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn follows_valid_symlink_to_image_file() {
        let dir = TempDir::new("symlink");
        let target = dir.path.join("07.png");
        let link = dir.path.join("latest.png");
        let bytes = b"\x89PNG\r\n\x1a\nlinked";
        fs::write(&target, bytes).unwrap();
        symlink(&target, &link).unwrap();

        let res = read_local_image(link.to_str().unwrap(), 1024).unwrap();
        assert_eq!(res.status, "ok");
        assert_eq!(res.mime.as_deref(), Some("image/png"));
        assert_eq!(res.size, Some(bytes.len() as u64));
        assert_eq!(res.bytes.as_deref(), Some(bytes.as_slice()));
        assert_eq!(
            res.resolved_path.as_deref(),
            fs::canonicalize(&target).unwrap().to_str()
        );

        let evil_target = dir.path.join("evil.command");
        let evil_link = dir.path.join("disguised.png");
        fs::write(&evil_target, b"#!/bin/sh\nopen -a Calculator\n").unwrap();
        symlink(&evil_target, &evil_link).unwrap();
        let evil_res = read_local_image(evil_link.to_str().unwrap(), 1024).unwrap();
        assert_eq!(evil_res.status, "unsupported");
        assert!(evil_res.bytes.is_none());
        assert_eq!(
            evil_res.resolved_path.as_deref(),
            fs::canonicalize(&evil_target).unwrap().to_str()
        );

        // Zero-byte probe (`max_bytes = 0`) resolves physical symlink targets without reading body bytes.
        let valid_probe = read_local_image(link.to_str().unwrap(), 0).unwrap();
        assert_eq!(valid_probe.status, "too_large");
        assert!(valid_probe.bytes.is_none());
        assert_eq!(
            valid_probe.resolved_path.as_deref(),
            fs::canonicalize(&target).unwrap().to_str()
        );
        let evil_probe = read_local_image(evil_link.to_str().unwrap(), 0).unwrap();
        assert_eq!(evil_probe.status, "too_large");
        assert!(evil_probe.bytes.is_none());
        assert_eq!(
            evil_probe.resolved_path.as_deref(),
            fs::canonicalize(&evil_target).unwrap().to_str()
        );

        let broken = dir.path.join("broken.png");
        symlink(dir.path.join("absent.png"), &broken).unwrap();
        let broken_res = read_local_image(broken.to_str().unwrap(), 1024).unwrap();
        assert_eq!(broken_res.status, "missing");
        assert!(broken_res.bytes.is_none());
        assert!(broken_res.resolved_path.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn reports_permission_denied_before_too_large_for_unreadable_files() {
        use std::os::unix::fs::PermissionsExt;

        // Root bypasses mode 0o000 read checks on Unix.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = TempDir::new("perm");
        let file = dir.path.join("secret-large.png");
        fs::write(&file, b"\x89PNG\r\n\x1a\n0123456789abcdef").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();

        // Limit is smaller than the file size, yet open() must fail first with permission_denied.
        let res = read_local_image(file.to_str().unwrap(), 4).unwrap();
        let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o600));

        assert_eq!(res.status, "permission_denied");
        assert!(res.bytes.is_none());
        assert!(res.resolved_path.is_none());
    }

    #[test]
    fn enforces_max_bytes_limit_without_reading_oversized_files() {
        let dir = TempDir::new("limit");
        let file = dir.path.join("exact.png");
        let exact = b"\x89PNG\r\n\x1a\n1234";
        fs::write(&file, exact).unwrap();

        let ok = read_local_image(file.to_str().unwrap(), exact.len() as u32).unwrap();
        assert_eq!(ok.status, "ok");
        assert_eq!(ok.size, Some(exact.len() as u64));

        let too_large = read_local_image(file.to_str().unwrap(), (exact.len() - 1) as u32).unwrap();
        assert_eq!(too_large.status, "too_large");
        assert_eq!(too_large.size, Some(exact.len() as u64));
        assert!(too_large.mime.is_none());
        assert!(too_large.bytes.is_none());
    }

    #[test]
    fn rejects_fake_extension_and_unsupported_content() {
        let dir = TempDir::new("unsupported");
        let fake_png = dir.path.join("fake.png");
        fs::write(&fake_png, b"#!/bin/sh\necho hi\n").unwrap();
        let res = read_local_image(fake_png.to_str().unwrap(), 1024).unwrap();
        assert_eq!(res.status, "unsupported");
        assert_eq!(res.size, Some(18));
        assert!(res.mime.is_none());
        assert!(res.bytes.is_none());

        let fake_webp = dir.path.join("fake.webp");
        fs::write(&fake_webp, b"RIFF\x10\x00\x00\x00WAVEfmt ").unwrap();
        let webp_res = read_local_image(fake_webp.to_str().unwrap(), 1024).unwrap();
        assert_eq!(webp_res.status, "unsupported");
        assert!(webp_res.bytes.is_none());

        let svg = dir.path.join("icon.svg");
        fs::write(&svg, b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
        let svg_res = read_local_image(svg.to_str().unwrap(), 1024).unwrap();
        assert_eq!(svg_res.status, "unsupported");
        assert!(svg_res.bytes.is_none());
    }

    #[test]
    fn classifies_missing_directory_and_relative_paths() {
        let dir = TempDir::new("errors");
        let missing = read_local_image(dir.path.join("nope.png").to_str().unwrap(), 1024).unwrap();
        assert_eq!(missing.status, "missing");
        assert!(missing.bytes.is_none());

        let folder = dir.path.join("folder.png");
        fs::create_dir(&folder).unwrap();
        let not_file = read_local_image(folder.to_str().unwrap(), 1024).unwrap();
        assert_eq!(not_file.status, "not_file");
        assert!(not_file.bytes.is_none());

        assert!(read_local_image("relative/shot.png", 1024).is_err());
        assert!(read_local_image("", 1024).is_err());
        assert!(read_local_image("/tmp/bad\0.png", 1024).is_err());
    }
}
