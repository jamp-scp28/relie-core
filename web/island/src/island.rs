use crate::{
    client,
    face::{self, FaceAnim, FaceRaster, IslandPhase},
    hotkey, Command, Phase,
};
use gpui::{
    div, prelude::*, px, rgb, size, App, Bounds, MouseButton, TitlebarOptions, Window,
    WindowBackgroundAppearance, WindowBounds, WindowKind, WindowOptions,
};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::*,
};

const WIDTH: f32 = 246.;
const HEIGHT: f32 = 52.;

pub fn open(cx: &mut App, folder: PathBuf) {
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
            None,
            size(px(WIDTH), px(HEIGHT)),
            cx,
        ))),
        titlebar: Some(TitlebarOptions {
            title: Some("Relie Core".into()),
            ..Default::default()
        }),
        focus: false,
        show: false,
        kind: WindowKind::PopUp,
        is_resizable: false,
        is_minimizable: false,
        window_background: WindowBackgroundAppearance::Transparent,
        ..Default::default()
    };
    if let Err(error) = cx.open_window(options, |window, cx| {
        cx.new(|cx| Island::new(folder, window, cx))
    }) {
        eprintln!("Cannot open Relie Core island: {error}");
        cx.quit();
    }
}

fn hwnd(window: &Window) -> HWND {
    let RawWindowHandle::Win32(handle) = HasWindowHandle::window_handle(window).unwrap().as_raw()
    else {
        unreachable!("Windows island requires HWND")
    };
    HWND(handle.hwnd.get() as _)
}

fn show(window: HWND, scale: f32) {
    unsafe {
        let style = GetWindowLongPtrW(window, GWL_STYLE) as u32;
        let frame = WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
        SetWindowLongPtrW(
            window,
            GWL_STYLE,
            ((style & !frame.0) | WS_POPUP.0) as isize,
        );
        let ex = GetWindowLongPtrW(window, GWL_EXSTYLE) as u32;
        SetWindowLongPtrW(
            window,
            GWL_EXSTYLE,
            ((ex | WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) & !WS_EX_APPWINDOW.0) as isize,
        );
        let _ = SetWindowPos(
            window,
            Some(HWND_TOPMOST),
            0,
            0,
            (WIDTH * scale).round() as i32,
            (HEIGHT * scale).round() as i32,
            SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOMOVE,
        );
    }
}

struct Island {
    commands: mpsc::Sender<Command>,
    bound: bool,
    phase: Phase,
    anim: FaceAnim,
    raster: FaceRaster,
}

impl Island {
    fn new(folder: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (commands, rx) = mpsc::channel();
        let (tx, status) = async_channel::unbounded();
        client::start(folder, rx, tx);
        let mut key = hotkey::register(commands.clone());
        let bound = key.is_some();
        let shutdown = commands.clone();
        let finished = status.clone();
        App::on_app_quit(cx, move |_| {
            // Stop accepting edges before asking the worker to cancel an outstanding hold.
            drop(key.take());
            let _ = shutdown.send(Command::Stop);
            let _ = shutdown.send(Command::Quit);
            let finished = finished.clone();
            async move {
                for _ in 0..8 {
                    if finished.is_closed() {
                        break;
                    }
                    gpui::Timer::after(Duration::from_millis(10)).await;
                }
            }
        })
        .detach();

        let handle = hwnd(window);
        let scale = window.scale_factor();
        // Style changes dispatch Windows messages synchronously. Wait until GPUI has
        // finished constructing the window before changing the non-client area.
        cx.spawn_in(window, async move |this, cx| {
            show(handle, scale);
            let _ = this.update_in(cx, |_, window, _| window.refresh());
            loop {
                let Ok(delay) = this.update(cx, |view, cx| {
                    while let Ok(phase) = status.try_recv() {
                        view.phase = phase;
                    }
                    if status.is_closed() {
                        view.phase = Phase::Offline;
                    }
                    let now = Instant::now();
                    let phase = view.display().0;
                    view.anim.step(phase, 0., now);
                    cx.notify();
                    view.anim.next_wake(phase, now) - now
                }) else {
                    break;
                };
                gpui::Timer::after(delay).await;
            }
        })
        .detach();
        Self {
            commands,
            bound,
            phase: Phase::Offline,
            anim: FaceAnim::new(Instant::now()),
            raster: FaceRaster::default(),
        }
    }

    fn display(&self) -> (IslandPhase, &'static str, u32) {
        use IslandPhase::*;
        match self.phase {
            Phase::Recording => (Listening, "Recording", 0xfb7185),
            Phase::Working => (Thinking, "Working", 0xb4bafa),
            Phase::Speaking => (Speaking, "Speaking", 0x67e8f9),
            Phase::Offline => (Idle, "Offline", 0xfbbf24),
            Phase::Error => (Idle, "Voice error", 0xfb7185),
            _ if !self.bound => (Idle, "Hotkey busy", 0xfbbf24),
            Phase::Unbound => (Idle, "No session", 0xcbd5e1),
            Phase::Idle => (Idle, "Ctrl+Alt+S", 0xd0bcff),
        }
    }
}

impl Render for Island {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (phase, label, color) = self.display();
        let logo = face::render_face(
            &self.anim,
            phase,
            self.phase == Phase::Offline,
            self.phase == Phase::Unbound,
            44.,
            &mut self.raster,
            window,
        );
        let button = |label: &'static str| {
            div()
                .id(label)
                .flex()
                .items_center()
                .justify_center()
                .h(px(32.))
                .w(px(43.))
                .rounded_full()
                .cursor_pointer()
                .hover(|s| s.bg(rgb(0x34415b)))
                .child(label)
        };
        div()
            .size_full()
            .flex()
            .items_center()
            .rounded_full()
            .border_1()
            .border_color(rgb(0x37425b))
            .bg(rgb(0x0b1220))
            .text_color(rgb(0xe2e8f0))
            .text_size(px(13.))
            .px(px(5.))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .cursor_move()
                    .on_mouse_down(MouseButton::Left, |_, window, _| unsafe {
                        // Post rather than entering the modal move loop inside a GPUI callback.
                        let _ = windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture();
                        let _ = PostMessageW(
                            Some(hwnd(window)),
                            WM_SYSCOMMAND,
                            WPARAM((SC_MOVE | HTCAPTION) as usize),
                            LPARAM(0),
                        );
                    })
                    .child(logo)
                    .child(div().text_color(rgb(color)).child(label)),
            )
            .child(button("Stop").on_click(cx.listener(|view, _, _, _| {
                let _ = view.commands.send(Command::Stop);
            })))
            .child(button("Exit").on_click(|_, _, cx| cx.quit()))
    }
}
