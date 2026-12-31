use crate::capture::{open_mic, EchoMode, MicStream, SystemLoopback};
use rodio::{Decoder, OutputStream, Sink, Source};
use std::{
    collections::VecDeque,
    io::Cursor,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Media::Speech::{
            ISpVoice, SpVoice, SPF_ASYNC, SPF_IS_NOT_XML, SPF_PURGEBEFORESPEAK, SPRS_DONE,
            SPVOICESTATUS,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        },
    },
};

const RATE: u32 = 16_000;
const LIMIT: usize = RATE as usize * 60;

#[derive(Default)]
struct Mono {
    samples: Vec<i16>,
    phase: u64,
    sum: f32,
    count: u32,
    failed: bool,
}

impl Mono {
    // Carry fractional frames and the averaging window across device callbacks.
    fn push(&mut self, frame: f32, rate: u32) {
        if self.samples.len() >= LIMIT {
            return;
        }
        self.sum += frame;
        self.count += 1;
        self.phase += RATE as u64;
        if self.phase >= rate as u64 {
            let value = (self.sum / self.count as f32).clamp(-1., 1.);
            while self.phase >= rate as u64 && self.samples.len() < LIMIT {
                self.samples.push((value * 32768.).round() as i16);
                self.phase -= rate as u64;
            }
            self.sum = 0.;
            self.count = 0;
        }
    }

    fn wav(&self) -> Option<Vec<u8>> {
        if self.failed || self.samples.is_empty() {
            return None;
        }
        Some(encode_pcm16_wav(&self.samples))
    }
}

