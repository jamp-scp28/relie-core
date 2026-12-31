use crate::{
    client,
    face::{self, FaceAlert, FaceAnim, FaceRaster, IslandPhase},
    hotkey, Command, Phase,
};
use gpui::{
    div, prelude::*, px, rgb, rgba, size, App, Bounds, MouseButton, TitlebarOptions, Window,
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

const WIDTH: f32 = 68.;
const HEIGHT: f32 = 54.;
const LOGO_SIZE: f32 = 44.;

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
        kind: WindowKind::Normal,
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

/// Borderless popup pill that preserves `WS_SYSMENU` so Windows taskbar close (`SC_CLOSE`/`WM_CLOSE`) works.
const fn island_window_style(current: u32) -> u32 {
    let frame = WS_CAPTION.0 | WS_THICKFRAME.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0;
    (current & !frame) | WS_POPUP.0 | WS_SYSMENU.0
}

/// Taskbar-visible (`WS_EX_APPWINDOW`, no `WS_EX_TOOLWINDOW`) floating window that does not steal focus.
const fn island_window_ex_style(current: u32) -> u32 {
    (current | WS_EX_APPWINDOW.0 | WS_EX_NOACTIVATE.0) & !WS_EX_TOOLWINDOW.0
}

fn show(window: HWND, scale: f32) {
    unsafe {
        let style = GetWindowLongPtrW(window, GWL_STYLE) as u32;
        SetWindowLongPtrW(window, GWL_STYLE, island_window_style(style) as isize);
        let ex = GetWindowLongPtrW(window, GWL_EXSTYLE) as u32;
        SetWindowLongPtrW(window, GWL_EXSTYLE, island_window_ex_style(ex) as isize);
        let _ = SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE);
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

fn start_drag(window: &Window) {
    unsafe {
        // Post rather than entering the modal move loop inside a GPUI callback.
        let _ = windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture();
        let _ = PostMessageW(
            Some(hwnd(window)),
            WM_SYSCOMMAND,
            WPARAM((SC_MOVE | HTCAPTION) as usize),
            LPARAM(0),
        );
    }
}

/// Hover stop icon is offered while the Island owns cancellable work:
/// capture, pending transcription/dispatch, synthesis and playback.
const fn is_stoppable(phase: Phase) -> bool {
    matches!(phase, Phase::Recording | Phase::Sending | Phase::Speaking)
}

/// Maps runtime `Phase` and hotkey binding state to `(IslandPhase, FaceAlert)`.
/// Colors (including the pill border) are cross-faded by `FaceAnim`.
const fn visual_state(phase: Phase, bound: bool) -> (IslandPhase, FaceAlert) {
    match phase {
        Phase::Recording => (IslandPhase::Listening, FaceAlert::None),
        Phase::Sending | Phase::Working => (IslandPhase::Thinking, FaceAlert::None),
        Phase::Speaking => (IslandPhase::Speaking, FaceAlert::None),
        Phase::Offline => (IslandPhase::Idle, FaceAlert::Offline),
        Phase::Error => (IslandPhase::Idle, FaceAlert::Error),
        _ if !bound => (IslandPhase::Idle, FaceAlert::HotkeyBusy),
        Phase::Idle | Phase::Unbound => (IslandPhase::Idle, FaceAlert::None),
    }
}

/// Hover stop-button accent: brand lavender while listening, brand blue otherwise.
const fn stop_accent(phase: Phase) -> u32 {
    if matches!(phase, Phase::Recording) {
        0xd0bcff
    } else {
        0x8fb4ff
    }
}

struct Island {
    commands: mpsc::Sender<Command>,
    bound: bool,
    phase: Phase,
    hovered: bool,
    anim: FaceAnim,
    raster: FaceRaster,
}

impl Island {
    fn new(folder: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (commands, rx) = mpsc::channel();
        let (tx, status) = async_channel::unbounded();
        #[cfg(windows)]
        let mut host_pipe = crate::host_pipe::HostPipeServer::start(&folder);
        client::start(folder, rx, tx);
        let mut key = hotkey::register(commands.clone());
        let bound = key.is_some();
        let shutdown = commands.clone();
        let finished = status.clone();
        App::on_app_quit(cx, move |_| {
            // Stop accepting edges before asking the worker to cancel an outstanding hold.
            drop(key.take());
            #[cfg(windows)]
            if let Some(mut pipe) = host_pipe.take() {
                pipe.shutdown();
            }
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
                // Polls status and keeps a baseline redraw cadence. The animation clock is
                // advanced in `render` from the real time of each frame, and active states also
                // request vsync-aligned frames, so coarse OS timer granularity cannot cause judder.
                let Ok(delay) = this.update(cx, |view, cx| {
                    while let Ok(phase) = status.try_recv() {
                        view.phase = phase;
                    }
                    if status.is_closed() {
                        view.phase = Phase::Offline;
                    }
                    cx.notify();
                    let now = Instant::now();
                    view.anim.next_wake(now) - now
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
            hovered: false,
            anim: FaceAnim::new(Instant::now()),
            raster: FaceRaster::default(),
        }
    }

    fn stop(&mut self, cx: &mut Context<Self>) {
        let _ = self.commands.send(Command::Stop);
        cx.notify();
    }
}

impl Render for Island {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (face_phase, alert) = visual_state(self.phase, self.bound);
        if self.anim.step(face_phase, alert, 0., Instant::now()) {
            window.request_animation_frame();
        }
        let border_color = self.anim.border_rgb();
        let show_stop = self.hovered && is_stoppable(self.phase);
        let logo = face::render_face(&self.anim, LOGO_SIZE, &mut self.raster, window);

        let mut pill = div()
            .id("relie-island-pill")
            .relative()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .border_1()
            .border_color(rgb(border_color))
            .bg(rgb(0x0b1220))
            .cursor_move()
            .on_hover(cx.listener(|view, hovered, _, cx| {
                if view.hovered != *hovered {
                    view.hovered = *hovered;
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Left, |_, window, _| start_drag(window))
            .child(logo);

        if show_stop {
            let accent = stop_accent(self.phase);
            pill = pill.child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .id("relie-island-stop")
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(36.))
                            .rounded_full()
                            .border_1()
                            .border_color(rgb(accent))
                            .bg(rgba(0x0b1220d9))
                            .hover(|s| s.bg(rgba(0x1e293beb)))
                            .cursor_pointer()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|view, _, _, cx| {
                                    cx.stop_propagation();
                                    view.stop(cx);
                                }),
                            )
                            .child(div().size(px(12.)).rounded(px(3.)).bg(rgb(0xf8fafc))),
                    ),
            );
        }

        pill
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_pill_dimensions_fit_logo_cleanly() {
        assert!(WIDTH < 100.0 && HEIGHT < 80.0);
        assert!(LOGO_SIZE < HEIGHT && LOGO_SIZE < WIDTH);
    }

    #[test]
    fn window_styles_enable_frameless_pill_and_taskbar_close() {
        let style = island_window_style(WS_OVERLAPPEDWINDOW.0 | WS_VISIBLE.0);
        assert_ne!(style & WS_POPUP.0, 0, "must be borderless popup");
        assert_ne!(
            style & WS_SYSMENU.0,
            0,
            "WS_SYSMENU must be preserved for taskbar close"
        );
        assert_eq!(style & WS_CAPTION.0, 0, "caption must be stripped");
        assert_eq!(style & WS_THICKFRAME.0, 0, "resize frame must be stripped");

        let ex = island_window_ex_style(WS_EX_TOOLWINDOW.0);
        assert_eq!(
            ex & WS_EX_TOOLWINDOW.0,
            0,
            "toolwindow flag must be cleared so island appears on taskbar"
        );
        assert_ne!(
            ex & WS_EX_APPWINDOW.0,
            0,
            "appwindow flag must be set so taskbar close is available"
        );
        assert_ne!(
            ex & WS_EX_NOACTIVATE.0,
            0,
            "floating pill should not steal focus"
        );
    }

    #[test]
    fn hover_stop_only_enabled_during_cancellable_island_work() {
        assert!(is_stoppable(Phase::Recording));
        assert!(is_stoppable(Phase::Sending));
        assert!(is_stoppable(Phase::Speaking));
        for phase in [
            Phase::Idle,
            Phase::Unbound,
            Phase::Working,
            Phase::Offline,
            Phase::Error,
        ] {
            assert!(!is_stoppable(phase), "{phase:?} should not show stop icon");
        }
    }

    #[test]
    fn visual_state_preserves_clean_idle_and_error_offline_feedback() {
        assert_eq!(
            visual_state(Phase::Idle, true),
            (IslandPhase::Idle, FaceAlert::None)
        );
        assert_eq!(
            visual_state(Phase::Unbound, true),
            (IslandPhase::Idle, FaceAlert::None)
        );
        assert_eq!(
            visual_state(Phase::Speaking, true),
            (IslandPhase::Speaking, FaceAlert::None)
        );
        assert_eq!(
            visual_state(Phase::Recording, true),
            (IslandPhase::Listening, FaceAlert::None)
        );
        for phase in [Phase::Sending, Phase::Working] {
            assert_eq!(
                visual_state(phase, true),
                (IslandPhase::Thinking, FaceAlert::None)
            );
        }
        assert_eq!(
            visual_state(Phase::Offline, true),
            (IslandPhase::Idle, FaceAlert::Offline)
        );
        assert_eq!(
            visual_state(Phase::Error, true),
            (IslandPhase::Idle, FaceAlert::Error)
        );
        assert_eq!(
            visual_state(Phase::Idle, false),
            (IslandPhase::Idle, FaceAlert::HotkeyBusy)
        );
    }

    #[test]
    fn recording_never_uses_red_accents() {
        let reddish = |c: u32| {
            let (r, g, b) = ((c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff);
            r > g + 30 && r > b + 30
        };
        for phase in [Phase::Recording, Phase::Sending, Phase::Speaking] {
            assert!(!reddish(stop_accent(phase)), "{phase:?} stop accent is red");
        }
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        let (face_phase, alert) = visual_state(Phase::Recording, true);
        for i in 0..40 {
            anim.step(face_phase, alert, 0., t0 + Duration::from_millis(20 * i));
            assert!(
                !reddish(anim.border_rgb()),
                "recording border {:06x} is red",
                anim.border_rgb()
            );
        }
    }
}
