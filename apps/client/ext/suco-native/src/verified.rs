// Local ResourceRefs carry the identities observed by the Host. Keep validation and launch on one blocking task.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Evidence {
    path: String,
    dev: String,
    ino: String,
    digest: Option<String>,
    read_only: bool,
}

impl Evidence {
    fn matches(&self, meta: &fs::Metadata) -> bool {
        meta.is_file()
            && meta.nlink() == 1
            && meta.dev().to_string() == self.dev
            && meta.ino().to_string() == self.ino
            && (!self.read_only || meta.mode() & 0o222 == 0)
    }
    fn current(&self) -> std::io::Result<bool> {
        let path = Path::new(&self.path);
        Ok(path.is_absolute()
            && path.canonicalize()? == path
            && self.matches(&path.symlink_metadata()?))
    }
    fn verify(&self) -> std::io::Result<bool> {
        if !self.current()? {
            return Ok(false);
        }
        let file = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)?;
        let meta = file.metadata()?;
        if !self.matches(&meta) {
            return Ok(false);
        }
        if let Some(expected) = &self.digest {
            if meta.len() > 20 * 1024 * 1024 {
                return Ok(false);
            }
            let mut hash = Sha256::new();
            let mut bytes = (&file).take(meta.len() + 1);
            let mut buffer = [0; 65536];
            loop {
                let n = bytes.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                hash.update(&buffer[..n]);
            }
            if hash
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
                != *expected
            {
                return Ok(false);
            }
        }
        let after = file.metadata()?;
        Ok(self.matches(&after)
            && after.ctime() == meta.ctime()
            && after.ctime_nsec() == meta.ctime_nsec()
            && self.current()?)
    }
}

fn validate(path: &str, files: &[Evidence]) -> std::io::Result<bool> {
    let Some(target) = files.iter().find(|f| f.path == path) else {
        return Ok(false);
    };
    for member in files {
        if member.path != path && !member.verify()? {
            return Ok(false);
        }
    }
    target.verify()
}

pub fn failure(path: &str, files: &[Evidence]) -> Result<Option<String>, String> {
    match validate(path, files) {
        Ok(true) => Ok(None),
        Ok(false) => Ok(Some("resource_tampered".into())),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(Some("resource_missing".into()))
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn editor_url(editor: &str, path: &str, line: Option<u32>) -> Result<String, String> {
    if !matches!(editor, "vscode" | "cursor" | "zed") {
        return Err("invalid editor".into());
    }
    let mut url = format!("{editor}://file");
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"/-_.~".contains(&byte) {
            url.push(byte as char);
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    if let Some(line) = line {
        url.push(':');
        url.push_str(&line.to_string());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn deletion_is_not_a_digest_mismatch() {
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("suco-removed-{}", std::process::id()));
        let file = File::create_new(&path).unwrap();
        let meta = file.metadata().unwrap();
        let name = path.to_str().unwrap();
        let proof = [Evidence {
            path: name.into(),
            dev: meta.dev().to_string(),
            ino: meta.ino().to_string(),
            digest: None,
            read_only: false,
        }];
        fs::remove_file(&path).unwrap();
        assert_eq!(
            failure(name, &proof).unwrap().as_deref(),
            Some("resource_missing")
        );
    }

    #[test]
    fn rejects_substitution_after_host_response() {
        let dir = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("suco-verified-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let folder = dir.join("folder");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("a #.txt");
        fs::write(&file, b"abc").unwrap();
        let m = file.metadata().unwrap();
        let path = file.to_str().unwrap();
        let proof = [Evidence {
            path: path.into(),
            dev: m.dev().to_string(),
            ino: m.ino().to_string(),
            digest: Some(
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".to_string(),
            ),
            read_only: false,
        }];
        assert_eq!(failure(path, &proof).unwrap(), None);
        assert!(editor_url("zed", path, None).unwrap().ends_with("/a%20%23.txt"));
        assert!(editor_url("vscode", path, Some(42)).unwrap().ends_with("/a%20%23.txt:42"));
        fs::write(&file, b"def").unwrap();
        assert_eq!(
            failure(path, &proof).unwrap().as_deref(),
            Some("resource_tampered")
        );
        fs::write(&file, b"abc").unwrap();
        let moved = dir.join("moved");
        fs::rename(&folder, &moved).unwrap();
        symlink(&moved, &folder).unwrap();
        assert_eq!(
            failure(path, &proof).unwrap().as_deref(),
            Some("resource_tampered")
        );
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(&file, b"abc").unwrap();
        assert_eq!(
            failure(path, &proof).unwrap().as_deref(),
            Some("resource_tampered")
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