fn encode_pcm16_wav(samples: &[i16]) -> Vec<u8> {
    let size = samples.len() as u32 * 2;
    let mut out = Vec::with_capacity(44 + size as usize);
    out.extend(b"RIFF");
    out.extend((36 + size).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes()); // PCM
    out.extend(1u16.to_le_bytes()); // mono
    out.extend(RATE.to_le_bytes());
    out.extend((RATE * 2).to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out.extend(b"data");
    out.extend(size.to_le_bytes());
    out.extend(samples.iter().flat_map(|x| x.to_le_bytes()));
    out
}

const VAD_FRAME_SAMPLES: usize = 640; // 40ms at 16kHz
const VAD_PREROLL_SAMPLES: usize = 6_400; // 400ms pre-roll
const VAD_MIN_UTTERANCE_SAMPLES: usize = 4_000; // 250ms minimum speech
const VAD_MAX_UTTERANCE_SAMPLES: usize = RATE as usize * 30; // 30s max live utterance
const VAD_STREAM_CHUNK_SAMPLES: usize = 8_000; // 500ms bounded streaming chunk
const VAD_RETAIN_TAIL_SAMPLES: usize = 1_600; // 100ms retained tail so final chunk is never empty
const VAD_MAX_PENDING_EVENTS: usize = 64;
const VAD_START_RMS: f32 = 0.018;
const VAD_STOP_RMS: f32 = 0.012;
const VAD_START_FRAMES: usize = 3; // 120ms above start threshold
const VAD_SILENCE_FRAMES: usize = 26; // 1040ms trailing silence (preserves command after wake pause)
const VAD_BARGE_IN_RMS: f32 = 0.075; // elevated threshold during playback to reject speaker echo
const VAD_BARGE_IN_ECHO_RATIO: f32 = 2.0; // must exceed adaptive echo floor
const VAD_BARGE_IN_START_FRAMES: usize = 5; // 200ms sustained loud speech to barge in
const VAD_PLAYBACK_WARMUP_FRAMES: usize = 3; // 120ms initial echo-floor calibration
const VAD_ECHO_TAIL_FRAMES: usize = 8; // 320ms post-playback room-reverb rejection
const PLAYBACK_REF_WINDOW_SAMPLES: usize = 9_600; // 600ms at 16kHz for echo lag + room tail
const ECHO_CORR_STRONG: f32 = 0.72; // strong correlation with playback reference
const VAD_SYSTEM_AUDIO_RMS: f32 = 0.035; // start floor while only other laptop audio plays
const SYSTEM_AUDIO_LOUD_RMS: f32 = 0.004; // loopback level that counts as "laptop is playing"
const SYSTEM_AUDIO_HOLD: Duration = Duration::from_millis(400); // keep guard through short gaps

/// Shared 16kHz mono playback reference ring buffer used by live VAD to cancel
/// speaker echo via normalized cross-correlation and residual projection.
#[derive(Default)]
pub struct PlaybackRef {
    samples: VecDeque<i16>,
    phase: u64,
    sum: f32,
    count: u32,
    last_loud: Option<Instant>,
}

pub type SharedPlaybackRef = Arc<Mutex<PlaybackRef>>;

pub fn new_playback_ref() -> SharedPlaybackRef {
    Arc::new(Mutex::new(PlaybackRef::default()))
}

impl PlaybackRef {
    pub fn push_16k(&mut self, sample: i16) {
        if self.samples.len() >= PLAYBACK_REF_WINDOW_SAMPLES {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }

    pub fn push_resampled(&mut self, frame: f32, rate: u32) {
        if rate == 0 {
            return;
        }
        self.sum += frame;
        self.count += 1;
        self.phase += RATE as u64;
        if self.phase >= rate as u64 {
            let value = (self.sum / self.count as f32).clamp(-1., 1.);
            let sample = (value * 32768.).round() as i16;
            while self.phase >= rate as u64 {
                self.push_16k(sample);
                self.phase -= rate as u64;
            }
            self.sum = 0.;
            self.count = 0;
        }
    }

    pub fn clear(&mut self) {
        self.samples.clear();
        self.phase = 0;
        self.sum = 0.;
        self.count = 0;
    }

    /// Push a batch of system-loopback frames and record whether it was audible.
    fn push_system_batch(&mut self, frames: &[f32], rate: u32, now: Instant) {
        if frames.is_empty() {
            return;
        }
        let energy: f32 = frames.iter().map(|f| f * f).sum();
        if (energy / frames.len() as f32).sqrt() >= SYSTEM_AUDIO_LOUD_RMS {
            self.last_loud = Some(now);
        }
        for &frame in frames {
            self.push_resampled(frame, rate);
        }
    }

    fn system_active(&self, now: Instant) -> bool {
        self.last_loud
            .is_some_and(|t| now.saturating_duration_since(t) < SYSTEM_AUDIO_HOLD)
    }

    fn snapshot(&self) -> Vec<i16> {
        self.samples.iter().copied().collect()
    }
}

/// Rodio source wrapper that taps rendered playback audio into `SharedPlaybackRef`
/// in small batches so the audio callback avoids lock contention.
struct ReferenceTapSource<S> {
    inner: S,
    channels: usize,
    rate: u32,
    ch_idx: usize,
    ch_sum: f32,
    batch: Vec<f32>,
    ref_buf: SharedPlaybackRef,
}

impl<S: Source<Item = i16>> ReferenceTapSource<S> {
    fn new(inner: S, ref_buf: SharedPlaybackRef) -> Self {
        let channels = inner.channels().max(1) as usize;
        let rate = inner.sample_rate().max(1);
        Self {
            inner,
            channels,
            rate,
            ch_idx: 0,
            ch_sum: 0.0,
            batch: Vec::with_capacity(256),
            ref_buf,
        }
    }

    fn flush_batch(&mut self) {
        if self.batch.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.ref_buf.lock() {
            for &frame in &self.batch {
                guard.push_resampled(frame, self.rate);
            }
        }
        self.batch.clear();
    }
}

impl<S: Source<Item = i16>> Iterator for ReferenceTapSource<S> {
    type Item = i16;

    fn next(&mut self) -> Option<i16> {
        let sample = match self.inner.next() {
            Some(s) => s,
            None => {
                self.flush_batch();
                return None;
            }
        };
        self.ch_sum += sample as f32 / 32768.0;
        self.ch_idx += 1;
        if self.ch_idx >= self.channels {
            self.batch.push(self.ch_sum / self.channels as f32);
            self.ch_sum = 0.0;
            self.ch_idx = 0;
            if self.batch.len() >= 256 {
                self.flush_batch();
            }
        }
        Some(sample)
    }
}

impl<S: Source<Item = i16>> Source for ReferenceTapSource<S> {
    fn current_frame_len(&self) -> Option<usize> {
        self.inner.current_frame_len()
    }

    fn channels(&self) -> u16 {
        self.inner.channels()
    }

    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
}

/// Computes optimal single-lag echo cancellation residual RMS and normalized
/// cross-correlation between a 16kHz mic frame and the recent playback reference.
fn correlate_playback_echo(mic: &[i16], reference: &[i16]) -> (f32, f32) {
    let n = mic.len();
    let raw_rms = frame_rms(mic);
    if n == 0 || reference.len() < n || raw_rms < 1e-5 {
        return (raw_rms, 0.0);
    }

    // Coarse 4x decimated lag search across the reference window.
    const DEC: usize = 4;
    let m_len = n / DEC;
    let r_len = reference.len() / DEC;
    if m_len == 0 || r_len < m_len {
        return (raw_rms, 0.0);
    }
    let mut m_dec = Vec::with_capacity(m_len);
    let mut m_energy = 0.0f64;
    for chunk in mic.chunks_exact(DEC) {
        let v = (chunk[0] as f64 + chunk[1] as f64 + chunk[2] as f64 + chunk[3] as f64)
            / (4.0 * 32768.0);
        m_energy += v * v;
        m_dec.push(v);
    }
    if m_energy < 1e-10 {
        return (raw_rms, 0.0);
    }

    let mut r_dec = Vec::with_capacity(r_len);
    for chunk in reference.chunks_exact(DEC) {
        let v = (chunk[0] as f64 + chunk[1] as f64 + chunk[2] as f64 + chunk[3] as f64)
            / (4.0 * 32768.0);
        r_dec.push(v);
    }

    let mut best_coarse_lag = 0usize;
    let mut best_coarse_corr = 0.0f64;
    let max_coarse = r_dec.len() - m_len;
    let mut r_energy: f64 = r_dec[..m_len].iter().map(|v| v * v).sum();
    for lag in 0..=max_coarse {
        if lag > 0 {
            let old = r_dec[lag - 1];
            let add = r_dec[lag + m_len - 1];
            r_energy = (r_energy - old * old + add * add).max(0.0);
        }
        if r_energy < 1e-10 {
            continue;
        }
        let mut dot = 0.0f64;
        let slice = &r_dec[lag..lag + m_len];
        for i in 0..m_len {
            dot += m_dec[i] * slice[i];
        }
        let corr = dot.abs() / (m_energy * r_energy).sqrt();
        if corr > best_coarse_corr {
            best_coarse_corr = corr;
            best_coarse_lag = lag;
        }
    }

    if best_coarse_corr < 0.2 {
        return (raw_rms, best_coarse_corr as f32);
    }

    // Fine search at full 16kHz around the best coarse lag (+/- 6 samples).
    let max_fine = reference.len() - n;
    let center = (best_coarse_lag * DEC).min(max_fine);
    let lo = center.saturating_sub(6);
    let hi = (center + 6).min(max_fine);

    let mic_f: Vec<f64> = mic.iter().map(|&s| s as f64 / 32768.0).collect();
    let mic_e: f64 = mic_f.iter().map(|v| v * v).sum();
    if mic_e < 1e-10 {
        return (raw_rms, 0.0);
    }

    let mut best_lag = center;
    let mut best_corr = 0.0f64;
    let mut best_dot = 0.0f64;
    let mut best_ref_e = 0.0f64;

    for lag in lo..=hi {
        let mut dot = 0.0f64;
        let mut ref_e = 0.0f64;
        let slice = &reference[lag..lag + n];
        for i in 0..n {
            let rv = slice[i] as f64 / 32768.0;
            ref_e += rv * rv;
            dot += mic_f[i] * rv;
        }
        if ref_e < 1e-10 {
            continue;
        }
        let corr = dot.abs() / (mic_e * ref_e).sqrt();
        if corr > best_corr {
            best_corr = corr;
            best_lag = lag;
            best_dot = dot;
            best_ref_e = ref_e;
        }
    }

    if best_ref_e < 1e-10 || best_corr < 0.25 {
        return (raw_rms, best_corr as f32);
    }

    let alpha = (best_dot / best_ref_e).clamp(-4.0, 4.0);
    let slice = &reference[best_lag..best_lag + n];
    let mut res_e = 0.0f64;
    for i in 0..n {
        let rv = slice[i] as f64 / 32768.0;
        let r = mic_f[i] - alpha * rv;
        res_e += r * r;
    }
    let residual_rms = (res_e / n as f64).sqrt() as f32;
    (residual_rms, best_corr as f32)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveEvent {
    SpeechStart {
        utterance_id: u64,
    },
    Chunk {
        utterance_id: u64,
        seq: u32,
        final_chunk: bool,
        wav: Vec<u8>,
    },
    SpeechCancel {
        utterance_id: u64,
    },
}

#[derive(Default)]
struct VadState {
    streaming: bool,
    phase: u64,
    sum: f32,
    count: u32,
    frame_buf: Vec<i16>,
    pre_roll: VecDeque<i16>,
    utterance: VecDeque<i16>,
    total_utterance_samples: usize,
    speaking: bool,
    loud_frames: usize,
    silent_frames: usize,
    utterance_id: u64,
    next_seq: u32,
    playback_active: bool,
    playback_warmup_frames: usize,
    echo_tail_frames: usize,
    echo_floor_rms: f32,
    playback_ref: Option<SharedPlaybackRef>,
    /// Loopback of everything the laptop renders; set only when Windows has no AEC.
    system_ref: Option<SharedPlaybackRef>,
    tts_active: bool,
    system_active: bool,
    events: VecDeque<LiveEvent>,
    ready: Option<Vec<u8>>,
    failed: bool,
}

impl VadState {
    fn new(streaming: bool) -> Self {
        Self::new_with_ref(streaming, None)
    }

    fn new_with_ref(streaming: bool, playback_ref: Option<SharedPlaybackRef>) -> Self {
        Self {
            streaming,
            playback_ref,
            ..Self::default()
        }
    }

    fn set_playback_active(&mut self, active: bool) {
        self.tts_active = active;
        self.apply_playback(active || self.system_active);
    }

    /// Poll the system loopback once per VAD frame and fold it into the guard.
    fn refresh_system_audio(&mut self, now: Instant) {
        let Some(system) = &self.system_ref else {
            return;
        };
        self.system_active = system.lock().is_ok_and(|g| g.system_active(now));
        self.apply_playback(self.tts_active || self.system_active);
    }

    fn apply_playback(&mut self, active: bool) {
        if active == self.playback_active {
            return;
        }
        self.playback_active = active;
        if active {
            self.playback_warmup_frames = VAD_PLAYBACK_WARMUP_FRAMES;
            self.echo_tail_frames = 0;
            self.loud_frames = 0;
        } else {
            self.playback_warmup_frames = 0;
            if !self.speaking {
                self.echo_tail_frames = VAD_ECHO_TAIL_FRAMES;
            }
        }
    }

    fn reset_utterance(&mut self) {
        self.speaking = false;
        self.loud_frames = 0;
        self.silent_frames = 0;
        self.utterance.clear();
        self.total_utterance_samples = 0;
        self.next_seq = 0;
        self.pre_roll.clear();
        self.events.clear();
        self.ready = None;
    }

    fn push_event(&mut self, event: LiveEvent) {
        if self.events.len() >= VAD_MAX_PENDING_EVENTS {
            self.events.pop_front();
        }
        self.events.push_back(event);
    }

    fn emit_chunk(&mut self, count: usize, final_chunk: bool) {
        let count = count.min(self.utterance.len());
        if count == 0 {
            return;
        }
        let samples: Vec<i16> = self.utterance.drain(..count).collect();
        let wav = encode_pcm16_wav(&samples);
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        self.push_event(LiveEvent::Chunk {
            utterance_id: self.utterance_id,
            seq,
            final_chunk,
            wav,
        });
    }

    fn push_resampled(&mut self, frame: f32, rate: u32) {
        if !self.streaming && self.ready.is_some() {
            return;
        }
        self.sum += frame;
        self.count += 1;
        self.phase += RATE as u64;
        if self.phase >= rate as u64 {
            let value = (self.sum / self.count as f32).clamp(-1., 1.);
            let sample = (value * 32768.).round() as i16;
            while self.phase >= rate as u64 && (self.streaming || self.ready.is_none()) {
                self.push_16k(sample);
                self.phase -= rate as u64;
            }
            self.sum = 0.;
            self.count = 0;
        }
    }

    fn push_16k(&mut self, sample: i16) {
        self.frame_buf.push(sample);
        if self.frame_buf.len() < VAD_FRAME_SAMPLES {
            return;
        }
        let rms = frame_rms(&self.frame_buf);
        self.refresh_system_audio(Instant::now());
        if !self.speaking {
            for &s in &self.frame_buf {
                if self.pre_roll.len() >= VAD_PREROLL_SAMPLES {
                    self.pre_roll.pop_front();
                }
                self.pre_roll.push_back(s);
            }
            if self.playback_active && self.playback_warmup_frames > 0 {
                self.playback_warmup_frames -= 1;
                let (effective_rms, _) = self.echo_residual(rms);
                self.echo_floor_rms = self.echo_floor_rms.max(effective_rms);
                self.loud_frames = 0;
                self.frame_buf.clear();
                return;
            }
            let echo_guarded = self.playback_active || self.echo_tail_frames > 0;
            if !self.playback_active && self.echo_tail_frames > 0 {
                self.echo_tail_frames -= 1;
                self.echo_floor_rms *= 0.85;
            }
            let (effective_rms, start_rms, start_frames) = if echo_guarded {
                let (residual_rms, corr) = self.echo_residual(rms);
                // Our own TTS keeps the strict barge-in floor; other laptop
                // audio (videos) only needs to beat its residual.
                let base = if self.system_ref.is_some() && !self.tts_active {
                    VAD_SYSTEM_AUDIO_RMS
                } else {
                    VAD_BARGE_IN_RMS
                };
                let mut thresh = base.max(self.echo_floor_rms * VAD_BARGE_IN_ECHO_RATIO);
                if corr >= ECHO_CORR_STRONG {
                    thresh = thresh.max(rms * 0.45);
                }
                (residual_rms, thresh, VAD_BARGE_IN_START_FRAMES)
            } else {
                self.echo_floor_rms = 0.0;
                (rms, VAD_START_RMS, VAD_START_FRAMES)
            };
            if effective_rms >= start_rms {
                self.loud_frames += 1;
                if self.loud_frames >= start_frames {
                    self.speaking = true;
                    self.silent_frames = 0;
                    self.playback_active = false;
                    self.playback_warmup_frames = 0;
                    self.echo_tail_frames = 0;
                    self.echo_floor_rms = 0.0;
                    self.utterance_id = self.utterance_id.saturating_add(1);
                    self.next_seq = 0;
                    self.utterance.clear();
                    self.utterance.extend(self.pre_roll.drain(..));
                    self.total_utterance_samples = self.utterance.len();
                    if self.streaming {
                        self.push_event(LiveEvent::SpeechStart {
                            utterance_id: self.utterance_id,
                        });
                    }
                }
            } else {
                self.loud_frames = 0;
                if self.playback_active {
                    self.echo_floor_rms = self.echo_floor_rms * 0.85 + effective_rms * 0.15;
                }
            }
        } else {
            self.utterance.extend(self.frame_buf.iter().copied());
            self.total_utterance_samples += self.frame_buf.len();
            if rms < VAD_STOP_RMS {
                self.silent_frames += 1;
            } else {
                self.silent_frames = 0;
            }
            if self.streaming {
                while self.utterance.len() >= VAD_STREAM_CHUNK_SAMPLES + VAD_RETAIN_TAIL_SAMPLES {
                    self.emit_chunk(VAD_STREAM_CHUNK_SAMPLES, false);
                }
            }
            if self.silent_frames >= VAD_SILENCE_FRAMES
                || self.total_utterance_samples >= VAD_MAX_UTTERANCE_SAMPLES
            {
                self.speaking = false;
                self.loud_frames = 0;
                self.silent_frames = 0;
                if self.streaming {
                    if self.next_seq == 0 && self.total_utterance_samples < VAD_MIN_UTTERANCE_SAMPLES
                    {
                        self.utterance.clear();
                        self.push_event(LiveEvent::SpeechCancel {
                            utterance_id: self.utterance_id,
                        });
                    } else {
                        while self.utterance.len()
                            > VAD_STREAM_CHUNK_SAMPLES + VAD_RETAIN_TAIL_SAMPLES
                        {
                            self.emit_chunk(VAD_STREAM_CHUNK_SAMPLES, false);
                        }
                        let rem = self.utterance.len();
                        self.emit_chunk(rem, true);
                    }
                } else if self.total_utterance_samples >= VAD_MIN_UTTERANCE_SAMPLES {
                    let samples: Vec<i16> = self.utterance.drain(..).collect();
                    self.ready = Some(encode_pcm16_wav(&samples));
                } else {
                    self.utterance.clear();
                }
                self.total_utterance_samples = 0;
            }
        }
        self.frame_buf.clear();
    }

    fn echo_residual(&self, raw_rms: f32) -> (f32, f32) {
        // Loopback already contains our TTS, so it supersedes the TTS tap.
        let Some(ref_arc) = self.system_ref.as_ref().or(self.playback_ref.as_ref()) else {
            return (raw_rms, 0.0);
        };
        let Ok(guard) = ref_arc.lock() else {
            return (raw_rms, 0.0);
        };
        let reference = guard.snapshot();
        drop(guard);
        if reference.len() < self.frame_buf.len() {
            return (raw_rms, 0.0);
        }
        correlate_playback_echo(&self.frame_buf, &reference)
    }
}

fn frame_rms(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|&s| {
            let v = s as f64 / 32768.0;
            v * v
        })
        .sum();
    (sum_sq / samples.len() as f64).sqrt() as f32
}

pub struct LiveCapture {
    _mic: MicStream,
    _loopback: Option<SystemLoopback>,
    vad: Arc<Mutex<VadState>>,
    streaming: bool,
    echo_mode: EchoMode,
}

/// Start a loopback of the laptop's output that feeds `system` in small batches.
fn start_system_loopback(system: SharedPlaybackRef) -> Option<SystemLoopback> {
    let mut batch: Vec<f32> = Vec::with_capacity(256);
    SystemLoopback::start(move |frame, rate| {
        batch.push(frame);
        if batch.len() >= 256 {
            if let Ok(mut g) = system.lock() {
                g.push_system_batch(&batch, rate, Instant::now());
            }
            batch.clear();
        }
    })
}

fn report_echo_mode(mode: EchoMode) {
    use std::sync::atomic::{AtomicU8, Ordering};
    static LAST: AtomicU8 = AtomicU8::new(u8::MAX);
    if LAST.swap(mode as u8, Ordering::Relaxed) != mode as u8 {
        eprintln!("relie-island: mic echo mode = {}", mode.label());
    }
}

impl LiveCapture {
    pub fn start() -> Option<Self> {
        Self::start_with_mode(false, None)
    }

    #[allow(dead_code)]
    pub fn start_streaming() -> Option<Self> {
        Self::start_with_mode(true, None)
    }

    pub fn start_streaming_with_ref(playback_ref: SharedPlaybackRef) -> Option<Self> {
        Self::start_with_mode(true, Some(playback_ref))
    }

    fn start_with_mode(streaming: bool, playback_ref: Option<SharedPlaybackRef>) -> Option<Self> {
        let vad = Arc::new(Mutex::new(VadState::new_with_ref(streaming, playback_ref)));
        let input = vad.clone();
        let errors = vad.clone();
        let mic = open_mic(
            Box::new(move |frame, rate| {
                if let Ok(mut state) = input.lock() {
                    state.push_resampled(frame, rate);
                }
            }),
            Box::new(move || {
                if let Ok(mut state) = errors.lock() {
                    state.failed = true;
                }
            }),
        )?;
        // Windows AEC already strips laptop audio; otherwise gate on loopback.
        let (loopback, echo_mode) = if mic.has_os_aec() {
            (None, EchoMode::WindowsAec)
        } else {
            let system = new_playback_ref();
            match start_system_loopback(system.clone()) {
                Some(lb) => {
                    if let Ok(mut state) = vad.lock() {
                        state.system_ref = Some(system);
                    }
                    (Some(lb), EchoMode::LoopbackGate)
                }
                None => (None, EchoMode::TtsOnly),
            }
        };
        report_echo_mode(echo_mode);
        Some(Self {
            _mic: mic,
            _loopback: loopback,
            vad,
            streaming,
            echo_mode,
        })
    }

    pub fn is_streaming(&self) -> bool {
        self.streaming
    }

    #[allow(dead_code)]
    pub fn echo_mode(&self) -> EchoMode {
        self.echo_mode
    }

    pub fn failed(&self) -> bool {
        self.vad.lock().map_or(true, |s| s.failed)
    }

    pub fn is_speaking(&self) -> bool {
        self.vad.lock().map_or(false, |s| s.speaking)
    }

    pub fn take_utterance(&mut self) -> Option<Vec<u8>> {
        self.vad.lock().ok()?.ready.take()
    }

    pub fn drain_events(&mut self) -> Vec<LiveEvent> {
        let Ok(mut state) = self.vad.lock() else {
            return Vec::new();
        };
        state.events.drain(..).collect()
    }

    pub fn set_playback_active(&self, active: bool) {
        if let Ok(mut state) = self.vad.lock() {
            state.set_playback_active(active);
        }
    }

    pub fn reset_utterance(&self) {
        if let Ok(mut state) = self.vad.lock() {
            state.reset_utterance();
        }
    }
}

pub struct Capture {
    stream: MicStream,
    mono: Arc<Mutex<Mono>>,
    deadline: Instant,
}

impl Capture {
    pub fn start() -> Option<Self> {
        let mono = Arc::new(Mutex::new(Mono {
            samples: Vec::with_capacity(LIMIT),
            ..Mono::default()
        }));
        let input = mono.clone();
        let errors = mono.clone();
        let deadline = Instant::now() + Duration::from_secs(60);
        // Push-to-talk also benefits from Windows AEC when available.
        let stream = open_mic(
            Box::new(move |frame, rate| {
                if Instant::now() >= deadline {
                    return;
                }
                if let Ok(mut buf) = input.lock() {
                    buf.push(frame, rate);
                }
            }),
            Box::new(move || {
                if let Ok(mut buf) = errors.lock() {
                    buf.failed = true;
                }
            }),
        )?;
        Some(Self {
            stream,
            mono,
            deadline,
        })
    }

    pub fn failed(&self) -> bool {
        self.mono.lock().map_or(true, |m| m.failed)
    }
    pub fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }
    pub fn finish(self) -> Option<Vec<u8>> {
        drop(self.stream);
        self.mono.lock().ok()?.wav()
    }
}

/// Streaming TTS (Groq) writes `0xFFFFFFFF` as the RIFF and data chunk sizes
/// because the length is unknown while streaming. rodio's WAV decoder then
/// reads past the end and fails with "end of stream". Rewrite those sizes from
/// the actual buffer length; well-formed WAVs are left untouched.
fn fix_streaming_wav(bytes: &mut [u8]) {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return;
    }
    let total = bytes.len();
    let riff = u32::try_from(total - 8).unwrap_or(u32::MAX);
    bytes[4..8].copy_from_slice(&riff.to_le_bytes());
    let mut at = 12;
    while at + 8 <= total {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        let body = at + 8;
        if &bytes[at..at + 4] == b"data" {
            if size > total - body {
                let real = u32::try_from(total - body).unwrap_or(u32::MAX);
                bytes[at + 4..at + 8].copy_from_slice(&real.to_le_bytes());
            }
            return;
        }
        // Chunks are word-aligned; a bogus size ends the walk safely.
        match size.checked_add(size & 1).and_then(|padded| body.checked_add(padded)) {
            Some(next) if next <= total => at = next,
            _ => return,
        }
    }
}

