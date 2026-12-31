//! Named-pipe JSON-RPC 2.0 host server modeled on Skydive's `\\.\pipe\codex-skydive-*`
//! transport: 4-byte little-endian length prefix followed by UTF-8 JSON-RPC 2.0.
//!
//! Security hardening:
//! - Cryptographically random pipe name (`BCryptGenRandom`) and per-launch auth token.
//! - First pipe instance created with `FILE_FLAG_FIRST_PIPE_INSTANCE`,
//!   `PIPE_REJECT_REMOTE_CLIENTS`, and a current-user SID DACL (`D:P(A;;GA;;;<user-sid>)`)
//!   BEFORE writing `<workspace>/.relie-core/island-host.json`.
//! - Next pipe instance is created before closing the previous one so the pipe name
//!   never disappears between requests.
//! - Disconnects immediately on failed auth and never blocks UI shutdown indefinitely.

use crate::windows_ops::{
    is_thread_per_monitor_dpi_aware, MouseButtonKind, ScopedThreadDpiAwareness, WindowAction,
    WindowsEngine,
};
use serde_json::{json, Value};
use std::{
    mem::size_of,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{
            CloseHandle, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SDDL_REVISION_1,
            },
            Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG},
            GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
            TOKEN_QUERY, TOKEN_USER,
        },
        Storage::FileSystem::{
            CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL,
            FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_NONE,
            OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
        },
        System::{
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
                PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
            },
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
    },
};

pub const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const PIPE_BUF_SIZE: u32 = 64 * 1024;
const SHUTDOWN_JOIN_TIMEOUT: Duration = Duration::from_millis(250);

/// Owner-only protected DACL: only the creating user can open the pipe.
const OWNER_ONLY_SDDL: &str = "D:P(A;;GA;;;OW)";

pub struct HostPipeServer {
    stop: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    #[cfg_attr(not(test), allow(dead_code))]
    worker_dpi_aware: Arc<AtomicBool>,
    pipe_name: String,
    descriptor_path: Option<PathBuf>,
    pid: u32,
    worker: Option<JoinHandle<()>>,
}

impl HostPipeServer {
    /// Starts the named-pipe server for `workspace` and publishes `.relie-core/island-host.json`
    /// only after the first pipe instance is bound.
    pub fn start(workspace: &Path) -> Option<Self> {
        let pid = std::process::id();
        let suffix = random_hex(16)?;
        let pipe_name = format!(r"\\.\pipe\relie-island-{suffix}");
        let token = random_hex(32)?;
        let descriptor_path = workspace.join(".relie-core").join("island-host.json");
        let server = Self::start_named(pipe_name.clone(), token.clone(), Some(descriptor_path.clone()), pid)?;
        if write_descriptor(&descriptor_path, pid, &pipe_name, &token).is_err() {
            let mut s = server;
            s.shutdown();
            return None;
        }
        Some(server)
    }

    fn start_named(
        pipe_name: String,
        token: String,
        descriptor_path: Option<PathBuf>,
        pid: u32,
    ) -> Option<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let worker_dpi_aware = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let done_flag = done.clone();
        let dpi_flag = worker_dpi_aware.clone();
        let pipe_for_thread = pipe_name.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<bool>(1);
        let worker = thread::Builder::new()
            .name("relie-host-pipe".into())
            .spawn(move || {
                serve_loop(&pipe_for_thread, &token, &stop_flag, &dpi_flag, ready_tx);
                done_flag.store(true, Ordering::SeqCst);
            })
            .ok()?;
        // Wait until the first pipe instance is actually created before returning.
        if ready_rx.recv_timeout(Duration::from_secs(2)).ok() != Some(true) {
            stop.store(true, Ordering::SeqCst);
            return None;
        }
        Some(Self {
            stop,
            done,
            worker_dpi_aware,
            pipe_name,
            descriptor_path,
            pid,
            worker: Some(worker),
        })
    }

    pub fn shutdown(&mut self) {
        if let Some(path) = self.descriptor_path.take() {
            remove_descriptor_if_owned(&path, self.pid);
        }
        self.stop.store(true, Ordering::SeqCst);
        wake_pipe(&self.pipe_name);
        // Bounded wait so a stuck UIA call or misbehaving client never freezes UI quit.
        if let Some(worker) = self.worker.take() {
            let start = std::time::Instant::now();
            while !self.done.load(Ordering::SeqCst) && start.elapsed() < SHUTDOWN_JOIN_TIMEOUT {
                thread::sleep(Duration::from_millis(10));
            }
            if self.done.load(Ordering::SeqCst) {
                let _ = worker.join();
            }
        }
    }
}

