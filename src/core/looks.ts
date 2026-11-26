/**
 * Picture looks shared by the Adjust colors and Film & VHS nodes: the film/VHS presets, the
 * ffmpeg filter chains that make them, and LUT file helpers. Pure (no Bun or node imports) so
 * the editor can show the presets' values too.
 */

/** LUT formats ffmpeg's lut3d reads that we offer. */
export const LUT_EXTENSIONS = ["cube", "3dl"] as const;
export const isLutPath = (path: string) => (LUT_EXTENSIONS as readonly string[]).includes(path.split(".").pop()?.toLowerCase() ?? "");

/** Throws when `text` isn't a usable LUT, so a bad file is refused on upload rather than failing at render. */
export function checkLut(fileName: string, text: string): void {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const triples = rows.filter((l) => /^-?[\d.eE+-]+\s+-?[\d.eE+-]+\s+-?[\d.eE+-]+$/.test(l)).length;
  if (fileName.toLowerCase().endsWith(".cube")) {
    if (rows.some((l) => /^LUT_1D_SIZE\b/.test(l))) throw new Error(`${fileName} is a 1D LUT; only 3D LUTs are supported.`);
    const size = Number(rows.find((l) => /^LUT_3D_SIZE\b/.test(l))?.split(/\s+/)[1]);
    if (!Number.isInteger(size) || size < 2 || size > 256) throw new Error(`${fileName} has no valid LUT_3D_SIZE line.`);
    if (triples !== size ** 3) throw new Error(`${fileName} should have ${size ** 3} color rows for size ${size}, but has ${triples}.`);
  } else if (triples < 8) {
    throw new Error(`${fileName} doesn't look like a 3D LUT.`);
  }
}

/**
 * Escapes a value (e.g. a file path) for use as a filter option inside an ffmpeg filtergraph:
 * first for the option parser (\ ' :), then for the graph parser (\ ' [ ] , ;).
 */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\':]/g, (c) => `\\${c}`).replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

// ------------------------------------------------------------------ Adjust colors

export interface ColorAdjust {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;
  /** -1 (cooler) .. 1 (warmer). */
  warmth?: number;
  /** -1 (magenta) .. 1 (green). */
  tint?: number;
  /** Absolute, already-resolved LUT file path. */
  lutFile?: string;
  /** 0..1, how much of the LUT to apply. */
  lutStrength?: number;
  curves?: string;
}

const n = (v: number, digits = 3) => Number(v.toFixed(digits)).toString();

/** The -vf chain for Adjust colors: corrections first (exposure, white balance), then looks (LUT, curve). */
export function adjustFilter(a: ColorAdjust): string {
  const steps = [`eq=brightness=${a.brightness ?? 0}:contrast=${a.contrast ?? 1}:saturation=${a.saturation ?? 1}:gamma=${a.gamma ?? 1}`];
  if (a.warmth) {
    // in mireds, so equal steps look equally strong: +1 ≈ 3900 K (warm), -1 ≈ 18600 K (cool), 0 = 6500 K
    const kelvin = Math.round(1e6 / (1e6 / 6500 + 100 * a.warmth));
    steps.push(`colortemperature=temperature=${kelvin}:pl=1`);
  }
  if (a.tint) {
    const t = a.tint;
    steps.push(`colorbalance=gs=${n(0.08 * t)}:gm=${n(0.12 * t)}:gh=${n(0.06 * t)}:pl=1`);
  }
  if (a.lutFile) {
    const lut = `lut3d=file=${escapeFilterValue(a.lutFile)}`;
    const strength = a.lutStrength ?? 1;
    if (strength >= 1) steps.push(lut);
    else steps.push(`split=2[pre][forlut];[forlut]${lut}[withlut];[pre][withlut]blend=all_mode=normal:all_opacity=${n(strength)}`);
  }
  if (a.curves) steps.push(`curves=preset=${a.curves}`);
  return steps.join(",");
}

// ------------------------------------------------------------------ Film & VHS

export const FILM_CONTROLS = ["grain", "softness", "glow", "vignette", "flicker", "weave", "lofi", "color_bleed", "scanlines"] as const;
export type FilmControl = (typeof FILM_CONTROLS)[number];
export type FilmValues = Record<FilmControl, number>;

export const FILM_PRESET_IDS = ["35mm", "16mm", "super8", "vhs", "none"] as const;
export type FilmPreset = (typeof FILM_PRESET_IDS)[number];

const zero: FilmValues = { grain: 0, softness: 0, glow: 0, vignette: 0, flicker: 0, weave: 0, lofi: 0, color_bleed: 0, scanlines: 0 };

/** What each preset sets; any control given on the node overrides its preset value. */
export const FILM_PRESETS: Record<FilmPreset, { title: string; values: FilmValues }> = {
  "35mm": { title: "35mm film", values: { ...zero, grain: 0.3, softness: 0.3, glow: 0.3, vignette: 0.2, flicker: 0.1, weave: 0.15 } },
  "16mm": { title: "16mm film", values: { ...zero, grain: 0.55, softness: 0.45, glow: 0.35, vignette: 0.4, flicker: 0.25, weave: 0.35 } },
  super8: { title: "Super 8 home movie", values: { ...zero, grain: 0.8, softness: 0.6, glow: 0.45, vignette: 0.6, flicker: 0.5, weave: 0.7, lofi: 0.2 } },
  vhs: { title: "VHS tape", values: { ...zero, grain: 0.35, softness: 0.25, glow: 0.15, vignette: 0.15, flicker: 0.1, weave: 0.1, lofi: 0.55, color_bleed: 0.6, scanlines: 0.35 } },
  none: { title: "Nothing (set each control yourself)", values: zero },
};