pub enum Playback {
    Cloud {
        sink: Sink,
        _stream: OutputStream,
        paused: bool,
    },
    Windows {
        sapi: Sapi,
        paused: bool,
    },
}

impl Playback {
    #[allow(dead_code)]
    pub fn cloud(bytes: Vec<u8>) -> Option<Self> {
        Self::cloud_with_ref(bytes, None)
    }

    pub fn cloud_with_ref(mut bytes: Vec<u8>, playback_ref: Option<SharedPlaybackRef>) -> Option<Self> {
        fix_streaming_wav(&mut bytes);
        let source = Decoder::new(Cursor::new(bytes)).ok()?;
        let (stream, handle) = OutputStream::try_default().ok()?;
        let sink = Sink::try_new(&handle).ok()?;
        if let Some(ref_buf) = playback_ref {
            sink.append(ReferenceTapSource::new(source, ref_buf));
        } else {
            sink.append(source);
        }
        Some(Self::Cloud {
            sink,
            _stream: stream,
            paused: false,
        })
    }

    pub fn windows(text: &str, name: &str) -> Option<Self> {
        // All SAPI operations and destruction stay on the worker's COM thread.
        unsafe {
            // cpal already made this thread STA when the microphone opened, so MTA
            // init fails with RPC_E_CHANGED_MODE. SAPI works in either apartment:
            // reuse the existing one and only balance an init we performed.
            let apartment = match CoInitializeEx(None, COINIT_MULTITHREADED) {
                hr if hr.is_ok() => Some(Apartment),
                hr if hr == windows::Win32::Foundation::RPC_E_CHANGED_MODE => None,
                _ => return None,
            };
            let voice: ISpVoice = CoCreateInstance(&SpVoice, None, CLSCTX_ALL).ok()?;
            if !name.trim().is_empty() {
                use windows::{
                    core::{Interface, BSTR},
                    Win32::Media::Speech::{ISpObjectToken, ISpeechVoice},
                };
                let automation: ISpeechVoice = voice.cast().ok()?;
                let tokens = automation.GetVoices(&BSTR::new(), &BSTR::new()).ok()?;
                let needle = name.trim().to_lowercase();
                let matched = (0..tokens.Count().ok()?).find_map(|i| {
                    let token = tokens.Item(i).ok()?;
                    let description = token.GetDescription(0).ok()?.to_string().to_lowercase();
                    description.contains(&needle).then_some(token)
                })?;
                let token: ISpObjectToken = matched.cast().ok()?;
                voice.SetVoice(&token).ok()?;
            }
            let wide: Vec<u16> = text.encode_utf16().chain([0]).collect();
            voice
                .Speak(
                    PCWSTR(wide.as_ptr()),
                    (SPF_ASYNC.0 | SPF_IS_NOT_XML.0) as u32,
                    None,
                )
                .ok()?;
            Some(Self::Windows {
                sapi: Sapi {
                    voice,
                    _apartment: apartment,
                },
                paused: false,
            })
        }
    }

