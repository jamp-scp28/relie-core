use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=../public/icons/icon.ico");
    println!("cargo:rerun-if-changed=../public/icons/logo.svg");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let icon_path = manifest_dir.join("../public/icons/icon.ico");
    if !icon_path.is_file() {
        panic!("Expected Windows icon at {}", icon_path.display());
    }

    let canonical = icon_path.canonicalize().unwrap_or(icon_path);
    let icon_str = canonical.to_string_lossy();
    let stripped = icon_str.strip_prefix(r"\\?\").unwrap_or(&icon_str);
    let escaped = stripped.replace('\\', "\\\\");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let rc_path = out_dir.join("relie_island.rc");
    // Resource type 24 (RT_MANIFEST), ID 1 activates Common Controls v6 at startup.
    let manifest = manifest_dir.join("app.manifest");
    let manifest = manifest.to_string_lossy().replace('\\', "\\\\");
    let rc_contents = format!("1 ICON \"{escaped}\"\n1 24 \"{manifest}\"\n");
    fs::write(&rc_path, rc_contents).expect("write relie_island.rc");

    #[cfg(windows)]
    {
        embed_resource::compile(&rc_path, embed_resource::NONE)
            .manifest_required()
            .expect("compile Windows manifest and icon");
    }
}