impl Drop for HostPipeServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn random_hex(num_bytes: usize) -> Option<String> {
    let mut bytes = vec![0u8; num_bytes];
    unsafe {
        BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
            .ok()
            .ok()?;
    }
    let mut hex = String::with_capacity(num_bytes * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Some(hex)
}

fn write_descriptor(path: &Path, pid: u32, pipe: &str, token: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.tmp.{pid}"));
    let body = serde_json::to_string_pretty(&json!({
        "pid": pid,
        "pipe": pipe,
        "token": token,
    }))?;
    std::fs::write(&tmp, format!("{body}\n"))?;
    let _ = std::fs::remove_file(path);
    std::fs::rename(&tmp, path)
}

fn remove_descriptor_if_owned(path: &Path, pid: u32) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
        if val["pid"].as_u64() == Some(pid as u64) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn wake_pipe(pipe_name: &str) {
    let wide = to_wide(pipe_name);
    unsafe {
        if let Ok(h) = CreateFileW(
            PCWSTR(wide.as_ptr()),
            (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        ) {
            if h != INVALID_HANDLE_VALUE {
                let _ = CloseHandle(h);
            }
        }
    }
}

fn current_user_dacl_sddl() -> String {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return OWNER_ONLY_SDDL.to_string();
        }
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        let mut sddl = OWNER_ONLY_SDDL.to_string();
        if needed > 0 {
            let mut buf = vec![0u8; needed as usize];
            if GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut _),
                needed,
                &mut needed,
            )
            .is_ok()
            {
                let user = &*(buf.as_ptr() as *const TOKEN_USER);
                let mut sid_pwstr = windows::core::PWSTR::null();
                if ConvertSidToStringSidW(user.User.Sid, &mut sid_pwstr).is_ok()
                    && !sid_pwstr.is_null()
                {
                    if let Ok(sid_str) = sid_pwstr.to_string() {
                        sddl = format!("D:P(A;;GA;;;{sid_str})");
                    }
                    let _ = LocalFree(Some(HLOCAL(sid_pwstr.0 as *mut _)));
                }
            }
        }
        let _ = CloseHandle(token);
        sddl
    }
}

fn create_pipe_instance(wide_name: &[u16], first: bool) -> HANDLE {
    let open_mode = if first {
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        PIPE_ACCESS_DUPLEX
    };
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    let sddl_str = current_user_dacl_sddl();
    let sddl = to_wide(&sddl_str);
    let mut sd = PSECURITY_DESCRIPTOR::default();
    let has_sd = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .is_ok()
    };
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: false.into(),
    };
    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(wide_name.as_ptr()),
            open_mode,
            pipe_mode,
            4,
            PIPE_BUF_SIZE,
            PIPE_BUF_SIZE,
            0,
            if has_sd { Some(&sa) } else { None },
        )
    };
    if has_sd && !sd.0.is_null() {
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
    }
    handle
}

fn serve_loop(
    pipe_name: &str,
    token: &str,
    stop: &AtomicBool,
    worker_dpi_aware: &AtomicBool,
    ready: mpsc::SyncSender<bool>,
) {
    let Ok(_dpi_guard) = ScopedThreadDpiAwareness::enter() else {
        let _ = ready.send(false);
        return;
    };
    worker_dpi_aware.store(is_thread_per_monitor_dpi_aware(), Ordering::SeqCst);
    let mut engine = WindowsEngine::new();
    let wide = to_wide(pipe_name);
    let mut current = create_pipe_instance(&wide, true);
    if current == INVALID_HANDLE_VALUE {
        let _ = ready.send(false);
        return;
    }
    let _ = ready.send(true);

    while !stop.load(Ordering::SeqCst) {
        let connected = match unsafe { ConnectNamedPipe(current, None) } {
            Ok(()) => true,
            Err(err) => err.code() == ERROR_PIPE_CONNECTED.to_hresult(),
        };
        // Pre-create the next pipe instance BEFORE closing the current one so the
        // pipe name never disappears between requests.
        let next = if !stop.load(Ordering::SeqCst) {
            create_pipe_instance(&wide, false)
        } else {
            INVALID_HANDLE_VALUE
        };

        if connected && !stop.load(Ordering::SeqCst) {
            handle_client(current, &mut engine, token, stop);
        }
        unsafe {
            let _ = DisconnectNamedPipe(current);
            let _ = CloseHandle(current);
        }
        if next == INVALID_HANDLE_VALUE {
            break;
        }
        current = next;
    }

    if current != INVALID_HANDLE_VALUE {
        unsafe {
            let _ = CloseHandle(current);
        }
    }
}