export const FILM_CONTROL_INFO: Record<FilmControl, { label: string; hint: string }> = {
  grain: { label: "Grain", hint: "film grain, or tape noise when there is color bleed" },
  softness: { label: "Softness", hint: "takes the digital sharpness off" },
  glow: { label: "Glow", hint: "warm halation around bright areas, like a diffusion filter" },
  vignette: { label: "Vignette", hint: "darker corners" },
  flicker: { label: "Flicker", hint: "frame-to-frame brightness pumping (videos only)" },
  weave: { label: "Gate weave", hint: "the picture jitters in the gate (videos only)" },
  lofi: { label: "Low resolution", hint: "fewer lines, as on tape or small-gauge film" },
  color_bleed: { label: "Color bleed", hint: "smeared, offset color, as on VHS" },
  scanlines: { label: "Scanlines", hint: "faint horizontal lines of a video signal" },
};

export const FILM_BARS = ["none", "1.85:1", "2.39:1", "4:3"] as const;
export type FilmBars = (typeof FILM_BARS)[number];

/** The preset's values with the node's own overrides on top. */
export function resolveFilm(p: { preset?: FilmPreset } & Partial<Record<FilmControl, number>>): FilmValues {
  const base = FILM_PRESETS[p.preset ?? "35mm"].values;
  return Object.fromEntries(FILM_CONTROLS.map((k) => [k, p[k] ?? base[k]])) as FilmValues;
}

const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

/** The -vf chain for Film & VHS. Sizes scale with the picture, tuned at 720 lines. */
export function filmFilter(v: FilmValues, bars: FilmBars, src: { width: number; height: number; video: boolean }): string {
  const W = src.width, H = src.height, k = H / 720;
  const steps: string[] = [];

  if (v.lofi > 0) {
    const f = 1 - 0.65 * v.lofi;
    steps.push(`scale=${even(W * f)}:${even(H * f)}:flags=area`, `scale=${W}:${H}:flags=bicubic`);
  }
  if (v.softness > 0) steps.push(`gblur=sigma=${n(v.softness * 1.6 * k, 2)}`);
  if (v.glow > 0) {
    // glow from the highlights only, blurred wide and warmed, then screened over the picture
    steps.push(
      `format=gbrp,split=2[base][hi];[hi]curves=all='0/0 0.5/0.04 1/1',gblur=sigma=${n(14 * k, 1)},` +
      `colorchannelmixer=rr=1.25:gg=0.95:bb=0.75[glow];[base][glow]blend=all_mode=screen:all_opacity=${n(v.glow * 0.85)}`,
    );
  }
  steps.push("format=yuv444p");
  if (v.color_bleed > 0) {
    const shift = Math.max(1, Math.round(v.color_bleed * 4 * k));
    steps.push(`gblur=sigma=${n(v.color_bleed * 6 * k, 2)}:sigmaV=0:planes=6`, `chromashift=cbh=${shift}:crh=${-shift}`);
  }
  if (v.vignette > 0) steps.push(`vignette=angle=${n(v.vignette * 0.9)}`);
  if (v.flicker > 0 && src.video) {
    steps.push(`eq=brightness='${n(v.flicker * 0.05, 4)}*(0.6*sin(n*5.13)+0.4*sin(n*1.37))':eval=frame`);
  }
  if (v.grain > 0) {
    const luma = Math.round(v.grain * 28);
    const chroma = Math.round(v.grain * v.color_bleed * 20);
    const flags = src.video ? "t+u" : "u";
    steps.push(`noise=c0s=${luma}:c0f=${flags}${chroma ? `:c1s=${chroma}:c1f=${flags}:c2s=${chroma}:c2f=${flags}` : ""}:all_seed=1984`);
  }
  if (v.scanlines > 0) {
    steps.push(`drawgrid=x=-1:y=0:w=0:h=${Math.max(2, Math.round(3 * k))}:t=1:c=black@${n(v.scanlines * 0.45, 2)}`);
  }
  if (v.weave > 0 && src.video) {
    // crop a slightly smaller window that wanders frame to frame, then scale back up
    const m = Math.max(1, Math.round(v.weave * 0.006 * H));
    steps.push(
      `crop=w=${W - 2 * m}:h=${H - 2 * m}:x='${m}+${m}*(0.6*sin(n*2.31)+0.4*sin(n*0.67))':y='${m}+${m}*(0.6*sin(n*1.73+1)+0.4*sin(n*0.41))'`,
      `scale=${W}:${H}:flags=bicubic`,
    );
  }
  if (bars !== "none") {
    const target = bars === "4:3" ? 4 / 3 : Number(bars.split(":")[0]);
    if (target > W / H) {
      const b = Math.round((H - W / target) / 2);
      if (b > 0) steps.push(`drawbox=x=0:y=0:w=iw:h=${b}:color=black:t=fill`, `drawbox=x=0:y=ih-${b}:w=iw:h=${b}:color=black:t=fill`);
    } else {
      const b = Math.round((W - H * target) / 2);
      if (b > 0) steps.push(`drawbox=x=0:y=0:w=${b}:h=ih:color=black:t=fill`, `drawbox=x=iw-${b}:y=0:w=${b}:h=ih:color=black:t=fill`);
    }
  }
  return steps.join(",");
}
