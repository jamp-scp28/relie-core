//! Microphone backends for the island.
//!
//! The preferred backend opens the default microphone through raw WASAPI in
//! the Communications category. That category is what Teams/Zoom use, and it
//! lets Windows insert its acoustic echo canceller (driver APO or Windows 11
//! Voice Clarity), which subtracts everything the laptop renders (videos,
//! music, our own TTS) from the mic signal before we ever see it.
//!
//! When that path fails, or the stream reports no echo canceller, callers fall
//! back to cpal plus a system loopback reference (see `SystemLoopback`).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread::JoinHandle,
    time::Duration,
};
use windows::{
    core::{Interface, GUID},
    Win32::{
        Foundation::{CloseHandle, WAIT_FAILED},
        Media::Audio::{
            eCapture, eConsole, AudioCategory_Communications, AudioClientProperties,
            IAudioCaptureClient, IAudioClient2, IAudioEffectsManager, IAudioSessionControl,
            IAudioSessionControl2, IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
            AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMOPTIONS_NONE,
            AUDIO_EFFECT, AUDIO_EFFECT_STATE_ON, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
        },
        System::{
            Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED},
            Threading::{CreateEventW, WaitForSingleObject},
        },
    },
};

/// Mono f32 frame sink: `(frame, device_rate)`.
pub type FrameSink = Box<dyn FnMut(f32, u32) + Send + 'static>;
/// Called once when the device stream fails after it started.
pub type ErrorSink = Box<dyn Fn() + Send + Sync + 'static>;

// KSDATAFORMAT_SUBTYPE_* and AUDIO_EFFECT_TYPE_* defined locally so the crate
// does not need the KernelStreaming / Multimedia feature sets.
const SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
const SUBTYPE_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
const AEC_EFFECT: GUID = GUID::from_u128(0x6f64adbe_8211_11e2_8c70_2c27d7f001fa);
const WAVE_FORMAT_PCM: u16 = 1;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SampleKind {
    F32,
    I16,
    I32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Format {
    channels: usize,
    rate: u32,
    kind: SampleKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EchoMode {
    /// Windows removes rendered audio from the mic (communications AEC).
    WindowsAec,
    /// No OS canceller; system loopback feeds the VAD echo gate.
    LoopbackGate,
    /// Only the island's own TTS reference is known.
    TtsOnly,
}

impl EchoMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::WindowsAec => "windows-aec",
            Self::LoopbackGate => "loopback-gate",
            Self::TtsOnly => "tts-only",
        }
    }
}

