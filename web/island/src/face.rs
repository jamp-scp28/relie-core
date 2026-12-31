//! Renders `web/public/icons/logo.svg` for the native GPUI floating island.
//!
//! `logo.svg` uses CSS `color-mix(in srgb, #D0BCFF P%, #4D8EFF)` and a CSS `@keyframes spin`
//! animation that `resvg`/`usvg` does not evaluate directly. This module preprocesses the
//! embedded SVG into concrete sRGB hex colors and strips the `<style>` block.
//!
//! Motion model: the ribbon and the prompt glyph are rasterized by `resvg` **once** per device
//! pixel size (2x supersampled) and cached. Every animation frame is then composited with
//! `tiny-skia` at the pill's real pixel size: soft radial glows, rings, ripples and the cached
//! ribbon drawn with a continuous (unquantized) rotation/scale/drift transform. All parameters
//! are continuous functions of time built from eased sines, and phase/alert changes cross-fade
//! over [`CROSSFADE`], so nothing steps or snaps.
//!
//! Palette: brand lavender `#D0BCFF`, brand blue `#4D8EFF`, soft white, and a calm sky blue for
//! speech. Alerts are small dots: amber for offline / hotkey busy, muted rose only for errors.

use gpui::{div, img, prelude::*, px, ObjectFit, RenderImage, Window};
use resvg::tiny_skia::{
    BlendMode, Color, FillRule, FilterQuality, GradientStop, Paint, Path, PathBuilder, Pixmap,
    PixmapPaint, Point, RadialGradient, SpreadMode, Stroke, Transform,
};
use std::f32::consts::{PI, TAU};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// Embedded source of `web/public/icons/logo.svg`.
pub const RAW_LOGO_SVG: &str = include_str!("../../public/icons/logo.svg");

/// Frame cadence while the island is visibly animating.
pub const ANIM_FRAME: Duration = Duration::from_millis(20);
/// Frame cadence for the almost-still idle float.
pub const IDLE_FRAME: Duration = Duration::from_millis(50);
/// Duration of the eased cross-fade between visual states.
pub const CROSSFADE: Duration = Duration::from_millis(250);
/// Minimum spacing between re-rasterized frames (caps work on high refresh displays).
/// 11 ms keeps an even every-other-vsync cadence up to 165 Hz.
const MIN_RASTER_GAP: Duration = Duration::from_millis(11);
/// Idle motion is sub-pixel, so idle frames are re-rasterized at most ~10 times a second.
const IDLE_RASTER_GAP: Duration = Duration::from_millis(100);
/// Period the animation clock wraps at (see `FaceAnim::step`).
const CLOCK_WRAP_SECS: f64 = 3600.0;

// Loop lengths in seconds. Each divides `CLOCK_WRAP_SECS` exactly, so the hourly
// clock wrap lands on a whole cycle and nothing visibly jumps.
const IDLE_BREATH: f32 = 6.0;
const IDLE_DRIFT: f32 = 8.0;
const LISTEN_BREATH: f32 = 4.0;
const LISTEN_BANDS: f32 = 3.6;
const THINK_BREATH: f32 = 3.0;
const THINK_SHIMMER: f32 = 2.0;
const THINK_ORBIT: f32 = 2.5;
const SPEAK_RIPPLES: f32 = 2.25;
#[cfg(test)]
const LOOP_PERIODS: [f32; 8] = [
    IDLE_BREATH, IDLE_DRIFT, LISTEN_BREATH, LISTEN_BANDS,
    THINK_BREATH, THINK_SHIMMER, THINK_ORBIT, SPEAK_RIPPLES,
];
/// Ribbon/prompt assets are rasterized at this multiple of the device size for crisp rotation.
const SUPERSAMPLE: u32 = 2;
/// Canvas is expressed in logo units: `-460..460` on both axes.
const CANVAS: f32 = 920.0;
const DISC_R: f32 = 372.0;
const RING_R: f32 = 390.0;

type Rgb = [f32; 3];

const fn rgb8(r: u8, g: u8, b: u8) -> Rgb {
    [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0]
}

/// Brand lavender (`logo.svg`).
const LAVENDER: Rgb = rgb8(0xD0, 0xBC, 0xFF);
/// Brand blue (`logo.svg`).
const BLUE: Rgb = rgb8(0x4D, 0x8E, 0xFF);
/// Soft white (prompt glyph color in `logo.svg`).
const SOFT_WHITE: Rgb = rgb8(0xF1, 0xF5, 0xF9);
/// Calm sky blue for speech.
const SKY: Rgb = rgb8(0x5A, 0xB4, 0xFF);
/// Light aqua for speech ripples.
const AQUA: Rgb = rgb8(0x9A, 0xDC, 0xFF);
const SLATE: Rgb = rgb8(0x64, 0x74, 0x8B);
const AMBER: Rgb = rgb8(0xE8, 0xA3, 0x3D);
const MUTED_ROSE: Rgb = rgb8(0xD4, 0x7F, 0x93);
const INK: Rgb = rgb8(0x0B, 0x12, 0x20);

/// High-level visual state of the floating island.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum IslandPhase {
    #[default]
    Idle,
    Listening,
    Thinking,
    Speaking,
}

/// Non-intrusive visual alert state overlaid on the logo emblem.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum FaceAlert {
    #[default]
    None,
    Offline,
    Error,
    HotkeyBusy,
}

impl IslandPhase {
    pub const fn is_active(self) -> bool {
        !matches!(self, IslandPhase::Idle)
    }
}

/// Parsed, CSS-resolved parts of `web/public/icons/logo.svg`.
#[derive(Debug, Clone)]
pub struct LogoParts {
    /// `<g id="relie-ribbon" ...>...</g>` with all `color-mix(...)` resolved to `#RRGGBB`.
    pub ribbon_markup: String,
    /// `<path id="relie-prompt" .../>`
    pub prompt_markup: String,
}

static LOGO_PARTS: OnceLock<LogoParts> = OnceLock::new();

pub fn logo_parts() -> &'static LogoParts {
    LOGO_PARTS.get_or_init(|| extract_logo_parts(RAW_LOGO_SVG))
}

/// Parses a `#RRGGBB` hex string into `(r, g, b)`.
fn parse_hex_color(s: &str) -> Option<(u8, u8, u8)> {
    let hex = s.trim().strip_prefix('#')?;
    if hex.len() == 6 {
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        Some((r, g, b))
    } else if hex.len() == 3 {
        let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
        let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
        let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
        Some((r, g, b))
    } else {
        None
    }
}

