//! Windows desktop automation engine modeled on Skydive's `Window2` behavior:
//! - Window enumeration with `DWMWA_CLOAKED` filtering & `QueryFullProcessImageNameW`
//! - Installed app discovery (Start Menu shortcuts + App Paths registry + open windows)
//! - App launching via `ShellExecuteW`
//! - Window activation, minimize, maximize, restore, and close
//! - UI Automation (`CUIAutomation`) accessibility tree + cached indexed elements
//! - Element-level UIA patterns (`Invoke`, `Value`, `Toggle`, `SelectionItem`, `ExpandCollapse`, `Scroll`)
//! - Coordinate-level mouse (`click`, `scroll`, `drag`), Unicode `type_text`, key chords (`press_key`),
//!   and clipboard-preserving `paste` via `SendInput`.

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{imageops::FilterType, ImageFormat, RgbImage};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    io::Cursor,
    mem::size_of,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, mpsc},
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::{BOOL, BSTR, PCWSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
            Gdi::{
                CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, HDC,
                SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
            },
        },
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED, STGM_READ,
            },
            DataExchange::{
                CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
                OpenClipboard, SetClipboardData,
            },
            Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE},
            Ole::CF_UNICODETEXT,
            Registry::{
                RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY,
                HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ,
            },
            Threading::{
                AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, OpenProcess,
                QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::{
            Accessibility::{
                CUIAutomation, IUIAutomation, IUIAutomationElement,
                IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
                IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern,
                IUIAutomationTogglePattern, IUIAutomationValuePattern, ScrollAmount_LargeDecrement,
                ScrollAmount_LargeIncrement, ScrollAmount_NoAmount, UIA_ButtonControlTypeId,
                UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_CONTROLTYPE_ID,
                UIA_DataItemControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
                UIA_ExpandCollapsePatternId, UIA_HyperlinkControlTypeId, UIA_InvokePatternId,
                UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_RadioButtonControlTypeId,
                UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_SliderControlTypeId,
                UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_TogglePatternId,
                UIA_TreeItemControlTypeId, UIA_ValuePatternId,
            },
            HiDpi::{
                AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext,
                SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            },
            Input::KeyboardAndMouse::{
                SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
                KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
                MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
                MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT,
                VIRTUAL_KEY, VK_APPS, VK_BACK, VK_CAPITAL, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
                VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6,
                VK_F7, VK_F8, VK_F9, VK_HOME, VK_INSERT, VK_LCONTROL, VK_LEFT, VK_LMENU,
                VK_LSHIFT, VK_LWIN, VK_MENU, VK_NEXT, VK_NUMLOCK, VK_OEM_1, VK_OEM_2, VK_OEM_3,
                VK_OEM_4, VK_OEM_5, VK_OEM_6, VK_OEM_7, VK_OEM_COMMA, VK_OEM_MINUS,
                VK_OEM_PERIOD, VK_OEM_PLUS, VK_PAUSE, VK_PRIOR, VK_RCONTROL, VK_RETURN, VK_RIGHT,
                VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SCROLL, VK_SHIFT, VK_SNAPSHOT, VK_SPACE, VK_TAB,
                VK_UP,
            },
            Shell::{IShellLinkW, ShellExecuteW, ShellLink, SLGP_RAWPATH},
            WindowsAndMessaging::{
                BringWindowToTop, EnumWindows, GetAncestor, GetCursorPos, GetForegroundWindow, WindowFromPoint,
                GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
                IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostMessageW, SetCursorPos,
                SetForegroundWindow, ShowWindow, GA_ROOT, GWL_EXSTYLE, SW_MAXIMIZE, SW_MINIMIZE,
                SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE, WS_EX_TOOLWINDOW,
            },
        },
    },
};

const MAX_UIA_ELEMENTS: usize = 160;
// Browsers often put web controls well below the toolbar and document.
const MAX_UIA_DEPTH: usize = 32;
const MAX_UIA_NODES: usize = 800;
const MAX_UIA_ANCESTOR_STEPS: usize = 64;
const WHEEL_DELTA: i32 = 120;
const DRAG_STEPS: i32 = 10;
const WINDOW_STATE_READBACK_TIMEOUT: Duration = Duration::from_millis(500);
const WINDOW_CLOSE_READBACK_TIMEOUT: Duration = Duration::from_millis(1500);
const WINDOW_READBACK_POLL_INTERVAL: Duration = Duration::from_millis(25);

/// RAII guard that temporarily switches the current thread to Per-Monitor DPI Awareness
/// (V2 with fallback to V1) so DWM bounds, `GetWindowRect` fallback, GDI capture,
/// `SetCursorPos`, and UIA bounding rectangles all operate in consistent physical pixels
/// without mutating GPUI's UI thread or the process-wide DPI mode.
pub struct ScopedThreadDpiAwareness {
    previous: DPI_AWARENESS_CONTEXT,
}

impl ScopedThreadDpiAwareness {
    pub fn enter() -> Result<Self, String> {
        if is_thread_per_monitor_dpi_aware() {
            return Ok(Self { previous: DPI_AWARENESS_CONTEXT::default() });
        }
        unsafe {
            let mut prev =
                SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if prev.0.is_null() {
                prev = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE);
            }
            let guard = Self { previous: prev };
            if prev.0.is_null() || !is_thread_per_monitor_dpi_aware() {
                return Err("could not enable per-monitor DPI awareness".into());
            }
            Ok(guard)
        }
    }
}

impl Drop for ScopedThreadDpiAwareness {
    fn drop(&mut self) {
        if !self.previous.0.is_null() {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(self.previous);
            }
        }
    }
}

