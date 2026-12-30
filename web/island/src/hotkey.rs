use crate::Command;
use std::{sync::mpsc, thread, time::Duration};
use windows::Win32::UI::{
    Input::KeyboardAndMouse::*,
    WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE, WM_HOTKEY},
};

const ID: i32 = 179;

pub struct Hotkey {
    shutdown: mpsc::Sender<()>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for Hotkey {
    fn drop(&mut self) {
        let _ = self.shutdown.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

// Only WM_HOTKEY can begin a hold. Polling verifies the entire chord remains down,
// including when the user releases a modifier first or changes focused windows.
fn edge(held: &mut bool, triggered: bool, down: bool) -> Option<Command> {
    match (*held, triggered, down) {
        (false, true, true) => {
            *held = true;
            Some(Command::Press)
        }
        (true, _, false) => {
            *held = false;
            Some(Command::Release)
        }
        _ => None,
    }
}

pub fn register(commands: mpsc::Sender<Command>) -> Option<Hotkey> {
    let (shutdown, stop) = mpsc::channel();
    let (ready, result) = mpsc::channel();
    let worker = thread::Builder::new()
        .name("relie-ptt".into())
        .spawn(move || unsafe {
            if RegisterHotKey(
                None,
                ID,
                MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                VK_S.0.into(),
            )
            .is_err()
            {
                return;
            }
            let _ = ready.send(());
            let mut held = false;
            let mut msg = MSG::default();
            while let Err(mpsc::RecvTimeoutError::Timeout) =
                stop.recv_timeout(Duration::from_millis(10))
            {
                let triggered = PeekMessageW(&mut msg, None, WM_HOTKEY, WM_HOTKEY, PM_REMOVE)
                    .as_bool()
                    && msg.message == WM_HOTKEY
                    && msg.wParam.0 == ID as usize;
                if held || triggered {
                    let down = [VK_S, VK_CONTROL, VK_MENU]
                        .iter()
                        .all(|key| GetAsyncKeyState(key.0.into()) < 0);
                    if let Some(command) = edge(&mut held, triggered, down) {
                        if commands.send(command).is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = UnregisterHotKey(None, ID);
        })
        .ok()?;
    let key = Hotkey {
        shutdown,
        worker: Some(worker),
    };
    result.recv().ok().map(|_| key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_press_and_release_per_hold() {
        let mut held = false;
        assert!(edge(&mut held, false, true).is_none());
        assert!(matches!(edge(&mut held, true, true), Some(Command::Press)));
        assert!(edge(&mut held, true, true).is_none());
        assert!(edge(&mut held, false, true).is_none());
        assert!(matches!(
            edge(&mut held, false, false),
            Some(Command::Release)
        ));
        assert!(edge(&mut held, false, false).is_none());
        assert!(edge(&mut held, true, false).is_none());
        assert!(matches!(edge(&mut held, true, true), Some(Command::Press)));
    }
}