/// Evaluates CSS `color-mix(in srgb, #HEX1 P%, #HEX2 [Q%])` into `#RRGGBB`.
pub fn eval_color_mix(expr: &str) -> Option<String> {
    let inner = expr.trim().strip_prefix("color-mix(")?.strip_suffix(')')?;
    let mut parts = inner.split(',').map(str::trim);
    let space = parts.next()?;
    if !space.eq_ignore_ascii_case("in srgb") {
        return None;
    }
    let first = parts.next()?;
    let second = parts.next()?;

    let parse_arg = |arg: &str| -> Option<((u8, u8, u8), Option<f32>)> {
        let mut tokens = arg.split_whitespace();
        let color = parse_hex_color(tokens.next()?)?;
        let pct = match tokens.next() {
            Some(p) => Some(p.strip_suffix('%')?.parse::<f32>().ok()?.clamp(0.0, 100.0)),
            None => None,
        };
        Some((color, pct))
    };

    let (c1, p1_opt) = parse_arg(first)?;
    let (c2, p2_opt) = parse_arg(second)?;

    let (w1, w2) = match (p1_opt, p2_opt) {
        (Some(p1), Some(p2)) => {
            let sum = (p1 + p2).max(1e-6);
            (p1 / sum, p2 / sum)
        }
        (Some(p1), None) => (p1 / 100.0, (100.0 - p1) / 100.0),
        (None, Some(p2)) => ((100.0 - p2) / 100.0, p2 / 100.0),
        (None, None) => (0.5, 0.5),
    };

    let mix =
        |a: u8, b: u8| -> u8 { ((a as f32 * w1 + b as f32 * w2).round()).clamp(0.0, 255.0) as u8 };
    Some(format!(
        "#{:02X}{:02X}{:02X}",
        mix(c1.0, c2.0),
        mix(c1.1, c2.1),
        mix(c1.2, c2.2)
    ))
}

/// Replaces all CSS `color-mix(...)` occurrences and strips `<style>...</style>` blocks.
pub fn preprocess_logo_svg(svg: &str) -> String {
    // 1. Strip `<style>...</style>` blocks.
    let mut no_style = String::with_capacity(svg.len());
    let mut rest = svg;
    while let Some(start) = rest.find("<style") {
        no_style.push_str(&rest[..start]);
        if let Some(end) = rest[start..].find("</style>") {
            rest = &rest[start + end + "</style>".len()..];
        } else {
            rest = "";
            break;
        }
    }
    no_style.push_str(rest);

    // 2. Replace `color-mix(...)` with concrete `#RRGGBB`.
    let mut out = String::with_capacity(no_style.len());
    let mut cursor = no_style.as_str();
    while let Some(idx) = cursor.find("color-mix(") {
        out.push_str(&cursor[..idx]);
        let after = &cursor[idx..];
        if let Some(close) = after.find(')') {
            let expr = &after[..=close];
            if let Some(hex) = eval_color_mix(expr) {
                out.push_str(&hex);
            } else {
                out.push_str("#4D8EFF");
            }
            cursor = &after[close + 1..];
        } else {
            out.push_str(after);
            cursor = "";
            break;
        }
    }
    out.push_str(cursor);
    out
}