fn handle_client(handle: HANDLE, engine: &mut WindowsEngine, token: &str, stop: &AtomicBool) {
    // Handle one request per connection (matching the Node client) or sequential requests
    // until EOF; disconnect immediately on the first auth failure.
    while !stop.load(Ordering::SeqCst) {
        let Ok(payload) = read_pipe_frame(handle) else {
            break;
        };
        let (response, authorized) = handle_jsonrpc_bytes(&payload, engine, token);
        if write_pipe_frame(handle, &response).is_err() || !authorized {
            break;
        }
    }
}

fn read_exact_pipe(handle: HANDLE, buf: &mut [u8]) -> Result<(), ()> {
    let mut offset = 0;
    while offset < buf.len() {
        let mut read = 0u32;
        let ok = unsafe { ReadFile(handle, Some(&mut buf[offset..]), Some(&mut read), None) }.is_ok();
        if !ok || read == 0 {
            return Err(());
        }
        offset += read as usize;
    }
    Ok(())
}

fn write_all_pipe(handle: HANDLE, buf: &[u8]) -> Result<(), ()> {
    let mut offset = 0;
    while offset < buf.len() {
        let mut written = 0u32;
        let ok = unsafe { WriteFile(handle, Some(&buf[offset..]), Some(&mut written), None) }.is_ok();
        if !ok || written == 0 {
            return Err(());
        }
        offset += written as usize;
    }
    Ok(())
}

fn read_pipe_frame(handle: HANDLE) -> Result<Vec<u8>, ()> {
    let mut hdr = [0u8; 4];
    read_exact_pipe(handle, &mut hdr)?;
    let len = u32::from_le_bytes(hdr) as usize;
    if len == 0 || len > MAX_REQUEST_BYTES {
        return Err(());
    }
    let mut buf = vec![0u8; len];
    read_exact_pipe(handle, &mut buf)?;
    Ok(buf)
}

fn write_pipe_frame(handle: HANDLE, payload: &[u8]) -> Result<(), ()> {
    let frame = encode_frame(payload).map_err(|_| ())?;
    write_all_pipe(handle, &frame)
}

/// Encodes a 4-byte little-endian length-prefixed frame (matching Skydive's native pipe framing).
pub fn encode_frame(payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_RESPONSE_BYTES {
        return Err(format!("frame too large: {}", payload.len()));
    }
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Decodes one 4-byte little-endian length-prefixed frame from a buffer.
#[cfg(test)]
pub fn decode_frame(buf: &[u8]) -> Result<Option<(&[u8], usize)>, String> {
    if buf.len() < 4 {
        return Ok(None);
    }
    let len = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    if len > MAX_RESPONSE_BYTES {
        return Err(format!("frame exceeds limit: {len}"));
    }
    if buf.len() < 4 + len {
        return Ok(None);
    }
    Ok(Some((&buf[4..4 + len], 4 + len)))
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn rpc_ok(id: Value, result: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    }))
    .unwrap_or_default()
}

fn rpc_err(id: Value, code: i32, message: impl Into<String>) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() },
    }))
    .unwrap_or_default()
}

pub fn handle_jsonrpc_bytes(
    payload: &[u8],
    engine: &mut WindowsEngine,
    expected_token: &str,
) -> (Vec<u8>, bool) {
    let req: Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(_) => return (rpc_err(Value::Null, -32700, "invalid JSON"), false),
    };
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let supplied_token = req["token"]
        .as_str()
        .or_else(|| req["params"]["token"].as_str())
        .unwrap_or("");
    if !constant_time_eq(supplied_token, expected_token) {
        return (rpc_err(id, -32001, "unauthorized"), false);
    }
    let Some(method) = req["method"].as_str() else {
        return (rpc_err(id, -32600, "method is required"), true);
    };
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
    let bytes = match dispatch_method(engine, method, &params) {
        Ok(result) => rpc_ok(id, result),
        Err(msg) => rpc_err(id, -32000, msg),
    };
    (bytes, true)
}

fn optional_window_id(params: &Value) -> Result<Option<u64>, String> {
    let fields = params.as_object().ok_or("expected window parameters")?;
    let mut target = None;
    for key in ["window", "id", "window_id"] {
        let Some(value) = fields.get(key) else { continue };
        let raw = if key == "window" { &value["id"] } else { value };
        let id = raw.as_u64().filter(|v| (1..=u32::MAX as u64).contains(v))
            .ok_or("invalid window id")?;
        if target.is_some_and(|previous| previous != id) {
            return Err("conflicting window ids".into());
        }
        target = Some(id);
    }
    Ok(target)
}

