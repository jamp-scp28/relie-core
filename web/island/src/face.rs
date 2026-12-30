//! Renders `web/public/icons/logo.svg` for the native GPUI floating island.
//!
//! `logo.svg` uses CSS `color-mix(in srgb, #D0BCFF P%, #4D8EFF)` and a CSS `@keyframes spin`
//! animation that `resvg`/`usvg` does not evaluate directly. This module preprocesses the
//! embedded SVG into concrete sRGB hex colors, strips the `<style>` block, drives tasteful
//! state-dependent rotation and halo animations, and rasterizes frames into an LRU-cached
//! GPUI `RenderImage`.

use gpui::{div, img, prelude::*, px, ObjectFit, RenderImage, Window};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// Embedded source of `web/public/icons/logo.svg`.
pub const RAW_LOGO_SVG: &str = include_str!("../../public/icons/logo.svg");

const FRAME_CACHE: usize = 192;
pub const ANIM_FRAME: Duration = Duration::from_millis(20);
pub const IDLE_FRAME: Duration = Duration::from_millis(50);

/// High-level visual state of the floating island.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum IslandPhase {
    #[default]
    Idle,
    Listening,
    Thinking,
    Speaking,
}

impl IslandPhase {
    /// `(halo_hex, ring_hex, prompt_hex)` for the state overlay.
    pub const fn palette(self) -> (&'static str, &'static str, &'static str) {
        match self {
            IslandPhase::Idle => ("#4D8EFF", "#60A5FA", "#F1F5F9"),
            IslandPhase::Listening => ("#F43F5E", "#FB7185", "#FFF1F2"),
            IslandPhase::Thinking => ("#818CF8", "#A5B4FC", "#EEF2FF"),
            IslandPhase::Speaking => ("#22D3EE", "#67E8F9", "#ECFEFF"),
        }
    }

    /// Ribbon rotation speed in degrees per second (Idle matches `logo.svg`'s 72s orbit = 5 deg/s).
    pub const fn spin_dps(self) -> f32 {
        match self {
            IslandPhase::Idle => 5.0,
            IslandPhase::Listening => 28.0,
            IslandPhase::Thinking => 42.0,
            IslandPhase::Speaking => 18.0,
        }
    }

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

/// Animation state for the floating logo pill.
#[derive(Debug, Clone)]
pub struct FaceAnim {
    started: Instant,
    last: Option<Instant>,
    angle_deg: f32,
    t: f32,
    smoothed_level: f32,
    pub reduced_motion: bool,
}

impl FaceAnim {
    pub fn new(now: Instant) -> Self {
        Self {
            started: now,
            last: None,
            angle_deg: 0.0,
            t: 0.0,
            smoothed_level: 0.0,
            reduced_motion: false,
        }
    }

    /// Advances animation state; returns `true` when fast animation frames should be requested.
    pub fn step(&mut self, phase: IslandPhase, level: f32, now: Instant) -> bool {
        let dt = self
            .last
            .map(|prev| now.saturating_duration_since(prev).as_secs_f32().min(0.1))
            .unwrap_or(0.0);
        self.last = Some(now);
        self.t = now.saturating_duration_since(self.started).as_secs_f32();

        let target_level = level.clamp(0.0, 1.0);
        let alpha = (dt * 14.0).clamp(0.0, 1.0);
        self.smoothed_level += (target_level - self.smoothed_level) * alpha;

        if !self.reduced_motion {
            self.angle_deg = (self.angle_deg + phase.spin_dps() * dt) % 360.0;
        }

        phase.is_active()
    }

    pub fn next_wake(&self, phase: IslandPhase, now: Instant) -> Instant {
        if self.reduced_motion && !phase.is_active() {
            return now + Duration::from_secs(60);
        }
        let step = if phase.is_active() {
            ANIM_FRAME
        } else {
            IDLE_FRAME
        };
        now + step
    }

    /// Quantized rotation angle in degrees (2-degree steps keep the LRU frame cache warm).
    pub fn snapped_angle(&self) -> i32 {
        if self.reduced_motion {
            return 0;
        }
        ((self.angle_deg / 2.0).round() as i32 * 2).rem_euclid(360)
    }