/// Extracts the preprocessed ribbon group and prompt glyph from `logo.svg`.
pub fn extract_logo_parts(raw_svg: &str) -> LogoParts {
    let cleaned = preprocess_logo_svg(raw_svg);

    let ribbon_markup = if let Some(start) = cleaned.find(r#"<g id="relie-ribbon""#) {
        if let Some(end_rel) = cleaned[start..].find("</g>") {
            cleaned[start..start + end_rel + 4].to_string()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let prompt_markup = if let Some(start) = cleaned.find(r#"<path id="relie-prompt""#) {
        if let Some(end_rel) = cleaned[start..].find("/>") {
            cleaned[start..start + end_rel + 2].to_string()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    LogoParts {
        ribbon_markup,
        prompt_markup,
    }
}


fn mix(a: Rgb, b: Rgb, k: f32) -> Rgb {
    [
        a[0] + (b[0] - a[0]) * k,
        a[1] + (b[1] - a[1]) * k,
        a[2] + (b[2] - a[2]) * k,
    ]
}

fn lerp(a: f32, b: f32, k: f32) -> f32 {
    a + (b - a) * k
}

/// Smoothstep ease-in-out on `0..=1`.
fn ease(k: f32) -> f32 {
    let k = k.clamp(0.0, 1.0);
    k * k * (3.0 - 2.0 * k)
}

/// Sine "breath" that rests at 0, peaks at 1 and has zero velocity at both ends.
fn breath(t: f32, period: f32) -> f32 {
    0.5 - 0.5 * (TAU * t / period).cos()
}

/// Organic speech pulse in `0..=1`: three layered sines with incommensurate periods so the
/// motion never visibly loops.
fn organic_pulse(t: f32) -> f32 {
    let s = 0.50 * (TAU * 1.31 * t).sin()
        + 0.30 * (TAU * 2.17 * t + 1.1).sin()
        + 0.20 * (TAU * 0.53 * t + 2.4).sin();
    (0.5 + 0.5 * s).clamp(0.0, 1.0)
}

fn to_hex(c: Rgb) -> u32 {
    let ch = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u32;
    (ch(c[0]) << 16) | (ch(c[1]) << 8) | ch(c[2])
}

/// Every continuous visual parameter of a single island frame. Logo-unit lengths live on the
/// 920-unit canvas.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Look {
    halo: Rgb,
    halo_alpha: f32,
    halo_reach: f32,
    inner: Rgb,
    inner_alpha: f32,
    ring: Rgb,
    ring_alpha: f32,
    ring_width: f32,
    scale: f32,
    drift: f32,
    logo_alpha: f32,
    /// Additive ribbon highlight (gentle shimmer).
    sheen: f32,
    /// Listening: soft glow bands that sink inward toward the emblem.
    inward: f32,
    /// Thinking: soft highlight that orbits the ring.
    orbit: f32,
    /// Speaking: soft ripples expanding outward.
    ripples: f32,
    accent: Rgb,
    dot: Rgb,
    dot_alpha: f32,
    border: Rgb,
    spin_dps: f32,
}

impl Look {
    fn lerp(&self, o: &Look, k: f32) -> Look {
        // Keep the dot hue of whichever side actually shows a dot so fades never tint-shift.
        let dot = if o.dot_alpha <= 0.0 {
            self.dot
        } else if self.dot_alpha <= 0.0 {
            o.dot
        } else {
            mix(self.dot, o.dot, k)
        };
        Look {
            halo: mix(self.halo, o.halo, k),
            halo_alpha: lerp(self.halo_alpha, o.halo_alpha, k),
            halo_reach: lerp(self.halo_reach, o.halo_reach, k),
            inner: mix(self.inner, o.inner, k),
            inner_alpha: lerp(self.inner_alpha, o.inner_alpha, k),
            ring: mix(self.ring, o.ring, k),
            ring_alpha: lerp(self.ring_alpha, o.ring_alpha, k),
            ring_width: lerp(self.ring_width, o.ring_width, k),
            scale: lerp(self.scale, o.scale, k),
            drift: lerp(self.drift, o.drift, k),
            logo_alpha: lerp(self.logo_alpha, o.logo_alpha, k),
            sheen: lerp(self.sheen, o.sheen, k),
            inward: lerp(self.inward, o.inward, k),
            orbit: lerp(self.orbit, o.orbit, k),
            ripples: lerp(self.ripples, o.ripples, k),
            accent: mix(self.accent, o.accent, k),
            dot,
            dot_alpha: lerp(self.dot_alpha, o.dot_alpha, k),
            border: mix(self.border, o.border, k),
            spin_dps: lerp(self.spin_dps, o.spin_dps, k),
        }
    }

    /// Pill border color as `0xRRGGBB`.
    pub fn border_rgb(&self) -> u32 {
        to_hex(self.border)
    }
}

const NEUTRAL_BORDER: Rgb = rgb8(0x2A, 0x35, 0x4B);
const AMBER_BORDER: Rgb = rgb8(0x80, 0x66, 0x3A);
const ROSE_BORDER: Rgb = rgb8(0x74, 0x4A, 0x58);

/// Target look of a phase/alert at time `t` (seconds) with a smoothed audio `level`.
fn phase_look(phase: IslandPhase, alert: FaceAlert, t: f32, level: f32) -> Look {
    let level = level.clamp(0.0, 1.0);
    let mut look = match phase {
        IslandPhase::Idle => {
            let b = breath(t, IDLE_BREATH);
            Look {
                halo: BLUE,
                halo_alpha: 0.10 + 0.06 * b,
                halo_reach: 438.0 + 6.0 * b,
                inner: BLUE,
                inner_alpha: 0.05 + 0.04 * b,
                ring: mix(BLUE, LAVENDER, 0.35),
                ring_alpha: 0.20 + 0.08 * b,
                ring_width: 6.0,
                scale: 0.935 + 0.010 * b,
                drift: 11.0 * (TAU * t / IDLE_DRIFT).sin(),
                logo_alpha: 1.0,
                sheen: 0.0,
                inward: 0.0,
                orbit: 0.0,
                ripples: 0.0,
                accent: LAVENDER,
                dot: AMBER,
                dot_alpha: 0.0,
                border: NEUTRAL_BORDER,
                spin_dps: 5.0,
            }
        }
        IslandPhase::Listening => {
            let b = breath(t, LISTEN_BREATH);
            Look {
                halo: mix(LAVENDER, BLUE, 0.45),
                halo_alpha: 0.30 + 0.14 * b + 0.20 * level,
                halo_reach: 452.0 - 14.0 * b,
                inner: LAVENDER,
                inner_alpha: 0.12 + 0.16 * b + 0.12 * level,
                ring: mix(LAVENDER, SOFT_WHITE, 0.25),
                ring_alpha: 0.52 + 0.20 * b,
                ring_width: 8.0 + 3.0 * b,
                scale: 0.95 - 0.014 * b + 0.02 * level,
                drift: 0.0,
                logo_alpha: 1.0,
                sheen: 0.08 + 0.08 * b,
                inward: 1.0,
                orbit: 0.0,
                ripples: 0.0,
                accent: mix(SOFT_WHITE, LAVENDER, 0.5),
                dot: AMBER,
                dot_alpha: 0.0,
                border: rgb8(0x7A, 0x6E, 0xC4),
                spin_dps: 14.0,
            }
        }
        IslandPhase::Thinking => {
            let s = breath(t, THINK_BREATH);
            let shimmer = 0.5 + 0.5 * (TAU * t / THINK_SHIMMER).sin();
            Look {
                halo: mix(BLUE, LAVENDER, 0.35),
                halo_alpha: 0.22 + 0.10 * s,
                halo_reach: 444.0 + 6.0 * s,
                inner: BLUE,
                inner_alpha: 0.08 + 0.06 * s,
                ring: BLUE,
                ring_alpha: 0.42 + 0.14 * s,
                ring_width: 7.0,
                scale: 0.945 + 0.008 * s,
                drift: 0.0,
                logo_alpha: 1.0,
                sheen: 0.05 + 0.12 * shimmer,
                inward: 0.0,
                orbit: 1.0,
                ripples: 0.0,
                accent: mix(SOFT_WHITE, LAVENDER, 0.3),
                dot: AMBER,
                dot_alpha: 0.0,
                border: rgb8(0x4A, 0x68, 0xC4),
                spin_dps: 32.0,
            }
        }
        IslandPhase::Speaking => {
            let p = organic_pulse(t).max(level);
            Look {
                halo: SKY,
                halo_alpha: 0.26 + 0.30 * p,
                halo_reach: 440.0 + 16.0 * p,
                inner: SKY,
                inner_alpha: 0.08 + 0.12 * p,
                ring: mix(SKY, SOFT_WHITE, 0.2),
                ring_alpha: 0.45 + 0.35 * p,
                ring_width: 8.0 + 5.0 * p,
                scale: 0.93 + 0.05 * p,
                drift: 0.0,
                logo_alpha: 1.0,
                sheen: 0.04 + 0.12 * p,
                inward: 0.0,
                orbit: 0.0,
                ripples: 1.0,
                accent: AQUA,
                dot: AMBER,
                dot_alpha: 0.0,
                border: rgb8(0x3C, 0x8C, 0xD2),
                spin_dps: 18.0,
            }
        }
    };
    match alert {
        FaceAlert::None => {}
        FaceAlert::Offline => {
            look.halo = SLATE;
            look.halo_alpha *= 0.6;
            look.inner = SLATE;
            look.ring = SLATE;
            look.ring_alpha = 0.30;
            look.logo_alpha = 0.56;
            look.sheen = 0.0;
            look.dot = AMBER;
            look.dot_alpha = 1.0;
            look.border = AMBER_BORDER;
        }
        FaceAlert::HotkeyBusy => {
            look.dot = AMBER;
            look.dot_alpha = 1.0;
            look.border = AMBER_BORDER;
        }
        FaceAlert::Error => {
            look.dot = MUTED_ROSE;
            look.dot_alpha = 1.0;
            look.border = ROSE_BORDER;
        }
    }
    look
}

/// Animation state for the floating logo pill.
#[derive(Debug, Clone)]
pub struct FaceAnim {
    started: Instant,
    last: Option<Instant>,
    t: f32,
    angle_deg: f32,
    level: f32,
    phase: IslandPhase,
    alert: FaceAlert,
    /// Snapshot of the look at the moment of the last state change, faded out over `CROSSFADE`.
    from: Option<Look>,
    fade_start: f32,
    pub reduced_motion: bool,
}

impl FaceAnim {
    pub fn new(now: Instant) -> Self {
        Self {
            started: now,
            last: None,
            t: 0.0,
            angle_deg: 0.0,
            level: 0.0,
            phase: IslandPhase::Idle,
            alert: FaceAlert::None,
            from: None,
            fade_start: 0.0,
            reduced_motion: false,
        }
    }

    /// Advances to `now`; returns `true` while fast animation frames should be requested.
    pub fn step(&mut self, phase: IslandPhase, alert: FaceAlert, level: f32, now: Instant) -> bool {
        let dt = self
            .last
            .map(|prev| now.saturating_duration_since(prev).as_secs_f32().min(0.1))
            .unwrap_or(0.0);
        self.last = Some(now);
        // Wrap in f64 before narrowing: raw f32 seconds lose sub-frame precision after
        // about a day of uptime, which makes every eased curve step. One sub-pixel
        // hitch per hour is invisible; days of growing judder are not.
        self.t = (now.saturating_duration_since(self.started).as_secs_f64() % CLOCK_WRAP_SECS) as f32;
        self.level += (level.clamp(0.0, 1.0) - self.level) * (1.0 - (-dt * 10.0).exp());

        if (phase, alert) != (self.phase, self.alert) {
            // Start from exactly what is on screen now, even mid-fade, so nothing pops.
            // Reduced motion switches states instantly instead of cross-fading.
            self.from = (!self.reduced_motion).then(|| {
                let mut from = self.look();
                if phase == IslandPhase::Listening {
                    // Never fade a (rose) alert dot or border into the recording look.
                    from.dot_alpha = 0.0;
                    from.border = phase_look(phase, alert, self.motion_t(), self.level).border;
                }
                from
            });
            self.fade_start = self.t;
            self.phase = phase;
            self.alert = alert;
        }
        if self.from.is_some() && self.fade_progress() >= 1.0 {
            self.from = None;
        }
        if !self.reduced_motion {
            self.angle_deg = (self.angle_deg + self.look().spin_dps * dt).rem_euclid(360.0);
        }
        self.is_animating()
    }

    fn motion_t(&self) -> f32 {
        if self.reduced_motion {
            0.0
        } else {
            self.t
        }
    }

    fn fade_progress(&self) -> f32 {
        if self.t < self.fade_start {
            // The clock wrapped mid-fade; finish instead of stalling for an hour.
            return 1.0;
        }
        ((self.t - self.fade_start) / CROSSFADE.as_secs_f32()).clamp(0.0, 1.0)
    }

    /// Active phases and in-flight cross-fades run at `ANIM_FRAME`.
    pub fn is_animating(&self) -> bool {
        self.phase.is_active() || self.from.is_some()
    }

    /// Current (cross-faded) look.
    pub fn look(&self) -> Look {
        let target = phase_look(self.phase, self.alert, self.motion_t(), self.level);
        match self.from {
            Some(from) => from.lerp(&target, ease(self.fade_progress())),
            None => target,
        }
    }

    /// Everything needed to draw the current frame.
    pub fn frame(&self) -> Frame {
        let look = self.look();
        let cyclic = look.inward + look.orbit + look.ripples > 0.0;
        Frame {
            look,
            t: if cyclic { self.motion_t() } else { 0.0 },
            angle_deg: if self.reduced_motion {
                0.0
            } else {
                self.angle_deg
            },
        }
    }

    /// Cross-faded pill border color as `0xRRGGBB`.
    pub fn border_rgb(&self) -> u32 {
        self.look().border_rgb()
    }

    /// When the island should next wake to poll status and redraw.
    pub fn next_wake(&self, now: Instant) -> Instant {
        if self.is_animating() && !(self.reduced_motion && self.from.is_none()) {
            now + ANIM_FRAME
        } else {
            now + IDLE_FRAME
        }
    }
}

/// One fully-resolved animation frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
    pub look: Look,
    /// Clock for cyclic layers (bands, orbit, ripples); `0` when none are visible.
    pub t: f32,
    pub angle_deg: f32,
}

/// Ribbon and prompt rasterized once per device size (supersampled) by `resvg`.
pub struct LogoAssets {
    px: u32,
    ribbon: Pixmap,
    prompt: Pixmap,
}

impl LogoAssets {
    pub fn new(px: u32) -> Option<Self> {
        let px = px.max(1);
        let size = px * SUPERSAMPLE;
        let parts = logo_parts();
        let doc = |body: &str| {
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="-460 -460 920 920" width="{size}" height="{size}">{body}</svg>"#
            )
        };
        Some(Self {
            px,
            ribbon: rasterize_pixmap(&doc(&parts.ribbon_markup), size)?,
            prompt: rasterize_pixmap(&doc(&parts.prompt_markup), size)?,
        })
    }
}

/// Rasterizes SVG text into a `size` x `size` premultiplied pixmap.
fn rasterize_pixmap(svg: &str, size: u32) -> Option<Pixmap> {
    let tree = resvg::usvg::Tree::from_str(svg, &resvg::usvg::Options::default()).ok()?;
    let mut pixmap = Pixmap::new(size, size)?;
    let scale = size as f32 / tree.size().width();
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    Some(pixmap)
}

fn color(c: Rgb, alpha: f32) -> Color {
    Color::from_rgba(
        c[0].clamp(0.0, 1.0),
        c[1].clamp(0.0, 1.0),
        c[2].clamp(0.0, 1.0),
        alpha.clamp(0.0, 1.0),
    )
    .unwrap_or(Color::TRANSPARENT)
}

fn solid(c: Rgb, alpha: f32) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.anti_alias = true;
    paint.set_color(color(c, alpha));
    paint
}