fn extract_window_id(params: &Value) -> Result<u64, String> {
    optional_window_id(params)?.ok_or_else(|| "window.id is required".to_string())
}

fn req_i32(params: &Value, key: &str) -> Result<i32, String> {
    params[key]
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
        .ok_or_else(|| format!("{key} must be an integer"))
}

fn dispatch_method(engine: &mut WindowsEngine, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "ping" => Ok(json!({ "ok": true, "pid": std::process::id() })),
        "list_windows" => Ok(json!(engine.list_windows())),
        "get_window" => {
            let id = extract_window_id(params)?;
            Ok(json!(engine.get_window(id)?))
        }
        "list_apps" => Ok(json!(engine.list_apps())),
        "launch_app" => {
            let app = params["app"].as_str().ok_or("app is required")?;
            let target = engine.launch_app(app)?;
            Ok(json!({ "launched": true, "target": target }))
        }
        "activate_window" => {
            let id = extract_window_id(params)?;
            Ok(json!({ "window": engine.activate_window(id)? }))
        }
        "window_action" => {
            let id = extract_window_id(params)?;
            let action = WindowAction::parse(params["action"].as_str().unwrap_or(""))?;
            engine.window_action(id, action)?;
            Ok(json!({ "ok": true }))
        }
        "get_window_state" => {
            let id = extract_window_id(params)?;
            let include_text = params["include_text"].as_bool().unwrap_or(true);
            Ok(json!(engine.get_window_state(id, include_text)?))
        }
        "capture_screenshot" => {
            let id = optional_window_id(params)?;
            Ok(json!(engine.capture_window_screenshot(id)?))
        }
        "click_element" => {
            let id = extract_window_id(params)?;
            let idx = params["element_index"]
                .as_u64()
                .ok_or("element_index is required")? as usize;
            let button = MouseButtonKind::parse(params["mouse_button"].as_str())?;
            let count = params["click_count"].as_u64().unwrap_or(1) as u32;
            engine.click_element(id, idx, button, count)?;
            Ok(json!({ "ok": true }))
        }
        "click" => {
            let id = extract_window_id(params)?;
            let button = MouseButtonKind::parse(params["mouse_button"].as_str())?;
            let count = params["click_count"].as_u64().unwrap_or(1) as u32;
            if let Some(idx) = params["element_index"].as_u64() {
                engine.click_element(id, idx as usize, button, count)?;
            } else {
                let x = req_i32(params, "x")?;
                let y = req_i32(params, "y")?;
                engine.click_point(id, x, y, button, count)?;
            }
            Ok(json!({ "ok": true }))
        }
        "set_value" => {
            let id = extract_window_id(params)?;
            let idx = params["element_index"]
                .as_u64()
                .ok_or("element_index is required")? as usize;
            let value = params["value"].as_str().ok_or("value is required")?;
            engine.set_value(id, idx, value)?;
            Ok(json!({ "ok": true }))
        }
        "perform_secondary_action" => {
            let id = extract_window_id(params)?;
            let idx = params["element_index"]
                .as_u64()
                .ok_or("element_index is required")? as usize;
            let action = params["action"].as_str().ok_or("action is required")?;
            engine.perform_secondary_action(id, idx, action)?;
            Ok(json!({ "ok": true }))
        }
        "type_text" => {
            let id = extract_window_id(params)?;
            let text = params["text"].as_str().ok_or("text is required")?;
            engine.type_text(id, text)?;
            Ok(json!({ "ok": true }))
        }
        "press_key" => {
            let id = extract_window_id(params)?;
            let key = params["key"].as_str().ok_or("key is required")?;
            engine.press_key(id, key)?;
            Ok(json!({ "ok": true }))
        }
        "scroll" => {
            let id = extract_window_id(params)?;
            let x = req_i32(params, "x")?;
            let y = req_i32(params, "y")?;
            let sx = params["scrollX"].as_i64().unwrap_or(0) as i32;
            let sy = params["scrollY"].as_i64().unwrap_or(0) as i32;
            engine.scroll(id, x, y, sx, sy)?;
            Ok(json!({ "ok": true }))
        }
        "drag" => {
            let id = extract_window_id(params)?;
            let fx = req_i32(params, "from_x")?;
            let fy = req_i32(params, "from_y")?;
            let tx = req_i32(params, "to_x")?;
            let ty = req_i32(params, "to_y")?;
            engine.drag(id, fx, fy, tx, ty)?;
            Ok(json!({ "ok": true }))
        }
        "paste" => {
            let id = extract_window_id(params)?;
            let text = params["text"].as_str().ok_or("text is required")?;
            engine.paste(id, text)?;
            Ok(json!({ "ok": true }))
        }
        _ => Err(format!("unknown method: {method}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screenshot_only_defaults_for_absent_target() {
        assert_eq!(optional_window_id(&json!({})).unwrap(), None);
        assert_eq!(optional_window_id(&json!({"window":{"id":42}})).unwrap(), Some(42));
        for params in [
            json!(null), json!({"window":{}}), json!({"window":null,"id":1}),
            json!({"window":{"id":"1"}}), json!({"id":0}), json!({"window_id":-1}),
            json!({"id":4294967297u64}), json!({"id":2,"window_id":1}), json!({"id":1.5}),
        ] {
            assert!(optional_window_id(&params).is_err(), "{params}");
        }
        assert!(req_i32(&json!({"x":-0.1}), "x").is_err());
    }

    #[test]
    fn frames_encode_and_decode_with_4_byte_le_prefix() {
        let payload = br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let frame = encode_frame(payload).unwrap();
        assert_eq!(&frame[..4], &(payload.len() as u32).to_le_bytes());
        assert_eq!(decode_frame(&frame[..2]).unwrap(), None);
        assert_eq!(decode_frame(&frame[..frame.len() - 1]).unwrap(), None);
        let (decoded, consumed) = decode_frame(&frame).unwrap().unwrap();
        assert_eq!(decoded, payload);
        assert_eq!(consumed, frame.len());
    }

    #[test]
    fn jsonrpc_rejects_bad_token_and_answers_ping() {
        let mut engine = WindowsEngine::new();
        let (bad, auth) = handle_jsonrpc_bytes(
            br#"{"jsonrpc":"2.0","id":1,"method":"ping","token":"wrong"}"#,
            &mut engine,
            "secret-tok",
        );
        assert!(!auth);
        let bad_val: Value = serde_json::from_slice(&bad).unwrap();
        assert_eq!(bad_val["error"]["code"], -32001);

        let (good, auth) = handle_jsonrpc_bytes(
            br#"{"jsonrpc":"2.0","id":2,"method":"ping","token":"secret-tok"}"#,
            &mut engine,
            "secret-tok",
        );
        assert!(auth);
        let good_val: Value = serde_json::from_slice(&good).unwrap();
        assert_eq!(good_val["id"], 2);
        assert_eq!(good_val["result"]["ok"], true);
    }

    #[test]
    fn named_pipe_server_round_trips_framed_jsonrpc() {
        let suffix = random_hex(8).unwrap();
        let pipe = format!(r"\\.\pipe\relie-island-test-{suffix}");
        let token = "test-pipe-token-1234";
        let mut server = HostPipeServer::start_named(pipe.clone(), token.into(), None, std::process::id())
            .expect("start named pipe server");

        let wide = to_wide(&pipe);
        let client = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        }
        .expect("pipe should already exist before start_named returns");
        assert_ne!(client, INVALID_HANDLE_VALUE);

        let req = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "list_windows",
            "token": token,
            "params": {}
        }))
        .unwrap();
        write_pipe_frame(client, &req).expect("write request");
        let resp_bytes = read_pipe_frame(client).expect("read response");
        let resp: Value = serde_json::from_slice(&resp_bytes).unwrap();
        assert_eq!(resp["id"], 7);
        assert!(resp["result"].is_array());

        unsafe {
            let _ = CloseHandle(client);
        }
        server.shutdown();
    }

    #[test]
    fn host_pipe_worker_uses_scoped_per_monitor_dpi_awareness_without_mutating_caller() {
        use windows::Win32::UI::HiDpi::{
            AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext,
            SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_UNAWARE,
        };
        let handle = thread::spawn(|| {
            let orig = unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE) };
            assert!(!orig.0.is_null());

            let suffix = random_hex(8).unwrap();
            let pipe = format!(r"\\.\pipe\relie-island-dpi-test-{suffix}");
            let mut server =
                HostPipeServer::start_named(pipe, "dpi-token".into(), None, std::process::id())
                    .expect("start named pipe server");
            assert!(
                server.worker_dpi_aware.load(Ordering::SeqCst),
                "host pipe worker thread must run with per-monitor DPI awareness"
            );
            let caller_ctx = unsafe { GetThreadDpiAwarenessContext() };
            assert!(
                unsafe {
                    AreDpiAwarenessContextsEqual(caller_ctx, DPI_AWARENESS_CONTEXT_UNAWARE)
                        .as_bool()
                },
                "starting host pipe server must not mutate caller thread DPI awareness"
            );
            server.shutdown();
            unsafe {
                let _ = SetThreadDpiAwarenessContext(orig);
            }
        });
        handle.join().expect("dpi worker test thread panicked");
    }
}
