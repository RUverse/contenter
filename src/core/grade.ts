/**
 * The look of the whole video (a grade applied when the timeline is rendered), and the settings
 * it shares with the Adjust colors and Film & VHS nodes, so both are checked by the same rules.
 */
import { resolve } from "node:path";
import { z } from "zod";
import { FILM_BARS, FILM_CONTROL_INFO, FILM_PRESET_IDS, adjustFilter, filmFilter, isLutPath, resolveFilm } from "./looks.ts";

const curvePresets = [
  "lighter", "darker", "increase_contrast", "linear_contrast", "medium_contrast", "strong_contrast",
  "vintage", "cross_process", "color_negative", "negative",
] as const;

/** Settings of Adjust colors (media.adjust). */
export const AdjustParams = z.object({
  brightness: z.number().min(-1).max(1).optional().describe("-1..1, default 0"),
  contrast: z.number().min(0).max(3).optional().describe("0..3, default 1"),
  saturation: z.number().min(0).max(3).optional().describe("0..3, default 1 (0 = black and white)"),
  gamma: z.number().min(0.1).max(10).optional().describe("0.1..10, default 1"),
  warmth: z.number().min(-1).max(1).optional().describe("white balance: -1 (cooler, bluer) .. 1 (warmer, more orange), default 0"),
  tint: z.number().min(-1).max(1).optional().describe("-1 (magenta) .. 1 (green), default 0; small values (±0.2) go a long way"),
  lut: z.string().optional()
    .describe("a color look file (.cube or .3dl LUT), relative to the project root: luts/<name>.cube (built in) or one of yours in assets/. list_assets lists them (kind \"lut\")"),
  lut_strength: z.number().min(0).max(1).optional().describe("how much of the LUT to apply, 0..1 (default 1)"),
  curves: z.enum(curvePresets).optional().describe("optional tone-curve preset applied last"),
}).strict();

const control = (k: keyof typeof FILM_CONTROL_INFO) =>
  z.number().min(0).max(1).optional().describe(`${FILM_CONTROL_INFO[k].hint}; 0..1, default from the preset`);

/** Settings of Film & VHS look (media.film). */
export const FilmParams = z.object({
  preset: z.enum(FILM_PRESET_IDS).optional()
    .describe('starting point: "35mm" (default, subtle), "16mm", "super8" (heavy), "vhs" (tape), or "none" to set each control yourself'),
  grain: control("grain"),
  softness: control("softness"),
  glow: control("glow"),
  vignette: control("vignette"),
  flicker: control("flicker"),
  weave: control("weave"),
  lofi: control("lofi"),
  color_bleed: control("color_bleed"),
  scanlines: control("scanlines"),
  bars: z.enum(FILM_BARS).optional().describe("black bars for a wider (1.85:1, 2.39:1) or narrower (4:3) frame; default none"),
}).strict();

export const LookSchema = z.object({
  adjust: AdjustParams.optional()
    .describe("colors, with the same settings as media.adjust: brightness, contrast, saturation, gamma, warmth, tint, lut + lut_strength, curves"),
  film: FilmParams.optional()
    .describe("film or VHS texture, with the same settings as media.film; {} gives the default 35mm look, omit it for none"),
}).strict();

export type Look = z.infer<typeof LookSchema>;

/** Drops the parts that do nothing (colors with no settings); undefined when nothing is left. */
export function normalizeLook(look: Look | null | undefined): Look | undefined {
  if (!look) return undefined;
  const adjust = look.adjust && Object.keys(look.adjust).length ? look.adjust : undefined;
  if (!adjust && !look.film) return undefined;
  return { ...(adjust ? { adjust } : {}), ...(look.film ? { film: look.film } : {}) };
}

/** Throws when the look points at a LUT file that isn't there, so a bad look is refused when it is set. */
export async function checkLook(root: string, look: Look | undefined): Promise<void> {
  const lut = look?.adjust?.lut;
  if (!lut) return;
  if (!isLutPath(lut)) throw new Error(`look: ${lut} is not a LUT; use a .cube or .3dl file`);
  if (!(await Bun.file(resolve(root, lut)).exists())) throw new Error(`look: LUT file not found: ${lut}`);
}

/**
 * The filter chain that gives a picture of `size` the whole video's look (colors first, then the
 * film texture), and what identifies it for the render cache: its settings and the LUT file's content.
 */
export async function lookFilter(
  root: string, look: Look | undefined, size: { width: number; height: number },
): Promise<{ vf: string; key: unknown } | null> {
  if (!look) return null;
  const steps: string[] = [];
  let lutKey = "";
  const a = look.adjust;
  if (a && Object.keys(a).length) {
    let lutFile: string | undefined;
    if (a.lut) {
      await checkLook(root, look);
      lutFile = resolve(root, a.lut);
      lutKey = new Bun.CryptoHasher("sha256").update(await Bun.file(lutFile).arrayBuffer()).digest("hex").slice(0, 32);
    }
    steps.push(adjustFilter({ ...a, lutFile, lutStrength: a.lut_strength }));
  }
  if (look.film) {
    steps.push(filmFilter(resolveFilm(look.film), look.film.bars ?? "none", { ...size, video: true }));
  }
  if (!steps.length) return null;
  return { vf: steps.join(","), key: { ...look, lutKey } };
}
