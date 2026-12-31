use crate::{
    audio::{new_playback_ref, Capture, LiveCapture, LiveEvent, Playback, SharedPlaybackRef},
    Command, Phase,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{redirect, Client};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    future::{pending, Future},
    path::{Path, PathBuf},
    pin::Pin,
    sync::mpsc::{Receiver, TryRecvError},
    time::Duration,
};
use tokio::time::{interval, Instant};

type Result<T> = std::result::Result<T, Phase>;
type Job<T> = Pin<Box<dyn Future<Output = Result<T>>>>;

const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;
const MAX_INTERRUPT_RETRIES: usize = 2;
const MAX_CHUNK_RETRIES: usize = 2;
const MAX_SPEAK_RETRIES: u8 = 3;
const MAX_LIVE_CHUNKS_QUEUED: usize = 64;
const ECHO_TAIL_WINDOW: Duration = Duration::from_millis(500);
const PROBE_IDLE_LIMIT: Duration = Duration::from_secs(14);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InterruptMode {
    Probe,
    Resume,
    Commit,
    Stop,
}

impl InterruptMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Probe => "probe",
            Self::Resume => "resume",
            Self::Commit => "commit",
            Self::Stop => "stop",
        }
    }
}

fn tokenize_echo(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
        .collect()
}

fn is_explicit_stop_word(word: &str) -> bool {
    matches!(word, "stop" | "cancel" | "abort" | "wait" | "pause" | "quiet")
}

#[derive(Default)]
struct TranscriptEchoGuard {
    spoken: Vec<String>,
    last_playback_ended_at: Option<Instant>,
}

impl TranscriptEchoGuard {
    fn record_spoken(&mut self, text: &str) {
        self.spoken = tokenize_echo(text);
        self.last_playback_ended_at = None;
    }

    fn mark_playback_ended(&mut self, now: Instant) {
        self.last_playback_ended_at = Some(now);
    }

    fn within_playback_or_tail(&self, playback_active: bool, now: Instant) -> bool {
        playback_active
            || self
                .last_playback_ended_at
                .is_some_and(|t| now.saturating_duration_since(t) <= ECHO_TAIL_WINDOW)
    }

    fn is_echo(&self, candidate: &str) -> bool {
        // Audio correlation is primary. Never infer echo from shared vocabulary
        // or a short answer to a question Island just asked.
        let words = tokenize_echo(candidate);
        if words.len() < 4 || is_explicit_stop_word(&words[0])
            || matches!(words[0].as_str(), "yes" | "no" | "yeah" | "nope" | "sí" | "si") {
            return false;
        }
        self.spoken.windows(words.len()).any(|phrase| phrase == words)
    }

    fn clear(&mut self) {
        self.spoken.clear();
        self.last_playback_ended_at = None;
    }
}

#[derive(Default)]
struct EpochClock {
    last: u64,
}

impl EpochClock {
    fn next(&mut self) -> u64 {
        let now_us = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(1, |d| d.as_micros().min(MAX_SAFE_INTEGER as u128) as u64)
            .max(1);
        self.next_at(now_us)
    }

    fn next_at(&mut self, now_us: u64) -> u64 {
        let clamped = now_us.clamp(1, MAX_SAFE_INTEGER);
        let next = if clamped > self.last {
            clamped
        } else {
            self.last.saturating_add(1).min(MAX_SAFE_INTEGER)
        };
        self.last = next;
        next
    }

    fn current(&self) -> u64 {
        self.last
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Server {
    port: u16,
    token: String,
}

fn discover(path: &Path) -> Result<Server> {
    let bytes = std::fs::read(path).map_err(|_| Phase::Offline)?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| Phase::Offline)?;
    let port = v["port"]
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p != 0)
        .ok_or(Phase::Offline)?;
    let token = v["token"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(Phase::Offline)?;
    Ok(Server {
        port,
        token: token.into(),
    })
}

#[derive(Clone)]
struct Api {
    http: Client,
    file: PathBuf,
    server: Server,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
struct Binding {
    #[serde(rename = "sessionId")]
    id: String,
    tts: String,
    voice: String,
    stt: String,
    /// Persistent listening mode ("ptt" or "live"); omitted from `expected` so
    /// toggling live listening does not invalidate an in-flight dictation.
    #[serde(skip)]
    listen_mode: String,
    /// Effective conversation: the bound session, else the standalone Island
    /// conversation (empty before it starts). Part of equality so recordings,
    /// queued speech and the reply cursor never cross destinations.
    #[serde(skip)]
    target: String,
}

impl Binding {
    fn is_standalone(&self) -> bool {
        self.id.is_empty()
    }

    /// True when the speech destination (session/providers/voice) matches,
    /// ignoring `listen_mode` changes.
    fn same_destination(&self, other: &Binding) -> bool {
        self.id == other.id
            && self.tts == other.tts
            && self.voice == other.voice
            && self.stt == other.stt
            && self.target == other.target
    }

    /// The Island just started its own conversation for this binding.
    fn adopted_by(&self, next: &Binding) -> bool {
        self.id.is_empty()
            && self.target.is_empty()
            && !next.target.is_empty()
            && Binding {
                target: next.target.clone(),
                listen_mode: next.listen_mode.clone(),
                ..self.clone()
            } == *next
    }
}

struct Snapshot {
    binding: Binding,
    running: bool,
    failed: bool,
    turns: Vec<Value>,
}

impl Api {
    async fn request(&self, path: &str, body: Option<Value>) -> Result<Value> {
        if discover(&self.file)? != self.server {
            return Err(Phase::Offline);
        }
        let url = format!("http://127.0.0.1:{}/api/{path}", self.server.port);
        let request = match body {
            Some(data) => self.http.post(url).json(&data),
            None => self.http.get(url).timeout(Duration::from_secs(5)),
        };
        let response = request
            .header("x-relie-token", &self.server.token)
            .send()
            .await
            .map_err(|_| Phase::Offline)?;
        match response.status().as_u16() {
            200..=299 => response.json().await.map_err(|_| Phase::Error),
            401 | 403 => Err(Phase::Offline),
            404 if path.starts_with("sessions/") => Err(Phase::Unbound),
            _ => Err(Phase::Error),
        }
    }

    async fn settings(&self) -> Result<Binding> {
        self.destination().await
    }

    async fn destination(&self) -> Result<Binding> {
        let v = self.request("voice/settings", None).await?;
        let id = v["sessionId"]
            .as_str()
            .filter(|s| s.is_empty() || valid_id(s))
            .ok_or(Phase::Unbound)?;
        let target = if id.is_empty() {
            v["islandSessionId"].as_str().unwrap_or_default()
        } else {
            id
        };
        if !target.is_empty() && !valid_id(target) {
            return Err(Phase::Error);
        }
        let listen_mode = match v["listenMode"].as_str() {
            Some("live") => "live",
            _ => "ptt",
        };
        Ok(Binding {
            id: id.into(),
            tts: v["tts"].as_str().ok_or(Phase::Error)?.into(),
            voice: v["voice"].as_str().unwrap_or_default().into(),
            stt: v["stt"].as_str().ok_or(Phase::Error)?.into(),
            listen_mode: listen_mode.into(),
            target: target.into(),
        })
    }

    async fn snapshot(self) -> Result<Snapshot> {
        let binding = self.destination().await?;
        let target = binding.target.clone();
        if target.is_empty() {
            return Ok(Snapshot {
                binding,
                running: false,
                failed: false,
                turns: vec![],
            });
        }
        let mut data = self.request(&format!("sessions/{target}"), None).await?;
        let session = &data["session"];
        if session["id"] != target {
            return Err(Phase::Unbound);
        }
        let state = session["status"].as_str().ok_or(Phase::Error)?;
        if state == "closed" {
            return Err(Phase::Unbound);
        }
        Ok(Snapshot {
            binding,
            running: state == "running",
            failed: state != "idle" && state != "running",
            turns: std::mem::take(data["turns"].as_array_mut().ok_or(Phase::Error)?),
        })
    }

    async fn verify(&self, original: &Binding) -> Result<()> {
        if !self.settings().await?.same_destination(original) {
            return Err(Phase::Unbound);
        }
        Ok(())
    }

    async fn post_retryable(&self, path: &str, body: &Value, max_retries: usize) -> Result<Value> {
        let mut attempt = 0;
        loop {
            if discover(&self.file)? != self.server {
                return Err(Phase::Offline);
            }
            let url = format!("http://127.0.0.1:{}/api/{path}", self.server.port);
            let sent = self
                .http
                .post(url)
                .json(body)
                .header("x-relie-token", &self.server.token)
                .send()
                .await;
            match sent {
                Ok(response) => match response.status().as_u16() {
                    200..=299 => return response.json().await.map_err(|_| Phase::Error),
                    401 | 403 => return Err(Phase::Offline),
                    429 | 500..=599 if attempt < max_retries => {}
                    _ => return Err(Phase::Error),
                },
                Err(_) if attempt < max_retries => {}
                Err(_) => return Err(Phase::Offline),
            }
            attempt += 1;
            tokio::time::sleep(Duration::from_millis(80 * attempt as u64)).await;
        }
    }

    async fn interrupt(self, original: Binding, epoch: u64, mode: InterruptMode) -> Result<u64> {
        let result = self
            .post_retryable(
                "voice/interrupt",
                &json!({"expected": original, "epoch": epoch, "mode": mode.as_str()}),
                MAX_INTERRUPT_RETRIES,
            )
            .await?;
        if result["ok"].as_bool() == Some(true) {
            Ok(epoch)
        } else {
            Err(Phase::Error)
        }
    }

