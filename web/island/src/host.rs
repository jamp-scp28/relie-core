//! Desktop actions the Island runs for the server ("host" surface).
//!
//! A web page cannot raise its own browser window, so after the brain drives
//! Relie Web the server asks the Island to bring it forward: restore and focus
//! the browser window showing Relie, or open Relie Web if no such window exists.

use windows::{
    core::{BOOL, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM},
        System::Threading::{AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId},
        UI::{
            Shell::ShellExecuteW,
            WindowsAndMessaging::{
                BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowTextW,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow,
                SW_RESTORE, SW_SHOWNORMAL,
            },
        },
    },
};

/// True for a browser window whose active tab is Relie Web (page title "Relie").
/// Browsers append their name: "Relie - Google Chrome", "Relie — Mozilla Firefox",
/// "Relie and 2 more pages - Microsoft Edge". "Relie Island" or "relie-core" don't match.
pub fn is_relie_web_title(title: &str) -> bool {
    let Some(rest) = title.strip_prefix("Relie") else { return false };
    rest.is_empty()
        || rest.starts_with(" - ")
        || rest.starts_with(" — ")
        || rest.starts_with(" – ")
        || rest.starts_with(" and ")
}

/// Only a hash made of a goal number or a session id is passed to the URL.
pub fn safe_hash(hash: &str) -> &str {
    let ok = |v: &str| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    match hash.split_once('=') {
        Some(("#g", v)) | Some(("#s", v)) if ok(v) => hash,
        _ => "",
    }
}

struct Search {
    own_pid: u32,
    found: Option<HWND>,
}

unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
    let search = &mut *(data.0 as *mut Search);
    if !IsWindowVisible(hwnd).as_bool() {
        return true.into();
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == search.own_pid {
        return true.into();
    }
    let mut buf = [0u16; 256];
    let len = GetWindowTextW(hwnd, &mut buf);
    if len > 0 && is_relie_web_title(&String::from_utf16_lossy(&buf[..len as usize])) {
        search.found = Some(hwnd);
        return false.into();
    }
    true.into()
}

fn find_relie_window() -> Option<HWND> {
    let mut search = Search { own_pid: unsafe { GetCurrentProcessId() }, found: None };
    unsafe {
        // EnumWindows reports an error when the callback stops early; that is our "found".
        let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}

fn focus(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if SetForegroundWindow(hwnd).as_bool() {
            return;
        }
        // Windows only lets the foreground thread hand focus over; borrow its input queue briefly.
        let front = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let me = GetCurrentThreadId();
        let attached = front != 0 && front != me && AttachThreadInput(me, front, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(me, front, false);
        }
    }
}

fn open_url(url: &str) {
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, target) = (wide("open"), wide(url));
    unsafe {
        ShellExecuteW(None, PCWSTR(verb.as_ptr()), PCWSTR(target.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
}

/// Brings Relie Web forward, opening it at `hash` when no Relie window exists.
/// Runs on its own thread so window calls never stall the network loop.
pub fn show_web(port: u16, token: String, hash: String) {
    std::thread::spawn(move || match find_relie_window() {
        Some(hwnd) => focus(hwnd),
        None => open_url(&web_url(port, &token, &hash)),
    });
}

/// `?t=` is the server's one-time login parameter; it sets the session cookie
/// and the page removes it from the address bar.
pub fn web_url(port: u16, token: &str, hash: &str) -> String {
    format!("http://127.0.0.1:{port}/?t={token}{}", safe_hash(hash))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_relie_web_browser_titles() {
        for title in ["Relie", "Relie - Google Chrome", "Relie — Mozilla Firefox", "Relie and 2 more pages - Microsoft Edge"] {
            assert!(is_relie_web_title(title), "{title}");
        }
        for title in ["Relie Island", "relie-core - Visual Studio Code", "Relief map - Chrome", "My Relie - Chrome", ""] {
            assert!(!is_relie_web_title(title), "{title}");
        }
    }

    #[test]
    fn opens_with_the_login_parameter_the_server_reads() {
        assert_eq!(web_url(4317, "abc", "#g=179"), "http://127.0.0.1:4317/?t=abc#g=179");
        assert_eq!(web_url(4317, "abc", "#x=1"), "http://127.0.0.1:4317/?t=abc");
    }

    #[test]
    fn url_hash_is_a_goal_or_session_only() {
        assert_eq!(safe_hash("#g=179"), "#g=179");
        assert_eq!(safe_hash("#s=sess-5c03_a"), "#s=sess-5c03_a");
        for bad in ["", "#g=", "#x=1", "#s=a&token=x", "#s=../x", "javascript:alert(1)"] {
            assert_eq!(safe_hash(bad), "", "{bad}");
        }
    }
}
