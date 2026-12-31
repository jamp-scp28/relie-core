use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rodio::{Decoder, OutputStream, Sink};
use std::{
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
        let size = self.samples.len() as u32 * 2;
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
        out.extend(self.samples.iter().flat_map(|x| x.to_le_bytes()));
        Some(out)
    }
}

pub struct Capture {
    stream: cpal::Stream,
    mono: Arc<Mutex<Mono>>,
    deadline: Instant,
}

impl Capture {
    pub fn start() -> Option<Self> {
        let device = cpal::default_host().default_input_device()?;
        let supported = device.default_input_config().ok()?;
        let config = supported.config();
        let channels = config.channels as usize;
        let rate = config.sample_rate.0;
        if channels == 0 || rate == 0 {
            return None;
        }
        let mono = Arc::new(Mutex::new(Mono {
            samples: Vec::with_capacity(LIMIT),
            ..Mono::default()
        }));
        let input = mono.clone();
        let errors = mono.clone();
        let deadline = Instant::now() + Duration::from_secs(60);
        let stream = device
            .build_input_stream_raw(
                &config,
                supported.sample_format(),
                move |data, _| {
                    if Instant::now() >= deadline {
                        return;
                    }
                    let Ok(mut buf) = input.lock() else { return };
                    macro_rules! mix {
                        ($ty:ty) => {
                            if let Some(samples) = data.as_slice::<$ty>() {
                                for frame in samples.chunks_exact(channels) {
                                    let sum: f32 = frame
                                        .iter()
                                        .map(|&s| cpal::Sample::to_sample::<f32>(s))
                                        .sum();
                                    buf.push(sum / channels as f32, rate);
                                }
                                return;
                            }
                        };
                    }
                    mix!(f32);
                    mix!(i16);
                    mix!(u16);
                    mix!(i32);
                    mix!(f64);
                    mix!(i8);
                    mix!(u8);
                    mix!(u32);
                    buf.failed = true;
                },
                move |_| {
                    if let Ok(mut buf) = errors.lock() {
                        buf.failed = true;
                    }
                },
                None,
            )
            .ok()?;
        stream.play().ok()?;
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
    Cloud { sink: Sink, _stream: OutputStream },
    Windows(Sapi),
}

impl Playback {
    pub fn cloud(mut bytes: Vec<u8>) -> Option<Self> {
        fix_streaming_wav(&mut bytes);
        let source = Decoder::new(Cursor::new(bytes)).ok()?;
        let (stream, handle) = OutputStream::try_default().ok()?;
        let sink = Sink::try_new(&handle).ok()?;
        sink.append(source);
        Some(Self::Cloud {
            sink,
            _stream: stream,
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
            Some(Self::Windows(Sapi {
                voice,
                _apartment: apartment,
            }))
        }
    }

    pub fn done(&self) -> Option<bool> {
        match self {
            Self::Cloud { sink, .. } => Some(sink.empty()),
            Self::Windows(sapi) => unsafe {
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
