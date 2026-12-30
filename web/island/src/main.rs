#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod client;
mod face;
mod hotkey;
mod island;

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

fn workspace() -> Option<PathBuf> {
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
                Some(folder) => island::open(cx, folder),
                None => cx.quit(),
            });
        })
        .detach();
    });
}
