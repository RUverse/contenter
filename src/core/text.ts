import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { GlobalFonts, createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { canonical, sha } from "./engine.ts";
import type { TimelineText } from "./project.ts";

const TEXT_VERSION = 1;
let fontsLoaded = false;

function loadFonts(root: string) {
  if (fontsLoaded) return;
  const dir = join(root, "assets", "fonts");
  if (existsSync(dir)) GlobalFonts.loadFontsFromDir(dir);
  fontsLoaded = true;
}

export function fontExists(root: string, family: string): boolean {
  loadFonts(root);
  return GlobalFonts.families.some((f) => f.family === family);
}

function wrap(g: SKRSContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && g.measureText(next).width > maxWidth) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

function roundRect(g: SKRSContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/**
 * Renders one text overlay as a full-frame transparent PNG (ffmpeg here has no drawtext, and
 * canvas gives proper wrapping, emoji and any installed font). Cached by content.
 */
export async function renderTextPng(root: string, t: TimelineText, W: number, H: number): Promise<string> {
  const dir = join(root, ".cache", "text");
  const out = join(dir, `${sha(canonical({ t, W, H, v: TEXT_VERSION }))}.png`);
  if (await Bun.file(out).exists()) return out;
  loadFonts(root);

  const s = W / 1080;
  const size = (t.size ?? 76) * s;
  const family = t.font ?? "Avenir Next";
  if (!GlobalFonts.families.some((f) => f.family === family)) {
    throw new Error(`font "${family}" not found; use a system font name or put a .ttf/.otf in assets/fonts`);
  }
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  g.font = `${t.weight ?? 800} ${size}px "${family}", "Apple Color Emoji"`;
  g.textBaseline = "middle";

  const maxWidth = (t.maxWidth ?? 0.86) * W;
  const lines = wrap(g, t.text, maxWidth);
  const lineH = size * 1.18;
  const blockH = lines.length * lineH;
  const widest = Math.max(...lines.map((l) => g.measureText(l).width));

  // reel-safe areas: keep clear of the top bar and the caption/buttons zone at the bottom
  let cy: number;
  if (t.y !== undefined) cy = t.y * H;
  else if (t.position === "center") cy = H / 2;
  else if (t.position === "bottom") cy = 0.74 * H - blockH / 2;
  else cy = 0.14 * H + blockH / 2;

  const align = t.align ?? "center";
  const margin = (W - maxWidth) / 2;
  const x = align === "left" ? margin : align === "right" ? W - margin : W / 2;
  g.textAlign = align;

  if (t.box) {
    const pad = size * 0.35;
    const bx = align === "left" ? x - pad : align === "right" ? x - widest - pad : x - widest / 2 - pad;
    g.fillStyle = t.box;
    roundRect(g, bx, cy - blockH / 2 - pad * 0.6, widest + pad * 2, blockH + pad * 1.2, size * 0.3);
    g.fill();
  }

  const top = cy - blockH / 2 + lineH / 2;
  const strokeW = (t.strokeWidth !== undefined ? t.strokeWidth * s : size * 0.14);
  if (t.stroke !== "none" && strokeW > 0) {
    g.lineJoin = "round";
    g.lineWidth = strokeW;
    g.strokeStyle = t.stroke ?? "#000000";
    lines.forEach((l, i) => g.strokeText(l, x, top + i * lineH));
  }
  g.fillStyle = t.color ?? "#ffffff";
  lines.forEach((l, i) => g.fillText(l, x, top + i * lineH));

  await mkdir(dir, { recursive: true });
  await Bun.write(out, await canvas.encode("png"));
  return out;
}