    pub fn pause(&mut self) {
        match self {
            Self::Cloud { sink, paused, .. } => {
                if !*paused {
                    sink.pause();
                    *paused = true;
                }
            }
            Self::Windows { sapi, paused } => {
                if !*paused {
                    unsafe {
                        let _ = sapi.voice.Pause();
                    }
                    *paused = true;
                }
            }
        }
    }

    pub fn resume(&mut self) {
        match self {
            Self::Cloud { sink, paused, .. } => {
                if *paused {
                    sink.play();
                    *paused = false;
                }
            }
            Self::Windows { sapi, paused } => {
                if *paused {
                    unsafe {
                        let _ = sapi.voice.Resume();
                    }
                    *paused = false;
                }
            }
        }
    }

    pub fn is_paused(&self) -> bool {
        match self {
            Self::Cloud { paused, .. } | Self::Windows { paused, .. } => *paused,
        }
    }

    pub fn done(&self) -> Option<bool> {
        if self.is_paused() {
            return Some(false);
        }
        match self {
            Self::Cloud { sink, .. } => Some(sink.empty()),
            Self::Windows { sapi, .. } => unsafe {
                let mut state = SPVOICESTATUS::default();
                sapi.voice
                    .GetStatus(&mut state, std::ptr::null_mut())
                    .ok()?;
                state.hrLastResult.ok().ok()?;
                Some(state.dwRunningState == SPRS_DONE.0 as u32)
            },
        }
    }
}

