#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod capture;
mod client;
mod face;
#[cfg(windows)]
mod host;
#[cfg(windows)]
mod host_pipe;
mod hotkey;
mod island;
#[cfg(windows)]
mod windows_ops;

use gpui::{Application, PathPromptOptions};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Offline,
    Idle,
    Recording,
    /// Local work the Island can still cancel: transcription, dispatch or synthesis.
    Sending,
    /// The destination session is running; Stop cannot cancel it.
    Working,
    Speaking,
    Error,
    Unbound,
}
#[derive(Clone, Copy, Debug)]
pub enum Command {
    Press,
    Release,
    Stop,
    Quit,
}

fn workspace_arg() -> Option<PathBuf> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next()?;
    let path = if first == "--workspace" {
        args.next()?
    } else {
        first
    };
    let path = PathBuf::from(path);
    path.is_dir().then_some(path)
}

/// `%APPDATA%\Relie\island-workspace.txt`: the workspace picked on first launch.
fn saved_workspace_file() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("APPDATA")?).join("Relie").join("island-workspace.txt"))
}

fn load_workspace(file: &std::path::Path) -> Option<PathBuf> {
    let path = PathBuf::from(std::fs::read_to_string(file).ok()?.trim());
    path.join(".relie-core").is_dir().then_some(path)
}

fn save_workspace(file: &std::path::Path, folder: &std::path::Path) {
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(file, folder.to_string_lossy().as_bytes());
}

/// Command line wins (and is remembered), then the saved folder.
fn workspace() -> Option<PathBuf> {
    let file = saved_workspace_file();
    if let Some(path) = workspace_arg() {
        if let Some(file) = &file {
            save_workspace(file, &path);
        }
        return Some(path);
    }
    load_workspace(&file?)
}

fn main() {
    Application::new().run(|cx| {
        cx.on_window_closed(|cx| cx.quit()).detach();
        if let Some(folder) = workspace() {
            island::open(cx, folder);
            return;
        }
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Select Relie Core workspace".into()),
        });
        cx.spawn(async move |cx| {
            let folder = picker
                .await
                .ok()
                .and_then(Result::ok)
                .flatten()
                .and_then(|mut paths| paths.pop());
            let _ = cx.update(|cx| match folder {
                Some(folder) => {
                    // Ask once; later launches reuse this folder.
                    if let Some(file) = saved_workspace_file() {
                        save_workspace(&file, &folder);
                    }
                    island::open(cx, folder)
                }
                None => cx.quit(),
            });
        })
        .detach();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_workspace_and_forgets_one_that_is_gone() {
        let root = std::env::temp_dir().join(format!("relie-island-ws-{}", std::process::id()));
        let ws = root.join("workspace");
        std::fs::create_dir_all(ws.join(".relie-core")).unwrap();
        let file = root.join("cfg").join("island-workspace.txt");
        assert_eq!(load_workspace(&file), None);
        save_workspace(&file, &ws);
        assert_eq!(load_workspace(&file), Some(ws.clone()));
        std::fs::remove_dir_all(ws.join(".relie-core")).unwrap();
        assert_eq!(load_workspace(&file), None, "a moved workspace asks again");
        let _ = std::fs::remove_dir_all(&root);
    }
}