pub fn is_thread_per_monitor_dpi_aware() -> bool {
    unsafe {
        let current = GetThreadDpiAwarenessContext();
        AreDpiAwarenessContextsEqual(current, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).as_bool()
            || AreDpiAwarenessContextsEqual(current, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE)
                .as_bool()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowInfo {
    pub id: u64,
    pub app: String,
    pub title: String,
    pub minimized: bool,
    pub maximized: bool,
    pub bounds: WindowBounds,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppEntry {
    pub id: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    #[serde(rename = "isRunning")]
    pub is_running: bool,
    pub windows: Vec<WindowInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessibilityState {
    pub tree: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused_element: Option<String>,
    pub element_count: usize,
    /// Kept local to the host client. The array offset is the cached element index.
    #[serde(default)]
    pub controls: Vec<ControlInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlInfo {
    role: String,
    name: String,
    value: String,
    /// The nearest containing document, excluding browser chrome and other frames.
    document: Option<usize>,
    focused: bool,
    enabled: bool,
    state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowStateResult {
    pub window: WindowInfo,
    pub accessibility: Option<AccessibilityState>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenshotResult {
    pub window: WindowInfo,
    pub width: u32,
    pub height: u32,
    pub data_url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButtonKind {
    Left,
    Right,
    Middle,
}

impl MouseButtonKind {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.unwrap_or("left").trim().to_ascii_lowercase().as_str() {
            "left" | "l" => Ok(Self::Left),
            "right" | "r" => Ok(Self::Right),
            "middle" | "m" => Ok(Self::Middle),
            other => Err(format!("unsupported mouse_button: {other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowAction {
    Activate,
    Minimize,
    Maximize,
    Restore,
    Close,
}

impl WindowAction {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "activate" | "focus" => Ok(Self::Activate),
            "minimize" => Ok(Self::Minimize),
            "maximize" => Ok(Self::Maximize),
            "restore" => Ok(Self::Restore),
            "close" => Ok(Self::Close),
            other => Err(format!("unsupported window action: {other}")),
        }
    }
}

/// Long-lived Windows automation engine that owns COM/UI Automation and the
/// per-window element cache (mirroring Skydive's helper process state).
pub struct WindowsEngine {
    automation: Option<IUIAutomation>,
    /// Last captured UIA elements per HWND, indexed by `element_index`.
    elements: HashMap<u64, Vec<IUIAutomationElement>>,
}

impl WindowsEngine {
    pub fn new() -> Self {
        let automation = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()
        };
        Self {
            automation,
            elements: HashMap::new(),
        }
    }

    pub fn list_windows(&self) -> Vec<WindowInfo> {
        let Ok(_dpi) = ScopedThreadDpiAwareness::enter() else { return Vec::new() };
        list_windows_raw()
    }

    pub fn get_window(&self, id: u64) -> Result<WindowInfo, String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        window_info(hwnd).ok_or_else(|| format!("window {id} is no longer open"))
    }

    pub fn list_apps(&self) -> Vec<AppEntry> {
        let open_windows = self.list_windows();
        let mut by_key: BTreeMap<String, AppEntry> = BTreeMap::new();

        for win in open_windows {
            let key = normalize_app_key(&win.app);
            let display = app_display_name(&win.app);
            let entry = by_key.entry(key).or_insert_with(|| AppEntry {
                id: win.app.clone(),
                display_name: display,
                is_running: true,
                windows: Vec::new(),
            });
            entry.is_running = true;
            entry.windows.push(win);
        }

        for (display_name, launch_target) in discover_installed_apps() {
            let key = normalize_app_key(&display_name);
            let target_key = normalize_app_key(&launch_target);
            if by_key.contains_key(&key) || by_key.contains_key(&target_key) {
                continue;
            }
            by_key.insert(
                key,
                AppEntry {
                    id: launch_target,
                    display_name,
                    is_running: false,
                    windows: Vec::new(),
                },
            );
        }

        let mut out: Vec<AppEntry> = by_key.into_values().collect();
        out.sort_by(|a, b| {
            b.is_running
                .cmp(&a.is_running)
                .then_with(|| a.display_name.to_ascii_lowercase().cmp(&b.display_name.to_ascii_lowercase()))
        });
        out
    }

    pub fn launch_app(&self, app: &str) -> Result<String, String> {
        let target = resolve_launch_target(app, &discover_installed_apps())?;
        shell_execute_open(&target)?;
        Ok(target)
    }

    pub fn activate_window(&self, id: u64) -> Result<WindowInfo, String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        focus_hwnd(hwnd)?;
        window_info(hwnd).ok_or_else(|| format!("window {id} could not be activated"))
    }

    pub fn window_action(&mut self, id: u64, action: WindowAction) -> Result<(), String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        match action {
            WindowAction::Activate => focus_hwnd(hwnd)?,
            WindowAction::Minimize => {
                let initial = read_window_visibility_state(hwnd);
                unsafe {
                    let _ = ShowWindow(hwnd, SW_MINIMIZE);
                }
                verify_window_action_readback(
                    id,
                    WindowAction::Minimize,
                    initial,
                    WINDOW_STATE_READBACK_TIMEOUT,
                    WINDOW_READBACK_POLL_INTERVAL,
                    || read_window_visibility_state(hwnd),
                    thread::sleep,
                )?;
            }
            WindowAction::Maximize => {
                focus_hwnd(hwnd)?;
                let initial = read_window_visibility_state(hwnd);
                unsafe {
                    let _ = ShowWindow(hwnd, SW_MAXIMIZE);
                }
                verify_window_action_readback(
                    id,
                    WindowAction::Maximize,
                    initial,
                    WINDOW_STATE_READBACK_TIMEOUT,
                    WINDOW_READBACK_POLL_INTERVAL,
                    || read_window_visibility_state(hwnd),
                    thread::sleep,
                )?;
            }
            WindowAction::Restore => {
                let initial = read_window_visibility_state(hwnd);
                unsafe {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }
                verify_window_action_readback(
                    id,
                    WindowAction::Restore,
                    initial,
                    WINDOW_STATE_READBACK_TIMEOUT,
                    WINDOW_READBACK_POLL_INTERVAL,
                    || read_window_visibility_state(hwnd),
                    thread::sleep,
                )?;
                focus_hwnd(hwnd)?;
            }
            WindowAction::Close => {
                close_window_with(
                    &mut self.elements,
                    id,
                    WINDOW_CLOSE_READBACK_TIMEOUT,
                    WINDOW_READBACK_POLL_INTERVAL,
                    || {
                        unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) }
                            .map_err(|e| format!("failed to send WM_CLOSE to window {id}: {e}"))
                    },
                    || read_window_visibility_state(hwnd),
                    thread::sleep,
                )?;
            }
        }
        Ok(())
    }

    pub fn get_window_state(
        &mut self,
        id: u64,
        include_text: bool,
    ) -> Result<WindowStateResult, String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        let info = window_info(hwnd).ok_or_else(|| format!("window {id} is no longer open"))?;
        if !include_text {
            return Ok(WindowStateResult {
                window: info,
                accessibility: None,
            });
        }
        let automation = self
            .automation
            .as_ref()
            .ok_or_else(|| "Windows UI Automation is unavailable".to_string())?;
        self.elements.remove(&id);
        let (state, cached) = capture_uia_tree(automation, hwnd)?;
        self.elements.insert(id, cached);
        Ok(WindowStateResult {
            window: info,
            accessibility: Some(state),
        })
    }

    pub fn capture_window_screenshot(
        &self,
        id: Option<u64>,
    ) -> Result<ScreenshotResult, String> {
        static BUSY: AtomicBool = AtomicBool::new(false);
        bounded_capture(&BUSY, Duration::from_secs(5), move || capture_target(id))
    }

    pub fn click_element(
        &self,
        id: u64,
        element_index: usize,
        button: MouseButtonKind,
        click_count: u32,
    ) -> Result<(), String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let el = self.cached_element(id, element_index)?;
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        let automation = self.automation.as_ref().ok_or("UI Automation unavailable")?;
        unsafe {
            let root = automation.ElementFromHandle(hwnd).map_err(|e| e.to_string())?;
            let walker = automation.RawViewWalker().map_err(|e| e.to_string())?;
            if !uia_element_belongs_to_window(automation, &walker, &el, &root, hwnd)
                || !el.CurrentIsEnabled().is_ok_and(|b| b.as_bool())
                || !el.CurrentIsOffscreen().is_ok_and(|b| !b.as_bool())
            {
                return Err("element is stale, disabled or offscreen; inspect the window again".into());
            }
        }
        verify_foreground(hwnd)?;
        if button == MouseButtonKind::Left && click_count == 1 && try_uia_primary_action(&el) {
            return Ok(());
        }
        let rect = unsafe { el.CurrentBoundingRectangle() }
            .map_err(|_| format!("element {element_index} has no bounding rectangle"))?;
        let (cx, cy) = rect_center(rect.left, rect.top, rect.right, rect.bottom)
            .ok_or_else(|| format!("element {element_index} has empty bounds"))?;
        send_mouse_clicks(hwnd, cx, cy, button, click_count)
    }

    pub fn click_point(
        &self,
        id: u64,
        x: i32,
        y: i32,
        button: MouseButtonKind,
        click_count: u32,
    ) -> Result<(), String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        let bounds = window_bounds(hwnd)?;
        if bounds.width <= 0 || bounds.height <= 0 {
            return Err(format!("window {id} has empty bounds"));
        }
        let (sx, sy) = window_to_screen(&bounds, x, y)?;
        send_mouse_clicks(hwnd, sx, sy, button, click_count)
    }

    pub fn set_value(&self, id: u64, element_index: usize, value: &str) -> Result<(), String> {
        let el = self.cached_element(id, element_index)?;
        unsafe {
            let pattern: IUIAutomationValuePattern = el
                .GetCurrentPatternAs(UIA_ValuePatternId)
                .map_err(|_| format!("element {element_index} does not support set_value"))?;
            pattern
                .SetValue(&BSTR::from(value))
                .map_err(|e| format!("set_value failed: {e}"))
        }
    }

    pub fn perform_secondary_action(
        &self,
        id: u64,
        element_index: usize,
        action: &str,
    ) -> Result<(), String> {
        let el = self.cached_element(id, element_index)?;
        let norm = action.trim().to_ascii_lowercase();
        unsafe {
            match norm.as_str() {
                "raise" | "focus" => {
                    let hwnd = hwnd_from_id(id)?;
                    focus_hwnd(hwnd)?;
                    el.SetFocus().map_err(|e| format!("SetFocus failed: {e}"))
                }
                "invoke" | "press" => {
                    let pat: IUIAutomationInvokePattern = el
                        .GetCurrentPatternAs(UIA_InvokePatternId)
                        .map_err(|_| "element does not support Invoke".to_string())?;
                    pat.Invoke().map_err(|e| format!("Invoke failed: {e}"))
                }
                "toggle" => {
                    let pat: IUIAutomationTogglePattern = el
                        .GetCurrentPatternAs(UIA_TogglePatternId)
                        .map_err(|_| "element does not support Toggle".to_string())?;
                    pat.Toggle().map_err(|e| format!("Toggle failed: {e}"))
                }
                "select" => {
                    let pat: IUIAutomationSelectionItemPattern = el
                        .GetCurrentPatternAs(UIA_SelectionItemPatternId)
                        .map_err(|_| "element does not support Select".to_string())?;
                    pat.Select().map_err(|e| format!("Select failed: {e}"))
                }
                "expand" => {
                    let pat: IUIAutomationExpandCollapsePattern = el
                        .GetCurrentPatternAs(UIA_ExpandCollapsePatternId)
                        .map_err(|_| "element does not support Expand".to_string())?;
                    pat.Expand().map_err(|e| format!("Expand failed: {e}"))
                }
                "collapse" => {
                    let pat: IUIAutomationExpandCollapsePattern = el
                        .GetCurrentPatternAs(UIA_ExpandCollapsePatternId)
                        .map_err(|_| "element does not support Collapse".to_string())?;
                    pat.Collapse().map_err(|e| format!("Collapse failed: {e}"))
                }
                "scroll up" => scroll_uia(&el, ScrollAmount_NoAmount, ScrollAmount_LargeDecrement),
                "scroll down" => {
                    scroll_uia(&el, ScrollAmount_NoAmount, ScrollAmount_LargeIncrement)
                }
                "scroll left" => {
                    scroll_uia(&el, ScrollAmount_LargeDecrement, ScrollAmount_NoAmount)
                }
                "scroll right" => {
                    scroll_uia(&el, ScrollAmount_LargeIncrement, ScrollAmount_NoAmount)
                }
                _ => Err(format!("unsupported secondary action: {action}")),
            }
        }
    }

    pub fn type_text(&self, id: u64, text: &str) -> Result<(), String> {
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        send_unicode_text(text)
    }

    pub fn press_key(&self, id: u64, key: &str) -> Result<(), String> {
        let vks = parse_key_chord(key)?;
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        send_key_chord(&vks)
    }

    pub fn scroll(
        &self,
        id: u64,
        x: i32,
        y: i32,
        scroll_x: i32,
        scroll_y: i32,
    ) -> Result<(), String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        let bounds = window_bounds(hwnd)?;
        if bounds.width <= 0 || bounds.height <= 0 {
            return Err(format!("window {id} has empty bounds"));
        }
        let (sx, sy) = window_to_screen(&bounds, x, y)?;
        perform_scroll_with(
            sx,
            sy,
            scroll_x,
            scroll_y,
            |px, py| position_pointer(hwnd, px, py),
            |inputs| {
                verify_pointer(hwnd, sx, sy)?;
                send_inputs(inputs)
            },
        )
    }

    pub fn drag(
        &self,
        id: u64,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
    ) -> Result<(), String> {
        let _dpi = ScopedThreadDpiAwareness::enter()?;
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        let bounds = window_bounds(hwnd)?;
        if bounds.width <= 0 || bounds.height <= 0 {
            return Err(format!("window {id} has empty bounds"));
        }
        let (sx0, sy0) = window_to_screen(&bounds, from_x, from_y)?;
        let (sx1, sy1) = window_to_screen(&bounds, to_x, to_y)?;
        perform_drag_with(
            sx0,
            sy0,
            sx1,
            sy1,
            |px, py, _| position_pointer(hwnd, px, py),
            || {
                verify_pointer(hwnd, sx0, sy0)?;
                send_inputs(&[mouse_button_input(MOUSEEVENTF_LEFTDOWN)])
            },
            || send_inputs(&[mouse_button_input(MOUSEEVENTF_LEFTUP)]),
            || thread::sleep(Duration::from_millis(12)),
        )
    }

    pub fn paste(&self, id: u64, text: &str) -> Result<(), String> {
        let hwnd = hwnd_from_id(id)?;
        focus_and_settle(hwnd)?;
        let previous = read_clipboard_text();
        write_clipboard_text(text)?;
        let result = match verify_foreground(hwnd) {
            Ok(()) => {
                let r = send_key_chord(&[VK_CONTROL, VIRTUAL_KEY(b'V' as u16)]);
                thread::sleep(Duration::from_millis(120));
                r
            }
            Err(e) => Err(e),
        };
        if let Some(prev) = previous {
            let _ = write_clipboard_text(&prev);
        }
        result
    }

    fn cached_element(&self, id: u64, index: usize) -> Result<IUIAutomationElement, String> {
        self.elements
            .get(&id)
            .and_then(|list| list.get(index))
            .cloned()
            .ok_or_else(|| {
                format!("element_index {index} is not cached for window {id}; call get_window_state first")
            })
    }
}

fn hwnd_from_id(id: u64) -> Result<HWND, String> {
    if id == 0 {
        return Err("window id must be non-zero".to_string());
    }
    let hwnd = HWND(id as usize as *mut _);
    if !unsafe { IsWindow(Some(hwnd)).as_bool() } {
        return Err(format!("window {id} does not exist"));
    }
    Ok(hwnd)
}