pub struct Sapi {
    voice: ISpVoice,
    /// Dropped after `voice` (field order), so COM outlives the voice.
    _apartment: Option<Apartment>,
}

impl Drop for Sapi {
    fn drop(&mut self) {
        unsafe {
            let _ = self
                .voice
                .Speak(PCWSTR::null(), SPF_PURGEBEFORESPEAK.0 as u32, None);
        }
    }
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn streaming_wav(samples: usize) -> Vec<u8> {
        // Same layout Groq returns: RIFF/data sizes 0xFFFFFFFF plus a LIST chunk.
        let mut v = b"RIFF\xFF\xFF\xFF\xFFWAVEfmt ".to_vec();
        v.extend_from_slice(&16u32.to_le_bytes());
        v.extend_from_slice(&[1, 0, 1, 0]);
        v.extend_from_slice(&24_000u32.to_le_bytes());
        v.extend_from_slice(&48_000u32.to_le_bytes());
        v.extend_from_slice(&[2, 0, 16, 0]);
        v.extend_from_slice(b"LIST");
        v.extend_from_slice(&4u32.to_le_bytes());
        v.extend_from_slice(b"INFO");
        v.extend_from_slice(b"data\xFF\xFF\xFF\xFF");
        v.extend((0..samples).flat_map(|i| ((i as i16).wrapping_mul(97)).to_le_bytes()));
        v
    }