fn circle(cx: f32, cy: f32, r: f32) -> Option<Path> {
    PathBuilder::from_circle(cx, cy, r.max(0.01))
}

fn fill_circle(canvas: &mut Pixmap, ts: Transform, cx: f32, cy: f32, r: f32, c: Rgb, a: f32) {
    if let Some(path) = circle(cx, cy, r) {
        canvas.fill_path(&path, &solid(c, a), FillRule::Winding, ts, None);
    }
}

/// Fills a centered disc of `radius` with radial `(position, alpha)` stops in color `c`.
fn fill_radial(canvas: &mut Pixmap, ts: Transform, radius: f32, c: Rgb, stops: &[(f32, f32)]) {
    let stops = stops
        .iter()
        .map(|&(pos, a)| GradientStop::new(pos.clamp(0.0, 1.0), color(c, a)))
        .collect();
    let center = Point::from_xy(0.0, 0.0);
    let Some(shader) = RadialGradient::new(
        center,
        center,
        radius,
        stops,
        SpreadMode::Pad,
        Transform::identity(),
    ) else {
        return;
    };
    let Some(path) = circle(0.0, 0.0, radius) else {
        return;
    };
    let paint = Paint {
        shader,
        anti_alias: true,
        ..Paint::default()
    };
    canvas.fill_path(&path, &paint, FillRule::Winding, ts, None);
}