fn verify_foreground(hwnd: HWND) -> Result<(), String> {
    unsafe {
        let target_root = GetAncestor(hwnd, GA_ROOT);
        let fg = GetForegroundWindow();
        if fg == hwnd || (!target_root.0.is_null() && GetAncestor(fg, GA_ROOT) == target_root) {
            Ok(())
        } else {
            Err(
                "could not focus target window; refusing to send input to a different window"
                    .to_string(),
            )
        }
    }
}

pub fn focus_hwnd(hwnd: HWND) -> Result<(), String> {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if !SetForegroundWindow(hwnd).as_bool() {
            let front = GetWindowThreadProcessId(GetForegroundWindow(), None);
            let me = GetCurrentThreadId();
            let attached =
                front != 0 && front != me && AttachThreadInput(me, front, true).as_bool();
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(me, front, false);
            }
        }
    }
    verify_foreground(hwnd)
}

fn focus_and_settle(hwnd: HWND) -> Result<(), String> {
    focus_hwnd(hwnd)?;
    thread::sleep(Duration::from_millis(40));
    verify_foreground(hwnd)
}

fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut _,
            size_of::<u32>() as u32,
        )
    };
    hr.is_ok() && cloaked != 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WindowVisibilityState {
    exists: bool,
    minimized: bool,
    maximized: bool,
}

fn read_window_visibility_state(hwnd: HWND) -> WindowVisibilityState {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return WindowVisibilityState {
                exists: false,
                minimized: false,
                maximized: false,
            };
        }
        WindowVisibilityState {
            exists: true,
            minimized: IsIconic(hwnd).as_bool(),
            maximized: IsZoomed(hwnd).as_bool(),
        }
    }
}

fn wait_for_condition<FCheck, FSleep>(
    timeout: Duration,
    poll_interval: Duration,
    mut check: FCheck,
    mut sleep_fn: FSleep,
) -> bool
where
    FCheck: FnMut() -> bool,
    FSleep: FnMut(Duration),
{
    let start = Instant::now();
    loop {
        if check() {
            return true;
        }
        let elapsed = start.elapsed();
        if elapsed >= timeout {
            return false;
        }
        let remaining = timeout.saturating_sub(elapsed);
        sleep_fn(poll_interval.min(remaining));
    }
}

fn verify_window_action_readback<FRead, FSleep>(
    id: u64,
    action: WindowAction,
    initial: WindowVisibilityState,
    timeout: Duration,
    poll_interval: Duration,
    mut read_state: FRead,
    mut sleep_fn: FSleep,
) -> Result<(), String>
where
    FRead: FnMut() -> WindowVisibilityState,
    FSleep: FnMut(Duration),
{
    let mut last_state = initial;
    let matched = wait_for_condition(
        timeout,
        poll_interval,
        || {
            last_state = read_state();
            match action {
                WindowAction::Close => !last_state.exists,
                WindowAction::Minimize => !last_state.exists || last_state.minimized,
                WindowAction::Maximize => !last_state.exists || last_state.maximized,
                WindowAction::Restore => {
                    if !last_state.exists {
                        true
                    } else if initial.minimized {
                        !last_state.minimized
                    } else {
                        !last_state.minimized && !last_state.maximized
                    }
                }
                WindowAction::Activate => true,
            }
        },
        &mut sleep_fn,
    );

    match action {
        WindowAction::Close => {
            if matched {
                Ok(())
            } else {
                Err(format!(
                    "window {id} did not close within {}ms",
                    timeout.as_millis()
                ))
            }
        }
        WindowAction::Minimize => {
            if !last_state.exists {
                Err(format!("window {id} closed while minimizing"))
            } else if last_state.minimized {
                Ok(())
            } else {
                Err(format!("window {id} failed to minimize"))
            }
        }
        WindowAction::Maximize => {
            if !last_state.exists {
                Err(format!("window {id} closed while maximizing"))
            } else if last_state.maximized {
                Ok(())
            } else {
                Err(format!("window {id} failed to maximize"))
            }
        }
        WindowAction::Restore => {
            if !last_state.exists {
                Err(format!("window {id} closed while restoring"))
            } else if (initial.minimized && !last_state.minimized)
                || (!initial.minimized && !last_state.minimized && !last_state.maximized)
            {
                Ok(())
            } else {
                Err(format!("window {id} failed to restore"))
            }
        }
        WindowAction::Activate => Ok(()),
    }
}

fn close_window_with<T, FPost, FRead, FSleep>(
    elements: &mut HashMap<u64, Vec<T>>,
    id: u64,
    timeout: Duration,
    poll_interval: Duration,
    post_close: FPost,
    read_state: FRead,
    sleep_fn: FSleep,
) -> Result<(), String>
where
    FPost: FnOnce() -> Result<(), String>,
    FRead: FnMut() -> WindowVisibilityState,
    FSleep: FnMut(Duration),
{
    post_close()?;
    verify_window_action_readback(
        id,
        WindowAction::Close,
        WindowVisibilityState {
            exists: true,
            minimized: false,
            maximized: false,
        },
        timeout,
        poll_interval,
        read_state,
        sleep_fn,
    )?;
    elements.remove(&id);
    Ok(())
}

fn window_bounds(hwnd: HWND) -> Result<WindowBounds, String> {
    let _dpi = ScopedThreadDpiAwareness::enter()?;
    let mut rect = RECT::default();
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            size_of::<RECT>() as u32,
        )
        .is_ok()
            || GetWindowRect(hwnd, &mut rect).is_ok()
    };
    if !ok {
        return Err("failed to read window bounds".to_string());
    }
    Ok(WindowBounds {
        x: rect.left,
        y: rect.top,
        width: rect.right.saturating_sub(rect.left).max(0),
        height: rect.bottom.saturating_sub(rect.top).max(0),
    })
}

fn process_image_path(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if ok && len > 0 {
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        } else {
            None
        }
    }
}

fn window_info(hwnd: HWND) -> Option<WindowInfo> {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut buf);
        let title = if len > 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        };
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let app = process_image_path(pid).unwrap_or_else(|| format!("pid:{pid}"));
        let bounds = window_bounds(hwnd).unwrap_or(WindowBounds {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        });
        Some(WindowInfo {
            id: hwnd.0 as usize as u64,
            app,
            title,
            minimized: IsIconic(hwnd).as_bool(),
            maximized: IsZoomed(hwnd).as_bool(),
            bounds,
        })
    }
}

struct EnumState {
    own_pid: u32,
    windows: Vec<WindowInfo>,
}

unsafe extern "system" fn enum_window_cb(hwnd: HWND, data: LPARAM) -> BOOL {
    let state = &mut *(data.0 as *mut EnumState);
    if !IsWindowVisible(hwnd).as_bool() || is_cloaked(hwnd) {
        return true.into();
    }
    let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
    if (ex & WS_EX_TOOLWINDOW.0) != 0 {
        return true.into();
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == state.own_pid {
        return true.into();
    }
    if let Some(info) = window_info(hwnd) {
        if !info.title.trim().is_empty() && (info.minimized || (info.bounds.width > 0 && info.bounds.height > 0)) {
            state.windows.push(info);
        }
    }
    true.into()
}

fn list_windows_raw() -> Vec<WindowInfo> {
    let mut state = EnumState {
        own_pid: unsafe { GetCurrentProcessId() },
        windows: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_window_cb), LPARAM(&mut state as *mut EnumState as isize));
    }
    state.windows
}

fn hwnd_matches_target_with<FRoot>(candidate: HWND, target: HWND, mut root_of: FRoot) -> bool
where
    FRoot: FnMut(HWND) -> HWND,
{
    if candidate.0.is_null() || target.0.is_null() {
        return false;
    }
    if candidate == target {
        return true;
    }
    let target_root = root_of(target);
    let cand_root = root_of(candidate);
    !target_root.0.is_null() && cand_root == target_root
}

fn hwnd_matches_target(candidate: HWND, target: HWND) -> bool {
    hwnd_matches_target_with(candidate, target, |h| unsafe { GetAncestor(h, GA_ROOT) })
}

unsafe fn uia_element_belongs_to_window(
    automation: &IUIAutomation,
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    root: &IUIAutomationElement,
    target_hwnd: HWND,
) -> bool {
    if automation
        .CompareElements(element, root)
        .map(|b| b.as_bool())
        .unwrap_or(false)
    {
        return true;
    }
    if let Ok(el_hwnd) = element.CurrentNativeWindowHandle() {
        if !el_hwnd.0.is_null() {
            return hwnd_matches_target(el_hwnd, target_hwnd);
        }
    }
    let mut cur = element.clone();
    for _ in 0..MAX_UIA_ANCESTOR_STEPS {
        let Ok(parent) = walker.GetParentElement(&cur) else {
            break;
        };
        if automation
            .CompareElements(&parent, root)
            .map(|b| b.as_bool())
            .unwrap_or(false)
        {
            return true;
        }
        if let Ok(p_hwnd) = parent.CurrentNativeWindowHandle() {
            if !p_hwnd.0.is_null() {
                return hwnd_matches_target(p_hwnd, target_hwnd);
            }
        }
        cur = parent;
    }
    false
}

fn capture_uia_tree(
    automation: &IUIAutomation,
    hwnd: HWND,
) -> Result<(AccessibilityState, Vec<IUIAutomationElement>), String> {
    let _dpi = ScopedThreadDpiAwareness::enter()?;
    unsafe {
        let root = automation
            .ElementFromHandle(hwnd)
            .map_err(|e| format!("UI Automation failed for window: {e}"))?;
        let walker = automation
            .ControlViewWalker()
            .map_err(|e| format!("UI Automation walker unavailable: {e}"))?;
        let mut tree = UiaTree::default();
        walk_uia(&walker, &root, 0, None, &mut tree);
        let UiaTree { lines, cached, controls, .. } = tree;

        let raw_walker = automation.RawViewWalker().ok();
        let ancestor_walker = raw_walker.as_ref().unwrap_or(&walker);
        let focused_element = automation.GetFocusedElement().ok().and_then(|f| {
            if !uia_element_belongs_to_window(automation, ancestor_walker, &f, &root, hwnd) {
                return None;
            }
            let name = f.CurrentName().ok().map(|b| b.to_string()).unwrap_or_default();
            let role = control_type_label(f.CurrentControlType().ok().unwrap_or_default());
            if name.trim().is_empty() {
                None
            } else {
                Some(format!("{role} \"{}\"", clip_text(&name, 80)))
            }
        });

        let element_count = cached.len();
        Ok((
            AccessibilityState {
                tree: lines.join("\n"),
                focused_element,
                element_count,
                controls,
            },
            cached,
        ))
    }
}

