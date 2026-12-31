use crate::{
    audio::{Capture, LiveCapture, Playback},
    Command, Phase,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{redirect, Client};
use serde_json::{json, Value};
use std::{
    future::{pending, Future},
    path::{Path, PathBuf},
    pin::Pin,
    sync::mpsc::{Receiver, TryRecvError},
    time::Duration,
};
use tokio::time::{interval, Instant};

type Result<T> = std::result::Result<T, Phase>;
type Job<T> = Pin<Box<dyn Future<Output = Result<T>>>>;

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

    async fn dictate(self, original: Binding, wav: Vec<u8>, live: bool) -> Result<Done> {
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
                });
            }
            return Err(Phase::Error);
        };
        // The server can restart or the user can rebind during transcription.
        let current = self.clone().snapshot().await?;
        if !current.binding.same_destination(&original) {
            return Err(Phase::Unbound);
        }
        // The server checks the recording's binding and conversation again at dispatch.
        let sent = self
            .request(
                "voice/message",
                Some(json!({
                    "prompt": prompt,
                    "expected": original,
                    "standalone": original.id.is_empty(),
                    "island": original.target,
                })),
            )
            .await?;
        self.run_host_actions(&sent);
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
        Ok(Done {
            player: None,
            island,
            reply,
            turn_id,
        })
    }

    /// Desktop actions the brain asked for alongside its reply.
    fn run_host_actions(&self, sent: &Value) {
        for action in sent["host"].as_array().into_iter().flatten() {
            if action["type"] == "show_web" {
                let hash = action["hash"].as_str().unwrap_or_default().to_owned();
                #[cfg(windows)]
                crate::host::show_web(self.server.port, self.server.token.clone(), hash);
                #[cfg(not(windows))]
                let _ = hash;
            }
        }
    }

    async fn speak(self, original: Binding, text: String) -> Result<Done> {
        self.verify(&original).await?;
        let playback = match original.tts.as_str() {
            "windows" => Playback::windows(&text, &original.voice),
            "groq" | "deepseek" if cloud_voice_paused() => Playback::windows(&text, ""),
            "groq" | "deepseek" => match self.cloud_speech(&original, &text).await {
                Ok(bytes) => {
                    self.verify(&original).await?;
                    // Audio we cannot decode or play still gets spoken locally.
                    Playback::cloud(bytes).or_else(|| Playback::windows(&text, ""))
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
    let tid = turn_id?;
    let prev = cursor.unwrap_or(0);
    if tid <= prev {
        return None;
    }
    *cursor = Some(tid);
    reply
}

/// Result of an Island job: audio to play, or the standalone conversation
/// and immediate reply the server just produced for a dictation.
struct Done {
    player: Option<Playback>,
    island: Option<String>,
    reply: Option<String>,
    turn_id: Option<u64>,
}

#[derive(Default)]
struct Activity {
    mic: Option<Capture>,
    live_mic: Option<LiveCapture>,
    capped: Option<Vec<u8>>,
    job: Option<Job<Done>>,
    /// Text of the in-flight speech job, requeued if the server is briefly unreachable.
    speaking: Option<String>,
    player: Option<Playback>,
    queue: std::collections::VecDeque<String>,
    /// Cooldown after playback finishes so speaker echo settles before re-arming live VAD.
    vad_resume_at: Option<Instant>,
}

impl Activity {
    /// Returns `(started_island_id, immediate_reply, immediate_turn_id)` if any.
    fn finish_job(
        &mut self,
        result: Result<Done>,
    ) -> Result<(Option<String>, Option<String>, Option<u64>)> {
        self.job = None;
        let text = self.speaking.take();
        match result {
            Ok(done) => {
                self.player = done.player;
                Ok((done.island, done.reply, done.turn_id))
            }
            // Transient: keep the reply and retry this chunk once the server is back.
            Err(Phase::Offline) => {
                if let Some(text) = text {
                    self.queue.push_front(text);
                }
                Err(Phase::Offline)
            }
            Err(phase) => {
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
        } else if self.player.is_some() {
            Phase::Speaking
        } else if self.capped.is_some() || self.job.is_some() {
            // Local work Stop can cancel. If the message POST already reached the
            // server, Stop only drops the Island's side; the reply still arrives.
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
            }
        }
        if let Some(player) = &self.player {
            self.playback_status(player.done())?;
        }
        Ok(())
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
        if let (Some(server), Some(bound)) = (&api, &binding) {
            // Hold queued speech while offline instead of burning chunks on failures.
            if base != Phase::Offline && activity.phase(Phase::Idle) == Phase::Idle {
                if let Some(text) = activity.queue.pop_front() {
                    activity.speaking = Some(text.clone());
                    activity.job = Some(Box::pin(server.clone().speak(bound.clone(), text)));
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
                        Ok(Command::Stop)=>activity=Activity::default(),
                        Ok(Command::Press)=>{
                            if binding.is_some() && activity.mic.is_none() && activity.capped.is_none() {
                                activity=Activity::default();
                                alert_until=None;
                                activity.mic=Capture::start();
                                if activity.mic.is_none(){base=Phase::Error;}
                            }
                        }
                        Ok(Command::Release)=>{
                            if activity.mic.is_none() && activity.capped.is_none(){continue;}
                            let wav=activity.capped.take().or_else(||activity.mic.take().and_then(Capture::finish));
                            if let (Some(server),Some(bound),Some(bytes))=(&api,&binding,wav) {
                                activity.job=Some(Box::pin(server.clone().dictate(bound.clone(),bytes,false)));
                            } else {base=Phase::Error;}
                        }
                    }
                }
                if activity.tick().is_err(){activity=Activity::default();base=Phase::Error;}
                // Persistent live VAD mode: keep mic armed only while idle (never during speaking/sending).
                let want_live = binding.as_ref().is_some_and(|b| b.listen_mode == "live")
                    && base == Phase::Idle
                    && activity.mic.is_none()
                    && activity.capped.is_none()
                    && activity.job.is_none()
                    && activity.player.is_none()
                    && activity.queue.is_empty()
                    && activity.vad_resume_at.is_none_or(|t| Instant::now() >= t);
                if want_live {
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
                        base=Phase::Offline;
                        api=server.map(|server|Api{http:http.clone(),server,file:file.clone()});
                    }
                    if let Some(server)=&api {poll=Some(Box::pin(server.clone().snapshot()));}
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
                        for reply in replies(&mut cursor, &snapshot) {
                            activity.queue.extend(spoken_chunks(&reply, &snapshot.binding.tts)
                                .into_iter().filter(|chunk| !chunk.trim().is_empty()));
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
                        }
                    }
                }
            }
            result=wait(&mut activity.job)=>{
                match activity.finish_job(result) {
                    Ok((island, immediate_reply, immediate_turn_id))=>{
                        if let Some(island) = island {
                            if let Some(b)=binding.as_mut().filter(|b| b.id.is_empty() && b.target.is_empty()) {
                                b.target=island;
                                cursor_for=Some(b.clone());
                                cursor=Some(0);
                                // A poll started before the conversation existed would undo this.
                                poll=None;
                                next=Instant::now();
                            }
                        }
                        if let Some(reply) = take_immediate_reply(&mut cursor, immediate_reply, immediate_turn_id) {
                            if let Some(bound) = &binding {
                                activity.queue.extend(
                                    spoken_chunks(&reply, &bound.tts)
                                        .into_iter()
                                        .filter(|chunk| !chunk.trim().is_empty()),
                                );
                            }
                        }
                    }
                    Err(phase)=>{
                        // A recording dropped because its destination changed gets
                        // visible feedback instead of a silent idle face.
                        base=if phase==Phase::Unbound {Phase::Error} else {phase};
                        if phase==Phase::Unbound {
                            binding=None;
                            alert_until=Some(Instant::now()+Duration::from_millis(1500));
                        }
                        if phase!=Phase::Error {
                            poll=None;
                            next=Instant::now();
                        }
                    }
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
        assert_eq!(activity.finish_job(Err(Phase::Error)), Err(Phase::Error));
        assert!(activity.queue.is_empty());
    }

    #[test]
    fn offline_synthesis_requeues_the_chunk_in_order() {
        let mut activity = Activity::default();
        activity.speaking = Some("first".into());
        activity.queue.push_back("second".into());
        assert_eq!(activity.finish_job(Err(Phase::Offline)), Err(Phase::Offline));
        assert_eq!(activity.queue, ["first", "second"]);
        assert!(activity.speaking.is_none());
        activity.speaking = Some("first".into());
        assert_eq!(activity.finish_job(Err(Phase::Unbound)), Err(Phase::Unbound));
        assert!(activity.queue.is_empty());
    }

    #[test]
    fn dictation_reports_started_conversation() {
        let mut activity = Activity::default();
        let done = Done { player: None, island: Some("island-1".into()), reply: Some("Hi.".into()), turn_id: Some(2) };
        assert_eq!(activity.finish_job(Ok(done)), Ok((Some("island-1".into()), Some("Hi.".into()), Some(2))));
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
