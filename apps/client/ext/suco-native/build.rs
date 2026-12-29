use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=SUCO_OPENUI_SWIFT_CONFIG");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let swift_dir = manifest_dir.join("swift");
    emit_rerun_paths(&swift_dir);

    let scratch_dir = manifest_dir.join("target").join("swift-build");
    let opt_level = env::var("OPT_LEVEL").unwrap_or_else(|_| "0".to_string());
    let default_config = if opt_level == "0" { "debug" } else { "release" };
    let config = match env::var("SUCO_OPENUI_SWIFT_CONFIG") {
        Ok(val) => {
            let trimmed = val.trim();
            if trimmed != "debug" && trimmed != "release" {
                panic!(
                    "invalid SUCO_OPENUI_SWIFT_CONFIG={val:?}; expected \"debug\" or \"release\""
                );
            }
            if default_config == "release" && trimmed == "debug" {
                panic!(
                    "refusing to mix debug SwiftPM build (SUCO_OPENUI_SWIFT_CONFIG=debug) into an optimized Cargo build (OPT_LEVEL={opt_level})"
                );
            }
            trimmed.to_string()
        }
        Err(_) => default_config.to_string(),
    };

    let overlay = lucide_overlay(&swift_dir, &scratch_dir);
    let status = Command::new("swift")
        .arg("build")
        .arg("--package-path")
        .arg(&swift_dir)
        .arg("--scratch-path")
        .arg(&scratch_dir)
        .arg("-c")
        .arg(&config)
        .arg("--product")
        .arg("SucoOpenUIMacOS")
        .args(["-Xswiftc", "-vfsoverlay", "-Xswiftc"])
        .arg(overlay)
        .status()
        .expect("failed to invoke `swift build` for SucoOpenUIMacOS");
    if !status.success() {
        panic!("`swift build --product SucoOpenUIMacOS` failed with status {status}");
    }

    let bin_path_output = Command::new("swift")
        .arg("build")
        .arg("--package-path")
        .arg(&swift_dir)
        .arg("--scratch-path")
        .arg(&scratch_dir)
        .arg("-c")
        .arg(&config)
        .arg("--show-bin-path")
        .output()
        .expect("failed to query SwiftPM bin path");
    if !bin_path_output.status.success() {
        panic!(
            "`swift build --show-bin-path` failed: {}",
            String::from_utf8_lossy(&bin_path_output.stderr)
        );
    }
    let bin_dir = PathBuf::from(
        String::from_utf8(bin_path_output.stdout)
            .expect("SwiftPM bin path is not valid UTF-8")
            .trim(),
    );
    verify_bin_dir_matches_config(&scratch_dir, &bin_dir, &config);

    let archive = bin_dir.join("libSucoOpenUIMacOS.a");
    if !archive.exists() {
        panic!(
            "expected SwiftPM static archive at {}, but it was not found",
            archive.display()
        );
    }

    // Copy OpenUIIntelligentUI's Lucide resource bundle beside Cargo's profile binary so
    // `Bundle.module` resolves via `Bundle.main.bundleURL` in `nsh run` and `cargo test`.
    let resource_bundle = bin_dir.join("openui_OpenUIIntelligentUI.bundle");
    if !resource_bundle.is_dir() {
        panic!(
            "expected OpenUIIntelligentUI resource bundle at {}",
            resource_bundle.display()
        );
    }
    if let Ok(out_dir) = env::var("OUT_DIR") {
        let out_path = PathBuf::from(out_dir);
        if let Some(profile_dir) = out_path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
        {
            let dest = profile_dir.join("openui_OpenUIIntelligentUI.bundle");
            copy_dir_clean(&resource_bundle, &dest);
        }
    }
    let marker = scratch_dir.join(format!("resource-bundle-{config}.txt"));
    fs::write(&marker, format!("{}\n", resource_bundle.display())).unwrap_or_else(|err| {
        panic!(
            "failed to write SwiftPM resource bundle marker {}: {err}",
            marker.display()
        )
    });

    println!("cargo:rustc-link-search=native={}", bin_dir.display());
    println!("cargo:rustc-link-lib=static=SucoOpenUIMacOS");
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    // Ensure `/usr/lib/swift` resolves Swift concurrency runtime on macOS 14+ even when Cargo invokes
    // `ld` with an older default `-mmacosx-version-min` (e.g. direct `cargo test`).
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    // Rust's macOS release linker passes `-nodefaultlibs`, so Swift's `@available(...)` runtime
    // helper (`___isPlatformVersionAtLeast`) must link Apple's static compiler-rt archive explicitly.
    if let Some(darwin_rt_dir) = clang_darwin_runtime_dir() {
        println!("cargo:rustc-link-search=native={}", darwin_rt_dir.display());
        println!("cargo:rustc-link-lib=static=clang_rt.osx");
    }

    for framework in [
        "AppKit",
        "Charts",
        "Combine",
        "CoreGraphics",
        "CoreText",
        "Foundation",
        "ImageIO",
        "QuartzCore",
        "SwiftUI",
        "UniformTypeIdentifiers",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

// OpenUI's Lucide renderer is private. Substitute only its drawing view in the compiler's
// virtual file system, never in SwiftPM's checkout. Remove when upstream uses paths for icons.
fn lucide_overlay(swift_dir: &Path, scratch: &Path) -> PathBuf {
    fn sha256(data: &str) -> String {
        use sha2::{Digest, Sha256};
        Sha256::digest(data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    let status = Command::new("swift")
        .args(["package", "--package-path"])
        .arg(swift_dir)
        .arg("--scratch-path")
        .arg(scratch)
        .args(["--force-resolved-versions", "resolve"])
        .status()
        .expect("resolve pinned Swift packages");
    assert!(status.success(), "swift package resolve failed: {status}");

    let original = scratch.join("checkouts/openui/packages/libraries/intelligent-ui-swift/Sources/OpenUIIntelligentUI/Media/LucideGlyph.swift");
    let source = fs::read_to_string(&original).expect("read OpenUI LucideGlyph.swift");
    assert_eq!(
        sha256(&source),
        "c3f6a3bae28d47be97eaae253a0d6b669c53e8aaf1a9274b2388036ae1041cc0",
        "OpenUI LucideGlyph.swift changed. Recheck or remove the macOS icon overlay."
    );
    const VIEW: &str = include_str!("swift/overlays/LucidePaths.swift");
    println!("cargo:rerun-if-changed=swift/overlays/LucidePaths.swift");
    let (prefix, _) = source
        .split_once("/// The strokes, redrawn")
        .expect("LucideCanvas definition");
    let patched = prefix.replace("LucideCanvas(", "LucidePaths(") + VIEW;
    // The original input's mtime doesn't change on an overlay edit. Include the content
    // hash in the compiler arguments so SwiftPM invalidates its prior build.
    let dir = scratch.join(format!("lucide-{}", sha256(&patched)));
    fs::create_dir_all(&dir).expect("create Lucide overlay directory");
    let replacement = dir.join("LucideGlyph.swift");
    let overlay = dir.join("overlay.json");
    let mapping = serde_json::json!({
        "version": 0, "use-external-names": false,
        "roots": [{"type": "file", "name": original, "external-contents": replacement}]
    });
    fs::write(replacement, patched).expect("write Lucide drawing view");
    fs::write(&overlay, mapping.to_string()).expect("write Swift VFS overlay");
    overlay
}

fn emit_rerun_paths(swift_dir: &Path) {
    for rel in ["Package.swift", "Package.resolved"] {
        let path = swift_dir.join(rel);
        if path.exists() {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
    let sources_dir = swift_dir.join("Sources");
    if sources_dir.is_dir() {
        walk_rerun(&sources_dir);
    }
}

fn walk_rerun(dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_rerun(&path);
        } else if path.extension().and_then(|e| e.to_str()) == Some("swift") {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

fn verify_bin_dir_matches_config(scratch_dir: &Path, bin_dir: &Path, config: &str) {
    let canon_scratch = fs::canonicalize(scratch_dir).unwrap_or_else(|err| {
        panic!(
            "failed to canonicalize SwiftPM scratch dir {}: {err}",
            scratch_dir.display()
        )
    });
    let canon_bin = fs::canonicalize(bin_dir).unwrap_or_else(|err| {
        panic!(
            "failed to canonicalize SwiftPM bin dir {}: {err}",
            bin_dir.display()
        )
    });
    let rel = canon_bin.strip_prefix(&canon_scratch).unwrap_or_else(|_| {
        panic!(
            "SwiftPM bin dir {} escapes scratch dir {}",
            canon_bin.display(),
            canon_scratch.display()
        )
    });
    let opposite = if config == "release" {
        "debug"
    } else {
        "release"
    };
    let mut saw_expected = false;
    for component in rel.components() {
        let lower = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        if lower == opposite {
            panic!(
                "SwiftPM bin dir {} mixes {opposite} output into {config} build",
                canon_bin.display()
            );
        }
        if lower == config {
            saw_expected = true;
        }
    }
    if !saw_expected {
        panic!(
            "SwiftPM bin dir {} does not match expected config {config}",
            canon_bin.display()
        );
    }
}

fn copy_dir_clean(src: &Path, dst: &Path) {
    if dst.exists() {
        fs::remove_dir_all(dst).unwrap_or_else(|err| {
            panic!(
                "failed to remove stale resource bundle {}: {err}",
                dst.display()
            )
        });
    }
    copy_dir_recursive(src, dst);
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create resource bundle directory");
    let entries = fs::read_dir(src).expect("read resource bundle directory");
    for entry in entries {
        let entry = entry.expect("read dir entry");
        let file_type = entry.file_type().expect("entry file type");
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to);
        } else {
            fs::copy(&from, &to).expect("copy resource bundle file");
        }
    }
}

fn clang_darwin_runtime_dir() -> Option<PathBuf> {
    let output = Command::new("xcrun")
        .args(["clang", "--print-resource-dir"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let res_dir = PathBuf::from(String::from_utf8(output.stdout).ok()?.trim());
    let darwin_dir = res_dir.join("lib").join("darwin");
    if darwin_dir.join("libclang_rt.osx.a").is_file() {
        Some(darwin_dir)
    } else {
        None
    }
}