#[derive(Default)]
struct UiaTree {
    cached: Vec<IUIAutomationElement>,
    controls: Vec<ControlInfo>,
    lines: Vec<String>,
    visited: usize,
}

impl UiaTree {
    fn full(&self) -> bool {
        self.cached.len() >= MAX_UIA_ELEMENTS || self.visited >= MAX_UIA_NODES
    }
}

unsafe fn control_state(el: &IUIAutomationElement) -> String {
    if let Ok(toggle) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
        if let Ok(value) = toggle.CurrentToggleState() {
            return format!("toggle={}", value.0);
        }
    }
    if let Ok(selection) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
        if let Ok(value) = selection.CurrentIsSelected() {
            return format!("selected={}", value.as_bool());
        }
    }
    let aria = el.CurrentAriaProperties().map(|s| s.to_string()).unwrap_or_default();
    aria.split(';').find(|s| matches!(*s, "current=page" | "current=true" | "pressed=true" | "expanded=true"))
        .unwrap_or_default().to_string()
}

unsafe fn walk_uia(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    node: &IUIAutomationElement,
    depth: usize,
    mut document: Option<usize>,
    tree: &mut UiaTree,
) {
    if depth > MAX_UIA_DEPTH || tree.full() {
        return;
    }
    tree.visited += 1;
    let offscreen = node.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false);
    if !offscreen {
        let ctype = node.CurrentControlType().unwrap_or_default();
        let name = node
            .CurrentName()
            .map(|b| b.to_string())
            .unwrap_or_default();
        let value = if node.CurrentIsPassword().is_ok_and(|b| !b.as_bool()) {
            node.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CurrentValue().ok())
                .map(|b| b.to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let interesting = is_interactive_control(ctype) || !name.trim().is_empty() || !value.trim().is_empty();
        if interesting {
            let idx = tree.cached.len();
            tree.cached.push(node.clone());
            let indent = "  ".repeat(depth.min(6));
            let role = control_type_label(ctype);
            let mut line = format!("{indent}[{idx}] {role}");
            if !name.trim().is_empty() {
                line.push_str(&format!(" \"{}\"", clip_text(&name, 80)));
            }
            if !value.trim().is_empty() && value.trim() != name.trim() {
                line.push_str(&format!(" value=\"{}\"", clip_text(&value, 80)));
            }
            let state = if is_interactive_control(ctype) { control_state(node) } else { String::new() };
            let enabled = node.CurrentIsEnabled().is_ok_and(|b| b.as_bool());
            if !enabled {
                line.push_str(" disabled");
            }
            if !state.is_empty() {
                line.push(' ');
                line.push_str(&state);
            }
            tree.lines.push(line);
            tree.controls.push(ControlInfo {
                role: role.to_string(),
                name: clip_text(&name, 100),
                value: clip_text(&value, 256),
                document,
                focused: node.CurrentHasKeyboardFocus().is_ok_and(|b| b.as_bool()),
                enabled,
                state,
            });
            if ctype == UIA_DocumentControlTypeId {
                document = Some(idx);
            }
        }
    }

    if depth == MAX_UIA_DEPTH || tree.full() {
        return;
    }
    if let Ok(mut child) = walker.GetFirstChildElement(node) {
        loop {
            if tree.full() {
                break;
            }
            walk_uia(walker, &child, depth + 1, document, tree);
            match walker.GetNextSiblingElement(&child) {
                Ok(next) => child = next,
                Err(_) => break,
            }
        }
    }
}

#[allow(non_upper_case_globals)]
fn is_interactive_control(ctype: UIA_CONTROLTYPE_ID) -> bool {
    matches!(
        ctype,
        UIA_ButtonControlTypeId
            | UIA_CheckBoxControlTypeId
            | UIA_ComboBoxControlTypeId
            | UIA_EditControlTypeId
            | UIA_HyperlinkControlTypeId
            | UIA_ListItemControlTypeId
            | UIA_MenuItemControlTypeId
            | UIA_RadioButtonControlTypeId
            | UIA_SliderControlTypeId
            | UIA_TabItemControlTypeId
            | UIA_TreeItemControlTypeId
            | UIA_DataItemControlTypeId
            | UIA_DocumentControlTypeId
    )
}

#[allow(non_upper_case_globals)]
fn control_type_label(ctype: UIA_CONTROLTYPE_ID) -> &'static str {
    match ctype {
        UIA_ButtonControlTypeId => "Button",
        UIA_CheckBoxControlTypeId => "CheckBox",
        UIA_ComboBoxControlTypeId => "ComboBox",
        UIA_EditControlTypeId => "Edit",
        UIA_HyperlinkControlTypeId => "Link",
        UIA_ListItemControlTypeId => "ListItem",
        UIA_MenuItemControlTypeId => "MenuItem",
        UIA_RadioButtonControlTypeId => "RadioButton",
        UIA_SliderControlTypeId => "Slider",
        UIA_TabItemControlTypeId => "TabItem",
        UIA_TextControlTypeId => "Text",
        UIA_TreeItemControlTypeId => "TreeItem",
        UIA_DataItemControlTypeId => "DataItem",
        UIA_DocumentControlTypeId => "Document",
        _ => "Control",
    }
}

fn try_uia_primary_action(el: &IUIAutomationElement) -> bool {
    unsafe {
        if let Ok(pat) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
            if pat.Invoke().is_ok() {
                return true;
            }
        }
        if let Ok(pat) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            if pat.Toggle().is_ok() {
                return true;
            }
        }
        if let Ok(pat) =
            el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            if pat.Select().is_ok() {
                return true;
            }
        }
    }
    false
}

unsafe fn scroll_uia(
    el: &IUIAutomationElement,
    horiz: windows::Win32::UI::Accessibility::ScrollAmount,
    vert: windows::Win32::UI::Accessibility::ScrollAmount,
) -> Result<(), String> {
    let pat: IUIAutomationScrollPattern = el
        .GetCurrentPatternAs(UIA_ScrollPatternId)
        .map_err(|_| "element does not support Scroll".to_string())?;
    pat.Scroll(horiz, vert)
        .map_err(|e| format!("Scroll failed: {e}"))
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!("SendInput injected {sent} of {} events", inputs.len()));
    }
    Ok(())
}

fn mouse_button_input(flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn mouse_wheel_input(
    flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS,
    delta: i32,
) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                mouseData: delta as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn check_pointer(hwnd: HWND, expected: (i32, i32), cursor: POINT, root: HWND) -> Result<(), String> {
    if (cursor.x, cursor.y) != expected || root != hwnd || root.0.is_null() {
        return Err("cursor moved or target window is obscured".into());
    }
    Ok(())
}

fn check_screen_bounds(hwnd: HWND, x: i32, y: i32) -> Result<(), String> {
    let bounds = window_bounds(hwnd)?;
    let dx = x.checked_sub(bounds.x).ok_or("cursor x overflow")?;
    let dy = y.checked_sub(bounds.y).ok_or("cursor y overflow")?;
    window_to_screen(&bounds, dx, dy).map(|_| ())
}

fn verify_pointer(hwnd: HWND, x: i32, y: i32) -> Result<(), String> {
    verify_foreground(hwnd)?;
    check_screen_bounds(hwnd, x, y)?;
    let mut cursor = POINT::default();
    unsafe {
        GetCursorPos(&mut cursor).map_err(|e| format!("GetCursorPos failed: {e}"))?;
        let root = GetAncestor(WindowFromPoint(cursor), GA_ROOT);
        check_pointer(hwnd, (x, y), cursor, root)
    }
}

fn position_pointer(hwnd: HWND, x: i32, y: i32) -> Result<(), String> {
    verify_foreground(hwnd)?;
    check_screen_bounds(hwnd, x, y)?;
    set_cursor_pos(x, y)?;
    verify_pointer(hwnd, x, y)
}

fn set_cursor_pos(screen_x: i32, screen_y: i32) -> Result<(), String> {
    unsafe { SetCursorPos(screen_x, screen_y) }
        .map_err(|e| format!("SetCursorPos({screen_x}, {screen_y}) failed: {e}"))
}

fn perform_mouse_clicks_with<FMove, FSend, FSleep>(
    screen_x: i32,
    screen_y: i32,
    button: MouseButtonKind,
    click_count: u32,
    mut move_cursor: FMove,
    mut send_click: FSend,
    mut sleep_between: FSleep,
) -> Result<(), String>
where
    FMove: FnMut(i32, i32) -> Result<(), String>,
    FSend: FnMut(MouseButtonKind) -> Result<(), String>,
    FSleep: FnMut(),
{
    move_cursor(screen_x, screen_y)?;
    let count = click_count.clamp(1, 3);
    for i in 0..count {
        send_click(button)?;
        if i + 1 < count {
            sleep_between();
        }
    }
    Ok(())
}

fn perform_scroll_with<FMove, FSend>(
    screen_x: i32,
    screen_y: i32,
    scroll_x: i32,
    scroll_y: i32,
    mut move_cursor: FMove,
    mut send_wheel: FSend,
) -> Result<(), String>
where
    FMove: FnMut(i32, i32) -> Result<(), String>,
    FSend: FnMut(&[INPUT]) -> Result<(), String>,
{
    move_cursor(screen_x, screen_y)?;
    let mut inputs = Vec::new();
    if scroll_y != 0 {
        // Skydive convention: negative scrollY = up (positive WHEEL_DELTA), positive = down.
        let delta = scroll_y.saturating_neg().saturating_mul(WHEEL_DELTA);
        inputs.push(mouse_wheel_input(MOUSEEVENTF_WHEEL, delta));
    }
    if scroll_x != 0 {
        let delta = scroll_x.saturating_mul(WHEEL_DELTA);
        inputs.push(mouse_wheel_input(MOUSEEVENTF_HWHEEL, delta));
    }
    send_wheel(&inputs)
}

fn perform_drag_with<FMove, FDown, FUp, FSleep>(
    sx0: i32,
    sy0: i32,
    sx1: i32,
    sy1: i32,
    mut move_cursor: FMove,
    mut send_down: FDown,
    mut send_up: FUp,
    mut sleep_step: FSleep,
) -> Result<(), String>
where
    FMove: FnMut(i32, i32, bool) -> Result<(), String>,
    FDown: FnMut() -> Result<(), String>,
    FUp: FnMut() -> Result<(), String>,
    FSleep: FnMut(),
{
    move_cursor(sx0, sy0, true)?;
    send_down()?;
    let mut move_err: Option<String> = None;
    for step in 1..=DRAG_STEPS {
        let interpolate = |a: i32, b: i32| {
            (a as i64 + (b as i64 - a as i64) * step as i64 / DRAG_STEPS as i64) as i32
        };
        let nx = interpolate(sx0, sx1);
        let ny = interpolate(sy0, sy1);
        if let Err(err) = move_cursor(nx, ny, false) {
            move_err = Some(err);
            break;
        }
        if step < DRAG_STEPS { sleep_step(); }
    }
    let up_res = send_up();
    match (move_err, up_res) {
        (Some(m_err), Ok(())) => Err(m_err),
        (Some(m_err), Err(u_err)) => Err(format!("{m_err}; mouse-up cleanup also failed: {u_err}")),
        (None, Err(u_err)) => Err(u_err),
        (None, Ok(())) => Ok(()),
    }
}

fn send_mouse_clicks(
    hwnd: HWND,
    screen_x: i32,
    screen_y: i32,
    button: MouseButtonKind,
    click_count: u32,
) -> Result<(), String> {
    let _dpi = ScopedThreadDpiAwareness::enter()?;
    let (down, up) = match button {
        MouseButtonKind::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        MouseButtonKind::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        MouseButtonKind::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    perform_mouse_clicks_with(
        screen_x,
        screen_y,
        button,
        click_count,
        |x, y| position_pointer(hwnd, x, y),
        |_| {
            verify_pointer(hwnd, screen_x, screen_y)?;
            send_inputs(&[mouse_button_input(down), mouse_button_input(up)])
        },
        || thread::sleep(Duration::from_millis(35)),
    )
}

fn send_unicode_text(text: &str) -> Result<(), String> {
    let mut inputs = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE,
                    ..Default::default()
                },
            },
        });
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        });
    }
    send_inputs(&inputs)
}