pub enum MicStream {
    Comms(CommsMic),
    Cpal(#[allow(dead_code)] cpal::Stream),
}

impl MicStream {
    /// True when Windows reported an active acoustic echo canceller.
    pub fn has_os_aec(&self) -> bool {
        matches!(self, Self::Comms(mic) if mic.aec)
    }
}

/// Open the default microphone, preferring the communications (AEC) path.
pub fn open_mic(sink: FrameSink, on_error: ErrorSink) -> Option<MicStream> {
    // Shared so the cpal fallback can reuse them even if a timed-out WASAPI
    // thread still holds a clone.
    let sink = Arc::new(std::sync::Mutex::new(sink));
    let on_error = Arc::new(on_error);
    let forward = |sink: &Arc<std::sync::Mutex<FrameSink>>| {
        let s = sink.clone();
        move |f: f32, r: u32| {
            if let Ok(mut g) = s.lock() {
                g(f, r)
            }
        }
    };
    if std::env::var_os("RELIE_ISLAND_NO_COMMS_MIC").is_none() {
        let e = on_error.clone();
        if let Some(mic) = CommsMic::start(Box::new(forward(&sink)), Box::new(move || e())) {
            return Some(MicStream::Comms(mic));
        }
    }
    let device = cpal::default_host().default_input_device()?;
    let e = on_error.clone();
    build_mono_input(&device, forward(&sink), Box::new(move || e())).map(MicStream::Cpal)
}

/// Build a cpal input stream (a render device yields WASAPI loopback) that
/// downmixes every frame to mono f32.
fn build_mono_input(
    device: &cpal::Device,
    mut sink: impl FnMut(f32, u32) + Send + 'static,
    on_error: ErrorSink,
) -> Option<cpal::Stream> {
    let supported = device
        .default_input_config()
        .or_else(|_| device.default_output_config())
        .ok()?;
    let config = supported.config();
    let channels = config.channels as usize;
    let rate = config.sample_rate.0;
    if channels == 0 || rate == 0 {
        return None;
    }
    let on_error = Arc::new(on_error);
    let unsupported = on_error.clone();
    let stream = device
        .build_input_stream_raw(
            &config,
            supported.sample_format(),
            move |data, _| {
                macro_rules! mix {
                    ($ty:ty) => {
                        if let Some(samples) = data.as_slice::<$ty>() {
                            for frame in samples.chunks_exact(channels) {
                                let sum: f32 = frame
                                    .iter()
                                    .map(|&s| cpal::Sample::to_sample::<f32>(s))
                                    .sum();
                                sink(sum / channels as f32, rate);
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
                unsupported();
            },
            move |_| on_error(),
            None,
        )
        .ok()?;
    stream.play().ok()?;
    Some(stream)
}

/// WASAPI loopback of the default render endpoint (everything the laptop plays).
pub struct SystemLoopback {
    _stream: cpal::Stream,
}

impl SystemLoopback {
    pub fn start(sink: impl FnMut(f32, u32) + Send + 'static) -> Option<Self> {
        let device = cpal::default_host().default_output_device()?;
        build_mono_input(&device, sink, Box::new(|| {})).map(|s| Self { _stream: s })
    }
}

pub struct CommsMic {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    aec: bool,
}

impl Drop for CommsMic {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl CommsMic {
    fn start(mut sink: FrameSink, on_error: ErrorSink) -> Option<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let (tx, rx) = mpsc::channel::<Option<bool>>();
        let thread = std::thread::Builder::new()
            .name("relie-island-mic".into())
            .spawn(move || unsafe {
                if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                    let _ = tx.send(None);
                    return;
                }
                let failed = run_comms(&flag, &tx, &mut sink);
                if failed {
                    on_error();
                }
                CoUninitialize();
            })
            .ok()?;
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Some(aec)) => Some(Self {
                stop,
                thread: Some(thread),
                aec,
            }),
            Ok(None) => {
                let _ = thread.join();
                None
            }
            Err(_) => {
                // Device open is hung; detach. The thread exits on `stop`.
                stop.store(true, Ordering::SeqCst);
                None
            }
        }
    }
}

/// Returns true when the stream failed after it started.
unsafe fn run_comms(stop: &AtomicBool, ready: &mpsc::Sender<Option<bool>>, sink: &mut FrameSink) -> bool {
    let opened = (|| -> windows::core::Result<_> {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = enumerator.GetDefaultAudioEndpoint(eCapture, eConsole)?;
        let client: IAudioClient2 = device.Activate(CLSCTX_ALL, None)?;
        let props = AudioClientProperties {
            cbSize: std::mem::size_of::<AudioClientProperties>() as u32,
            bIsOffload: false.into(),
            eCategory: AudioCategory_Communications,
            Options: AUDCLNT_STREAMOPTIONS_NONE,
        };
        client.SetClientProperties(&props)?;
        let mix = client.GetMixFormat()?;
        let format = parse_format(mix);
        let init = match format {
            Some(_) => client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                2_000_000, // 200ms buffer
                0,
                mix,
                None,
            ),
            None => Err(windows::core::Error::from_hresult(windows::Win32::Foundation::E_NOTIMPL)),
        };
        CoTaskMemFree(Some(mix as *const _));
        init?;
        let event = CreateEventW(None, false, false, None)?;
        if let Err(e) = client.SetEventHandle(event) {
            let _ = CloseHandle(event);
            return Err(e);
        }
        let capture: IAudioCaptureClient = match client.GetService() {
            Ok(c) => c,
            Err(e) => {
                let _ = CloseHandle(event);
                return Err(e);
            }
        };
        // A communications stream may trigger Windows' "reduce other sounds"
        // ducking. The island listens all the time, so opt out.
        if let Ok(session) = client.GetService::<IAudioSessionControl>() {
            if let Ok(session2) = session.cast::<IAudioSessionControl2>() {
                let _ = session2.SetDuckingPreference(true);
            }
        }
        let aec = stream_has_aec(&client);
        if let Err(e) = client.Start() {
            let _ = CloseHandle(event);
            return Err(e);
        }
        Ok((client, capture, event, format.unwrap(), aec))
    })();
    let Ok((client, capture, event, format, aec)) = opened else {
        let _ = ready.send(None);
        return false;
    };
    let _ = ready.send(Some(aec));

    let mut failed = false;
    'outer: while !stop.load(Ordering::SeqCst) {
        if WaitForSingleObject(event, 100) == WAIT_FAILED {
            failed = true;
            break;
        }
        loop {
            match capture.GetNextPacketSize() {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => {
                    failed = true;
                    break 'outer;
                }
            }
            let mut data = std::ptr::null_mut();
            let mut count = 0u32;
            let mut flags = 0u32;
            if capture.GetBuffer(&mut data, &mut count, &mut flags, None, None).is_err() {
                failed = true;
                break 'outer;
            }
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
            deliver(data, count as usize, format, silent, sink);
            if capture.ReleaseBuffer(count).is_err() {
                failed = true;
                break 'outer;
            }
        }
    }
    let _ = client.Stop();
    let _ = CloseHandle(event);
    failed && !stop.load(Ordering::SeqCst)
}