    #[test]
    fn groq_streaming_wav_decodes_after_header_repair() {
        let raw = streaming_wav(2400);
        assert!(Decoder::new(Cursor::new(raw.clone())).is_err(), "fixture must reproduce the bug");
        let mut fixed = raw;
        fix_streaming_wav(&mut fixed);
        let decoder = Decoder::new(Cursor::new(fixed)).expect("repaired WAV decodes");
        assert_eq!(decoder.count(), 2400);
    }

    #[test]
    fn well_formed_and_foreign_audio_is_untouched() {
        let mut good = streaming_wav(10);
        fix_streaming_wav(&mut good);
        let once = good.clone();
        fix_streaming_wav(&mut good);
        assert_eq!(good, once);
        let mut mp3 = b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec();
        let copy = mp3.clone();
        fix_streaming_wav(&mut mp3);
        assert_eq!(mp3, copy);
    }

    #[test]
    #[ignore = "needs ISLAND_TTS_SAMPLE pointing at a real Groq TTS response"]
    fn real_groq_wav_decodes() {
        let mut bytes = std::fs::read(std::env::var("ISLAND_TTS_SAMPLE").unwrap()).unwrap();
        fix_streaming_wav(&mut bytes);
        let decoded = Decoder::new(Cursor::new(bytes));
        assert!(decoded.is_ok(), "rodio rejected Groq WAV: {:?}", decoded.err());
    }