fn is_extended_key(vk: VIRTUAL_KEY) -> bool {
    matches!(
        vk,
        VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_INSERT
            | VK_DELETE
            | VK_RCONTROL
            | VK_RMENU
            | VK_LWIN
            | VK_RWIN
            | VK_APPS
    )
}

fn send_key_chord(keys: &[VIRTUAL_KEY]) -> Result<(), String> {
    let mut inputs = Vec::with_capacity(keys.len() * 2);
    for &vk in keys {
        let ext = if is_extended_key(vk) {
            KEYEVENTF_EXTENDEDKEY
        } else {
            Default::default()
        };
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: ext,
                    ..Default::default()
                },
            },
        });
    }
    for &vk in keys.iter().rev() {
        let ext = if is_extended_key(vk) {
            KEYEVENTF_EXTENDEDKEY
        } else {
            Default::default()
        };
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: ext | KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        });
    }
    send_inputs(&inputs)
}

fn read_clipboard_text() -> Option<String> {
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT.0 as u32).is_err() {
            return None;
        }
        if OpenClipboard(None).is_err() {
            return None;
        }
        let result = GetClipboardData(CF_UNICODETEXT.0 as u32).ok().and_then(|h| {
            let hglobal = HGLOBAL(h.0);
            let max_units = GlobalSize(hglobal) / size_of::<u16>();
            if max_units == 0 {
                return None;
            }
            let ptr = GlobalLock(hglobal) as *const u16;
            if ptr.is_null() {
                return None;
            }
            let slice = std::slice::from_raw_parts(ptr, max_units);
            let len = slice.iter().position(|&w| w == 0).unwrap_or(max_units);
            let text = String::from_utf16_lossy(&slice[..len]);
            let _ = GlobalUnlock(hglobal);
            Some(text)
        });
        let _ = CloseClipboard();
        result
    }
}

fn write_clipboard_text(text: &str) -> Result<(), String> {
    let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let byte_len = wide.len() * size_of::<u16>();
    unsafe {
        OpenClipboard(None).map_err(|_| "failed to open clipboard".to_string())?;
        let _ = EmptyClipboard();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len).map_err(|_| {
            let _ = CloseClipboard();
            "failed to allocate clipboard memory".to_string()
        })?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            let _ = GlobalFree(Some(hmem));
            let _ = CloseClipboard();
            return Err("failed to lock clipboard memory".to_string());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        let _ = GlobalUnlock(hmem);
        let set_res = SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(hmem.0)));
        if set_res.is_err() {
            let _ = GlobalFree(Some(hmem));
        }
        let _ = CloseClipboard();
        set_res.map(|_| ()).map_err(|_| "failed to set clipboard data".to_string())
    }
}

fn shell_execute_open(target: &str) -> Result<(), String> {
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let verb = wide("open");
    let file = wide(target);
    let inst = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (inst.0 as isize) <= 32 {
        return Err(format!("could not launch \"{target}\""));
    }
    Ok(())
}

/// Discovers installed Windows apps from Start Menu `.lnk` shortcuts and the
/// `App Paths` registry keys (display_name, launch_target).
fn discover_installed_apps() -> Vec<(String, String)> {
    let mut apps = Vec::new();
    let mut dirs = Vec::new();
    if let Some(pd) = std::env::var_os("ProgramData") {
        dirs.push(PathBuf::from(pd).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    if let Some(ad) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(ad).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    for dir in dirs {
        collect_shortcuts(&dir, 0, &mut apps);
    }
    collect_app_paths(HKEY_LOCAL_MACHINE, &mut apps);
    collect_app_paths(HKEY_CURRENT_USER, &mut apps);
    apps
}

fn collect_shortcuts(dir: &Path, depth: usize, out: &mut Vec<(String, String)>) {
    if depth > 3 || out.len() >= 250 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_shortcuts(&path, depth + 1, out);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
        {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                let lower = stem.to_ascii_lowercase();
                if lower.contains("uninstall") || lower.contains("readme") || lower.contains("help") {
                    continue;
                }
                out.push((stem.to_string(), path.to_string_lossy().to_string()));
            }
        }
    }
}

fn collect_app_paths(root: HKEY, out: &mut Vec<(String, String)>) {
    let subkey: Vec<u16> = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut hkey = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut hkey) }.is_err()
    {
        return;
    }
    let mut index = 0u32;
    loop {
        let mut name_buf = [0u16; 256];
        let mut name_len = name_buf.len() as u32;
        if unsafe {
            RegEnumKeyExW(
                hkey,
                index,
                Some(PWSTR(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                None,
                None,
                None,
            )
        }
        .is_err()
        {
            break;
        }
        index += 1;
        let sub_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let sub_wide: Vec<u16> = sub_name.encode_utf16().chain(Some(0)).collect();
        let mut child = HKEY::default();
        if unsafe { RegOpenKeyExW(hkey, PCWSTR(sub_wide.as_ptr()), Some(0), KEY_READ, &mut child) }
            .is_ok()
        {
            let mut kind = windows::Win32::System::Registry::REG_VALUE_TYPE::default();
            let mut data = [0u8; 1024];
            let mut data_len = data.len() as u32;
            if unsafe {
                RegQueryValueExW(
                    child,
                    PCWSTR::null(),
                    None,
                    Some(&mut kind),
                    Some(data.as_mut_ptr()),
                    Some(&mut data_len),
                )
            }
            .is_ok()
                && (kind == REG_SZ || kind == REG_EXPAND_SZ)
                && data_len >= 2
            {
                let u16s: Vec<u16> = data[..data_len as usize]
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .take_while(|&w| w != 0)
                    .collect();
                let exe_path = String::from_utf16_lossy(&u16s).trim_matches('"').to_string();
                if !exe_path.is_empty() {
                    let display = app_display_name(&sub_name);
                    out.push((display, exe_path));
                }
            }
            unsafe {
                let _ = RegCloseKey(child);
            }
        }
    }
    unsafe {
        let _ = RegCloseKey(hkey);
    }
}

#[derive(Deserialize)]
struct BlockedHostsConfig {
    exact: Vec<String>,
    prefixes: Vec<String>,
}

fn blocked_hosts() -> &'static BlockedHostsConfig {
    static CONFIG: std::sync::OnceLock<BlockedHostsConfig> = std::sync::OnceLock::new();
    CONFIG.get_or_init(|| {
        serde_json::from_str(include_str!("../blocked-hosts.json"))
            .expect("valid blocked-hosts.json")
    })
}

fn is_blocked_stem(stem: &str) -> bool {
    let lower = stem.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    let cfg = blocked_hosts();
    cfg.exact.iter().any(|e| e == &lower)
        || cfg.prefixes.iter().any(|p| lower.starts_with(p.as_str()))
}

fn is_blocked_exe_path(target: &str) -> bool {
    let lower = target.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.starts_with(r"\\") || lower.starts_with("//") {
        return true;
    }
    let ext = Path::new(&lower)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    if ext != "exe" {
        return true;
    }
    let stem = app_display_name(&lower).to_ascii_lowercase();
    is_blocked_stem(&stem)
}

/// Reads a Windows `.lnk` shortcut's real target path via COM `IShellLinkW`.
/// Returns `None` for unreadable shortcuts, empty targets (e.g. `Run.lnk`), or shell-folder targets.
fn resolve_shortcut_target(lnk_path: &str) -> Option<String> {
    use windows::core::Interface;
    let wide: Vec<u16> = lnk_path.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let persist: IPersistFile = link.cast().ok()?;
        persist.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;
        let mut target_buf = [0u16; 1024];
        link.GetPath(&mut target_buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
            .ok()?;
        let len = target_buf.iter().position(|&c| c == 0).unwrap_or(0);
        if len == 0 {
            return None;
        }
        let target = String::from_utf16_lossy(&target_buf[..len]).trim().to_string();
        if target.is_empty() {
            return None;
        }
        Some(target)
    }
}

fn is_blocked_launch_target(target: &str) -> bool {
    let lower = target.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.starts_with(r"\\") || lower.starts_with("//") {
        return true;
    }
    let ext = Path::new(&lower)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    match ext {
        "exe" => is_blocked_exe_path(&lower),
        "lnk" => match resolve_shortcut_target(target) {
            Some(real_target) => is_blocked_exe_path(&real_target),
            None => true,
        },
        _ => true,
    }
}

/// Resolves a user-supplied app name to a discovered `.exe` or `.lnk` launch target.
/// Rejects UNC/extended paths, non-app script extensions, and scripting hosts.
pub fn resolve_launch_target(query: &str, installed: &[(String, String)]) -> Result<String, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("app is required".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("app contains invalid control characters".to_string());
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err("network and extended paths are not allowed".to_string());
    }
    let q_lower = trimmed.to_ascii_lowercase();
    let q_stem = q_lower.strip_suffix(".exe").unwrap_or(&q_lower).trim();
    if q_stem.is_empty() {
        return Err("app name is empty".to_string());
    }
    if is_blocked_stem(q_stem) {
        return Err(format!("launching scripting host \"{q_stem}\" is blocked"));
    }

    // Match against discovered installed apps (Start Menu shortcuts + App Paths).
    if let Some((_, target)) = installed.iter().find(|(name, target)| {
        !is_blocked_launch_target(target)
            && (target.eq_ignore_ascii_case(trimmed)
                || name.eq_ignore_ascii_case(trimmed)
                || name.eq_ignore_ascii_case(q_stem)
                || app_display_name(target).eq_ignore_ascii_case(q_stem))
    }) {
        return Ok(target.clone());
    }
    if let Some((_, target)) = installed.iter().find(|(name, target)| {
        !is_blocked_launch_target(target) && name.to_ascii_lowercase().contains(q_stem)
    }) {
        return Ok(target.clone());
    }
    Err(format!(
        "app \"{trimmed}\" was not found in installed Windows apps"
    ))
}