/// Soft-edged ring (no hard stroke edges) centered on radius `r` with half-width `hw`.
fn soft_ring(canvas: &mut Pixmap, ts: Transform, r: f32, hw: f32, c: Rgb, a: f32) {
    if a <= 0.002 {
        return;
    }
    let outer = r + hw;
    let inner = (r - hw).max(0.0);
    fill_radial(
        canvas,
        ts,
        outer,
        c,
        &[(inner / outer, 0.0), (r / outer, a), (1.0, 0.0)],
    );
}

fn stroke_arc(canvas: &mut Pixmap, ts: Transform, r: f32, a0: f32, a1: f32, width: f32, paint: &Paint) {
    let mut pb = PathBuilder::new();
    pb.move_to(r * a0.cos(), r * a0.sin());
    for j in 1..=4 {
        let a = a0 + (a1 - a0) * j as f32 / 4.0;
        pb.line_to(r * a.cos(), r * a.sin());
    }
    if let Some(path) = pb.finish() {
        let stroke = Stroke {
            width,
            ..Stroke::default()
        };
        canvas.stroke_path(&path, paint, &stroke, ts, None);
    }
}

fn fract(v: f32) -> f32 {
    v - v.floor()
}

/// Composites one frame at the assets' device pixel size.
pub fn draw_frame(frame: &Frame, assets: &LogoAssets) -> Option<Pixmap> {
    let size = assets.px;
    let side = size as f32;
    let u = side / CANVAS;
    let c = side * 0.5;
    let look = &frame.look;
    let mut canvas = Pixmap::new(size, size)?;
    let ts = Transform::from_translate(c, c).pre_scale(u, u);

    // Outer glow.
    if look.halo_alpha > 0.002 {
        let edge = 336.0;
        let reach = look.halo_reach.max(edge + 1.0);
        let k = edge / reach;
        let a = look.halo_alpha;
        fill_radial(
            &mut canvas,
            ts,
            reach,
            look.halo,
            &[(0.0, a), (k, a), ((k + 1.0) * 0.5, a * 0.36), (1.0, 0.0)],
        );
    }

    // Listening: two staggered soft bands that drift inward and dissolve into the emblem.
    if look.inward > 0.002 {
        for k in 0..2 {
            let f = fract(frame.t / LISTEN_BANDS + k as f32 * 0.5);
            let a = look.inward * 0.40 * (PI * f).sin().powi(2);
            soft_ring(&mut canvas, ts, 450.0 - f * 80.0, 14.0, look.accent, a);
        }
    }

    // Speaking: soft ripples expanding outward, born and dying at zero opacity.
    if look.ripples > 0.002 {
        for k in 0..3 {
            let f = fract(frame.t / SPEAK_RIPPLES + k as f32 / 3.0);
            let a = look.ripples * 0.48 * (1.0 - f).powf(1.6) * ease(f / 0.15);
            soft_ring(&mut canvas, ts, 370.0 + f * 82.0, 9.0 + 8.0 * f, look.accent, a);
        }
    }

    // Dark emblem disc so the pill reads over any wallpaper.
    fill_circle(&mut canvas, ts, 0.0, 0.0, DISC_R, INK, 0.94);

    // Inner rim glow breathing inward.
    if look.inner_alpha > 0.002 {
        let a = look.inner_alpha;
        fill_radial(
            &mut canvas,
            ts,
            DISC_R,
            look.inner,
            &[(0.0, 0.0), (0.58, 0.0), (0.86, a * 0.45), (1.0, a)],
        );
    }

    // State ring.
    if look.ring_alpha > 0.002 {
        if let Some(path) = circle(0.0, 0.0, RING_R) {
            let stroke = Stroke {
                width: look.ring_width.max(0.5),
                ..Stroke::default()
            };
            canvas.stroke_path(&path, &solid(look.ring, look.ring_alpha), &stroke, ts, None);
        }
    }

    // Thinking: a soft highlight gliding around the ring.
    if look.orbit > 0.002 {
        const SEGMENTS: usize = 24;
        let span = 1.75;
        let head = frame.t * TAU / THINK_ORBIT;
        for i in 0..SEGMENTS {
            let w = (i as f32 + 0.5) / SEGMENTS as f32;
            let a = look.orbit * 0.8 * (PI * w).sin().powi(2);
            let a0 = head - span + span * i as f32 / SEGMENTS as f32;
            let a1 = a0 + span / SEGMENTS as f32;
            let paint = solid(look.accent, a);
            stroke_arc(&mut canvas, ts, RING_R, a0, a1, look.ring_width + 4.0, &paint);
        }
    }

    // Ribbon (continuous rotation) and prompt glyph, sharing scale and drift.
    let asset_c = (size * SUPERSAMPLE) as f32 * 0.5;
    let s = look.scale / SUPERSAMPLE as f32;
    let base = Transform::from_translate(c, c + look.drift * u);
    let ribbon_ts = base
        .pre_rotate(frame.angle_deg)
        .pre_scale(s, s)
        .pre_translate(-asset_c, -asset_c);
    let prompt_ts = base.pre_scale(s, s).pre_translate(-asset_c, -asset_c);
    let logo_alpha = look.logo_alpha.clamp(0.0, 1.0);
    let paint = PixmapPaint {
        opacity: logo_alpha,
        blend_mode: BlendMode::SourceOver,
        quality: FilterQuality::Bicubic,
    };
    canvas.draw_pixmap(0, 0, assets.ribbon.as_ref(), &paint, ribbon_ts, None);
    if look.sheen > 0.002 {
        let sheen = PixmapPaint {
            opacity: (look.sheen * logo_alpha).clamp(0.0, 1.0),
            blend_mode: BlendMode::Plus,
            quality: FilterQuality::Bicubic,
        };
        canvas.draw_pixmap(0, 0, assets.ribbon.as_ref(), &sheen, ribbon_ts, None);
    }
    canvas.draw_pixmap(0, 0, assets.prompt.as_ref(), &paint, prompt_ts, None);

    // Small alert dot (bottom-right).
    if look.dot_alpha > 0.002 {
        fill_circle(&mut canvas, ts, 300.0, 300.0, 54.0, INK, look.dot_alpha * 0.95);
        fill_circle(&mut canvas, ts, 300.0, 300.0, 38.0, look.dot, look.dot_alpha);
    }
    Some(canvas)
}

