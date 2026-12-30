use crate::{
    audio::{Capture, Playback},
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

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
struct Binding {
    #[serde(rename = "sessionId")]
    id: String,
    tts: String,
    voice: String,
    stt: String,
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
        let v = self.request("voice/settings", None).await?;
        let id = v["sessionId"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or(Phase::Unbound)?;
        Ok(Binding {
            id: id.into(),
            tts: v["tts"].as_str().ok_or(Phase::Error)?.into(),
            voice: v["voice"].as_str().unwrap_or_default().into(),
            stt: v["stt"].as_str().ok_or(Phase::Error)?.into(),
        })
    }

    async fn snapshot(self) -> Result<Snapshot> {
        let binding = self.settings().await?;
        let mut data = self
            .request(&format!("sessions/{}", binding.id), None)
            .await?;
        let session = &data["session"];
        if session["id"] != binding.id {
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
        if &self.settings().await? != original {
            return Err(Phase::Unbound);
        }
        Ok(())
    }

    async fn dictate(self, original: Binding, wav: Vec<u8>) -> Result<Option<Playback>> {
        self.verify(&original).await?;
        let result = self
            .request(
                "voice/transcribe",
                Some(json!({"audio": STANDARD.encode(wav), "expected": original})),
            )
            .await?;
        let prompt = result["text"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(Phase::Error)?;
        // The server can restart or the user can rebind during transcription.
        let current = self.clone().snapshot().await?;
        if current.binding != original {
            return Err(Phase::Unbound);
        }
        // The server checks the recording's binding again at dispatch.
        self.request(
            "voice/message",
            Some(json!({"prompt": prompt, "expected": original})),
        )
        .await?;
        Ok(None)
    }

    async fn speak(self, original: Binding, text: String) -> Result<Option<Playback>> {
        self.verify(&original).await?;
        let playback = match original.tts.as_str() {
            "windows" => Playback::windows(&text, &original.voice),
            "groq" | "deepseek" => {
                let result = self
                    .request(
                        "voice/speak",
                        Some(json!({"text": text, "expected": original})),
                    )
                    .await?;
                let bytes = STANDARD
                    .decode(result["audio"].as_str().ok_or(Phase::Error)?)
                    .map_err(|_| Phase::Error)?;
                self.verify(&original).await?;
                Playback::cloud(bytes)
            }
            _ => None,
        };
        playback.map(Some).ok_or(Phase::Error)
    }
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
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

#[derive(Default)]
struct Activity {
    mic: Option<Capture>,
    capped: Option<Vec<u8>>,
    job: Option<Job<Option<Playback>>>,
    player: Option<Playback>,
    queue: std::collections::VecDeque<String>,
}

impl Activity {
    fn finish_job(&mut self, result: Result<Option<Playback>>) -> Result<()> {
        self.job = None;
        self.player = result.inspect_err(|_| self.queue.clear())?;
        Ok(())
    }

    fn playback_status(&mut self, done: Option<bool>) -> Result<()> {
        match done {
            Some(false) => return Ok(()),
            Some(true) => self.player = None,
            None => {
                *self = Self::default();
                return Err(Phase::Error);
            }
        }
        Ok(())
    }

    fn phase(&self, base: Phase) -> Phase {
        if self.mic.is_some() {
            Phase::Recording
        } else if self.player.is_some() {
            Phase::Speaking
        } else if self.capped.is_some() || self.job.is_some() {
            Phase::Working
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
    let mut cursor = None;
    let mut base = Phase::Offline;
    let mut previous = None;
    let mut ticks = interval(Duration::from_millis(15));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        if status.is_closed() {
            return;
        }
        if let (Some(server), Some(bound)) = (&api, &binding) {
            if activity.phase(Phase::Idle) == Phase::Idle {
                if let Some(text) = activity.queue.pop_front() {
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
                                activity.mic=Capture::start();
                                if activity.mic.is_none(){base=Phase::Error;}
                            }
                        }
                        Ok(Command::Release)=>{
                            if activity.mic.is_none() && activity.capped.is_none(){continue;}
                            let wav=activity.capped.take().or_else(||activity.mic.take().and_then(Capture::finish));
                            if let (Some(server),Some(bound),Some(bytes))=(&api,&binding,wav) {
                                activity.job=Some(Box::pin(server.clone().dictate(bound.clone(),bytes)));
                            } else {base=Phase::Error;}
                        }
                    }
                }
                if activity.tick().is_err(){activity=Activity::default();base=Phase::Error;}
                if poll.is_none() && Instant::now()>=next {
                    next=Instant::now()+Duration::from_secs(2);
                    let server=discover(&file).ok();
                    if api.as_ref().map(|a|&a.server)!=server.as_ref(){
                        activity=Activity::default();
                        binding=None;
                        cursor=None;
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
                        if binding.as_ref()!=Some(&snapshot.binding) {
                            activity=Activity::default();
                            cursor=None;
                            binding=Some(snapshot.binding.clone());
                        }
                        base=if snapshot.running {Phase::Working} else if snapshot.failed {Phase::Error} else {Phase::Idle};
                        for reply in replies(&mut cursor, &snapshot) {
                            activity.queue.extend(spoken_chunks(&reply, &snapshot.binding.tts)
                                .into_iter().filter(|chunk| !chunk.trim().is_empty()));
                        }
                    }
                    Err(phase)=>{
                        base=phase;
                        activity=Activity::default();
                        binding=None;
                        cursor=None;
                    }
                }
            }
            result=wait(&mut activity.job)=>{
                if let Err(phase)=activity.finish_job(result) {
                    base=phase;
                    if phase!=Phase::Error {
                        binding=None;
                        cursor=None;
                        poll=None;
                        next=Instant::now();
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
        .dictate(binding.clone(), crate::audio::synthetic_wav())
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
            .dictate(binding, crate::audio::synthetic_wav())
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
}