    /// Quantized pulse factor in `0..=16` for halo / ring breathing.
    pub fn snapped_pulse(&self, phase: IslandPhase) -> u8 {
        let raw = match phase {
            IslandPhase::Idle => {
                if self.reduced_motion {
                    0.2
                } else {
                    0.2 + 0.15 * (self.t * 1.4).sin().abs()
                }
            }
            IslandPhase::Listening => {
                let beat = 0.35 + 0.25 * (self.t * 5.0).sin().abs();
                (beat + self.smoothed_level * 0.65).clamp(0.0, 1.0)
            }
            IslandPhase::Thinking => 0.3 + 0.55 * (0.5 + 0.5 * (self.t * 3.8).sin()),
            IslandPhase::Speaking => {
                let wave = 0.35 + 0.55 * (self.t * 6.5).sin().abs();
                (wave.max(self.smoothed_level)).clamp(0.0, 1.0)
            }
        };
        (raw * 16.0).round().clamp(0.0, 16.0) as u8
    }
}

/// Composes the animated SVG document for the current island state.
pub fn compose_logo_svg(
    anim: &FaceAnim,
    phase: IslandPhase,
    offline: bool,
    unbound: bool,
) -> String {
    let parts = logo_parts();
    let angle = anim.snapped_angle();
    let pulse_q = anim.snapped_pulse(phase);
    let pulse = pulse_q as f32 / 16.0;
    let (halo_hex, ring_hex, _prompt_hex) = if offline {
        ("#64748B", "#94A3B8", "#CBD5E1")
    } else {
        phase.palette()
    };

    let scale = match phase {
        IslandPhase::Listening => 0.94 + pulse * 0.06,
        IslandPhase::Speaking => 0.95 + pulse * 0.05,
        IslandPhase::Thinking => 0.94 + pulse * 0.03,
        IslandPhase::Idle => 0.94,
    };

    let halo_opacity = if offline {
        0.14
    } else {
        match phase {
            IslandPhase::Idle => 0.16 + pulse * 0.08,
            IslandPhase::Listening => 0.28 + pulse * 0.34,
            IslandPhase::Thinking => 0.22 + pulse * 0.26,
            IslandPhase::Speaking => 0.24 + pulse * 0.32,
        }
    };

    let ring_r = 392.0 + pulse * 26.0;
    let ring_stroke = match phase {
        IslandPhase::Listening => 14.0 + pulse * 10.0,
        IslandPhase::Speaking => 11.0 + pulse * 8.0,
        IslandPhase::Thinking => 9.0 + pulse * 5.0,
        IslandPhase::Idle => 6.0,
    };

    let mut svg = String::with_capacity(parts.ribbon_markup.len() + 1024);
    let _ = write!(
        svg,
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="-460 -460 920 920" width="512" height="512">"#
    );

    // Subtle dark backing disc so the floating pill reads crisply over both light and dark wallpapers.
    let _ = write!(
        svg,
        r#"<circle cx="0" cy="0" r="415" fill="{halo_hex}" fill-opacity="{halo_opacity:.2}"/>"#
    );
    let _ = write!(
        svg,
        r##"<circle cx="0" cy="0" r="372" fill="#0B1220" fill-opacity="0.90"/>"##
    );

    // State ring around the pill.
    if phase.is_active() || !offline {
        let ring_op = if phase.is_active() {
            0.45 + pulse * 0.45
        } else {
            0.28
        };
        let _ = write!(
            svg,
            r#"<circle cx="0" cy="0" r="{ring_r:.1}" fill="none" stroke="{ring_hex}" stroke-width="{ring_stroke:.1}" stroke-opacity="{ring_op:.2}"/>"#
        );
    }

    // Rotating `logo.svg` ribbon + crisp prompt glyph.
    let logo_opacity = if offline { "0.62" } else { "1.0" };
    let _ = write!(
        svg,
        r#"<g opacity="{logo_opacity}" transform="scale({scale:.3})"><g transform="rotate({angle})">{}</g>{}</g>"#,
        parts.ribbon_markup, parts.prompt_markup
    );

    // Visible recording dot (top-right) while Listening.
    if phase == IslandPhase::Listening {
        let rec_r = 46.0 + pulse * 12.0;
        let _ = write!(
            svg,
            r##"<circle cx="295" cy="-295" r="{:.1}" fill="#F43F5E" fill-opacity="0.35"/>"##,
            rec_r + 22.0
        );
        let _ = write!(
            svg,
            r##"<circle cx="295" cy="-295" r="{rec_r:.1}" fill="#F43F5E" stroke="#0B1220" stroke-width="18"/>"##
        );
    } else if offline {
        // Small offline indicator dot (bottom-right).
        let _ = write!(
            svg,
            r##"<circle cx="295" cy="295" r="56" fill="#F59E0B" stroke="#0B1220" stroke-width="20"/>"##
        );
    } else if unbound {
        // Subtle slate dot when connected but no session is bound yet.
        let _ = write!(
            svg,
            r##"<circle cx="295" cy="295" r="44" fill="#94A3B8" stroke="#0B1220" stroke-width="18"/>"##
        );
    }

    svg.push_str("</svg>");
    svg
}

/// LRU cache of rasterized GPUI `RenderImage` frames.
#[derive(Default)]
pub struct FaceRaster {
    frames: VecDeque<(u64, Arc<RenderImage>)>,
    last_px: u32,
}

impl FaceRaster {
    pub fn get(
        &mut self,
        key: u64,
        svg: impl FnOnce() -> String,
        px: u32,
        window: &mut Window,
    ) -> Option<Arc<RenderImage>> {
        if self.last_px != px {
            for (_, old) in self.frames.drain(..) {
                let _ = window.drop_image(old);
            }
            self.last_px = px;
        }
        if let Some(pos) = self.frames.iter().position(|(k, _)| *k == key) {
            let hit = self.frames.remove(pos)?;
            let img = hit.1.clone();
            self.frames.push_back(hit);
            return Some(img);
        }
        let rendered = Arc::new(rasterize(&svg(), px)?);
        self.frames.push_back((key, rendered.clone()));
        while self.frames.len() > FRAME_CACHE {
            if let Some((_, old)) = self.frames.pop_front() {
                let _ = window.drop_image(old);
            }
        }
        Some(rendered)
    }
}

fn frame_key(phase: IslandPhase, angle: i32, pulse: u8, offline: bool, unbound: bool) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    phase.hash(&mut h);
    angle.hash(&mut h);
    pulse.hash(&mut h);
    offline.hash(&mut h);
    unbound.hash(&mut h);
    h.finish()
}