/// Premultiplied RGBA -> straight BGRA (matching GPUI's internal pixel layout).
fn swap_rgba_pa_to_bgra(color: &mut [u8; 4]) {
    color.swap(0, 2);
    if color[3] > 0 {
        let a = color[3] as f32 / 255.0;
        color[0] = ((color[0] as f32 / a).round()).min(255.0) as u8;
        color[1] = ((color[1] as f32 / a).round()).min(255.0) as u8;
        color[2] = ((color[2] as f32 / a).round()).min(255.0) as u8;
    }
}

fn to_render_image(pixmap: Pixmap) -> Option<RenderImage> {
    let (w, h) = (pixmap.width(), pixmap.height());
    let mut data = pixmap.take();
    for pixel in data.chunks_exact_mut(4) {
        let arr: &mut [u8; 4] = pixel.try_into().ok()?;
        swap_rgba_pa_to_bgra(arr);
    }
    let buffer = image::RgbaImage::from_raw(w, h, data)?;
    Some(RenderImage::new(vec![image::Frame::new(buffer)]))
}

/// Holds the cached logo assets and the single on-screen frame.
#[derive(Default)]
pub struct FaceRaster {
    assets: Option<LogoAssets>,
    current: Option<(Frame, Arc<RenderImage>)>,
    drawn_at: Option<Instant>,
}

impl FaceRaster {
    pub fn get(
        &mut self,
        frame: &Frame,
        px: u32,
        animating: bool,
        now: Instant,
        window: &mut Window,
    ) -> Option<Arc<RenderImage>> {
        let gap = if animating { MIN_RASTER_GAP } else { IDLE_RASTER_GAP };
        if self.assets.as_ref().map(|a| a.px) != Some(px.max(1)) {
            self.assets = LogoAssets::new(px);
            if let Some((_, old)) = self.current.take() {
                let _ = window.drop_image(old);
            }
        }
        if let Some((last, image)) = &self.current {
            let fresh = self
                .drawn_at
                .is_some_and(|at| now.saturating_duration_since(at) < gap);
            if last == frame || fresh {
                return Some(image.clone());
            }
        }
        let pixmap = draw_frame(frame, self.assets.as_ref()?)?;
        let image = Arc::new(to_render_image(pixmap)?);
        if let Some((_, old)) = self.current.replace((*frame, image.clone())) {
            let _ = window.drop_image(old);
        }
        self.drawn_at = Some(now);
        Some(image)
    }
}