unsafe fn deliver(data: *const u8, frames: usize, f: Format, silent: bool, sink: &mut FrameSink) {
    if silent || data.is_null() {
        for _ in 0..frames {
            sink(0.0, f.rate);
        }
        return;
    }
    let n = frames * f.channels;
    match f.kind {
        SampleKind::F32 => mix_frames(std::slice::from_raw_parts(data as *const f32, n), f, sink, |s| s),
        SampleKind::I16 => mix_frames(std::slice::from_raw_parts(data as *const i16, n), f, sink, |s| {
            s as f32 / 32768.0
        }),
        SampleKind::I32 => mix_frames(std::slice::from_raw_parts(data as *const i32, n), f, sink, |s| {
            s as f32 / 2_147_483_648.0
        }),
    }
}

fn mix_frames<T: Copy>(samples: &[T], f: Format, sink: &mut FrameSink, conv: impl Fn(T) -> f32) {
    for frame in samples.chunks_exact(f.channels) {
        let sum: f32 = frame.iter().map(|&s| conv(s)).sum();
        sink(sum / f.channels as f32, f.rate);
    }
}

unsafe fn parse_format(ptr: *const WAVEFORMATEX) -> Option<Format> {
    if ptr.is_null() {
        return None;
    }
    let base = std::ptr::read_unaligned(ptr);
    let tag = base.wFormatTag;
    let bits = base.wBitsPerSample;
    let sub = if tag == WAVE_FORMAT_EXTENSIBLE && base.cbSize >= 22 {
        let ext = std::ptr::read_unaligned(ptr as *const WAVEFORMATEXTENSIBLE);
        Some(ext.SubFormat)
    } else {
        None
    };
    format_from(tag, sub, bits, base.nChannels, base.nSamplesPerSec)
}

fn format_from(tag: u16, sub: Option<GUID>, bits: u16, channels: u16, rate: u32) -> Option<Format> {
    let float = tag == WAVE_FORMAT_IEEE_FLOAT || sub == Some(SUBTYPE_IEEE_FLOAT);
    let pcm = tag == WAVE_FORMAT_PCM || sub == Some(SUBTYPE_PCM);
    let kind = match (float, pcm, bits) {
        (true, _, 32) => SampleKind::F32,
        (_, true, 16) => SampleKind::I16,
        (_, true, 32) => SampleKind::I32,
        _ => return None,
    };
    if channels == 0 || rate == 0 {
        return None;
    }
    Some(Format {
        channels: channels as usize,
        rate,
        kind,
    })
}

/// Windows 11 exposes the active capture effects; look for an enabled AEC.
unsafe fn stream_has_aec(client: &IAudioClient2) -> bool {
    let Ok(manager) = client.GetService::<IAudioEffectsManager>() else {
        return false;
    };
    let mut effects: *mut AUDIO_EFFECT = std::ptr::null_mut();
    let mut count = 0u32;
    if manager.GetAudioEffects(&mut effects, &mut count).is_err() || effects.is_null() {
        return false;
    }
    let list = std::slice::from_raw_parts(effects, count as usize);
    let found = list
        .iter()
        .any(|e| e.id == AEC_EFFECT && e.state == AUDIO_EFFECT_STATE_ON);
    CoTaskMemFree(Some(effects as *const _));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_shared_mode_mix_formats() {
        let f = format_from(WAVE_FORMAT_EXTENSIBLE, Some(SUBTYPE_IEEE_FLOAT), 32, 2, 48_000).unwrap();
        assert_eq!(f, Format { channels: 2, rate: 48_000, kind: SampleKind::F32 });
        assert_eq!(format_from(WAVE_FORMAT_PCM, None, 16, 1, 16_000).unwrap().kind, SampleKind::I16);
        assert_eq!(
            format_from(WAVE_FORMAT_EXTENSIBLE, Some(SUBTYPE_PCM), 32, 4, 44_100).unwrap().kind,
            SampleKind::I32
        );
        assert!(format_from(WAVE_FORMAT_EXTENSIBLE, Some(SUBTYPE_PCM), 24, 2, 48_000).is_none());
        assert!(format_from(WAVE_FORMAT_IEEE_FLOAT, None, 32, 0, 48_000).is_none());
    }

    #[test]
    fn mixes_interleaved_frames_to_mono() {
        let f = Format { channels: 2, rate: 48_000, kind: SampleKind::I16 };
        let out = Arc::new(std::sync::Mutex::new(Vec::new()));
        let o = out.clone();
        let mut sink: FrameSink = Box::new(move |x, r| {
            assert_eq!(r, 48_000);
            o.lock().unwrap().push(x)
        });
        mix_frames(&[16384i16, 0, -32768, -32768], f, &mut sink, |s| s as f32 / 32768.0);
        assert_eq!(*out.lock().unwrap(), vec![0.25, -1.0]);
    }

    #[test]
    #[ignore = "opens the real default microphone"]
    fn real_comms_mic_opens_and_reports_aec() {
        let mic = CommsMic::start(Box::new(|_, _| {}), Box::new(|| {})).expect("comms mic opens");
        eprintln!("os aec: {}", mic.aec);
        std::thread::sleep(Duration::from_millis(300));
    }
}