/// Rasterizes SVG text at `px` x `px` into raw premultiplied RGBA bytes.
pub fn rasterize_rgba(svg: &str, px: u32) -> Option<(u32, u32, Vec<u8>)> {
    let tree = resvg::usvg::Tree::from_str(svg, &resvg::usvg::Options::default()).ok()?;
    let size = px.max(1);
    let mut pixmap = resvg::tiny_skia::Pixmap::new(size, size)?;
    let scale = size as f32 / tree.size().width();
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    Some((pixmap.width(), pixmap.height(), pixmap.take()))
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

pub fn rasterize(svg: &str, px: u32) -> Option<RenderImage> {
    let (w, h, mut data) = rasterize_rgba(svg, px)?;
    for pixel in data.chunks_exact_mut(4) {
        let arr: &mut [u8; 4] = pixel.try_into().ok()?;
        swap_rgba_pa_to_bgra(arr);
    }
    let buffer = image::RgbaImage::from_raw(w, h, data)?;
    Some(RenderImage::new(vec![image::Frame::new(buffer)]))
}

/// Renders the animated logo pill at `size` logical pixels.
pub fn render_face(
    anim: &FaceAnim,
    phase: IslandPhase,
    offline: bool,
    unbound: bool,
    size: f32,
    raster: &mut FaceRaster,
    window: &mut Window,
) -> impl IntoElement {
    let device_px = (size * window.scale_factor()).round().max(16.0) as u32;
    let angle = anim.snapped_angle();
    let pulse = anim.snapped_pulse(phase);
    let key = frame_key(phase, angle, pulse, offline, unbound);
    let svg = || compose_logo_svg(anim, phase, offline, unbound);
    let mut el = div().relative().size(px(size)).flex_none();
    if let Some(image) = raster.get(key, svg, device_px, window) {
        el = el.child(img(image).size(px(size)).object_fit(ObjectFit::Contain));
    }
    el
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(
            !processed.contains("color-mix("),
            "all color-mix() must be resolved"
        );
        assert!(
            !processed.contains("<style"),
            "CSS style block must be stripped"
        );
        assert!(processed.contains(r#"id="relie-ribbon""#));
        assert!(processed.contains(r#"id="relie-prompt""#));
    }

    #[test]
    fn real_logo_rasterizes_across_all_states_with_transparent_corners() {
        let t0 = Instant::now();
        for phase in [
            IslandPhase::Idle,
            IslandPhase::Listening,
            IslandPhase::Thinking,
            IslandPhase::Speaking,
        ] {
            let mut anim = FaceAnim::new(t0);
            anim.step(phase, 0.7, t0 + Duration::from_millis(250));
            let svg = compose_logo_svg(&anim, phase, false, false);
            let (w, h, rgba) = rasterize_rgba(&svg, 96).expect("logo svg rasterizes");
            assert_eq!((w, h), (96, 96));

            // Corner pixel must remain transparent (no rectangular window background).
            let corner_alpha = rgba[3];
            assert!(
                corner_alpha < 10,
                "{phase:?}: expected transparent corner, got alpha={corner_alpha}"
            );

            // Center area must have visible bright pixels (the logo prompt glyph + ribbon).
            let bright = (32..64).any(|y| {
                (32..64).any(|x| {
                    let i = ((y * w + x) * 4) as usize;
                    rgba[i + 3] > 200 && rgba[i].max(rgba[i + 1]).max(rgba[i + 2]) > 180
                })
            });
            assert!(bright, "{phase:?}: expected bright center logo pixels");
        }
    }

    #[test]
    fn offline_and_listening_indicators_are_present() {
        let t0 = Instant::now();
        let anim = FaceAnim::new(t0);
        let offline_svg = compose_logo_svg(&anim, IslandPhase::Idle, true, false);
        assert!(
            offline_svg.contains("#F59E0B"),
            "offline indicator dot missing"
        );

        let rec_svg = compose_logo_svg(&anim, IslandPhase::Listening, false, false);
        assert!(rec_svg.contains("#F43F5E"), "recording indicator missing");
    }
}