/// Renders the animated logo at `size` logical pixels, rasterized at the real device size.
pub fn render_face(
    anim: &FaceAnim,
    size: f32,
    raster: &mut FaceRaster,
    window: &mut Window,
) -> impl IntoElement {
    let device_px = (size * window.scale_factor()).round().max(16.0) as u32;
    let frame = anim.frame();
    let mut el = div().relative().size(px(size)).flex_none();
    if let Some(image) = raster.get(&frame, device_px, anim.is_animating(), Instant::now(), window) {
        el = el.child(img(image).size(px(size)).object_fit(ObjectFit::Contain));
    }
    el
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHASES: [IslandPhase; 4] = [
        IslandPhase::Idle,
        IslandPhase::Listening,
        IslandPhase::Thinking,
        IslandPhase::Speaking,
    ];

    fn render(frame: &Frame, px: u32) -> Vec<u8> {
        let assets = LogoAssets::new(px).expect("logo assets rasterize");
        draw_frame(frame, &assets).expect("frame draws").take()
    }

    fn reddish(c: Rgb) -> bool {
        c[0] > c[1] + 0.12 && c[0] > c[2] + 0.12
    }

    /// Largest per-frame jump across normalized (0..1) parameters and logo-unit parameters.
    fn jumps(a: &Look, b: &Look) -> (f32, f32) {
        let unit = [
            a.halo_alpha - b.halo_alpha,
            a.inner_alpha - b.inner_alpha,
            a.ring_alpha - b.ring_alpha,
            a.scale - b.scale,
            a.logo_alpha - b.logo_alpha,
            a.sheen - b.sheen,
            a.inward - b.inward,
            a.orbit - b.orbit,
            a.ripples - b.ripples,
            a.dot_alpha - b.dot_alpha,
        ]
        .into_iter()
        .chain((0..3).map(|i| a.halo[i] - b.halo[i]))
        .chain((0..3).map(|i| a.ring[i] - b.ring[i]))
        .chain((0..3).map(|i| a.border[i] - b.border[i]))
        .fold(0.0f32, |m, d| m.max(d.abs()));
        let units = [
            a.halo_reach - b.halo_reach,
            a.ring_width - b.ring_width,
            a.drift - b.drift,
        ]
        .into_iter()
        .fold(0.0f32, |m, d| m.max(d.abs()));
        (unit, units)
    }

    #[test]
    fn eval_color_mix_interpolates_srgb() {
        assert_eq!(
            eval_color_mix("color-mix(in srgb,#D0BCFF 0%, #4D8EFF)").as_deref(),
            Some("#4D8EFF")
        );
        assert_eq!(
            eval_color_mix("color-mix(in srgb,#D0BCFF 100%, #4D8EFF)").as_deref(),
            Some("#D0BCFF")
        );
        assert_eq!(
            eval_color_mix("color-mix(in srgb, #000000 50%, #FFFFFF)").as_deref(),
            Some("#808080")
        );
        assert_eq!(
            eval_color_mix("color-mix(in srgb,#D0BCFF 50%, #4D8EFF)").as_deref(),
            Some("#8FA5FF")
        );
    }

    #[test]
    fn preprocess_strips_style_and_color_mix_from_real_logo() {
        let processed = preprocess_logo_svg(RAW_LOGO_SVG);
        assert!(!processed.contains("color-mix("), "all color-mix() must be resolved");
        assert!(!processed.contains("<style"), "CSS style block must be stripped");
        assert!(processed.contains(r#"id="relie-ribbon""#));
        assert!(processed.contains(r#"id="relie-prompt""#));
    }

    #[test]
    fn every_state_renders_with_transparent_corners_and_a_bright_logo() {
        let t0 = Instant::now();
        for phase in PHASES {
            for alert in [FaceAlert::None, FaceAlert::Offline, FaceAlert::Error] {
                let mut anim = FaceAnim::new(t0);
                anim.step(phase, alert, 0.7, t0);
                anim.step(phase, alert, 0.7, t0 + Duration::from_millis(600));
                let w = 96u32;
                let rgba = render(&anim.frame(), w);
                assert_eq!(rgba.len(), (w * w * 4) as usize);
                assert!(rgba[3] < 10, "{phase:?}/{alert:?}: corner must stay transparent");
                let bright = (32..64).any(|y| {
                    (32..64).any(|x| {
                        let i = ((y * w + x) * 4) as usize;
                        rgba[i + 3] > 120 && rgba[i].max(rgba[i + 1]).max(rgba[i + 2]) > 110
                    })
                });
                assert!(bright, "{phase:?}/{alert:?}: expected bright center logo pixels");
            }
        }
    }

    #[test]
    fn listening_and_every_non_error_state_avoid_red() {
        for phase in PHASES {
            for step in 0..120 {
                let t = step as f32 * 0.05;
                let look = phase_look(phase, FaceAlert::None, t, 1.0);
                for c in [look.halo, look.inner, look.ring, look.accent, look.border] {
                    assert!(!reddish(c), "{phase:?} uses a red tone {c:?}");
                }
                assert_eq!(look.dot_alpha, 0.0, "{phase:?} must not show a badge");
            }
        }
        // Listening is brand lavender/blue: blue channel dominates.
        let listen = phase_look(IslandPhase::Listening, FaceAlert::None, 1.0, 0.0);
        assert!(listen.halo[2] >= listen.halo[0] && listen.halo[2] >= listen.halo[1]);

        // No reddish pixels anywhere in rendered Listening frames.
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        anim.step(IslandPhase::Listening, FaceAlert::None, 0.0, t0);
        for i in 1..=5 {
            anim.step(
                IslandPhase::Listening,
                FaceAlert::None,
                0.6,
                t0 + Duration::from_millis(700 * i),
            );
            let rgba = render(&anim.frame(), 88);
            let red = rgba
                .chunks_exact(4)
                .filter(|p| p[3] > 40 && p[0] as i32 > p[1] as i32 + 30 && p[0] as i32 > p[2] as i32 + 30)
                .count();
            assert_eq!(red, 0, "listening frame {i} has {red} reddish pixels");
        }
    }

    #[test]
    fn motion_is_continuous_without_quantized_steps() {
        for phase in PHASES {
            let t0 = Instant::now();
            let mut anim = FaceAnim::new(t0);
            anim.step(phase, FaceAlert::None, 0.0, t0);
            let mut now = t0 + Duration::from_millis(400);
            anim.step(phase, FaceAlert::None, 0.0, now);
            let mut prev = anim.frame();
            let mut angles = Vec::new();
            for _ in 0..200 {
                now += ANIM_FRAME;
                anim.step(phase, FaceAlert::None, 0.0, now);
                let frame = anim.frame();
                let (unit, units) = jumps(&prev.look, &frame.look);
                assert!(unit < 0.035, "{phase:?}: normalized jump {unit} per 20 ms frame");
                assert!(units < 2.0, "{phase:?}: logo-unit jump {units} per 20 ms frame");
                let da = (frame.angle_deg - prev.angle_deg).rem_euclid(360.0);
                assert!(da > 0.0 && da < 1.0, "{phase:?}: rotation step {da} deg");
                angles.push(frame.angle_deg);
                prev = frame;
            }
            angles.sort_by(f32::total_cmp);
            angles.dedup();
            assert_eq!(angles.len(), 200, "{phase:?}: rotation must not be quantized");
        }
    }

    #[test]
    fn phase_and_alert_changes_crossfade_over_250ms() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        let mut now = t0;
        anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
        for _ in 0..25 {
            now += IDLE_FRAME;
            anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
        }
        assert!(!anim.is_animating());
        let before = anim.look();

        let mut frames = Vec::new();
        for _ in 0..20 {
            now += ANIM_FRAME;
            anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, now);
            frames.push(anim.look());
        }
        let (first_jump, _) = jumps(&before, &frames[0]);
        assert!(first_jump < 0.08, "switching must not snap ({first_jump})");
        for pair in frames.windows(2) {
            let (unit, units) = jumps(&pair[0], &pair[1]);
            assert!(unit < 0.14 && units < 4.0, "cross-fade too abrupt: {unit}/{units}");
        }
        // Mid-fade is visibly between the two states.
        let mid = frames[5].ripples;
        assert!(mid > 0.1 && mid < 0.9, "mid-fade ripples {mid}");
        // After the fade the look is exactly the target.
        assert_eq!(frames[19].ripples, 1.0);

        // Fading back to idle keeps fast frames until the fade completes.
        now += ANIM_FRAME;
        anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
        assert!(anim.is_animating());
        assert_eq!(anim.next_wake(now) - now, ANIM_FRAME);
        now += CROSSFADE + ANIM_FRAME;
        anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
        assert!(!anim.is_animating());
        assert_eq!(anim.next_wake(now) - now, IDLE_FRAME);

        // Alerts fade in too.
        now += ANIM_FRAME;
        anim.step(IslandPhase::Idle, FaceAlert::Error, 0.0, now);
        let dot = anim.look().dot_alpha;
        assert!(dot < 0.2, "alert dot must fade in, got {dot}");
        assert_eq!(anim.look().dot, MUTED_ROSE);
    }

    #[test]
    fn speaking_pulse_is_organic_and_visibly_alive() {
        let samples: Vec<f32> = (0..400).map(|i| organic_pulse(i as f32 * 0.02)).collect();
        let (lo, hi) = samples
            .iter()
            .fold((1.0f32, 0.0f32), |(lo, hi), &p| (lo.min(p), hi.max(p)));
        assert!(hi - lo > 0.6, "pulse should breathe widely ({lo}..{hi})");
        // No short loop: shifting the signal by any lag up to 4 s never lines it up.
        for lag in 15..200 {
            let diff: f32 = samples
                .iter()
                .zip(samples.iter().skip(lag))
                .map(|(a, b)| (a - b).abs())
                .sum::<f32>()
                / (samples.len() - lag) as f32;
            assert!(diff > 0.04, "pulse repeats at lag {lag} (diff {diff})");
        }

        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, t0);
        anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, t0 + Duration::from_millis(400));
        let a = render(&anim.frame(), 88);
        anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, t0 + Duration::from_millis(700));
        let b = render(&anim.frame(), 88);
        let changed = a.chunks_exact(4).zip(b.chunks_exact(4)).filter(|(x, y)| x != y).count();
        assert!(changed > 250, "speaking must visibly change, got {changed} pixels");
    }

    #[test]
    fn idle_is_almost_still() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        let mut now = t0;
        anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
        let start_angle = anim.frame().angle_deg;
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        for _ in 0..40 {
            now += IDLE_FRAME;
            anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, now);
            let look = anim.look();
            assert!(look.drift.abs() <= 11.0);
            assert_eq!(look.dot_alpha, 0.0);
            lo = lo.min(look.scale);
            hi = hi.max(look.scale);
        }
        let turned = anim.frame().angle_deg - start_angle;
        assert!(turned > 0.0 && turned < 12.0, "idle turned {turned} deg in 2 s");
        assert!(hi - lo < 0.012, "idle scale range {}", hi - lo);
    }

    #[test]
    fn alerts_are_small_calm_dots() {
        let offline = phase_look(IslandPhase::Idle, FaceAlert::Offline, 0.0, 0.0);
        assert_eq!((offline.dot, offline.dot_alpha), (AMBER, 1.0));
        assert!(offline.logo_alpha < 0.6, "offline logo should be dimmed");
        let busy = phase_look(IslandPhase::Idle, FaceAlert::HotkeyBusy, 0.0, 0.0);
        assert_eq!((busy.dot, busy.dot_alpha), (AMBER, 1.0));
        let error = phase_look(IslandPhase::Idle, FaceAlert::Error, 0.0, 0.0);
        assert_eq!((error.dot, error.dot_alpha), (MUTED_ROSE, 1.0));
        for look in [offline, busy, error] {
            assert!(!reddish(look.halo) && !reddish(look.ring));
        }

        // Dot is small: well under a tenth of the emblem width.
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        anim.step(IslandPhase::Idle, FaceAlert::Error, 0.0, t0);
        anim.step(IslandPhase::Idle, FaceAlert::Error, 0.0, t0 + Duration::from_millis(400));
        let w = 92u32;
        let rgba = render(&anim.frame(), w);
        let center = ((w / 2 + 30) * w + (w / 2 + 30)) as usize * 4;
        let p = &rgba[center..center + 4];
        assert!(p[3] > 200 && p[0] > p[2], "error dot should be muted rose, got {p:?}");
        let rose = rgba
            .chunks_exact(4)
            .filter(|p| p[3] > 200 && p[0] as i32 > p[2] as i32 + 20 && p[0] > 150)
            .count();
        assert!(rose > 10 && rose < 120, "error dot area {rose} px should stay small");
    }

    #[test]
    fn clock_keeps_frame_precision_after_days_of_uptime() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        let later = t0 + Duration::from_secs(6 * 24 * 3600 + 17);
        anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, later);
        let a = anim.t;
        anim.step(IslandPhase::Speaking, FaceAlert::None, 0.0, later + ANIM_FRAME);
        let dt = anim.t - a;
        assert!((dt - 0.020).abs() < 0.001, "frame step {dt}s should be ~20 ms");
    }

    #[test]
    fn every_loop_completes_whole_cycles_per_clock_wrap() {
        for period in LOOP_PERIODS {
            let cycles = CLOCK_WRAP_SECS / f64::from(period);
            // f32 periods like 3.6 are inexact; a thousandth of a cycle is invisible.
            assert!((cycles - cycles.round()).abs() < 1e-3, "{period}s loop jumps at the wrap");
        }
        for hz in [1.31_f64, 2.17, 0.53] {
            let cycles = CLOCK_WRAP_SECS * hz;
            assert!((cycles - cycles.round()).abs() < 1e-6, "{hz} Hz pulse jumps at the wrap");
        }
    }

    #[test]
    fn fade_finishes_when_the_clock_wraps() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        let before_wrap = t0 + Duration::from_secs_f64(CLOCK_WRAP_SECS - 0.05);
        anim.step(IslandPhase::Idle, FaceAlert::None, 0.0, before_wrap);
        anim.step(IslandPhase::Thinking, FaceAlert::None, 0.0, before_wrap);
        assert!(anim.from.is_some());
        anim.step(IslandPhase::Thinking, FaceAlert::None, 0.0, before_wrap + Duration::from_millis(100));
        assert!(anim.from.is_none(), "fade must not stall across the wrap");
    }

    #[test]
    fn recording_after_an_error_never_fades_the_rose_dot() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        anim.step(IslandPhase::Idle, FaceAlert::Error, 0.0, t0);
        anim.step(IslandPhase::Idle, FaceAlert::Error, 0.0, t0 + Duration::from_secs(1));
        anim.step(IslandPhase::Listening, FaceAlert::None, 0.0, t0 + Duration::from_secs(1));
        assert_eq!(anim.look().dot_alpha, 0.0);
        let target = phase_look(IslandPhase::Listening, FaceAlert::None, anim.motion_t(), 0.0);
        assert_eq!(anim.look().border, target.border);
    }

    #[test]
    fn reduced_motion_holds_a_static_frame() {
        let t0 = Instant::now();
        let mut anim = FaceAnim::new(t0);
        anim.reduced_motion = true;
        anim.step(IslandPhase::Thinking, FaceAlert::None, 0.0, t0);
        let a = anim.frame();
        anim.step(IslandPhase::Thinking, FaceAlert::None, 0.0, t0 + Duration::from_secs(2));
        let b = anim.frame();
        assert_eq!(a, b, "reduced motion frames must be identical (raster reuse)");
        assert_eq!(b.angle_deg, 0.0);
        let now = t0 + Duration::from_secs(2);
        assert_eq!(anim.next_wake(now) - now, IDLE_FRAME);
    }

    #[test]
    fn borders_follow_state_without_red_outside_errors() {
        for phase in PHASES {
            let border = phase_look(phase, FaceAlert::None, 0.0, 0.0).border;
            assert!(!reddish(border), "{phase:?} border {border:?}");
        }
        let t0 = Instant::now();
        let anim = FaceAnim::new(t0);
        assert_eq!(anim.border_rgb(), 0x2A354B);
    }
}