    #[test]
    fn windows_voice_works_after_capture_made_the_thread_sta() {
        // cpal initializes COM as STA on the thread that opens the microphone,
        // which is the same thread that later speaks replies.
        std::thread::spawn(|| unsafe {
            use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
            let playback = Playback::windows(" ", "");
            let playback = playback.expect("SAPI must speak on an STA thread");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                match playback.done() {
                    Some(true) => break,
                    Some(false) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(std::time::Duration::from_millis(20))
                    }
                    other => panic!("SAPI status on STA must finish cleanly, got {other:?}"),
                }
            }
            drop(playback);
            CoUninitialize();
        })
        .join()
        .unwrap();
    }
    #[test]
    fn wav_is_mono_pcm16_and_averages_frames() {
        let mut m = Mono::default();
        assert!(m.wav().is_none());
        for x in [-1., 0., 1., 1., 1., 1., -1., -1., -1.] {
            m.push(x, 48_000);
        }
        let w = m.wav().unwrap();
        assert_eq!(&w[..12], b"RIFF\x2a\0\0\0WAVE");
        assert_eq!(&w[20..28], &[1, 0, 1, 0, 128, 62, 0, 0]);
        assert_eq!(&w[32..44], b"\x02\0\x10\0data\x06\0\0\0");
        assert_eq!(&w[44..], &[0, 0, 255, 127, 0, 128]);
    }
    #[test]
    fn fractional_rate_and_hard_limit() {
        let mut m = Mono::default();
        for _ in 0..44100 {
            m.push(0., 44100);
        }
        assert_eq!(m.samples.len(), 16000);
        m.samples.resize(LIMIT - 1, 0);
        m.push(1., 8000);
        m.push(1., 8000);
        assert_eq!(m.wav().unwrap().len(), 1_920_044);
        m.failed = true;
        assert!(m.wav().is_none());
    }

    #[test]
    fn vad_emits_wav_after_speech_and_trailing_silence_and_ignores_clicks() {
        let mut vad = VadState::default();
        // Single short loud click (40ms) should not trigger speech.
        for _ in 0..VAD_FRAME_SAMPLES {
            vad.push_16k(4_000);
        }
        assert!(!vad.speaking);
        assert!(vad.ready.is_none());

        // 400ms of speech followed by trailing silence should emit a valid WAV.
        for _ in 0..(VAD_FRAME_SAMPLES * 10) {
            vad.push_16k(4_000);
        }
        assert!(vad.speaking);
        for _ in 0..(VAD_FRAME_SAMPLES * (VAD_SILENCE_FRAMES + 1)) {
            vad.push_16k(0);
        }
        assert!(!vad.speaking);
        let wav = vad.ready.take().expect("expected completed WAV utterance");
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
    }

    fn push_frames(vad: &mut VadState, frames: usize, sample: i16) {
        for _ in 0..(VAD_FRAME_SAMPLES * frames) {
            vad.push_16k(sample);
        }
    }

    fn decode_wav_samples(wav: &[u8]) -> Vec<i16> {
        assert!(wav.len() > 44, "WAV chunk must be non-empty");
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[20..28], &[1, 0, 1, 0, 128, 62, 0, 0]); // PCM mono 16kHz
        assert_eq!(&wav[32..40], &[2, 0, 16, 0, b'd', b'a', b't', b'a']);
        let data_len = u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize;
        assert_eq!(data_len, wav.len() - 44);
        assert_eq!(data_len % 2, 0);
        wav[44..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect()
    }

    #[test]
    fn vad_streaming_preserves_preroll_wake_pause_and_bounded_chunks_with_tail() {
        let mut vad = VadState::new(true);
        // Distinct low-amplitude pre-roll (below start RMS ~0.018, 200/32768 ~= 0.0061)
        push_frames(&mut vad, 5, 200);
        assert!(!vad.speaking);
        assert!(vad.events.is_empty());

        // Short wake word ("Relie", 320ms = 8 frames)
        push_frames(&mut vad, 8, 3_000);
        assert!(vad.speaking);
        assert!(matches!(
            vad.events.front(),
            Some(LiveEvent::SpeechStart { utterance_id: 1 })
        ));

        // 880ms wake pause (22 frames < VAD_SILENCE_FRAMES=26) must stay in the same utterance!
        push_frames(&mut vad, 22, 0);
        assert!(vad.speaking, "wake pause must not prematurely split command");

        // Command after wake pause (1.2s = 30 frames) with distinct amplitude 5_000
        push_frames(&mut vad, 30, 5_000);
        assert!(vad.speaking);

        // Trailing silence to finalize
        push_frames(&mut vad, VAD_SILENCE_FRAMES, 0);
        assert!(!vad.speaking);

        let events: Vec<LiveEvent> = vad.events.drain(..).collect();
        assert!(matches!(events[0], LiveEvent::SpeechStart { utterance_id: 1 }));
        let chunks: Vec<_> = events[1..]
            .iter()
            .map(|e| match e {
                LiveEvent::Chunk {
                    utterance_id,
                    seq,
                    final_chunk,
                    wav,
                } => (*utterance_id, *seq, *final_chunk, wav.as_slice()),
                other => panic!("unexpected event: {other:?}"),
            })
            .collect();
        assert!(chunks.len() >= 3, "expected multiple streaming chunks, got {}", chunks.len());

        let mut all_samples = Vec::new();
        for (idx, (uid, seq, is_final, wav)) in chunks.iter().enumerate() {
            assert_eq!(*uid, 1);
            assert_eq!(*seq, idx as u32);
            let samples = decode_wav_samples(wav);
            if idx + 1 < chunks.len() {
                assert!(!is_final);
                assert_eq!(samples.len(), VAD_STREAM_CHUNK_SAMPLES);
            } else {
                assert!(*is_final);
                assert!(samples.len() >= VAD_RETAIN_TAIL_SAMPLES, "retained tail must be non-empty");
                assert!(samples.len() <= VAD_STREAM_CHUNK_SAMPLES + VAD_RETAIN_TAIL_SAMPLES);
            }
            all_samples.extend_from_slice(&samples);
        }
        assert!(all_samples.contains(&200), "pre-roll samples must be preserved");
        assert!(all_samples.contains(&3_000), "wake phrase samples must be preserved");
        assert!(all_samples.contains(&5_000), "command after wake pause must be preserved");
    }

    #[test]
    fn vad_echo_rejection_blocks_playback_leakage_and_allows_loud_barge_in() {
        let mut vad = VadState::new(true);
        vad.set_playback_active(true);

        // Steady loud speaker echo (~0.09 RMS = 3_000) during warmup + playback must not trigger self-action.
        push_frames(&mut vad, 20, 3_000);
        assert!(!vad.speaking, "speaker echo during playback must not trigger speech");
        assert!(vad.events.is_empty());

        // Playback finishes; post-playback room reverb (~0.03 RMS = 1_000) during echo tail must not trigger.
        vad.set_playback_active(false);
        push_frames(&mut vad, VAD_ECHO_TAIL_FRAMES, 1_000);
        assert!(!vad.speaking, "post-playback echo tail must not trigger speech");
        assert!(vad.events.is_empty());

        // Start playback again with moderate speaker echo (~0.04 RMS = 1_300), then loud human barge-in (~0.27 RMS = 9_000).
        vad.set_playback_active(true);
        push_frames(&mut vad, 8, 1_300);
        assert!(!vad.speaking);
        push_frames(&mut vad, VAD_BARGE_IN_START_FRAMES, 9_000);
        assert!(vad.speaking, "sustained loud human speech must barge in over playback");
        assert_eq!(
            vad.events.pop_front(),
            Some(LiveEvent::SpeechStart { utterance_id: 1 })
        );
        // Once barged in, normal speech volume continues cleanly until silence.
        push_frames(&mut vad, 5, 2_000);
        assert!(vad.speaking);
        push_frames(&mut vad, VAD_SILENCE_FRAMES, 0);
        assert!(!vad.speaking);
        assert!(vad
            .events
            .iter()
            .any(|e| matches!(e, LiveEvent::Chunk { final_chunk: true, .. })));
    }

    #[test]
    fn vad_continuous_capture_handles_back_to_back_utterances_without_stalling() {
        let mut vad = VadState::new(true);
        // Utterance 1
        push_frames(&mut vad, 10, 4_000);
        push_frames(&mut vad, VAD_SILENCE_FRAMES, 0);
        assert!(!vad.speaking);
        // Utterance 2 immediately after, without draining events yet
        push_frames(&mut vad, 10, 4_500);
        push_frames(&mut vad, VAD_SILENCE_FRAMES, 0);
        assert!(!vad.speaking);

        let events: Vec<LiveEvent> = vad.events.drain(..).collect();
        assert!(events
            .iter()
            .any(|e| matches!(e, LiveEvent::SpeechStart { utterance_id: 1 })));
        assert!(events
            .iter()
            .any(|e| matches!(e, LiveEvent::SpeechStart { utterance_id: 2 })));
        assert!(events
            .iter()
            .any(|e| matches!(e, LiveEvent::Chunk { utterance_id: 1, final_chunk: true, .. })));
        assert!(events
            .iter()
            .any(|e| matches!(e, LiveEvent::Chunk { utterance_id: 2, final_chunk: true, .. })));
    }

    fn synth_tone(sample_idx: usize, freq_hz: f32, amp: f32) -> i16 {
        let t = sample_idx as f32 / RATE as f32;
        ((2.0 * std::f32::consts::PI * freq_hz * t).sin() * amp * 32767.0)
            .clamp(-32768.0, 32767.0) as i16
    }

    #[test]
    fn vad_playback_reference_rejects_initial_silence_then_loud_echo_and_allows_genuine_interruption() {
        let playback_ref = new_playback_ref();
        let mut vad = VadState::new_with_ref(true, Some(playback_ref.clone()));
        vad.set_playback_active(true);

        // Phase 1: 240ms (6 frames, longer than warmup) of initial silence in TTS output.
        let mut sample_idx = 0usize;
        for _ in 0..(VAD_FRAME_SAMPLES * 6) {
            playback_ref.lock().unwrap().push_16k(0);
            vad.push_16k(0);
            sample_idx += 1;
        }
        assert!(!vad.speaking);
        assert!(vad.events.is_empty());

        // Phase 2: Sudden loud TTS speech (multi-tone waveform, RMS ~0.25) with 60ms acoustic delay
        // and 0.65 speaker-to-mic coupling (mic RMS ~0.16, well above VAD_BARGE_IN_RMS=0.075).
        let delay = 960usize; // 60ms at 16kHz
        let mut delay_line: VecDeque<i16> = VecDeque::from(vec![0i16; delay]);
        for _ in 0..(VAD_FRAME_SAMPLES * 15) {
            let spk = (synth_tone(sample_idx, 310.0, 0.22) as i32
                + synth_tone(sample_idx, 790.0, 0.14) as i32)
                .clamp(-32768, 32767) as i16;
            playback_ref.lock().unwrap().push_16k(spk);
            delay_line.push_back(spk);
            let delayed = delay_line.pop_front().unwrap();
            let echo = ((delayed as f32) * 0.65) as i16;
            vad.push_16k(echo);
            sample_idx += 1;
        }
        assert!(
            !vad.speaking,
            "loud speaker echo after initial silence must be rejected via playback reference correlation"
        );
        assert!(vad.events.is_empty());

        // Phase 3: Playback stops, but 160ms of room reverb / delayed echo arrives during echo tail.
        vad.set_playback_active(false);
        for _ in 0..(VAD_FRAME_SAMPLES * 4) {
            delay_line.push_back(0);
            let delayed = delay_line.pop_front().unwrap();
            let echo_tail = ((delayed as f32) * 0.45) as i16;
            vad.push_16k(echo_tail);
            sample_idx += 1;
        }
        assert!(
            !vad.speaking,
            "post-playback echo tail correlated with reference must not trigger speech"
        );
        assert!(vad.events.is_empty());

        // Phase 4: Playback resumes with loud speaker audio, AND a human genuinely interrupts
        // with uncorrelated speech (RMS ~0.18) over the echo.
        vad.set_playback_active(true);
        for _ in 0..(VAD_FRAME_SAMPLES * 4) {
            let spk = (synth_tone(sample_idx, 310.0, 0.22) as i32
                + synth_tone(sample_idx, 790.0, 0.14) as i32)
                .clamp(-32768, 32767) as i16;
            playback_ref.lock().unwrap().push_16k(spk);
            delay_line.push_back(spk);
            let delayed = delay_line.pop_front().unwrap();
            vad.push_16k(((delayed as f32) * 0.65) as i16);
            sample_idx += 1;
        }
        assert!(!vad.speaking);

        for _ in 0..(VAD_FRAME_SAMPLES * (VAD_BARGE_IN_START_FRAMES + 2)) {
            let spk = (synth_tone(sample_idx, 310.0, 0.22) as i32
                + synth_tone(sample_idx, 790.0, 0.14) as i32)
                .clamp(-32768, 32767) as i16;
            playback_ref.lock().unwrap().push_16k(spk);
            delay_line.push_back(spk);
            let delayed = delay_line.pop_front().unwrap();
            let echo = (delayed as f32) * 0.65;
            // Uncorrelated human voice at different frequencies
            let human = synth_tone(sample_idx, 195.0, 0.20) as f32
                + synth_tone(sample_idx, 1180.0, 0.15) as f32;
            let mixed = (echo + human).clamp(-32768.0, 32767.0) as i16;
            vad.push_16k(mixed);
            sample_idx += 1;
        }
        assert!(
            vad.speaking,
            "genuine uncorrelated human interruption over loud echo must trigger barge-in"
        );
        assert_eq!(
            vad.events.pop_front(),
            Some(LiveEvent::SpeechStart { utterance_id: 1 })
        );
    }

    #[test]
    fn system_loopback_gate_ignores_laptop_video_and_hears_the_user() {
        // No Windows AEC: a loopback of laptop output guards the VAD even
        // though the island itself is not speaking (client says no playback).
        let system = new_playback_ref();
        let mut vad = VadState::new_with_ref(true, Some(new_playback_ref()));
        vad.system_ref = Some(system.clone());
        vad.set_playback_active(false);

        let video = |i: usize| {
            (synth_tone(i, 240.0, 0.20) as i32 + synth_tone(i, 660.0, 0.12) as i32)
                .clamp(-32768, 32767) as i16
        };
        let delay = 800usize; // 50ms speaker -> mic
        let mut line: VecDeque<i16> = VecDeque::from(vec![0i16; delay]);
        let mut step = |vad: &mut VadState, i: usize, human: f32| {
            let spk = video(i);
            system
                .lock()
                .unwrap()
                .push_system_batch(&[spk as f32 / 32768.0], RATE, Instant::now());
            line.push_back(spk);
            let echo = line.pop_front().unwrap() as f32 * 0.6;
            vad.push_16k((echo + human).clamp(-32768.0, 32767.0) as i16);
        };

        // 1.2s of loud video audio leaking into the mic must not start a turn.
        let video_len = VAD_FRAME_SAMPLES * 30;
        for i in 0..video_len {
            step(&mut vad, i, 0.0);
        }
        assert!(vad.system_active, "loopback must mark the laptop as playing");
        assert!(!vad.speaking, "laptop video audio must not trigger speech");
        assert!(vad.events.is_empty());

        // The user talks over the video at normal volume (~0.12 RMS).
        for i in video_len..video_len + VAD_FRAME_SAMPLES * (VAD_BARGE_IN_START_FRAMES + 2) {
            let human = synth_tone(i, 180.0, 0.13) as f32 + synth_tone(i, 1250.0, 0.10) as f32;
            step(&mut vad, i, human);
        }
        assert!(vad.speaking, "user speech over a video must still be heard");
        assert_eq!(
            vad.events.pop_front(),
            Some(LiveEvent::SpeechStart { utterance_id: 1 })
        );
    }

    #[test]
    fn system_audio_guard_expires_after_laptop_goes_quiet() {
        let mut r = PlaybackRef::default();
        let t0 = Instant::now();
        r.push_system_batch(&[0.2; 64], 48_000, t0);
        assert!(r.system_active(t0 + Duration::from_millis(100)));
        assert!(!r.system_active(t0 + SYSTEM_AUDIO_HOLD + Duration::from_millis(1)));
        let mut quiet = PlaybackRef::default();
        quiet.push_system_batch(&[0.0005; 64], 48_000, t0);
        assert!(!quiet.system_active(t0));
    }

    #[test]
    fn reference_tap_source_populates_playback_ref_as_audio_renders() {
        let mut raw = streaming_wav(2400);
        fix_streaming_wav(&mut raw);
        let decoder = Decoder::new(Cursor::new(raw)).unwrap();
        let playback_ref = new_playback_ref();
        let tapped = ReferenceTapSource::new(decoder, playback_ref.clone());
        let count = tapped.count();
        assert_eq!(count, 2400);
        // 2400 samples at 24kHz resampled to 16kHz => 1600 samples in playback_ref.
        let snap = playback_ref.lock().unwrap().snapshot();
        assert_eq!(snap.len(), 1600);
        assert!(frame_rms(&snap) > 0.0);
    }
}

#[cfg(test)]
pub(crate) fn synthetic_wav() -> Vec<u8> {
    Mono {
        samples: vec![0; 1600],
        ..Default::default()
    }
    .wav()
    .unwrap()
}