/// Translates window-relative coordinates into desktop screen coordinates.
fn window_to_screen(bounds: &WindowBounds, x: i32, y: i32) -> Result<(i32, i32), String> {
    if !(0..bounds.width).contains(&x) || !(0..bounds.height).contains(&y) {
        return Err("point outside target window bounds".into());
    }
    Ok((
        bounds.x.checked_add(x).ok_or("screen x overflow")?,
        bounds.y.checked_add(y).ok_or("screen y overflow")?,
    ))
}

pub const fn rect_center(left: i32, top: i32, right: i32, bottom: i32) -> Option<(i32, i32)> {
    if right <= left || bottom <= top {
        return None;
    }
    // Round toward the included edge even on monitors left of the origin.
    Some((
        left + ((right as i64 - left as i64) / 2) as i32,
        top + ((bottom as i64 - top as i64) / 2) as i32,
    ))
}

pub fn downscale_dimensions(width: u32, height: u32, max_width: u32) -> (u32, u32) {
    if width <= max_width || max_width == 0 {
        return (width.max(1), height.max(1));
    }
    let scaled_h = ((height as u64) * (max_width as u64) / (width as u64)).max(1) as u32;
    (max_width, scaled_h)
}

fn active_non_island_hwnd(open: &[WindowInfo]) -> Result<HWND, String> {
    unsafe {
        let fg = GetForegroundWindow();
        if !fg.0.is_null() && IsWindow(Some(fg)).as_bool() && !IsIconic(fg).as_bool() {
            let mut pid = 0u32;
            GetWindowThreadProcessId(fg, Some(&mut pid));
            if pid != GetCurrentProcessId() {
                return Ok(fg);
            }
        }
    }
    open.iter()
        .find(|w| !w.minimized && w.bounds.width > 0 && w.bounds.height > 0)
        .map(|w| HWND(w.id as usize as *mut _))
        .ok_or_else(|| "no visible active window to capture".to_string())
}

// PrintWindow is synchronous and cannot safely be cancelled. The worker retains
// its slot even after the caller times out, until all GDI resources are released.
fn bounded_capture<T: Send + 'static>(
    busy: &'static AtomicBool,
    timeout: Duration,
    capture: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    struct Slot(&'static AtomicBool);
    impl Drop for Slot {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }
    if busy.swap(true, Ordering::AcqRel) {
        return Err("window capture busy".into());
    }
    let slot = Slot(busy);
    let (tx, rx) = mpsc::sync_channel(1);
    thread::Builder::new().name("window-capture".into()).spawn(move || {
        let result = capture();
        drop(slot);
        let _ = tx.send(result);
    }).map_err(|e| e.to_string())?;
    rx.recv_timeout(timeout).map_err(|e| format!("window capture: {e}"))?
}

fn capture_target(id: Option<u64>) -> Result<ScreenshotResult, String> {
    let _dpi = ScopedThreadDpiAwareness::enter()?;
    let hwnd = match id {
        Some(id) => hwnd_from_id(id)?,
        None => active_non_island_hwnd(&list_windows_raw())?,
    };
    let info = window_info(hwnd).ok_or("target window is no longer open")?;
    if info.minimized {
        return Err("cannot capture minimized window".into());
    }
    let (width, height, png) = capture_window_png(hwnd, &info.bounds, 1024)?;
    Ok(ScreenshotResult {
        window: info,
        width,
        height,
        data_url: format!("data:image/png;base64,{}", STANDARD.encode(png)),
    })
}

// The windows crate gates PrintWindow behind Win32_Storage_Xps.
#[link(name = "user32")]
extern "system" {
    fn PrintWindow(hwnd: HWND, dc: HDC, flags: u32) -> BOOL;
}
const PW_RENDERFULLCONTENT: u32 = 2;

fn capture_layout(rect: RECT, frame: &WindowBounds) -> Result<(i32, i32, usize, usize), String> {
    let width = rect.right.checked_sub(rect.left).ok_or("invalid window width")?;
    let height = rect.bottom.checked_sub(rect.top).ok_or("invalid window height")?;
    if !(1..=7680).contains(&width) || !(1..=4320).contains(&height) {
        return Err("empty or oversized capture".into());
    }
    let x = frame.x.checked_sub(rect.left).ok_or("invalid frame x")?;
    let y = frame.y.checked_sub(rect.top).ok_or("invalid frame y")?;
    if x < 0 || y < 0 || frame.width <= 0 || frame.height <= 0
        || frame.width > width - x || frame.height > height - y
    {
        return Err("DWM frame outside window bitmap".into());
    }
    Ok((width, height, x as usize, y as usize))
}

// PrintWindow asks the target to paint in its own DPI units. DWM and input
// use physical pixels, so map both crop edges before resizing the image.
fn paint_extent(hwnd: HWND) -> Result<(i32, i32), String> {
    use windows::Win32::UI::HiDpi::GetWindowDpiAwarenessContext;
    let mut rect = RECT::default();
    unsafe {
        let previous = SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd));
        if previous.0.is_null() {
            return Err("cannot measure target DPI".into());
        }
        let _restore = ScopedThreadDpiAwareness { previous };
        GetWindowRect(hwnd, &mut rect).map_err(|e| e.to_string())?;
    }
    if !is_thread_per_monitor_dpi_aware() {
        return Err("cannot restore capture DPI".into());
    }
    let w = rect.right.saturating_sub(rect.left);
    let h = rect.bottom.saturating_sub(rect.top);
    if !(1..=7680).contains(&w) || !(1..=4320).contains(&h) {
        return Err("empty or oversized paint surface".into());
    }
    Ok((w, h))
}

fn paint_crop(start: usize, size: usize, physical: i32, painted: i32) -> (usize, usize) {
    let scale = |edge: usize| (edge * painted as usize + physical as usize / 2) / physical as usize;
    let first = scale(start);
    (first, scale(start + size) - first)
}

#[test]
fn paint_crop_maps_both_edges_at_125_percent() {
    assert_eq!(paint_crop(0, 1250, 1250, 1000), (0, 1000));
    assert_eq!(paint_crop(10, 1230, 1250, 1000), (8, 984));
    assert_eq!(paint_crop(10, 1230, 1250, 1250), (10, 1230));
}

fn capture_window_png(hwnd: HWND, bounds: &WindowBounds, max_width: u32) -> Result<(u32, u32, Vec<u8>), String> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.map_err(|e| e.to_string())?;
    let (pw, ph, left, top) = capture_layout(rect, bounds)?;
    let (width, height) = paint_extent(hwnd)?;
    let (x, w) = paint_crop(left, bounds.width as usize, pw, width);
    let (y, h) = paint_crop(top, bounds.height as usize, ph, height);
    if w == 0 || h == 0 { return Err("empty capture crop".into()); }
    let mut rgb = Vec::with_capacity(w * h * 3);
    unsafe {
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bmp = CreateDIBSection(None, &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
        let dc = CreateCompatibleDC(None);
        if dc.is_invalid() || bits.is_null() {
            if !dc.is_invalid() { let _ = DeleteDC(dc); }
            let _ = DeleteObject(bmp.into());
            return Err("cannot allocate window capture surface".into());
        }
        let prev = SelectObject(dc, bmp.into());
        let len = width as usize * height as usize * 4;
        bits.cast::<u8>().write_bytes(0, len);
        let ok = !prev.is_invalid() && PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT).as_bool()
            && GdiFlush().as_bool();
        if ok {
            // PrintWindow starts at GetWindowRect, including invisible resize borders.
            let pixels = std::slice::from_raw_parts(bits.cast::<u8>(), len);
            for row in pixels.chunks_exact(width as usize * 4).skip(y).take(h) {
                for px in row[x * 4..(x + w) * 4].chunks_exact(4) {
                    rgb.extend_from_slice(&[px[2], px[1], px[0]]);
                }
            }
        }
        if !prev.is_invalid() { let _ = SelectObject(dc, prev); }
        let _ = DeleteDC(dc);
        let _ = DeleteObject(bmp.into());
        if !ok {
            return Err("PrintWindow failed".into());
        }
        let mut after = RECT::default();
        if GetWindowRect(hwnd, &mut after).is_err() || after != rect || window_bounds(hwnd)? != *bounds {
            return Err("window moved during capture".into());
        }
    }
    let img = RgbImage::from_raw(w as u32, h as u32, rgb)
        .ok_or_else(|| "screenshot buffer size mismatch".to_string())?;
    let (out_w, out_h) = downscale_dimensions(bounds.width as u32, bounds.height as u32, max_width);
    let final_img = if out_w != w as u32 || out_h != h as u32 {
        image::imageops::resize(&img, out_w, out_h, FilterType::Triangle)
    } else {
        img
    };
    let mut png = Cursor::new(Vec::new());
    final_img
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|e| format!("PNG encoding failed: {e}"))?;
    Ok((out_w, out_h, png.into_inner()))
}

pub fn app_display_name(app: &str) -> String {
    let base = Path::new(app)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(app);
    base.to_string()
}

fn normalize_app_key(app: &str) -> String {
    app_display_name(app).to_ascii_lowercase()
}