    async fn transcribe_live_chunk(
        self,
        original: Binding,
        epoch: u64,
        seq: u32,
        final_chunk: bool,
        tentative: bool,
        wav: Vec<u8>,
    ) -> Result<LiveChunkResult> {
        let result = self
            .post_retryable(
                "voice/transcribe",
                &json!({
                    "expected": original,
                    "epoch": epoch,
                    "seq": seq,
                    "final": final_chunk,
                    "tentative": tentative,
                    "audio": STANDARD.encode(wav),
                }),
                MAX_CHUNK_RETRIES,
            )
            .await?;
        if !final_chunk {
            if result["ok"].as_bool() != Some(true) {
                return Err(Phase::Error);
            }
            return Ok(LiveChunkResult {
                epoch,
                final_chunk: false,
                text: None,
            });
        }
        let text = result["text"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        Ok(LiveChunkResult {
            epoch,
            final_chunk: true,
            text,
        })
    }

    async fn dispatch_voice_message(
        self,
        original: Binding,
        prompt: String,
        epoch: Option<u64>,
    ) -> Result<Done> {
        // The server can restart or the user can rebind during transcription.
        let current = self.clone().snapshot().await?;
        if !current.binding.same_destination(&original) {
            return Err(Phase::Unbound);
        }
        let mut payload = json!({
            "prompt": prompt,
            "expected": original,
            "standalone": original.is_standalone(),
            "island": original.target,
        });
        if let Some(ep) = epoch {
            payload["epoch"] = json!(ep);
        }
        // The server checks the recording's binding and conversation again at dispatch.
        let sent = self.request("voice/message", Some(payload)).await?;
        let host = sent["host"].as_array().cloned().unwrap_or_default();
        // A standalone message with no conversation yet started one; adopt it now
        // so a quick follow-up does not wait for the next poll.
        let island = (original.id.is_empty() && original.target.is_empty())
            .then(|| sent["id"].as_str().filter(|id| valid_id(id)).map(String::from))
            .flatten();
        let reply = sent["reply"]
            .as_str()
            .map(speakable)
            .filter(|s| !s.is_empty());
        let turn_id = sent["turnId"].as_u64();
        let poll_reply = sent["pollReply"].as_bool().unwrap_or(false);
        Ok(Done {
            player: None,
            island,
            reply,
            turn_id,
            poll_reply,
            host,
            epoch,
        })
    }

    async fn dictate(self, original: Binding, wav: Vec<u8>, live: bool) -> Result<Done> {
        self.dictate_with_epoch(original, wav, live, None).await
    }

    async fn dictate_with_epoch(
        self,
        original: Binding,
        wav: Vec<u8>,
        live: bool,
        epoch: Option<u64>,
    ) -> Result<Done> {
        self.verify(&original).await?;
        let result = self
            .request(
                "voice/transcribe",
                Some(json!({"audio": STANDARD.encode(wav), "expected": original})),
            )
            .await?;
        let Some(prompt) = result["text"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            // In live VAD mode, background noise (cough, door, typing) yields an empty
            // transcript: treat it as a silent no-op instead of flashing an error face.
            if live {
                return Ok(Done {
                    player: None,
                    island: None,
                    reply: None,
                    turn_id: None,
                    poll_reply: false,
                    host: Vec::new(),
                    epoch,
                });
            }
            return Err(Phase::Error);
        };
        self.dispatch_voice_message(original, prompt.into(), epoch)
            .await
    }

    /// Desktop actions the brain asked for alongside its reply.
    fn run_host_actions(&self, actions: &[Value]) {
        for action in actions {
            if action["type"] == "show_web" {
                let hash = action["hash"].as_str().unwrap_or_default().to_owned();
                #[cfg(windows)]
                crate::host::show_web(self.server.port, self.server.token.clone(), hash);
                #[cfg(not(windows))]
                let _ = hash;
            }
        }
    }

    async fn speak(
        self,
        original: Binding,
        text: String,
        epoch: Option<u64>,
        playback_ref: Option<SharedPlaybackRef>,
    ) -> Result<Done> {
        self.verify(&original).await?;
        let playback = match original.tts.as_str() {
            "windows" => Playback::windows(&text, &original.voice),
            "groq" | "deepseek" if cloud_voice_paused() => Playback::windows(&text, ""),
            "groq" | "deepseek" => match self.cloud_speech(&original, &text).await {
                Ok(bytes) => {
                    self.verify(&original).await?;
                    // Audio we cannot decode or play still gets spoken locally.
                    Playback::cloud_with_ref(bytes, playback_ref)
                        .or_else(|| Playback::windows(&text, ""))
                }
                // The provider refused (terms not accepted, quota, outage). Keep
                // talking with the local Windows voice and skip the cloud a while.
                Err(Phase::Error) => {
                    // A rebind also answers with an error (409); never speak or
                    // pause the cloud voice for a binding that is gone.
                    self.verify(&original).await?;
                    pause_cloud_voice();
                    Playback::windows(&text, "")
                }
                Err(phase) => return Err(phase),
            },
            _ => None,
        };
        let player = playback.ok_or(Phase::Error)?;
        Ok(Done {
            player: Some(player),
            island: None,
            reply: None,
            turn_id: None,
            poll_reply: false,
            host: Vec::new(),
            epoch,
        })
    }

    async fn cloud_speech(&self, original: &Binding, text: &str) -> Result<Vec<u8>> {
        let result = self
            .request("voice/speak", Some(json!({"text": text, "expected": original})))
            .await?;
        STANDARD
            .decode(result["audio"].as_str().ok_or(Phase::Error)?)
            .map_err(|_| Phase::Error)
    }
}

/// Unix seconds until which cloud TTS is skipped after a provider refusal.
static CLOUD_VOICE_PAUSED_UNTIL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const CLOUD_VOICE_PAUSE_SECS: u64 = 300;

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn cloud_voice_paused() -> bool {
    unix_now() < CLOUD_VOICE_PAUSED_UNTIL.load(std::sync::atomic::Ordering::Relaxed)
}

fn pause_cloud_voice() {
    CLOUD_VOICE_PAUSED_UNTIL.store(
        unix_now() + CLOUD_VOICE_PAUSE_SECS,
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// Turns an agent reply into what should be read aloud: the `<tldr>` of a
/// sectioned `<reply>` block, with markup, protocol blocks and Markdown removed.
fn speakable(text: &str) -> String {
    let tldr = text.find("<tldr>").map(|start| {
        let rest = &text[start + "<tldr>".len()..];
        &rest[..rest.find("</tldr>").or_else(|| rest.find("</")).unwrap_or(rest.len())]
    });
    let spoken = tldr.map(strip_markup).unwrap_or_default();
    if !spoken.is_empty() {
        return spoken;
    }
    // No (or an empty) TL;DR: speak the body. Protocol and review JSON
    // blocks are never read aloud.
    let end = ["<next-steps>", "<wave-plan>", "<loop-questions>", "<review>"]
        .iter()
        .filter_map(|tag| text.find(tag))
        .min()
        .unwrap_or(text.len());
    strip_markup(&text[..end])
}

fn strip_markup(body: &str) -> String {
    let mut plain = String::with_capacity(body.len());
    let mut in_tag = false;
    let mut chars = body.char_indices().peekable();
    while let Some((i, ch)) = chars.next() {
        match ch {
            // Only a closed `<tag…>` or `</tag…>` is markup; "latency < 200ms" and
            // "if x<y then retry" stay prose.
            '<' if !in_tag
                && chars.peek().is_some_and(|(_, c)| c.is_ascii_alphabetic() || *c == '/')
                && body[i..].contains('>') =>
            {
                in_tag = true
            }
            '>' if in_tag => {
                in_tag = false;
                plain.push(' ');
            }
            _ if in_tag => {}
            '*' | '`' | '#' | '_' | '|' | '>' => {}
            _ => plain.push(ch),
        }
    }
    // Markdown links [label](url) read as their label.
    let mut out = String::with_capacity(plain.len());
    let mut rest = plain.as_str();
    while let Some(open) = rest.find('[') {
        let Some(close) = rest[open..].find("](").map(|i| open + i) else { break };
        let Some(end) = rest[close..].find(')').map(|i| close + i) else { break };
        out.push_str(&rest[..open]);
        out.push_str(&rest[open + 1..close]);
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    let words: Vec<&str> = out
        .lines()
        .map(|l| l.trim().trim_start_matches("- ").trim())
        .map(|l| l.strip_prefix("TL;DR:").unwrap_or(l).trim())
        .flat_map(str::split_whitespace)
        .collect();
    words.join(" ")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn deepseek_units(ch: char) -> usize {
    static HAN: std::sync::OnceLock<Vec<[u32; 2]>> = std::sync::OnceLock::new();
    let ranges = HAN.get_or_init(|| {
        serde_json::from_str(include_str!("../../server/han-17.json")).expect("embedded Han ranges")
    });
    let code = ch as u32;
    1 + usize::from(ranges.iter().any(|&[lo, hi]| (lo..=hi).contains(&code)))
}

fn spoken_chunks(mut text: &str, provider: &str) -> Vec<String> {
    let limit = match provider {
        "groq" => 200,
        "deepseek" => 10000,
        _ => return vec![text.to_owned()],
    };
    let mut parts = Vec::new();
    while !text.is_empty() {
        let mut units = 0;
        let mut boundary = 0;
        let mut end = text.len();
        for (i, ch) in text.char_indices() {
            units += if provider == "deepseek" {
                deepseek_units(ch)
            } else {
                ch.len_utf16()
            };
            if units > limit {
                end = if boundary > 0 { boundary } else { i };
                break;
            }
            if ch.is_whitespace() {
                boundary = i + ch.len_utf8();
            }
        }
        parts.push(text[..end].to_owned());
        text = &text[end..];
    }
    parts
}

#[test]
fn speech_chunks_respect_cloud_limits() {
    let text = "Relie está listo 🎙 ".repeat(110);
    let chunks = spoken_chunks(&text, "groq");
    assert_eq!(chunks.concat(), text);
    assert!(chunks.iter().all(|s| s.encode_utf16().count() <= 200));
    assert_eq!(spoken_chunks(&text, "windows").len(), 1);
}

fn replies(cursor: &mut Option<u64>, snapshot: &Snapshot) -> Vec<String> {
    let last = snapshot
        .turns
        .last()
        .and_then(|t| t["id"].as_u64())
        .unwrap_or(0);
    let Some(after) = *cursor else {
        // A running session may already have appended its answer. On connect
        // or rebind, keep only the current exchange pending until idle.
        *cursor = Some(if snapshot.running {
            snapshot
                .turns
                .iter()
                .rev()
                .find(|t| t["role"] == "user")
                .and_then(|t| t["id"].as_u64())
                .unwrap_or(last)
        } else {
            last
        });
        return vec![];
    };
    if snapshot.running {
        return vec![];
    }
    *cursor = Some(after.max(last));
    if snapshot.failed {
        return vec![];
    }
    snapshot
        .turns
        .iter()
        .filter(|t| {
            t["id"].as_u64().is_some_and(|id| id > after)
                && t["role"] == "assistant"
                && t["author"] != "system"
        })
        .filter_map(|t| t["text"].as_str())
        .map(speakable)
        .filter(|s| !s.is_empty())
        .collect()
}

/// Advances `cursor` to `turn_id` and returns `reply` only if `turn_id` has not
/// already been spoken by an intervening snapshot poll.
fn take_immediate_reply(
    cursor: &mut Option<u64>,
    reply: Option<String>,
    turn_id: Option<u64>,
) -> Option<String> {
    let reply = reply?;
    if let Some(tid) = turn_id {
        let prev = cursor.unwrap_or(0);
        if tid <= prev {
            return None;
        }
        *cursor = Some(tid);
    }
    Some(reply)
}

/// Result of an Island job: audio to play, or the standalone conversation
/// and immediate reply the server just produced for a dictation.
struct Done {
    player: Option<Playback>,
    island: Option<String>,
    reply: Option<String>,
    turn_id: Option<u64>,
    poll_reply: bool,
    host: Vec<Value>,
    epoch: Option<u64>,
}

struct LiveChunkResult {
    epoch: u64,
    final_chunk: bool,
    text: Option<String>,
}

struct ProbeProgress {
    last_chunk: Instant,
    complete: bool,
}

impl ProbeProgress {
    fn abandoned(&self, capture_available: bool, now: Instant) -> bool {
        (!self.complete && !capture_available)
            || now.saturating_duration_since(self.last_chunk) >= PROBE_IDLE_LIMIT
    }
}

struct LiveStreamState {
    progress: ProbeProgress,
    utterance_id: u64,
    epoch: u64,
    binding: Binding,
    probe_acked: bool,
    next_seq: u32,
    expected_enqueued_seq: u32,
    pending_chunks: VecDeque<(u32, bool, Vec<u8>)>,
    check_transcript_echo: bool,
}

enum PendingCommit {
    LiveMessage {
        epoch: u64,
        binding: Binding,
        prompt: String,
    },
    Ptt {
        epoch: u64,
        binding: Binding,
        released_wav: Option<Vec<u8>>,
    },
}

struct Activity {
    mic: Option<Capture>,
    live_mic: Option<LiveCapture>,
    live_mic_retry_after: Option<Instant>,
    live_mic_failures: u8,
    capped: Option<Vec<u8>>,
    ptt_epoch: Option<u64>,
    job: Option<Job<Done>>,
    /// Active standalone message epoch while `voice/message` is in flight.
    in_flight_message_epoch: Option<u64>,
    /// Sequential live chunk upload future (`POST /api/voice/transcribe`).
    stream_job: Option<Job<LiveChunkResult>>,
    /// Active live utterance streaming state (standalone Island probe).
    live_stream: Option<LiveStreamState>,
    /// In-flight `POST /api/voice/interrupt` (`mode: "probe"`) awaited before chunks.
    probe_job: Option<Job<u64>>,
    /// In-flight `POST /api/voice/interrupt` (`mode: "commit"`) awaited before `voice/message`.
    commit_job: Option<Job<u64>>,
    /// Command waiting for `commit_job` ack before dispatching `voice/message`.
    pending_commit: Option<PendingCommit>,
    /// Fire-and-forget `POST /api/voice/interrupt` (`mode: "resume"` or `"stop"`).
    interrupt_job: Option<Job<u64>>,
    /// Completed job results held while probing so effects/playback pause until resume or commit.
    held_done: VecDeque<(Option<String>, Result<Done>)>,
    /// Poll replies held while probing until resume or commit.
    held_poll_replies: VecDeque<String>,
    /// Text of the in-flight speech job, requeued up to MAX_SPEAK_RETRIES if offline.
    speaking: Option<String>,
    speak_retries: u8,
    player: Option<Playback>,
    queue: VecDeque<String>,
    /// Shared playback reference buffer for acoustic echo correlation in `LiveCapture`.
    playback_ref: SharedPlaybackRef,
    /// Transcript-level echo guard covering active playback and post-playback tail.
    echo_guard: TranscriptEchoGuard,
    /// Cooldown after playback finishes (used for bound-session non-streaming live mode).
    vad_resume_at: Option<Instant>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            mic: None,
            live_mic: None,
            live_mic_retry_after: None,
            live_mic_failures: 0,
            capped: None,
            ptt_epoch: None,
            job: None,
            in_flight_message_epoch: None,
            stream_job: None,
            live_stream: None,
            probe_job: None,
            commit_job: None,
            pending_commit: None,
            interrupt_job: None,
            held_done: VecDeque::new(),
            held_poll_replies: VecDeque::new(),
            speaking: None,
            speak_retries: 0,
            player: None,
            queue: VecDeque::new(),
            playback_ref: new_playback_ref(),
            echo_guard: TranscriptEchoGuard::default(),
            vad_resume_at: None,
        }
    }
}

impl Activity {
    fn is_probing(&self) -> bool {
        self.live_stream.is_some()
    }

    fn sync_playback_echo(&self) {
        if let Some(live) = &self.live_mic {
            live.set_playback_active(self.player.as_ref().is_some_and(|p| !p.is_paused()));
        }
    }

    fn pause_for_probe(&mut self) {
        if let Some(player) = self.player.as_mut() {
            player.pause();
        }
        self.sync_playback_echo();
    }

    fn resume_playback_and_queue(&mut self) {
        if let Some(player) = self.player.as_mut() {
            player.resume();
        }
        self.sync_playback_echo();
        self.queue.extend(self.held_poll_replies.drain(..));
    }

    fn clear_playback_ref(&self) {
        if let Ok(mut guard) = self.playback_ref.lock() {
            guard.clear();
        }
    }

    /// Cancels all in-flight jobs, playback, queued speech, and live stream immediately.
    /// When `keep_live_mic` is true, keeps the continuous live microphone stream open.
    fn cancel_for_interrupt(&mut self, keep_live_mic: bool) {
        self.job = None;
        self.in_flight_message_epoch = None;
        self.probe_job = None;
        self.commit_job = None;
        self.pending_commit = None;
        self.stream_job = None;
        self.live_stream = None;
        self.held_done.clear();
        self.held_poll_replies.clear();
        self.player = None;
        self.capped = None;
        self.ptt_epoch = None;
        self.speaking = None;
        self.speak_retries = 0;
        self.queue.clear();
        self.echo_guard.clear();
        self.clear_playback_ref();
        self.vad_resume_at = None;
        if !keep_live_mic {
            self.mic = None;
            self.live_mic = None;
        } else {
            self.sync_playback_echo();
        }
    }

    /// Cancels the previous turn when committing a live probe, keeping `live_mic` open.
    fn cancel_for_commit(&mut self) {
        self.job = None;
        self.in_flight_message_epoch = None;
        self.probe_job = None;
        self.stream_job = None;
        self.live_stream = None;
        self.held_done.clear();
        self.held_poll_replies.clear();
        self.player = None;
        self.speaking = None;
        self.speak_retries = 0;
        self.queue.clear();
        self.echo_guard.clear();
        self.clear_playback_ref();
        self.vad_resume_at = None;
        self.sync_playback_echo();
    }

    /// Completes `activity.job`, updating playback or bounded offline retry state.
    fn finish_job(&mut self, result: Result<Done>) -> Result<Done> {
        self.job = None;
        self.in_flight_message_epoch = None;
        let text = self.speaking.take();
        self.finish_job_with_text(text, result)
    }

    fn finish_job_with_text(&mut self, text: Option<String>, result: Result<Done>) -> Result<Done> {
        match result {
            Ok(mut done) => {
                if text.is_some() {
                    self.speak_retries = 0;
                }
                if let Some(player) = done.player.take() {
                    if let Some(chunk) = text.as_deref() {
                        self.echo_guard.record_spoken(chunk);
                    }
                    self.player = Some(player);
                    self.sync_playback_echo();
                }
                Ok(done)
            }
            // Transient: keep the reply and retry this chunk up to MAX_SPEAK_RETRIES.
            Err(Phase::Offline) => {
                if let Some(text) = text {
                    if self.speak_retries < MAX_SPEAK_RETRIES {
                        self.speak_retries += 1;
                        self.queue.push_front(text);
                    } else {
                        self.speak_retries = 0;
                        self.queue.clear();
                    }
                }
                Err(Phase::Offline)
            }
            Err(phase) => {
                self.speak_retries = 0;
                self.queue.clear();
                Err(phase)
            }
        }
    }

    fn playback_status(&mut self, done: Option<bool>) -> Result<()> {
        match done {
            Some(false) => return Ok(()),
            Some(true) => {
                self.player = None;
                self.echo_guard.mark_playback_ended(Instant::now());
                self.sync_playback_echo();
                self.vad_resume_at = Some(Instant::now() + Duration::from_millis(350));
            }
            None => {
                *self = Self::default();
                return Err(Phase::Error);
            }
        }
        Ok(())
    }

    fn phase(&self, base: Phase) -> Phase {
        if self.mic.is_some() || self.live_mic.as_ref().is_some_and(LiveCapture::is_speaking) {
            Phase::Recording
        } else if self.live_stream.is_some()
            || self.probe_job.is_some()
            || self.commit_job.is_some()
            || self.stream_job.is_some()
        {
            // Active probe/commit/stream work Stop can cancel.
            Phase::Sending
        } else if self.player.as_ref().is_some_and(|p| !p.is_paused()) {
            Phase::Speaking
        } else if self.capped.is_some() || self.job.is_some() {
            // Local work Stop can cancel.
            Phase::Sending
        } else {
            base
        }
    }

    fn tick(&mut self) -> Result<()> {
        if let Some(mic) = &self.mic {
            if mic.failed() {
                return Err(Phase::Error);
            }
            if mic.expired() {
                self.capped = Some(
                    self.mic
                        .take()
                        .and_then(Capture::finish)
                        .ok_or(Phase::Error)?,
                );
            }
        }
        if let Some(live) = &self.live_mic {
            if live.failed() {
                self.live_mic = None;
                self.live_mic_failures = self.live_mic_failures.saturating_add(1).min(4);
                self.live_mic_retry_after =
                    Some(Instant::now() + Duration::from_millis(250 * (1 << self.live_mic_failures.min(3))));
            }
        }
        if let Some(player) = &self.player {
            self.playback_status(player.done())?;
        }
        Ok(())
    }
}

fn advance_cursor_silently(cursor: &mut Option<u64>, snapshot: &Snapshot) {
    let last = snapshot
        .turns
        .last()
        .and_then(|t| t["id"].as_u64())
        .unwrap_or(0);
    *cursor = Some(cursor.unwrap_or(0).max(last));
}

#[allow(clippy::too_many_arguments)]
fn apply_job_completion(
    speaking_text: Option<String>,
    result: Result<Done>,
    activity: &mut Activity,
    api: &Option<Api>,
    binding: &mut Option<Binding>,
    cursor: &mut Option<u64>,
    cursor_for: &mut Option<Binding>,
    poll: &mut Option<Job<Snapshot>>,
    next: &mut Instant,
    base: &mut Phase,
    alert_until: &mut Option<Instant>,
    suppress_poll_replies: &mut bool,
    awaiting_poll_reply: &mut bool,
    committed_epoch: u64,
    host_log: &Option<std::sync::Arc<std::sync::Mutex<Vec<Value>>>>,
) {
    if let Ok(ref done) = result {
        if done.epoch.is_some_and(|e| e < committed_epoch) {
            return;
        }
    }
    match activity.finish_job_with_text(speaking_text, result) {
        Ok(done) => {
            if let Some(player) = activity.player.as_mut() {
                player.resume();
                activity.sync_playback_echo();
            }
            if !done.host.is_empty() {
                if let Some(log) = host_log {
                    if let Ok(mut guard) = log.lock() {
                        guard.extend(done.host.iter().cloned());
                    }
                } else if let Some(server) = api {
                    server.run_host_actions(&done.host);
                }
            }
            if done.poll_reply {
                *suppress_poll_replies = false;
                *awaiting_poll_reply = true;
                if let Some(tid) = done.turn_id {
                    *cursor = Some(cursor.unwrap_or(0).max(tid));
                }
                *poll = None;
                *next = Instant::now();
            } else if done.island.is_some() || done.reply.is_some() || done.turn_id.is_some() {
                *suppress_poll_replies = false;
            }
            if let Some(island) = done.island {
                if let Some(b) = binding
                    .as_mut()
                    .filter(|b| b.id.is_empty() && b.target.is_empty())
                {
                    b.target = island;
                    *cursor_for = Some(b.clone());
                    *cursor = Some(0);
                    // A poll started before the conversation existed would undo this.
                    *poll = None;
                    *next = Instant::now();
                }
            }
            if let Some(reply) = take_immediate_reply(cursor, done.reply, done.turn_id) {
                if let Some(bound) = binding {
                    activity.queue.extend(
                        spoken_chunks(&reply, &bound.tts)
                            .into_iter()
                            .filter(|chunk| !chunk.trim().is_empty()),
                    );
                }
            }
        }
        Err(phase) => {
            // A recording dropped because its destination changed gets
            // visible feedback instead of a silent idle face.
            *base = if phase == Phase::Unbound {
                Phase::Error
            } else {
                phase
            };
            if phase == Phase::Unbound {
                *binding = None;
                *suppress_poll_replies = false;
                *awaiting_poll_reply = false;
                *alert_until = Some(Instant::now() + Duration::from_millis(1500));
            }
            if phase != Phase::Error {
                *poll = None;
                *next = Instant::now();
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn resume_from_probe(
    activity: &mut Activity,
    api: &Option<Api>,
    binding: &mut Option<Binding>,
    cursor: &mut Option<u64>,
    cursor_for: &mut Option<Binding>,
    poll: &mut Option<Job<Snapshot>>,
    next: &mut Instant,
    base: &mut Phase,
    alert_until: &mut Option<Instant>,
    suppress_poll_replies: &mut bool,
    awaiting_poll_reply: &mut bool,
    committed_epoch: u64,
    host_log: &Option<std::sync::Arc<std::sync::Mutex<Vec<Value>>>>,
) {
    let stream = activity.live_stream.take();
    activity.probe_job = None;
    activity.stream_job = None;
    if let (Some(server), Some(stream)) = (api, stream) {
        activity.interrupt_job = Some(Box::pin(server.clone().interrupt(
            stream.binding,
            stream.epoch,
            InterruptMode::Resume,
        )));
    }
    activity.resume_playback_and_queue();
    let held: Vec<_> = activity.held_done.drain(..).collect();
    for (speaking_text, held_result) in held {
        apply_job_completion(
            speaking_text,
            held_result,
            activity,
            api,
            binding,
            cursor,
            cursor_for,
            poll,
            next,
            base,
            alert_until,
            suppress_poll_replies,
            awaiting_poll_reply,
            committed_epoch,
            host_log,
        );
    }
}

async fn wait<T>(job: &mut Option<Job<T>>) -> Result<T> {
    match job {
        Some(f) => f.await,
        None => pending().await,
    }
}

pub fn start(
    workspace: PathBuf,
    commands: Receiver<Command>,
    status: async_channel::Sender<Phase>,
) {
    std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            let _ = status.try_send(Phase::Error);
            return;
        };
        rt.block_on(run(
            workspace.join(".relie-core/web.json"),
            commands,
            status,
        ));
    });
}

async fn run(file: PathBuf, commands: Receiver<Command>, status: async_channel::Sender<Phase>) {
    run_inner(file, commands, status, None, None).await;
}

async fn run_inner(
    file: PathBuf,
    commands: Receiver<Command>,
    status: async_channel::Sender<Phase>,
    synthetic_live: Option<Receiver<LiveEvent>>,
    host_log: Option<std::sync::Arc<std::sync::Mutex<Vec<Value>>>>,
) {
    let Ok(http) = Client::builder()
        .no_proxy()
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(40))
        .build()
    else {
        let _ = status.try_send(Phase::Error);
        return;
    };
    let mut api: Option<Api> = None;
    let mut binding: Option<Binding> = None;
    let mut poll: Option<Job<Snapshot>> = None;
    let mut poll_epoch: u64 = 0;
    let mut epochs = EpochClock::default();
    let mut committed_epoch: u64 = 0;
    let mut suppress_poll_replies = false;
    let mut awaiting_poll_reply = false;
    let mut next = Instant::now();
    let mut activity = Activity::default();
    // The reply cursor belongs to one effective destination. It survives
    // transient poll failures so replies finished meanwhile are still spoken.
    let mut cursor = None;
    let mut cursor_for: Option<Binding> = None;
    let mut base = Phase::Offline;
    // Keeps a dropped-recording Error visible; the immediate re-poll would hide it.
    let mut alert_until: Option<Instant> = None;
    let mut previous = None;
    let mut ticks = interval(Duration::from_millis(15));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        if status.is_closed() {
            return;
        }
        // Pump next sequential tentative live chunk only after probe ack and when idle on stream_job.
        let mut seq_gap_error = false;
        if activity.stream_job.is_none() {
            if let (Some(server), Some(stream)) = (&api, activity.live_stream.as_mut()) {
                if stream.probe_acked {
                    if let Some((seq, final_chunk, wav)) = stream.pending_chunks.pop_front() {
                        if seq == stream.next_seq {
                            stream.next_seq = stream.next_seq.saturating_add(1);
                            activity.stream_job =
                                Some(Box::pin(server.clone().transcribe_live_chunk(
                                    stream.binding.clone(),
                                    stream.epoch,
                                    seq,
                                    final_chunk,
                                    true,
                                    wav,
                                )));
                        } else {
                            seq_gap_error = true;
                        }
                    }
                }
            }
        }
        if seq_gap_error {
            base = Phase::Error;
            alert_until = Some(Instant::now() + Duration::from_millis(1500));
            resume_from_probe(
                &mut activity,
                &api,
                &mut binding,
                &mut cursor,
                &mut cursor_for,
                &mut poll,
                &mut next,
                &mut base,
                &mut alert_until,
                &mut suppress_poll_replies,
                &mut awaiting_poll_reply,
                committed_epoch,
                &host_log,
            );
        }
        if let (Some(server), Some(bound)) = (&api, &binding) {
            // Hold queued speech while offline or probing instead of burning chunks on failures.
            if !activity.is_probing()
                && base != Phase::Offline
                && activity.phase(Phase::Idle) == Phase::Idle
            {
                if let Some(text) = activity.queue.pop_front() {
                    activity.speaking = Some(text.clone());
                    let speak_epoch = bound
                        .is_standalone()
                        .then_some(committed_epoch)
                        .filter(|&e| e > 0);
                    let playback_ref = bound
                        .is_standalone()
                        .then(|| activity.playback_ref.clone());
                    activity.job = Some(Box::pin(server.clone().speak(
                        bound.clone(),
                        text,
                        speak_epoch,
                        playback_ref,
                    )));
                }
            }
        }
        let phase = activity.phase(base);
        if previous != Some(phase) && status.try_send(phase).is_ok() {
            previous = Some(phase);
        }
        // Dropping a job cancels its HTTP future. No detached transcription
        // task can post after Stop, a new press, disconnect or a binding change.
        tokio::select! {
            biased;
            _=ticks.tick()=>{
                loop {
                    match commands.try_recv() {
                        Err(TryRecvError::Empty)=>break,
                        Err(TryRecvError::Disconnected)|Ok(Command::Quit)=>return,
                        Ok(Command::Stop)=>{
                            if let (Some(server), Some(bound)) = (&api, &binding) {
                                if bound.is_standalone() {
                                    let epoch = epochs.next();
                                    committed_epoch = epoch;
                                    poll = None;
                                    suppress_poll_replies = true;
                                    awaiting_poll_reply = false;
                                    let keep_live = bound.listen_mode == "live";
                                    if keep_live {
                                        if let Some(live) = &activity.live_mic {
                                            live.reset_utterance();
                                        }
                                    }
                                    activity.cancel_for_interrupt(keep_live);
                                    activity.interrupt_job = Some(Box::pin(
                                        server.clone().interrupt(bound.clone(), epoch, InterruptMode::Stop),
                                    ));
                                    continue;
                                }
                            }
                            activity = Activity::default();
                        }
                        Ok(Command::Press)=>{
                            if binding.is_some() && activity.mic.is_none() && activity.capped.is_none() {
                                let standalone_epoch = match (&api, &binding) {
                                    (Some(server), Some(bound)) if bound.is_standalone() => {
                                        let epoch = epochs.next();
                                        committed_epoch = epoch;
                                        poll = None;
                                        suppress_poll_replies = true;
                                        awaiting_poll_reply = false;
                                        activity.cancel_for_interrupt(false);
                                        activity.pending_commit = Some(PendingCommit::Ptt {
                                            epoch,
                                            binding: bound.clone(),
                                            released_wav: None,
                                        });
                                        activity.commit_job = Some(Box::pin(
                                            server.clone().interrupt(bound.clone(), epoch, InterruptMode::Commit),
                                        ));
                                        Some(epoch)
                                    }
                                    _ => {
                                        activity = Activity::default();
                                        None
                                    }
                                };
                                alert_until = None;
                                activity.ptt_epoch = standalone_epoch;
                                activity.mic = Capture::start();
                                if activity.mic.is_none() {
                                    activity.ptt_epoch = None;
                                    activity.pending_commit = None;
                                    base = Phase::Error;
                                }
                            }
                        }
                        Ok(Command::Release)=>{
                            if activity.mic.is_none() && activity.capped.is_none(){continue;}
                            let wav=activity.capped.take().or_else(||activity.mic.take().and_then(Capture::finish));
                            let ptt_epoch = activity.ptt_epoch.take();
                            if let (Some(server),Some(bound),Some(bytes))=(&api,&binding,wav) {
                                if bound.is_standalone() {
                                    let epoch = ptt_epoch.unwrap_or_else(|| epochs.next());
                                    if activity.commit_job.is_some() {
                                        if let Some(PendingCommit::Ptt {
                                            epoch: pending_ep,
                                            released_wav,
                                            ..
                                        }) = activity.pending_commit.as_mut()
                                        {
                                            if *pending_ep == epoch {
                                                *released_wav = Some(bytes);
                                                continue;
                                            }
                                        }
                                    }
                                    activity.in_flight_message_epoch = Some(epoch);
                                    activity.job = Some(Box::pin(
                                        server.clone().dictate_with_epoch(bound.clone(), bytes, false, Some(epoch)),
                                    ));
                                } else {
                                    activity.in_flight_message_epoch = None;
                                    activity.job = Some(Box::pin(
                                        server.clone().dictate_with_epoch(bound.clone(), bytes, false, None),
                                    ));
                                }
                            } else {base=Phase::Error;}
                        }
                    }
                }
                if activity.tick().is_err(){activity=Activity::default();base=Phase::Error;}

                // Continuous live VAD for standalone Island (stays active during sending, polling, and playback).
                // Bound sessions preserve idle-only single-WAV live mode.
                let standalone_live = binding
                    .as_ref()
                    .is_some_and(|b| b.is_standalone() && b.listen_mode == "live")
                    && base != Phase::Offline
                    && base != Phase::Unbound
                    && activity.mic.is_none()
                    && activity.capped.is_none();
                let bound_live = binding
                    .as_ref()
                    .is_some_and(|b| !b.is_standalone() && b.listen_mode == "live")
                    && base == Phase::Idle
                    && activity.mic.is_none()
                    && activity.capped.is_none()
                    && activity.job.is_none()
                    && activity.player.is_none()
                    && activity.queue.is_empty()
                    && activity.vad_resume_at.is_none_or(|t| Instant::now() >= t);

                // Check before reopening a failed mic. A new capture cannot finish its predecessor.
                let capturing = standalone_live && (synthetic_live.is_some() || activity.live_mic.is_some());
                if activity.live_stream.as_ref().is_some_and(|s| s.progress.abandoned(capturing, Instant::now())) {
                    resume_from_probe(
                        &mut activity, &api, &mut binding, &mut cursor, &mut cursor_for,
                        &mut poll, &mut next, &mut base, &mut alert_until,
                        &mut suppress_poll_replies, &mut awaiting_poll_reply, committed_epoch, &host_log,
                    );
                }
                if standalone_live {
                    let mut live_events = Vec::new();
                    if let Some(rx) = &synthetic_live {
                        while let Ok(ev) = rx.try_recv() {
                            live_events.push(ev);
                        }
                    } else {
                        if activity.live_mic.as_ref().is_some_and(|m| !m.is_streaming()) {
                            activity.live_mic = None;
                        }
                        if activity.live_mic.is_none()
                            && activity.live_mic_retry_after.is_none_or(|t| Instant::now() >= t)
                        {
                            match LiveCapture::start_streaming_with_ref(activity.playback_ref.clone()) {
                                Some(live) => {
                                    live.set_playback_active(
                                        activity.player.as_ref().is_some_and(|p| !p.is_paused()),
                                    );
                                    activity.live_mic = Some(live);
                                    activity.live_mic_failures = 0;
                                    activity.live_mic_retry_after = None;
                                }
                                None => {
                                    activity.live_mic_failures =
                                        activity.live_mic_failures.saturating_add(1).min(4);
                                    activity.live_mic_retry_after = Some(
                                        Instant::now()
                                            + Duration::from_millis(
                                                250 * (1 << activity.live_mic_failures.min(3)),
                                            ),
                                    );
                                }
                            }
                        }
                        activity.sync_playback_echo();
                        if let Some(live) = activity.live_mic.as_mut() {
                            live_events = live.drain_events();
                        }
                    }
                    for event in live_events {
                        match event {
                            LiveEvent::SpeechStart { utterance_id } => {
                                let epoch = epochs.next();
                                alert_until = None;
                                let now = Instant::now();
                                let playback_overlap = activity.echo_guard.within_playback_or_tail(
                                    activity.player.is_some(),
                                    now,
                                );
                                // Pause playback without cancelling older job/queue; newer probe replaces old probe.
                                activity.pause_for_probe();
                                activity.probe_job = None;
                                activity.stream_job = None;
                                activity.live_stream = None;
                                if let (Some(server), Some(bound)) = (&api, &binding) {
                                    activity.probe_job = Some(Box::pin(server.clone().interrupt(
                                        bound.clone(),
                                        epoch,
                                        InterruptMode::Probe,
                                    )));
                                    activity.live_stream = Some(LiveStreamState {
                                        utterance_id,
                                        epoch,
                                        binding: bound.clone(),
                                        progress: ProbeProgress { last_chunk: now, complete: false },
                                        probe_acked: false,
                                        next_seq: 0,
                                        expected_enqueued_seq: 0,
                                        pending_chunks: VecDeque::new(),
                                        check_transcript_echo: playback_overlap,
                                    });
                                }
                            }
                            LiveEvent::Chunk {
                                utterance_id,
                                seq,
                                final_chunk,
                                wav,
                            } => {
                                let mut stream_err = false;
                                if let Some(stream) = activity
                                    .live_stream
                                    .as_mut()
                                    .filter(|s| s.utterance_id == utterance_id)
                                {
                                    if seq != stream.expected_enqueued_seq
                                        || stream.pending_chunks.len() >= MAX_LIVE_CHUNKS_QUEUED
                                    {
                                        stream_err = true;
                                    } else {
                                        stream.expected_enqueued_seq =
                                            stream.expected_enqueued_seq.saturating_add(1);
                                        stream.progress = ProbeProgress { last_chunk: Instant::now(), complete: final_chunk };
                                        stream.pending_chunks.push_back((seq, final_chunk, wav));
                                    }
                                }
                                if stream_err {
                                    base = Phase::Error;
                                    alert_until =
                                        Some(Instant::now() + Duration::from_millis(1500));
                                    resume_from_probe(
                                        &mut activity,
                                        &api,
                                        &mut binding,
                                        &mut cursor,
                                        &mut cursor_for,
                                        &mut poll,
                                        &mut next,
                                        &mut base,
                                        &mut alert_until,
                                        &mut suppress_poll_replies,
                                        &mut awaiting_poll_reply,
                                        committed_epoch,
                                        &host_log,
                                    );
                                }
                            }
                            LiveEvent::SpeechCancel { utterance_id } => {
                                if activity
                                    .live_stream
                                    .as_ref()
                                    .is_some_and(|s| s.utterance_id == utterance_id)
                                {
                                    resume_from_probe(
                                        &mut activity,
                                        &api,
                                        &mut binding,
                                        &mut cursor,
                                        &mut cursor_for,
                                        &mut poll,
                                        &mut next,
                                        &mut base,
                                        &mut alert_until,
                                        &mut suppress_poll_replies,
                                        &mut awaiting_poll_reply,
                                        committed_epoch,
                                        &host_log,
                                    );
                                }
                            }
                        }
                    }
                } else if bound_live {
                    if activity.live_mic.as_ref().is_some_and(|m| m.is_streaming()) {
                        activity.live_mic = None;
                    }
                    if activity.live_mic.is_none() {
                        activity.live_mic = LiveCapture::start();
                    }
                    if let Some(wav) = activity.live_mic.as_mut().and_then(LiveCapture::take_utterance) {
                        activity.live_mic = None;
                        if let (Some(server), Some(bound)) = (&api, &binding) {
                            activity.job = Some(Box::pin(server.clone().dictate(bound.clone(), wav, true)));
                        }
                    }
                } else if activity.live_mic.is_some() {
                    activity.live_mic = None;
                }

                if poll.is_none() && Instant::now()>=next {
                    next=Instant::now()+Duration::from_secs(2);
                    let server=discover(&file).ok();
                    if api.as_ref().map(|a|&a.server)!=server.as_ref(){
                        activity=Activity::default();
                        binding=None;
                        alert_until=None;
                        suppress_poll_replies=false;
                        awaiting_poll_reply=false;
                        base=Phase::Offline;
                        api=server.map(|server|Api{http:http.clone(),server,file:file.clone()});
                    }
                    if let Some(server)=&api {
                        poll_epoch = committed_epoch;
                        poll=Some(Box::pin(server.clone().snapshot()));
                    }
                }
            }
            result=wait(&mut activity.interrupt_job)=>{
                activity.interrupt_job = None;
                let _ = result;
            }
            result=wait(&mut activity.probe_job)=>{
                activity.probe_job = None;
                match result {
                    Ok(ep) => {
                        if let Some(stream) = activity.live_stream.as_mut().filter(|s| s.epoch == ep) {
                            stream.probe_acked = true;
                        }
                    }
                    Err(phase) => {
                        if phase == Phase::Unbound {
                            activity = Activity::default();
                            binding = None;
                            suppress_poll_replies = false;
                            awaiting_poll_reply = false;
                            base = Phase::Error;
                            alert_until = Some(Instant::now() + Duration::from_millis(1500));
                            poll = None;
                            next = Instant::now();
                        } else {
                            resume_from_probe(
                                &mut activity,
                                &api,
                                &mut binding,
                                &mut cursor,
                                &mut cursor_for,
                                &mut poll,
                                &mut next,
                                &mut base,
                                &mut alert_until,
                                &mut suppress_poll_replies,
                                &mut awaiting_poll_reply,
                                committed_epoch,
                                &host_log,
                            );
                            if phase == Phase::Offline {
                                base = Phase::Offline;
                                poll = None;
                                next = Instant::now();
                            }
                        }
                    }
                }
            }
            result=wait(&mut activity.commit_job)=>{
                activity.commit_job = None;
                let pending = activity.pending_commit.take();
                match result {
                    Ok(ep) => {
                        if ep < committed_epoch {
                            continue;
                        }
                        match pending {
                            Some(PendingCommit::LiveMessage {
                                epoch,
                                binding: bound,
                                prompt,
                            }) if epoch == ep => {
                                if let Some(server) = &api {
                                    activity.in_flight_message_epoch = Some(epoch);
                                    activity.job = Some(Box::pin(
                                        server.clone().dispatch_voice_message(
                                            bound,
                                            prompt,
                                            Some(epoch),
                                        ),
                                    ));
                                }
                            }
                            Some(PendingCommit::Ptt {
                                epoch,
                                binding: bound,
                                released_wav: Some(bytes),
                            }) if epoch == ep => {
                                if let Some(server) = &api {
                                    activity.in_flight_message_epoch = Some(epoch);
                                    activity.job = Some(Box::pin(
                                        server.clone().dictate_with_epoch(
                                            bound,
                                            bytes,
                                            false,
                                            Some(epoch),
                                        ),
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }
                    Err(phase) => {
                        base = if phase == Phase::Unbound { Phase::Error } else { phase };
                        if phase == Phase::Unbound {
                            activity = Activity::default();
                            binding = None;
                            suppress_poll_replies = false;
                            awaiting_poll_reply = false;
                            alert_until = Some(Instant::now() + Duration::from_millis(1500));
                        }
                        if phase != Phase::Error {
                            poll = None;
                            next = Instant::now();
                        }
                    }
                }
            }
            result=wait(&mut activity.stream_job)=>{
                activity.stream_job = None;
                match result {
                    Ok(chunk_res) => {
                        if activity
                            .live_stream
                            .as_ref()
                            .is_none_or(|s| s.epoch != chunk_res.epoch)
                        {
                            // Superseded by a newer probe/interrupt.
                            continue;
                        }
                        if chunk_res.final_chunk {
                            let check_echo = activity
                                .live_stream
                                .as_ref()
                                .is_some_and(|s| s.check_transcript_echo);
                            let is_echo = chunk_res.text.as_deref().is_some_and(|t| {
                                check_echo && activity.echo_guard.is_echo(t)
                            });
                            match chunk_res.text {
                                Some(prompt) if !is_echo => {
                                    let Some(stream) = activity.live_stream.take() else {
                                        continue;
                                    };
                                    committed_epoch = stream.epoch;
                                    poll = None;
                                    suppress_poll_replies = true;
                                    awaiting_poll_reply = false;
                                    activity.cancel_for_commit();
                                    if let Some(server) = &api {
                                        activity.pending_commit = Some(PendingCommit::LiveMessage {
                                            epoch: stream.epoch,
                                            binding: stream.binding.clone(),
                                            prompt,
                                        });
                                        activity.commit_job = Some(Box::pin(
                                            server.clone().interrupt(
                                                stream.binding,
                                                stream.epoch,
                                                InterruptMode::Commit,
                                            ),
                                        ));
                                    }
                                }
                                _ => {
                                    // Empty, wake-only, or echoed transcript: discard probe and resume prior work.
                                    resume_from_probe(
                                        &mut activity,
                                        &api,
                                        &mut binding,
                                        &mut cursor,
                                        &mut cursor_for,
                                        &mut poll,
                                        &mut next,
                                        &mut base,
                                        &mut alert_until,
                                        &mut suppress_poll_replies,
                                        &mut awaiting_poll_reply,
                                        committed_epoch,
                                        &host_log,
                                    );
                                }
                            }
                        }
                    }
                    Err(phase) => {
                        if phase == Phase::Unbound {
                            activity = Activity::default();
                            binding = None;
                            suppress_poll_replies = false;
                            awaiting_poll_reply = false;
                            base = Phase::Error;
                            alert_until = Some(Instant::now() + Duration::from_millis(1500));
                            poll = None;
                            next = Instant::now();
                        } else {
                            // Upload error on a tentative probe must not lose prior answer: resume!
                            resume_from_probe(
                                &mut activity,
                                &api,
                                &mut binding,
                                &mut cursor,
                                &mut cursor_for,
                                &mut poll,
                                &mut next,
                                &mut base,
                                &mut alert_until,
                                &mut suppress_poll_replies,
                                &mut awaiting_poll_reply,
                                committed_epoch,
                                &host_log,
                            );
                            if phase == Phase::Offline {
                                base = Phase::Offline;
                                poll = None;
                                next = Instant::now();
                            }
                        }
                    }
                }
            }
            result=wait(&mut poll)=>{
                poll=None;
                match result {
                    Ok(snapshot)=>{
                        if binding.as_ref().is_none_or(|b| !b.same_destination(&snapshot.binding)) {
                            // Starting the standalone conversation is not a rebind.
                            if !binding.as_ref().is_some_and(|b| b.adopted_by(&snapshot.binding)) {
                                activity=Activity::default();
                                suppress_poll_replies=false;
                                awaiting_poll_reply=false;
                            }
                            binding=Some(snapshot.binding.clone());
                        } else if let Some(b) = binding.as_mut() {
                            b.listen_mode = snapshot.binding.listen_mode.clone();
                        }
                        if cursor_for.as_ref().is_none_or(|b| !b.same_destination(&snapshot.binding)) {
                            // A conversation the Island just started has no history to skip.
                            cursor=cursor_for.as_ref()
                                .filter(|b| b.adopted_by(&snapshot.binding))
                                .map(|_| 0);
                            cursor_for=Some(snapshot.binding.clone());
                        }
                        if alert_until.is_some_and(|t| Instant::now()<t) {
                            base=Phase::Error;
                        } else {
                            alert_until=None;
                            base=if snapshot.running {Phase::Working} else if snapshot.failed {Phase::Error} else {Phase::Idle};
                        }
                        if snapshot.binding.is_standalone()
                            && (poll_epoch < committed_epoch || suppress_poll_replies)
                        {
                            // Suppress stale poll replies after commit/stop.
                            // Avoid advancing cursor while a current-epoch voice/message is in flight
                            // so its immediate reply cannot be skipped by a racing poll.
                            if activity.in_flight_message_epoch.is_none() {
                                advance_cursor_silently(&mut cursor, &snapshot);
                            }
                        } else {
                            if awaiting_poll_reply && snapshot.binding.is_standalone() {
                                let latest_user = snapshot
                                    .turns
                                    .iter()
                                    .rev()
                                    .find(|t| t["role"] == "user")
                                    .and_then(|t| t["id"].as_u64());
                                if cursor.is_none() {
                                    cursor = Some(latest_user.unwrap_or(0));
                                } else if let (Some(after), Some(uid)) = (cursor, latest_user) {
                                    if uid > after {
                                        cursor = Some(uid);
                                    }
                                }
                            }
                            let spoken = replies(&mut cursor, &snapshot);
                            if awaiting_poll_reply && !snapshot.running && (!spoken.is_empty() || snapshot.failed) {
                                awaiting_poll_reply = false;
                            }
                            for reply in spoken {
                                let chunks = spoken_chunks(&reply, &snapshot.binding.tts)
                                    .into_iter()
                                    .filter(|chunk| !chunk.trim().is_empty());
                                if activity.is_probing() {
                                    activity.held_poll_replies.extend(chunks);
                                } else {
                                    activity.queue.extend(chunks);
                                }
                            }
                        }
                    }
                    Err(phase)=>{
                        base=phase;
                        // Only a lost destination cancels local work. A slow or failed
                        // poll must not cut off playback; each speech job re-verifies
                        // the binding, and the next good poll catches a real rebind.
                        if phase==Phase::Unbound {
                            activity=Activity::default();
                            binding=None;
                            suppress_poll_replies=false;
                            awaiting_poll_reply=false;
                        }
                    }
                }
            }
            result=wait(&mut activity.job)=>{
                activity.job = None;
                activity.in_flight_message_epoch = None;
                let speaking_text = activity.speaking.take();
                if activity.is_probing() {
                    let mut held_result = result;
                    if let Ok(ref mut done) = held_result {
                        if let Some(ref mut player) = done.player {
                            player.pause();
                        }
                    }
                    activity.held_done.push_back((speaking_text, held_result));
                } else {
                    apply_job_completion(
                        speaking_text,
                        result,
                        &mut activity,
                        &api,
                        &mut binding,
                        &mut cursor,
                        &mut cursor_for,
                        &mut poll,
                        &mut next,
                        &mut base,
                        &mut alert_until,
                        &mut suppress_poll_replies,
                        &mut awaiting_poll_reply,
                        committed_epoch,
                        &host_log,
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deepseek_bills_han_twice_and_other_code_points_once() {
        for han in [
            '漢',
            '㐀',
            '\u{20000}',
            '\u{2EBF0}',
            '\u{30000}',
            '\u{323B0}',
        ] {
            let full = format!("{}{}", "🎙".repeat(5000), han.to_string().repeat(2500));
            let text = format!("{full}{han}");
            assert_eq!(spoken_chunks(&text, "deepseek"), [full, han.to_string()]);
        }
        let text = format!("{}漢", "a".repeat(9999));
        assert_eq!(
            spoken_chunks(&text, "deepseek"),
            ["a".repeat(9999), "漢".into()]
        );
    }

    #[test]
    fn deepseek_preserves_text_across_whitespace_boundaries() {
        let text = format!(
            "{}{}\n{}",
            "界".repeat(5000),
            " ".repeat(10001),
            "🙂".repeat(10001)
        );
        let parts = spoken_chunks(&text, "deepseek");
        assert_eq!(parts.concat(), text);
        assert!(parts
            .iter()
            .all(|s| s.chars().map(deepseek_units).sum::<usize>() <= 10000));
    }

    #[test]
    fn failed_synthesis_discards_pending_chunks() {
        let mut activity = Activity::default();
        activity.queue.push_back("second".into());
        assert!(matches!(activity.finish_job(Err(Phase::Error)), Err(Phase::Error)));
        assert!(activity.queue.is_empty());
    }

    #[test]
    fn offline_synthesis_requeues_the_chunk_in_order() {
        let mut activity = Activity::default();
        activity.speaking = Some("first".into());
        activity.queue.push_back("second".into());
        assert!(matches!(activity.finish_job(Err(Phase::Offline)), Err(Phase::Offline)));
        assert_eq!(activity.queue, ["first", "second"]);
        assert!(activity.speaking.is_none());
        activity.speaking = Some("first".into());
        assert!(matches!(activity.finish_job(Err(Phase::Unbound)), Err(Phase::Unbound)));
        assert!(activity.queue.is_empty());
    }

    #[test]
    fn offline_synthesis_retries_are_bounded() {
        let mut activity = Activity::default();
        activity.queue.push_back("second".into());
        for _ in 0..MAX_SPEAK_RETRIES {
            activity.speaking = Some("first".into());
            assert!(matches!(activity.finish_job(Err(Phase::Offline)), Err(Phase::Offline)));
            assert_eq!(activity.queue.front().map(String::as_str), Some("first"));
            activity.queue.pop_front();
        }
        activity.speaking = Some("first".into());
        assert!(matches!(activity.finish_job(Err(Phase::Offline)), Err(Phase::Offline)));
        assert!(activity.queue.is_empty(), "retries must stop after MAX_SPEAK_RETRIES");
    }

    #[test]
    fn dictation_reports_started_conversation() {
        let mut activity = Activity::default();
        let done = Done {
            player: None,
            island: Some("island-1".into()),
            reply: Some("Hi.".into()),
            turn_id: Some(2),
            poll_reply: false,
            host: Vec::new(),
            epoch: Some(42),
        };
        let finished = activity.finish_job(Ok(done)).ok().unwrap();
        assert_eq!(
            (finished.island, finished.reply, finished.turn_id, finished.epoch),
            (Some("island-1".into()), Some("Hi.".into()), Some(2), Some(42))
        );
    }

    #[test]
    fn immediate_reply_deduplicates_against_intervening_poll() {
        let mut cursor = Some(0);
        assert_eq!(
            take_immediate_reply(&mut cursor, Some("Hello.".into()), Some(2)),
            Some("Hello.".into())
        );
        assert_eq!(cursor, Some(2));
        // If a poll already advanced the cursor to 2, immediate reply must not double-speak.
        assert_eq!(
            take_immediate_reply(&mut cursor, Some("Hello.".into()), Some(2)),
            None
        );
        assert_eq!(cursor, Some(2));
    }

    #[test]
    fn playback_only_discards_pending_chunks_on_error() {
        let mut activity = Activity::default();
        activity.queue.push_back("second".into());
        activity.playback_status(Some(false)).unwrap();
        activity.playback_status(Some(true)).unwrap();
        assert_eq!(activity.queue.len(), 1);
        assert_eq!(activity.playback_status(None), Err(Phase::Error));
        assert!(activity.queue.is_empty());
    }

    fn snapshot_with_history() -> Snapshot {
        Snapshot {
            binding: Binding {
                id: "sess-1".into(),
                tts: "windows".into(),
                voice: String::new(),
                stt: "groq".into(),
                listen_mode: "ptt".into(),
                target: "sess-1".into(),
            },
            failed: false,
            running: false,
            turns: vec![json!({"id":1,"role":"assistant","text":"old"})],
        }
    }

    #[test]
    fn expected_binding_includes_empty_or_selected_voice() {
        let mut binding = snapshot_with_history().binding;
        for voice in ["", "selected"] {
            binding.voice = voice.into();
            assert_eq!(
                json!(binding),
                json!({"sessionId": "sess-1", "stt": "groq", "tts": "windows", "voice": voice})
            );
        }
    }

    #[test]
    fn connect_or_rebind_after_answer_waits_for_idle() {
        let mut snapshot = snapshot_with_history();
        snapshot.running = true;
        snapshot.turns.extend([
            json!({"id":2,"role":"user","text":"question"}),
            json!({"id":3,"role":"assistant","text":"answer"}),
        ]);
        let mut cursor = None;
        assert!(replies(&mut cursor, &snapshot).is_empty());
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = false;
        assert_eq!(replies(&mut cursor, &snapshot), ["answer"]);
        assert!(replies(&mut cursor, &snapshot).is_empty());
    }

    #[test]
    fn connect_before_answer_skips_history_and_discards_failed_run() {
        let mut snapshot = snapshot_with_history();
        snapshot.running = true;
        snapshot
            .turns
            .push(json!({"id":2,"role":"user","text":"question"}));
        let mut cursor = None;
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = false;
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = true;
        snapshot
            .turns
            .push(json!({"id":3,"role":"assistant","text":"partial"}));
        cursor = None;
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = false;
        snapshot.failed = true;
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.failed = false;
        assert!(replies(&mut cursor, &snapshot).is_empty());
    }

    #[test]
    fn only_new_completed_replies_once() {
        let mut cursor = None;
        let mut snapshot = snapshot_with_history();
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = true;
        snapshot.turns.extend([
            json!({"id":2,"role":"user","text":"question"}),
            json!({"id":3,"role":"assistant","text":"error","author":"system"}),
            json!({"id":4,"role":"assistant","text":" answer "}),
        ]);
        assert!(replies(&mut cursor, &snapshot).is_empty());
        snapshot.running = false;
        assert_eq!(replies(&mut cursor, &snapshot), ["answer"]);
        assert!(replies(&mut cursor, &snapshot).is_empty());
        assert!(replies(&mut None, &snapshot).is_empty());
    }

    #[test]
    fn destination_is_part_of_binding_identity() {
        let bound = snapshot_with_history().binding;
        let standalone = Binding { id: String::new(), target: String::new(), ..bound.clone() };
        let started = Binding { target: "island-1".into(), ..standalone.clone() };
        let replaced = Binding { target: "island-2".into(), ..standalone.clone() };
        assert_ne!(standalone, started);
        assert_ne!(started, replaced);
        assert!(standalone.adopted_by(&started));
        assert!(!started.adopted_by(&replaced));
        assert!(!started.adopted_by(&standalone));
        assert!(!bound.adopted_by(&started));
        let changed_voice = Binding { voice: "other".into(), ..started.clone() };
        assert!(!standalone.adopted_by(&changed_voice));
    }

    #[test]
    fn adopted_conversation_speaks_reply_that_finished_before_first_poll() {
        let mut snapshot = snapshot_with_history();
        snapshot.turns = vec![
            json!({"id":7,"role":"user","text":"question"}),
            json!({"id":8,"role":"assistant","text":"answer"}),
        ];
        let mut cursor = Some(0);
        assert_eq!(replies(&mut cursor, &snapshot), ["answer"]);
        assert!(replies(&mut cursor, &snapshot).is_empty());
    }

    #[test]
    fn speaks_only_the_tldr_of_a_sectioned_reply() {
        let reply = "<reply id=\"greeting_2\" rev=\"1\" sections=\"tldr,bullets\">\n<tldr>\nHey! I'm **right here**.\n</tldr>\n<bullets>\n- one\n</bullets>\n</reply>\n<next-steps>x</next-steps>";
        assert_eq!(speakable(reply), "Hey! I'm right here.");
        assert_eq!(speakable("<reply><tldr>Unclosed answer"), "Unclosed answer");
    }

    #[test]
    fn plain_replies_drop_markdown_labels_and_protocol_blocks() {
        assert_eq!(speakable("TL;DR:\n  Hey! All good here."), "Hey! All good here.");
        assert_eq!(
            speakable("## Status\n- Goal `#179` is [working](http://x)\n<next-steps>\n[]\n</next-steps>"),
            "Status Goal 179 is working"
        );
        assert_eq!(speakable("<reply></reply>"), "");
    }

    #[test]
    fn speech_skips_review_json_and_keeps_literal_angle_brackets() {
        assert_eq!(
            speakable("Shipped it.\n<review>{\"v\":1,\"thesis\":\"x\"}</review>"),
            "Shipped it."
        );
        assert_eq!(speakable("<tldr>latency < 200ms, all good</tldr>"), "latency < 200ms, all good");
        assert_eq!(speakable("if x<y then retry"), "if x<y then retry");
        assert_eq!(speakable("> quoted note"), "quoted note");
        assert_eq!(
            speakable("<reply><tldr></tldr><bullets>- Build passed</bullets></reply>"),
            "Build passed"
        );
    }

    #[test]
    fn session_is_one_path_component() {
        assert!(valid_id("sess-1_2"));
        for id in ["", "..", "x/y", "x?y", "x%2Fy", "a#b"] {
            assert!(!valid_id(id));
        }
    }

    #[test]
    fn epoch_clock_is_positive_safe_unix_microseconds_and_strictly_increasing() {
        let mut clock = EpochClock::default();
        let e1 = clock.next();
        let e2 = clock.next();
        assert!(e1 >= 1 && e1 <= MAX_SAFE_INTEGER);
        assert!(e2 > e1 && e2 <= MAX_SAFE_INTEGER);

        // Clock regression and duplicate timestamps still produce strictly increasing epochs.
        let mut det = EpochClock::default();
        assert_eq!(det.next_at(0), 1);
        assert_eq!(det.next_at(1_000_000), 1_000_000);
        assert_eq!(det.next_at(1_000_000), 1_000_001);
        assert_eq!(det.next_at(500_000), 1_000_002);
        assert_eq!(det.next_at(u64::MAX), MAX_SAFE_INTEGER);
        assert_eq!(det.current(), MAX_SAFE_INTEGER);
    }

    struct MockServer {
        port: u16,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
        access_file: PathBuf,
    }

    impl MockServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&str, &str, Value) -> (u16, Value) + Send + Sync + 'static,
        {
            use std::io::{Read, Write};
            use std::net::TcpListener;
            use std::sync::{
                atomic::{AtomicBool, Ordering},
                Arc,
            };

            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = stop.clone();
            let handler = Arc::new(handler);

            let handle = std::thread::spawn(move || {
                for incoming in listener.incoming() {
                    if stop_bg.load(Ordering::Relaxed) {
                        break;
                    }
                    let Ok(mut stream) = incoming else { break };
                    let h = handler.clone();
                    std::thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        let mut header_end = None;
                        let mut content_len = 0usize;
                        loop {
                            match stream.read(&mut tmp) {
                                Ok(0) | Err(_) => return,
                                Ok(n) => {
                                    buf.extend_from_slice(&tmp[..n]);
                                    if header_end.is_none() {
                                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                            header_end = Some(pos + 4);
                                            let headers = String::from_utf8_lossy(&buf[..pos]);
                                            for line in headers.lines() {
                                                if let Some((k, v)) = line.split_once(':') {
                                                    if k.eq_ignore_ascii_case("content-length") {
                                                        content_len = v.trim().parse().unwrap_or(0);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if let Some(end) = header_end {
                                        if buf.len() >= end + content_len {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        let end = header_end.unwrap();
                        let head = String::from_utf8_lossy(&buf[..end]);
                        let mut first = head.lines().next().unwrap_or("").split_whitespace();
                        let method = first.next().unwrap_or("GET").to_string();
                        let path = first.next().unwrap_or("/").to_string();
                        let body_bytes = &buf[end..end + content_len];
                        let body: Value = if body_bytes.is_empty() {
                            Value::Null
                        } else {
                            serde_json::from_slice(body_bytes).unwrap_or(Value::Null)
                        };
                        let (status, resp_json) = h(&method, &path, body);
                        let resp_body = serde_json::to_vec(&resp_json).unwrap();
                        let header = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            resp_body.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&resp_body);
                        let _ = stream.flush();
                    });
                }
            });

            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let access_file = std::env::temp_dir().join(format!(
                "relie-island-mock-{}-{n}.json",
                std::process::id()
            ));
            std::fs::write(
                &access_file,
                serde_json::to_vec(&json!({"port": port, "token": "tok-test"})).unwrap(),
            )
            .unwrap();
            Self {
                port,
                stop,
                handle: Some(handle),
                access_file,
            }
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
            let _ = std::fs::remove_file(&self.access_file);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_live_stream_sends_interrupt_sequential_chunks_and_matching_epoch() {
        use std::sync::{Arc, Mutex};

        let log: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let log_srv = log.clone();
        let server = MockServer::start(move |_method, path, body| {
            if path != "/api/voice/settings" && !path.starts_with("/api/sessions/") {
                log_srv.lock().unwrap().push((path.to_string(), body.clone()));
            }
            match path {
                "/api/voice/settings" => (
                    200,
                    json!({
                        "sessionId": "",
                        "islandSessionId": "island-1",
                        "stt": "groq",
                        "tts": "groq",
                        "voice": "",
                        "listenMode": "live"
                    }),
                ),
                "/api/sessions/island-1" => (
                    200,
                    json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
                ),
                "/api/voice/interrupt" => (200, json!({"ok": true})),
                "/api/voice/transcribe" => {
                    if body["final"].as_bool() == Some(true) {
                        (200, json!({"text": "check goals"}))
                    } else {
                        (200, json!({"ok": true}))
                    }
                }
                "/api/voice/message" => (
                    200,
                    json!({
                        "id": "island-1",
                        "reply": "",
                        "turnId": 2,
                        "host": [{"type": "show_web", "hash": "#goals"}]
                    }),
                ),
                _ => (404, json!({"error": "not found"})),
            }
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();
        let host_log = Arc::new(Mutex::new(Vec::new()));

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    Some(host_log.clone()),
                ));

                // Wait until connected & Idle
                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline, "timed out waiting for Idle");
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                // Inject synthetic live utterance: SpeechStart + 2 non-final chunks + 1 final chunk
                let wav = crate::audio::synthetic_wav();
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: false,
                        wav: wav.clone(),
                    })
                    .unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 1,
                        final_chunk: false,
                        wav: wav.clone(),
                    })
                    .unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 2,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    assert!(Instant::now() < deadline, "timed out waiting for voice/message");
                    if log.lock().unwrap().iter().any(|(p, _)| p == "/api/voice/message") {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                let calls = log.lock().unwrap().clone();
                let probe_idx = calls
                    .iter()
                    .position(|(p, b)| {
                        p == "/api/voice/interrupt" && b["mode"].as_str() == Some("probe")
                    })
                    .expect("expected probe voice/interrupt");
                let epoch = calls[probe_idx].1["epoch"].as_u64().unwrap();
                assert!(epoch >= 1 && epoch <= MAX_SAFE_INTEGER);

                let first_chunk_idx = calls
                    .iter()
                    .position(|(p, _)| p == "/api/voice/transcribe")
                    .expect("expected voice/transcribe");
                assert!(
                    probe_idx < first_chunk_idx,
                    "client must await probe ack before uploading chunks"
                );

                let chunks: Vec<&Value> = calls
                    .iter()
                    .filter(|(p, _)| p == "/api/voice/transcribe")
                    .map(|(_, b)| b)
                    .collect();
                assert_eq!(chunks.len(), 3);
                for (i, c) in chunks.iter().enumerate() {
                    assert_eq!(c["epoch"].as_u64(), Some(epoch));
                    assert_eq!(c["seq"].as_u64(), Some(i as u64));
                    assert_eq!(c["final"].as_bool(), Some(i == 2));
                    assert_eq!(c["tentative"].as_bool(), Some(true));
                    let decoded = STANDARD.decode(c["audio"].as_str().unwrap()).unwrap();
                    assert_eq!(&decoded[..4], b"RIFF");
                }

                let last_chunk_idx = calls
                    .iter()
                    .rposition(|(p, _)| p == "/api/voice/transcribe")
                    .unwrap();
                let commit_idx = calls
                    .iter()
                    .position(|(p, b)| {
                        p == "/api/voice/interrupt" && b["mode"].as_str() == Some("commit")
                    })
                    .expect("expected commit voice/interrupt");
                let msg_idx = calls
                    .iter()
                    .position(|(p, _)| p == "/api/voice/message")
                    .unwrap();
                assert!(
                    last_chunk_idx < commit_idx && commit_idx < msg_idx,
                    "client must await commit ack after final transcribe and before voice/message"
                );
                assert_eq!(calls[commit_idx].1["epoch"].as_u64(), Some(epoch));
                assert_eq!(calls[msg_idx].1["epoch"].as_u64(), Some(epoch));
                assert_eq!(calls[msg_idx].1["prompt"].as_str(), Some("check goals"));
                assert_eq!(calls[msg_idx].1["standalone"].as_bool(), Some(true));

                let hosts = host_log.lock().unwrap().clone();
                assert_eq!(hosts, vec![json!({"type": "show_web", "hash": "#goals"})]);
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_barge_in_race_cancels_old_job_and_suppresses_stale_host_actions() {
        use std::sync::{Arc, Mutex};

        let interrupts: Arc<Mutex<Vec<(u64, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let messages: Arc<Mutex<Vec<(String, u64)>>> = Arc::new(Mutex::new(Vec::new()));
        let first_msg_started = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let int_srv = interrupts.clone();
        let msg_srv = messages.clone();
        let first_srv = first_msg_started.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => (
                200,
                json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
            ),
            "/api/voice/interrupt" => {
                if let Some(ep) = body["epoch"].as_u64() {
                    let mode = body["mode"].as_str().unwrap_or("").to_string();
                    int_srv.lock().unwrap().push((ep, mode));
                }
                (200, json!({"ok": true}))
            }
            "/api/voice/transcribe" => {
                let count = msg_srv.lock().unwrap().len();
                let text = if count == 0 && !first_srv.load(std::sync::atomic::Ordering::Relaxed) {
                    "first slow command"
                } else {
                    "second barge in"
                };
                (200, json!({"text": text}))
            }
            "/api/voice/message" => {
                let prompt = body["prompt"].as_str().unwrap_or("").to_string();
                let epoch = body["epoch"].as_u64().unwrap_or(0);
                msg_srv.lock().unwrap().push((prompt.clone(), epoch));
                if prompt == "first slow command" {
                    first_srv.store(true, std::sync::atomic::Ordering::Relaxed);
                    // Simulate slow brain turn so barge-in arrives while in-flight
                    std::thread::sleep(Duration::from_millis(350));
                    (
                        200,
                        json!({
                            "id": "island-1",
                            "reply": "",
                            "turnId": 2,
                            "host": [{"type": "show_web", "hash": "#stale"}]
                        }),
                    )
                } else {
                    (
                        200,
                        json!({
                            "id": "island-1",
                            "reply": "",
                            "turnId": 3,
                            "host": [{"type": "show_web", "hash": "#fresh"}]
                        }),
                    )
                }
            }
            _ => (404, json!({"error": "not found"})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();
        let host_log = Arc::new(Mutex::new(Vec::new()));

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    Some(host_log.clone()),
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                // Start utterance 1
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                // Wait until utterance 1's voice/message is in flight on the server
                let deadline = Instant::now() + Duration::from_secs(3);
                while !first_msg_started.load(std::sync::atomic::Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                // Barge in with utterance 2 while utterance 1 is still pending!
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 2 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 2,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                // Wait until utterance 2 completes and records its host action
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    assert!(Instant::now() < deadline, "timed out waiting for fresh host action");
                    if !host_log.lock().unwrap().is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                // Let utterance 1's slow server thread finish to verify its stale action never executes
                tokio::time::sleep(Duration::from_millis(400)).await;
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                let ints = interrupts.lock().unwrap().clone();
                let commits: Vec<u64> = ints
                    .iter()
                    .filter(|(_, m)| m == "commit")
                    .map(|(e, _)| *e)
                    .collect();
                assert!(commits.len() >= 2, "expected commit for both utterances, got {ints:?}");
                assert!(commits[1] > commits[0], "newer epoch must strictly supersede older");

                let hosts = host_log.lock().unwrap().clone();
                assert_eq!(
                    hosts,
                    vec![json!({"type": "show_web", "hash": "#fresh"})],
                    "stale host action from interrupted utterance must be suppressed"
                );
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stop_sends_interrupt_and_suppresses_stale_poll_replies() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        let interrupt_modes: Arc<std::sync::Mutex<Vec<String>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let speak_count = Arc::new(AtomicUsize::new(0));
        let emit_stale_turn = Arc::new(AtomicBool::new(false));

        let int_srv = interrupt_modes.clone();
        let spk_srv = speak_count.clone();
        let stale_srv = emit_stale_turn.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => {
                let turns = if stale_srv.load(Ordering::Relaxed) {
                    vec![json!({"id": 5, "role": "assistant", "text": "stale interrupted reply"})]
                } else {
                    vec![]
                };
                (
                    200,
                    json!({"session": {"id": "island-1", "status": "idle"}, "turns": turns}),
                )
            }
            "/api/voice/interrupt" => {
                int_srv
                    .lock()
                    .unwrap()
                    .push(body["mode"].as_str().unwrap_or("").to_string());
                (200, json!({"ok": true}))
            }
            "/api/voice/speak" => {
                spk_srv.fetch_add(1, Ordering::Relaxed);
                (200, json!({"audio": STANDARD.encode(crate::audio::synthetic_wav())}))
            }
            _ => (404, json!({"error": "not found"})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (_live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    None,
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                // Send Stop, then make the server return a stale assistant turn on subsequent polls.
                cmd_tx.send(Command::Stop).unwrap();
                emit_stale_turn.store(true, Ordering::Relaxed);

                let deadline = Instant::now() + Duration::from_secs(3);
                while interrupt_modes.lock().unwrap().is_empty() {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                // Wait long enough for a poll cycle to observe the stale turn
                tokio::time::sleep(Duration::from_millis(2200)).await;
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(interrupt_modes.lock().unwrap().as_slice(), ["stop"]);
                assert_eq!(
                    speak_count.load(Ordering::Relaxed),
                    0,
                    "stale poll reply after Stop must be suppressed"
                );
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn interrupt_and_chunk_retries_are_bounded_and_409_does_not_retry() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let int_attempts = Arc::new(AtomicUsize::new(0));
        let chunk_attempts = Arc::new(AtomicUsize::new(0));
        let conflict_attempts = Arc::new(AtomicUsize::new(0));

        let i_srv = int_attempts.clone();
        let c_srv = chunk_attempts.clone();
        let x_srv = conflict_attempts.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/interrupt" => {
                if body["epoch"].as_u64() == Some(99) {
                    x_srv.fetch_add(1, Ordering::Relaxed);
                    (409, json!({"error": "superseded"}))
                } else {
                    i_srv.fetch_add(1, Ordering::Relaxed);
                    (503, json!({"error": "transient"}))
                }
            }
            "/api/voice/transcribe" => {
                c_srv.fetch_add(1, Ordering::Relaxed);
                (503, json!({"error": "transient"}))
            }
            _ => (404, json!({})),
        });

        let api = Api {
            server: discover(&server.access_file).unwrap(),
            file: server.access_file.clone(),
            http: Client::builder()
                .no_proxy()
                .redirect(redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        let binding = Binding {
            id: String::new(),
            tts: "groq".into(),
            voice: String::new(),
            stt: "groq".into(),
            listen_mode: "live".into(),
            target: "island-1".into(),
        };

        assert!(matches!(
            api.clone().interrupt(binding.clone(), 1, InterruptMode::Probe).await,
            Err(Phase::Error)
        ));
        assert_eq!(int_attempts.load(Ordering::Relaxed), MAX_INTERRUPT_RETRIES + 1);

        assert!(matches!(
            api.clone().interrupt(binding.clone(), 99, InterruptMode::Commit).await,
            Err(Phase::Error)
        ));
        assert_eq!(conflict_attempts.load(Ordering::Relaxed), 1, "409 must not retry");

        assert!(matches!(
            api.clone()
                .transcribe_live_chunk(binding, 2, 0, false, true, crate::audio::synthetic_wav())
                .await,
            Err(Phase::Error)
        ));
        assert_eq!(chunk_attempts.load(Ordering::Relaxed), MAX_CHUNK_RETRIES + 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn bound_session_preserves_single_wav_without_epoch_or_interrupt() {
        use std::sync::{Arc, Mutex};

        let log: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let log_srv = log.clone();
        let server = MockServer::start(move |_method, path, body| {
            log_srv.lock().unwrap().push((path.to_string(), body));
            match path {
                "/api/voice/settings" => (
                    200,
                    json!({"sessionId": "sess-1", "stt": "groq", "tts": "windows", "voice": "", "listenMode": "ptt"}),
                ),
                "/api/sessions/sess-1" => (
                    200,
                    json!({"session": {"id": "sess-1", "status": "idle"}, "turns": []}),
                ),
                "/api/voice/transcribe" => (200, json!({"text": "hello bound"})),
                "/api/voice/message" => (200, json!({"ok": true})),
                _ => (404, json!({})),
            }
        });

        let api = Api {
            server: discover(&server.access_file).unwrap(),
            file: server.access_file.clone(),
            http: Client::builder()
                .no_proxy()
                .redirect(redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        let bound = api.settings().await.unwrap();
        assert!(!bound.is_standalone());
        api.clone()
            .dictate(bound, crate::audio::synthetic_wav(), false)
            .await
            .unwrap();

        let calls = log.lock().unwrap().clone();
        assert!(!calls.iter().any(|(p, _)| p == "/api/voice/interrupt"));
        let tr = calls.iter().find(|(p, _)| p == "/api/voice/transcribe").unwrap();
        assert!(tr.1.get("epoch").is_none());
        assert!(tr.1.get("seq").is_none());
        assert!(tr.1.get("final").is_none());
        let msg = calls.iter().find(|(p, _)| p == "/api/voice/message").unwrap();
        assert!(msg.1.get("epoch").is_none());
        assert_eq!(msg.1["standalone"].as_bool(), Some(false));
    }

    #[test]
    fn transcript_echo_guard_handles_playback_tail_and_genuine_interruption() {
        let mut guard = TranscriptEchoGuard::default();
        let t0 = Instant::now();
        guard.record_spoken("All checks passed and the build is green.");
        assert!(guard.within_playback_or_tail(true, t0));
        assert!(guard.is_echo("the build is green"));
        assert!(!guard.is_echo("all checks passed build green"));
        assert!(!guard.is_echo("stop"));
        guard.mark_playback_ended(t0);
        assert!(guard.within_playback_or_tail(false, t0 + Duration::from_millis(200)));
        assert!(!guard.within_playback_or_tail(false, t0 + Duration::from_secs(1)));
        guard.record_spoken("Do you want me to close the session Fix login?");
        for answer in ["yes, close the session", "close the session", "close the login session"] {
            assert!(!guard.is_echo(answer));
        }
        assert!(!guard.is_echo("the build is green"));
        guard.record_spoken("No pending approvals. Should I pause goal 12?");
        assert!(!guard.is_echo("no"));
        assert!(guard.is_echo("Should I pause goal 12?"));
    }

    #[test]
    fn lost_capture_releases_partial_probe_but_allows_final_transcription() {
        let now = Instant::now();
        let mut p = ProbeProgress { last_chunk: now, complete: false };
        assert!(p.abandoned(false, now));
        assert!(!p.abandoned(true, now));
        p.complete = true;
        assert!(!p.abandoned(false, now));
        assert!(p.abandoned(true, now + PROBE_IDLE_LIMIT));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_probe_discarded_wake_or_silence_holds_and_resumes_prior_answer() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc, Mutex,
        };

        let interrupts: Arc<Mutex<Vec<(u64, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let spoken: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let msg_count = Arc::new(AtomicUsize::new(0));
        let first_msg_started = Arc::new(AtomicBool::new(false));
        let first_msg_release = Arc::new(AtomicBool::new(false));
        let first_msg_finished = Arc::new(AtomicBool::new(false));
        let probe2_release = Arc::new(AtomicBool::new(false));
        let probe2_seen = Arc::new(AtomicBool::new(false));

        let int_srv = interrupts.clone();
        let spk_srv = spoken.clone();
        let msg_srv = msg_count.clone();
        let f_start = first_msg_started.clone();
        let f_rel = first_msg_release.clone();
        let f_fin = first_msg_finished.clone();
        let p2_rel = probe2_release.clone();
        let p2_seen = probe2_seen.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => (
                200,
                json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
            ),
            "/api/voice/interrupt" => {
                let ep = body["epoch"].as_u64().unwrap_or(0);
                let mode = body["mode"].as_str().unwrap_or("").to_string();
                int_srv.lock().unwrap().push((ep, mode));
                (200, json!({"ok": true}))
            }
            "/api/voice/transcribe" => {
                if !f_start.load(Ordering::Relaxed) {
                    (200, json!({"text": "run first task"}))
                } else {
                    p2_seen.store(true, Ordering::Relaxed);
                    while !p2_rel.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    // Empty transcript (wake-only or silence)
                    (200, json!({"text": ""}))
                }
            }
            "/api/voice/message" => {
                msg_srv.fetch_add(1, Ordering::Relaxed);
                f_start.store(true, Ordering::Relaxed);
                while !f_rel.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                f_fin.store(true, Ordering::Relaxed);
                (
                    200,
                    json!({
                        "id": "island-1",
                        "reply": "Prior answer preserved.",
                        "turnId": 2,
                        "host": [{"type": "show_web", "hash": "#prior"}]
                    }),
                )
            }
            "/api/voice/speak" => {
                spk_srv
                    .lock()
                    .unwrap()
                    .push(body["text"].as_str().unwrap_or("").to_string());
                (
                    200,
                    json!({"audio": STANDARD.encode(crate::audio::synthetic_wav())}),
                )
            }
            _ => (404, json!({})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();
        let host_log = Arc::new(Mutex::new(Vec::new()));

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    Some(host_log.clone()),
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                // Utterance 1 commits and starts voice/message
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                while !first_msg_started.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                // Utterance 2 starts probing while utterance 1 is in flight
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 2 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 2,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                while !probe2_seen.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                // Let utterance 1 complete WHILE utterance 2 is still probing!
                first_msg_release.store(true, Ordering::Relaxed);
                let deadline = Instant::now() + Duration::from_secs(3);
                while !first_msg_finished.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                tokio::time::sleep(Duration::from_millis(80)).await;
                // Effects must be HELD while probing!
                assert!(
                    host_log.lock().unwrap().is_empty(),
                    "host actions must be held during active probe"
                );
                assert!(
                    spoken.lock().unwrap().is_empty(),
                    "TTS playback must be held during active probe"
                );

                // Now let probe 2 finish with empty text (wake-only / silence) -> resume!
                probe2_release.store(true, Ordering::Relaxed);

                let deadline = Instant::now() + Duration::from_secs(4);
                loop {
                    assert!(Instant::now() < deadline, "timed out waiting for resumed prior answer");
                    if !host_log.lock().unwrap().is_empty() && !spoken.lock().unwrap().is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(msg_count.load(Ordering::Relaxed), 1, "discarded probe must not send voice/message");
                assert_eq!(
                    *host_log.lock().unwrap(),
                    vec![json!({"type": "show_web", "hash": "#prior"})]
                );
                assert_eq!(*spoken.lock().unwrap(), vec!["Prior answer preserved."]);
                let ints = interrupts.lock().unwrap().clone();
                assert!(
                    ints.iter().any(|(_, m)| m == "resume"),
                    "discarded probe must send mode=resume, got {ints:?}"
                );
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_probe_upload_error_and_newer_probe_preserve_older_job() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };

        let interrupts: Arc<Mutex<Vec<(u64, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let first_msg_started = Arc::new(AtomicBool::new(false));
        let first_msg_release = Arc::new(AtomicBool::new(false));
        let probe2_epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let probe3_seen = Arc::new(AtomicBool::new(false));

        let int_srv = interrupts.clone();
        let f_start = first_msg_started.clone();
        let f_rel = first_msg_release.clone();
        let p2_ep = probe2_epoch.clone();
        let p3_seen = probe3_seen.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => (
                200,
                json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
            ),
            "/api/voice/interrupt" => {
                let ep = body["epoch"].as_u64().unwrap_or(0);
                let mode = body["mode"].as_str().unwrap_or("").to_string();
                int_srv.lock().unwrap().push((ep, mode.clone()));
                if mode == "probe" && f_start.load(Ordering::Relaxed) && p2_ep.load(Ordering::Relaxed) == 0 {
                    p2_ep.store(ep, Ordering::Relaxed);
                }
                (200, json!({"ok": true}))
            }
            "/api/voice/transcribe" => {
                let ep = body["epoch"].as_u64().unwrap_or(0);
                if !f_start.load(Ordering::Relaxed) {
                    (200, json!({"text": "first command"}))
                } else if ep == p2_ep.load(Ordering::Relaxed) {
                    // Slow probe 2 so probe 3 replaces it
                    std::thread::sleep(Duration::from_millis(250));
                    (200, json!({"text": "stale probe 2"}))
                } else {
                    // Probe 3 hits a 400 upload error -> must resume older job!
                    p3_seen.store(true, Ordering::Relaxed);
                    (400, json!({"error": "bad audio"}))
                }
            }
            "/api/voice/message" => {
                f_start.store(true, Ordering::Relaxed);
                while !f_rel.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(10));
                }
                (
                    200,
                    json!({
                        "id": "island-1",
                        "reply": "",
                        "turnId": 2,
                        "host": [{"type": "show_web", "hash": "#survived"}]
                    }),
                )
            }
            _ => (404, json!({})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();
        let host_log = Arc::new(Mutex::new(Vec::new()));

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    Some(host_log.clone()),
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                while !first_msg_started.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                // Probe 2 starts, then Probe 3 replaces Probe 2 before Probe 2 finishes.
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 2 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 2,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();
                let deadline = Instant::now() + Duration::from_secs(3);
                while probe2_epoch.load(Ordering::Relaxed) == 0 {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                live_tx.send(LiveEvent::SpeechStart { utterance_id: 3 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 3,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                while !probe3_seen.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }

                // Release utterance 1: it must still complete and execute its host action!
                first_msg_release.store(true, Ordering::Relaxed);
                let deadline = Instant::now() + Duration::from_secs(4);
                loop {
                    assert!(Instant::now() < deadline, "older job must remain recoverable after probe upload error");
                    if !host_log.lock().unwrap().is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(
                    *host_log.lock().unwrap(),
                    vec![json!({"type": "show_web", "hash": "#survived"})]
                );
                let ints = interrupts.lock().unwrap().clone();
                assert!(ints.iter().any(|(_, m)| m == "resume"));
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_transcript_echo_during_playback_tail_resumes_without_sending_message() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        };

        let interrupts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let messages: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let transcribe_calls = Arc::new(AtomicUsize::new(0));
        let spoke_once = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let int_srv = interrupts.clone();
        let msg_srv = messages.clone();
        let tr_srv = transcribe_calls.clone();
        let spk_srv = spoke_once.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => (
                200,
                json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
            ),
            "/api/voice/interrupt" => {
                int_srv
                    .lock()
                    .unwrap()
                    .push(body["mode"].as_str().unwrap_or("").to_string());
                (200, json!({"ok": true}))
            }
            "/api/voice/transcribe" => {
                let n = tr_srv.fetch_add(1, Ordering::Relaxed);
                match n {
                    0 => (200, json!({"text": "status update"})),
                    // Echo of TTS reply during playback tail
                    1 => (200, json!({"text": "the build is green"})),
                    // Genuine user command
                    _ => (200, json!({"text": "check my calendar"})),
                }
            }
            "/api/voice/message" => {
                let prompt = body["prompt"].as_str().unwrap_or("").to_string();
                msg_srv.lock().unwrap().push(prompt.clone());
                if prompt == "status update" {
                    (
                        200,
                        json!({
                            "id": "island-1",
                            "reply": "All checks passed and the build is green.",
                            "turnId": 2,
                            "host": []
                        }),
                    )
                } else {
                    (
                        200,
                        json!({
                            "id": "island-1",
                            "reply": "",
                            "turnId": 3,
                            "host": []
                        }),
                    )
                }
            }
            "/api/voice/speak" => {
                spk_srv.store(true, Ordering::Relaxed);
                (
                    200,
                    json!({"audio": STANDARD.encode(crate::audio::synthetic_wav())}),
                )
            }
            _ => (404, json!({})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    None,
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                // Turn 1 triggers TTS playback ("All checks passed and the build is green.")
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(4);
                while !spoke_once.load(Ordering::Relaxed) {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                // Brief pause so short synthetic WAV finishes and enters playback tail
                tokio::time::sleep(Duration::from_millis(200)).await;

                // Turn 2: echoed phrase during playback tail -> must be discarded with mode=resume!
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 2 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 2,
                        seq: 0,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                while !interrupts.lock().unwrap().iter().any(|m| m == "resume") {
                    assert!(Instant::now() < deadline, "expected echo probe to send mode=resume");
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                // Turn 3: genuine interruption -> must commit and dispatch voice/message!
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 3 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 3,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(4);
                while messages.lock().unwrap().len() < 2 {
                    assert!(Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(
                    *messages.lock().unwrap(),
                    vec!["status update", "check my calendar"],
                    "echo transcript must never be sent as a command"
                );
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_agent_backed_standalone_poll_reply_speaks_fresh_turn_and_skips_stale_cursor() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };

        let spoken: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let msg_sent = Arc::new(AtomicBool::new(false));
        let spk_srv = spoken.clone();
        let msg_srv = msg_sent.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => {
                if !msg_srv.load(Ordering::Relaxed) {
                    (
                        200,
                        json!({
                            "session": {"id": "island-1", "status": "idle"},
                            "turns": [{"id": 3, "role": "assistant", "text": "older history"}]
                        }),
                    )
                } else {
                    // Includes a stale interrupted assistant turn (id=5) before the new user turn (id=6)
                    // and the fresh agent reply (id=7).
                    (
                        200,
                        json!({
                            "session": {"id": "island-1", "status": "idle"},
                            "turns": [
                                {"id": 3, "role": "assistant", "text": "older history"},
                                {"id": 5, "role": "assistant", "text": "stale interrupted turn"},
                                {"id": 6, "role": "user", "text": "run checks"},
                                {"id": 7, "role": "assistant", "text": "Fresh agent reply."}
                            ]
                        }),
                    )
                }
            }
            "/api/voice/interrupt" => (200, json!({"ok": true})),
            "/api/voice/transcribe" => (200, json!({"text": "run checks"})),
            "/api/voice/message" => {
                msg_srv.store(true, Ordering::Relaxed);
                // Agent-backed standalone returns pollReply:true without inline reply or turnId
                (200, json!({"id": "island-1", "pollReply": true}))
            }
            "/api/voice/speak" => {
                spk_srv
                    .lock()
                    .unwrap()
                    .push(body["text"].as_str().unwrap_or("").to_string());
                (
                    200,
                    json!({"audio": STANDARD.encode(crate::audio::synthetic_wav())}),
                )
            }
            _ => (404, json!({})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    None,
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(4);
                while spoken.lock().unwrap().is_empty() {
                    assert!(Instant::now() < deadline, "agent-backed pollReply must be spoken");
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(
                    *spoken.lock().unwrap(),
                    vec!["Fresh agent reply."],
                    "must speak only fresh agent turn and skip stale interrupted turn"
                );
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synthetic_seq_gap_and_overflow_fail_visibly_and_release_stream() {
        use std::sync::{Arc, Mutex};

        let messages: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let interrupts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let msg_srv = messages.clone();
        let int_srv = interrupts.clone();

        let server = MockServer::start(move |_method, path, body| match path {
            "/api/voice/settings" => (
                200,
                json!({
                    "sessionId": "",
                    "islandSessionId": "island-1",
                    "stt": "groq",
                    "tts": "groq",
                    "voice": "",
                    "listenMode": "live"
                }),
            ),
            "/api/sessions/island-1" => (
                200,
                json!({"session": {"id": "island-1", "status": "idle"}, "turns": []}),
            ),
            "/api/voice/interrupt" => {
                let mode = body["mode"].as_str().unwrap_or("").to_string();
                int_srv.lock().unwrap().push(mode.clone());
                if mode == "probe" {
                    // Slight delay so overflow chunks queue before probe ack
                    std::thread::sleep(Duration::from_millis(40));
                }
                (200, json!({"ok": true}))
            }
            "/api/voice/transcribe" => (200, json!({"text": "recovered command"})),
            "/api/voice/message" => {
                msg_srv
                    .lock()
                    .unwrap()
                    .push(body["prompt"].as_str().unwrap_or("").to_string());
                (200, json!({"id": "island-1", "reply": "", "turnId": 2, "host": []}))
            }
            _ => (404, json!({})),
        });

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (live_tx, live_rx) = std::sync::mpsc::channel();
        let (status_tx, status_rx) = async_channel::unbounded();

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async move {
                let runner = tokio::task::spawn_local(run_inner(
                    server.access_file.clone(),
                    cmd_rx,
                    status_tx,
                    Some(live_rx),
                    None,
                ));

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline);
                    if let Ok(Phase::Idle) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                let wav = crate::audio::synthetic_wav();
                // 1) Seq gap: send seq=2 without seq=0,1
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 1 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 1,
                        seq: 2,
                        final_chunk: true,
                        wav: wav.clone(),
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(3);
                loop {
                    assert!(Instant::now() < deadline, "expected visible Phase::Error on seq gap");
                    if let Ok(Phase::Error) = status_rx.try_recv() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                // 2) Queue overflow: send MAX_LIVE_CHUNKS_QUEUED + 1 chunks before probe ack
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 2 }).unwrap();
                for seq in 0..=(MAX_LIVE_CHUNKS_QUEUED as u32) {
                    live_tx
                        .send(LiveEvent::Chunk {
                            utterance_id: 2,
                            seq,
                            final_chunk: false,
                            wav: wav.clone(),
                        })
                        .unwrap();
                }

                let deadline = Instant::now() + Duration::from_secs(3);
                while interrupts.lock().unwrap().iter().filter(|m| *m == "resume").count() < 2 {
                    assert!(Instant::now() < deadline, "expected stream release + resume on overflow");
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }

                // 3) Verify stream was released and next clean utterance succeeds!
                live_tx.send(LiveEvent::SpeechStart { utterance_id: 3 }).unwrap();
                live_tx
                    .send(LiveEvent::Chunk {
                        utterance_id: 3,
                        seq: 0,
                        final_chunk: true,
                        wav,
                    })
                    .unwrap();

                let deadline = Instant::now() + Duration::from_secs(4);
                while messages.lock().unwrap().is_empty() {
                    assert!(Instant::now() < deadline, "expected recovery after seq gap / overflow");
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
                let _ = cmd_tx.send(Command::Quit);
                let _ = runner.await;

                assert_eq!(*messages.lock().unwrap(), vec!["recovered command"]);
            })
            .await;
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "run via node web/island/check-bridge.mjs"]
async fn node_voice_bridge() {
    let file = PathBuf::from(std::env::var_os("RELIE_TEST_ACCESS").unwrap());
    let api = Api {
        server: discover(&file).unwrap(),
        file,
        http: Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    };
    let binding = api.settings().await.unwrap();
    assert_eq!(binding.id, "test-session");
    assert!(api
        .clone()
        .dictate(binding.clone(), crate::audio::synthetic_wav(), false)
        .await
        .is_ok());
    let response = api
        .request(
            "voice/speak",
            Some(json!({"text":"test reply","expected":binding})),
        )
        .await
        .unwrap();
    assert_eq!(
        STANDARD
            .decode(response["audio"].as_str().unwrap())
            .unwrap(),
        crate::audio::synthetic_wav()
    );
    let mut stale = binding.clone();
    stale.stt = "deepseek".into();
    assert!(matches!(
        api.request(
            "voice/transcribe",
            Some(json!({"audio":STANDARD.encode(crate::audio::synthetic_wav()),"expected":stale}))
        )
        .await,
        Err(Phase::Error)
    ));
    // The fixture rebinds after all client checks, just before routing this POST.
    assert!(matches!(
        api.clone()
            .dictate(binding, crate::audio::synthetic_wav(), false)
            .await,
        Err(Phase::Error)
    ));
    let rebound = api.settings().await.unwrap();
    assert_eq!(rebound.id, "other-session");
    let input = "漢".repeat(4998) + "時々。";
    let chunks = spoken_chunks(&input, &rebound.tts);
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks.concat(), input);
    for text in chunks {
        api.request("voice/speak", Some(json!({"text":text,"expected":rebound})))
            .await
            .unwrap();
    }
    let initial = api.clone().snapshot().await.unwrap();
    assert!(initial.binding.id.is_empty());
    assert!(initial.binding.target.is_empty());
    let mut cursor = None;
    assert!(replies(&mut cursor, &initial).is_empty());
    let mut current = initial.binding.clone();
    for prompt in ["show goals", "follow up"] {
        api.request(
            "voice/message",
            Some(json!({"prompt":prompt,"expected":current,"standalone":true,"island":current.target})),
        )
        .await
        .unwrap();
        let snapshot = api.clone().snapshot().await.unwrap();
        assert!(snapshot.binding.id.is_empty());
        assert!(!snapshot.binding.target.is_empty());
        current = snapshot.binding.clone();
        let spoken = replies(&mut cursor, &snapshot);
        if prompt == "show goals" {
            assert_eq!(spoken, ["Ready"]);
        } else {
            assert!(spoken.is_empty());
        }
    }
    // A recording made before the conversation started must not join it.
    assert!(matches!(
        api.request(
            "voice/message",
            Some(json!({"prompt":"stale","expected":initial.binding,"standalone":true,"island":""})),
        )
        .await,
        Err(Phase::Error)
    ));
}