fn clip_text(s: &str, max: usize) -> String {
    let cleaned: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.chars().count() <= max {
        cleaned
    } else {
        let mut out: String = cleaned.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// Parses a `+`-separated key chord using Skydive / X11 keysym names and common aliases
/// (e.g., `Control_L+a`, `Ctrl+Shift+P`, `Alt+Tab`, `Return`, `Escape`, `F5`).
pub fn parse_key_chord(chord: &str) -> Result<Vec<VIRTUAL_KEY>, String> {
    let parts: Vec<&str> = chord
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return Err("key is required".to_string());
    }
    parts.into_iter().map(parse_single_key).collect()
}

fn parse_single_key(raw: &str) -> Result<VIRTUAL_KEY, String> {
    let lower = raw.to_ascii_lowercase();
    let vk = match lower.as_str() {
        "ctrl" | "control" => VK_CONTROL,
        "control_l" | "lctrl" => VK_LCONTROL,
        "control_r" | "rctrl" => VK_RCONTROL,
        "alt" | "menu" => VK_MENU,
        "alt_l" | "lalt" => VK_LMENU,
        "alt_r" | "ralt" => VK_RMENU,
        "shift" => VK_SHIFT,
        "shift_l" | "lshift" => VK_LSHIFT,
        "shift_r" | "rshift" => VK_RSHIFT,
        "super" | "super_l" | "win" | "lwin" | "meta" | "meta_l" | "cmd" | "command" => VK_LWIN,
        "super_r" | "rwin" | "meta_r" => VK_RWIN,
        "return" | "enter" | "kp_enter" => VK_RETURN,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "escape" | "esc" => VK_ESCAPE,
        "backspace" | "back" => VK_BACK,
        "delete" | "del" => VK_DELETE,
        "insert" | "ins" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "page_up" | "pageup" | "prior" | "pgup" => VK_PRIOR,
        "page_down" | "pagedown" | "next" | "pgdn" => VK_NEXT,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "caps_lock" | "capslock" => VK_CAPITAL,
        "num_lock" | "numlock" => VK_NUMLOCK,
        "scroll_lock" | "scrolllock" => VK_SCROLL,
        "print" | "printscreen" | "snapshot" => VK_SNAPSHOT,
        "pause" => VK_PAUSE,
        "apps" | "contextmenu" => VK_APPS,
        "f1" => VK_F1,
        "f2" => VK_F2,
        "f3" => VK_F3,
        "f4" => VK_F4,
        "f5" => VK_F5,
        "f6" => VK_F6,
        "f7" => VK_F7,
        "f8" => VK_F8,
        "f9" => VK_F9,
        "f10" => VK_F10,
        "f11" => VK_F11,
        "f12" => VK_F12,
        "period" | "." => VK_OEM_PERIOD,
        "comma" | "," => VK_OEM_COMMA,
        "minus" | "-" => VK_OEM_MINUS,
        "equal" | "plus" | "=" => VK_OEM_PLUS,
        "semicolon" | ";" => VK_OEM_1,
        "slash" | "/" => VK_OEM_2,
        "grave" | "`" => VK_OEM_3,
        "bracketleft" | "[" => VK_OEM_4,
        "backslash" | "\\" => VK_OEM_5,
        "bracketright" | "]" => VK_OEM_6,
        "apostrophe" | "'" => VK_OEM_7,
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_lowercase() {
                VIRTUAL_KEY(b.to_ascii_uppercase() as u16)
            } else if b.is_ascii_digit() {
                VIRTUAL_KEY(b as u16)
            } else {
                return Err(format!("unknown key: {raw}"));
            }
        }
        _ => return Err(format!("unknown key: {raw}")),
    };
    Ok(vk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_skydive_style_key_chords() {
        assert_eq!(
            parse_key_chord("Control_L + Shift_L + period").unwrap(),
            vec![VK_LCONTROL, VK_LSHIFT, VK_OEM_PERIOD]
        );
        assert_eq!(
            parse_key_chord("Ctrl+s").unwrap(),
            vec![VK_CONTROL, VIRTUAL_KEY(b'S' as u16)]
        );
        assert_eq!(parse_key_chord("Alt+Tab").unwrap(), vec![VK_MENU, VK_TAB]);
        assert_eq!(parse_key_chord("Return").unwrap(), vec![VK_RETURN]);
        assert!(parse_key_chord("").is_err());
        assert!(parse_key_chord("NotAKey").is_err());
    }

    #[test]
    fn converts_window_relative_coordinates_and_rect_centers() {
        let b = WindowBounds {
            x: 100,
            y: 50,
            width: 800,
            height: 600,
        };
        assert_eq!(window_to_screen(&b, 25, 40).unwrap(), (125, 90));
        assert_eq!(rect_center(10, 20, 50, 80), Some((30, 50)));
        assert_eq!(rect_center(50, 20, 50, 80), None);
        assert_eq!(rect_center(-1, -1, 0, 0), Some((-1, -1)));
        assert_eq!(downscale_dimensions(2048, 1024, 1024), (1024, 512));
        assert_eq!(downscale_dimensions(800, 600, 1024), (800, 600));
    }

    #[test]
    fn resolves_launch_targets_only_from_safe_discovered_apps() {
        let installed = vec![
            (
                "Visual Studio Code".to_string(),
                r"C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe".to_string(),
            ),
            ("Notepad".to_string(), r"C:\Windows\notepad.exe".to_string()),
            (
                "Windows PowerShell".to_string(),
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".to_string(),
            ),
            (
                "Bad Script".to_string(),
                r"C:\Temp\evil.vbs".to_string(),
            ),
        ];
        assert_eq!(
            resolve_launch_target("notepad", &installed).unwrap(),
            r"C:\Windows\notepad.exe"
        );
        assert_eq!(
            resolve_launch_target("Studio Code", &installed).unwrap(),
            r"C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe"
        );
        assert!(resolve_launch_target(".exe", &installed).is_err());
        assert!(resolve_launch_target("powershell", &installed).is_err());
        assert!(resolve_launch_target("cmd", &installed).is_err());
        assert!(resolve_launch_target("Bad Script", &installed).is_err());
        assert!(resolve_launch_target(r"\\attacker\share\x.exe", &installed).is_err());
        assert!(resolve_launch_target(r"\\?\C:\Windows\notepad.exe", &installed).is_err());
        assert!(resolve_launch_target("notepad\nwhoami", &installed).is_err());
        assert!(resolve_launch_target("unknownapp", &installed).is_err());
    }

    #[test]
    fn blocks_shortcut_pointing_to_cmd_and_allows_shortcut_pointing_to_notepad() {
        use windows::core::Interface;
        let root = std::env::temp_dir().join(format!("relie-lnk-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        let make_lnk = |name: &str, target: &str| -> String {
            let p = root.join(name);
            let p_str = p.to_string_lossy().to_string();
            let p_wide: Vec<u16> = p_str.encode_utf16().chain(Some(0)).collect();
            let t_wide: Vec<u16> = target.encode_utf16().chain(Some(0)).collect();
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let link: IShellLinkW =
                    CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
                link.SetPath(PCWSTR(t_wide.as_ptr())).unwrap();
                let persist: IPersistFile = link.cast().unwrap();
                persist.Save(PCWSTR(p_wide.as_ptr()), true).unwrap();
            }
            p_str
        };

        let cmd_lnk = make_lnk("Command Prompt.lnk", r"C:\Windows\System32\cmd.exe");
        let ise_lnk = make_lnk(
            "Windows PowerShell ISE.lnk",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell_ise.exe",
        );
        let idle_lnk = make_lnk("IDLE (Python 3.12).lnk", r"C:\Python312\pythonw.exe");
        let node_lnk = make_lnk("Node.js.lnk", r"C:\Program Files\nodejs\node.exe");
        let git_cmd_lnk = make_lnk("Git CMD.lnk", r"C:\Program Files\Git\git-cmd.exe");
        let notepad_lnk = make_lnk("Friendly Pad.lnk", r"C:\Windows\notepad.exe");
        let installed = vec![
            ("Command Prompt".to_string(), cmd_lnk.clone()),
            ("Windows PowerShell ISE".to_string(), ise_lnk.clone()),
            ("IDLE (Python 3.12)".to_string(), idle_lnk.clone()),
            ("Node.js".to_string(), node_lnk.clone()),
            ("Git CMD".to_string(), git_cmd_lnk.clone()),
            ("Friendly Pad".to_string(), notepad_lnk.clone()),
        ];

        assert!(
            resolve_launch_target("Command Prompt", &installed).is_err(),
            "shortcut pointing to cmd.exe must be blocked"
        );
        assert!(
            resolve_launch_target("PowerShell ISE", &installed).is_err(),
            "shortcut pointing to powershell_ise.exe must be blocked"
        );
        assert!(
            resolve_launch_target("IDLE", &installed).is_err(),
            "shortcut pointing to pythonw.exe must be blocked"
        );
        assert!(
            resolve_launch_target("Node.js", &installed).is_err(),
            "shortcut pointing to node.exe must be blocked"
        );
        assert!(
            resolve_launch_target("Git CMD", &installed).is_err(),
            "shortcut pointing to git-cmd.exe must be blocked"
        );
        assert_eq!(
            resolve_launch_target("Friendly Pad", &installed).unwrap(),
            notepad_lnk
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn enumerates_live_windows_without_panicking() {
        let engine = WindowsEngine::new();
        let _ = engine.list_windows();
    }

    #[test]
    fn scoped_dpi_awareness_enables_per_monitor_and_restores_previous_context() {
        use windows::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_UNAWARE;
        // Run on a dedicated thread so we can safely verify transition from DPI-unaware
        // to per-monitor DPI aware and restoration on Drop without affecting other tests.
        let handle = thread::spawn(|| unsafe {
            let orig = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE);
            assert!(!orig.0.is_null(), "test thread should enter DPI-unaware mode");
            assert!(
                !is_thread_per_monitor_dpi_aware(),
                "thread should start DPI-unaware"
            );

            {
                let _guard = ScopedThreadDpiAwareness::enter().unwrap();
                assert!(
                    is_thread_per_monitor_dpi_aware(),
                    "guard must enable per-monitor DPI awareness"
                );
                {
                    let _nested = ScopedThreadDpiAwareness::enter().unwrap();
                    assert!(is_thread_per_monitor_dpi_aware());
                }
                assert!(
                    is_thread_per_monitor_dpi_aware(),
                    "nested guard drop must keep outer per-monitor DPI awareness active"
                );
            }

            let restored = GetThreadDpiAwarenessContext();
            assert!(
                AreDpiAwarenessContextsEqual(restored, DPI_AWARENESS_CONTEXT_UNAWARE).as_bool(),
                "dropping guard must restore previous DPI awareness context"
            );
            let _ = SetThreadDpiAwarenessContext(orig);
        });
        handle.join().expect("dpi awareness test thread panicked");
    }

    #[test]
    fn click_positioning_failure_aborts_before_sending_input() {
        let mut clicked = 0usize;
        let res = perform_mouse_clicks_with(
            725,
            475,
            MouseButtonKind::Left,
            2,
            |_, _| Err("SetCursorPos failed".to_string()),
            |_| {
                clicked += 1;
                Ok(())
            },
            || {},
        );
        assert!(res.is_err());
        assert_eq!(clicked, 0, "must not click when positioning fails");
    }

    #[test]
    fn scroll_positioning_failure_aborts_before_sending_wheel_input() {
        let mut wheel_calls = 0usize;
        let res = perform_scroll_with(
            725,
            475,
            0,
            3,
            |_, _| Err("SetCursorPos failed".to_string()),
            |_| {
                wheel_calls += 1;
                Ok(())
            },
        );
        assert!(res.is_err());
        assert_eq!(wheel_calls, 0, "must not send wheel input when positioning fails");
    }

    #[test]
    fn drag_initial_positioning_failure_aborts_without_press_or_release() {
        let mut down_calls = 0usize;
        let mut up_calls = 0usize;
        let res = perform_drag_with(
            100,
            100,
            200,
            200,
            |_, _, _| Err("SetCursorPos failed".to_string()),
            || {
                down_calls += 1;
                Ok(())
            },
            || {
                up_calls += 1;
                Ok(())
            },
            || {},
        );
        assert!(res.is_err());
        assert_eq!(down_calls, 0, "must not press mouse button on initial move failure");
        assert_eq!(up_calls, 0, "must not send mouse-up if button was never pressed");
    }

    #[test]
    fn drag_mid_step_failure_always_sends_mouse_up_and_propagates_error() {
        let mut moves = 0usize;
        let mut down_calls = 0usize;
        let mut up_calls = 0usize;
        let res = perform_drag_with(
            100,
            100,
            200,
            200,
            |_, _, is_start| {
                moves += 1;
                if !is_start && moves == 4 {
                    Err("SetCursorPos failed mid-drag".to_string())
                } else {
                    Ok(())
                }
            },
            || {
                down_calls += 1;
                Ok(())
            },
            || {
                up_calls += 1;
                Ok(())
            },
            || {},
        );
        assert!(res.is_err());
        assert_eq!(down_calls, 1);
        assert_eq!(up_calls, 1, "mouse-up MUST be sent when drag fails mid-step");
    }

    #[test]
    fn drag_success_moves_through_all_steps_and_releases() {
        let mut coords = Vec::new();
        let mut down_calls = 0usize;
        let mut up_calls = 0usize;
        let res = perform_drag_with(
            300,
            200,
            400,
            300,
            |x, y, _| {
                coords.push((x, y));
                Ok(())
            },
            || {
                down_calls += 1;
                Ok(())
            },
            || {
                up_calls += 1;
                Ok(())
            },
            || {},
        );
        assert!(res.is_ok());
        assert_eq!(down_calls, 1);
        assert_eq!(up_calls, 1);
        assert_eq!(coords.first(), Some(&(300, 200)));
        assert_eq!(coords.last(), Some(&(400, 300)));
        assert_eq!(coords.len(), (DRAG_STEPS as usize) + 1);
    }

    #[test]
    fn hwnd_target_matching_scopes_focused_element_to_target_root_only() {
        let target = HWND(0x1000 as *mut _);
        let child = HWND(0x1001 as *mut _);
        let foreign = HWND(0x2000 as *mut _);
        let foreign_child = HWND(0x2001 as *mut _);
        let root_of = |h: HWND| match h.0 as usize {
            0x1000 | 0x1001 => target,
            0x2000 | 0x2001 => foreign,
            _ => HWND(std::ptr::null_mut()),
        };

        assert!(hwnd_matches_target_with(target, target, root_of));
        assert!(hwnd_matches_target_with(child, target, root_of));
        assert!(!hwnd_matches_target_with(foreign, target, root_of));
        assert!(!hwnd_matches_target_with(foreign_child, target, root_of));
        assert!(!hwnd_matches_target_with(
            HWND(std::ptr::null_mut()),
            target,
            root_of
        ));
    }

    #[test]
    fn window_action_readback_verifies_minimize_maximize_restore_and_timeouts() {
        let normal = WindowVisibilityState {
            exists: true,
            minimized: false,
            maximized: false,
        };
        let minimized = WindowVisibilityState {
            exists: true,
            minimized: true,
            maximized: false,
        };
        let maximized = WindowVisibilityState {
            exists: true,
            minimized: false,
            maximized: true,
        };

        // Minimize succeeds after delayed transition.
        let mut polls = 0usize;
        assert!(verify_window_action_readback(
            42,
            WindowAction::Minimize,
            normal,
            Duration::from_millis(50),
            Duration::from_millis(1),
            || {
                polls += 1;
                if polls >= 3 { minimized } else { normal }
            },
            thread::sleep,
        )
        .is_ok());

        // Minimize fails when window refuses to minimize.
        assert!(verify_window_action_readback(
            42,
            WindowAction::Minimize,
            normal,
            Duration::from_millis(10),
            Duration::from_millis(2),
            || normal,
            thread::sleep,
        )
        .is_err());

        // Maximize succeeds when zoomed becomes true.
        assert!(verify_window_action_readback(
            42,
            WindowAction::Maximize,
            normal,
            Duration::from_millis(20),
            Duration::from_millis(1),
            || maximized,
            thread::sleep,
        )
        .is_ok());

        // Maximize fails when window stays un-maximized.
        assert!(verify_window_action_readback(
            42,
            WindowAction::Maximize,
            normal,
            Duration::from_millis(10),
            Duration::from_millis(2),
            || normal,
            thread::sleep,
        )
        .is_err());

        // Restore from minimized succeeds when no longer iconic (even if restored to maximized).
        assert!(verify_window_action_readback(
            42,
            WindowAction::Restore,
            minimized,
            Duration::from_millis(20),
            Duration::from_millis(1),
            || maximized,
            thread::sleep,
        )
        .is_ok());

        // Restore from maximized requires leaving maximized state.
        assert!(verify_window_action_readback(
            42,
            WindowAction::Restore,
            maximized,
            Duration::from_millis(10),
            Duration::from_millis(2),
            || maximized,
            thread::sleep,
        )
        .is_err());
        assert!(verify_window_action_readback(
            42,
            WindowAction::Restore,
            maximized,
            Duration::from_millis(20),
            Duration::from_millis(1),
            || normal,
            thread::sleep,
        )
        .is_ok());
    }

    #[test]
    fn window_close_propagates_post_failure_and_evicts_elements_only_after_confirmed_close() {
        let open = WindowVisibilityState {
            exists: true,
            minimized: false,
            maximized: false,
        };
        let closed = WindowVisibilityState {
            exists: false,
            minimized: false,
            maximized: false,
        };

        // 1. WM_CLOSE PostMessageW failure propagates and keeps cached elements.
        let mut cache: HashMap<u64, Vec<&str>> = HashMap::from([(99, vec!["btn"])]);
        let post_err = close_window_with(
            &mut cache,
            99,
            Duration::from_millis(15),
            Duration::from_millis(2),
            || Err("WM_CLOSE denied".to_string()),
            || open,
            thread::sleep,
        );
        assert!(post_err.is_err());
        assert!(cache.contains_key(&99), "elements must not be evicted on WM_CLOSE error");

        // 2. Window refuses to close (e.g. unsaved prompt): bounded timeout error & cache preserved.
        let start = Instant::now();
        let timeout_err = close_window_with(
            &mut cache,
            99,
            Duration::from_millis(15),
            Duration::from_millis(2),
            || Ok(()),
            || open,
            thread::sleep,
        );
        assert!(timeout_err.is_err());
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "close verification must remain bounded"
        );
        assert!(
            cache.contains_key(&99),
            "elements must not be evicted while window is still open"
        );

        // 3. Window actually closes: succeeds and evicts cached elements.
        let mut polls = 0usize;
        let ok = close_window_with(
            &mut cache,
            99,
            Duration::from_millis(50),
            Duration::from_millis(1),
            || Ok(()),
            || {
                polls += 1;
                if polls >= 2 { closed } else { open }
            },
            thread::sleep,
        );
        assert!(ok.is_ok());
        assert!(
            !cache.contains_key(&99),
            "elements must be evicted once close is confirmed"
        );
    }

    #[test]
    fn capture_crops_invisible_borders_on_negative_monitor_and_rejects_oversize() {
        let rect = RECT { left: -1008, top: -8, right: 8, bottom: 608 };
        let frame = WindowBounds { x: -1000, y: 0, width: 1000, height: 600 };
        assert_eq!(capture_layout(rect, &frame).unwrap(), (1016, 616, 8, 8));
        for bad in [RECT { right: 8000, ..rect }, RECT { bottom: 5000, ..rect },
                    RECT { left: -999, ..rect }, RECT { right: -1, ..rect },
                    RECT { left: i32::MIN, ..rect }] {
            assert!(capture_layout(bad, &frame).is_err());
        }
    }

    #[test]
    fn timed_out_capture_holds_slot_until_worker_exits() {
        static BUSY: AtomicBool = AtomicBool::new(false);
        let (tx, rx) = mpsc::channel();
        let result = bounded_capture(&BUSY, Duration::from_millis(20), move || {
            rx.recv_timeout(Duration::from_secs(2)).map_err(|e| e.to_string())
        });
        assert!(result.is_err());
        assert!(bounded_capture(&BUSY, Duration::from_secs(1), || Ok(())).unwrap_err().contains("busy"));
        tx.send(()).unwrap();
    }

    #[test]
    fn rejects_outside_points_clipped_cursor_and_overlays() {
        let b = WindowBounds { x: -100, y: 10, width: 100, height: 80 };
        assert_eq!(window_to_screen(&b, 99, 79).unwrap(), (-1, 89));
        for (x, y) in [(-1, 0), (0, -1), (100, 0), (0, 80)] {
            assert!(window_to_screen(&b, x, y).is_err());
        }
        let hwnd = HWND(1usize as _);
        let p = POINT { x: -1, y: 89 };
        assert!(check_pointer(hwnd, (-1, 89), p, hwnd).is_ok());
        assert!(check_pointer(hwnd, (-2, 89), p, hwnd).is_err());
        assert!(check_pointer(hwnd, (-1, 89), p, HWND(2usize as _)).is_err());
        assert!(check_pointer(hwnd, (-1, 89), p, HWND::default()).is_err());
    }

    #[test]
    fn screenshot_result_preserves_window_bounds_dimensions_and_data_url_fields() {
        let shot = ScreenshotResult {
            window: WindowInfo {
                id: 1234,
                app: r"C:\Apps\Demo.exe".to_string(),
                title: "Demo".to_string(),
                minimized: false,
                maximized: false,
                bounds: WindowBounds {
                    x: 300,
                    y: 200,
                    width: 1000,
                    height: 625,
                },
            },
            width: 1000,
            height: 625,
            data_url: "data:image/png;base64,AAAA".to_string(),
        };
        let val = serde_json::to_value(&shot).unwrap();
        assert_eq!(val["window"]["bounds"]["x"], 300);
        assert_eq!(val["window"]["bounds"]["y"], 200);
        assert_eq!(val["window"]["bounds"]["width"], 1000);
        assert_eq!(val["window"]["bounds"]["height"], 625);
        assert_eq!(val["width"], 1000);
        assert_eq!(val["height"], 625);
        assert_eq!(val["data_url"], "data:image/png;base64,AAAA");
        assert_eq!(window_to_screen(&shot.window.bounds, 425, 275).unwrap(), (725, 475));
    }
}
