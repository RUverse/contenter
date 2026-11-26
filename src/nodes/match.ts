import { mkdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { execBytes, filter, probe } from "../core/ffmpeg.ts";
import { escapeFilterValue } from "../core/looks.ts";
import { blendLut, cubeText, matchLut, measure } from "../core/match.ts";
import type { Media, NodeDef } from "../core/types.ts";

/** Each frame is averaged down to GRID×GRID pixels before its colors are measured. */
const GRID = 128;
/** Frames measured across a video. */
const FRAMES = 8;
const LUT_SIZE = 33;
/** Marks a LUT file this node wrote, so save_as only ever replaces its own files. */
const MARK = "Made by Contenter's Match colors node";

const MatchParams = z.object({
  strength: z.number().min(0).max(1).optional().describe("how far to move the colors toward the reference, 0..1 (default 1)"),
  save_as: z.string().regex(/^[A-Za-z0-9](?:[\w -]{0,58}[\w-])?$/, "save_as: letters, digits, spaces, - and _ (up to 60), starting and ending with a letter or digit").optional()
    .describe("also save the match as assets/luts/<save_as>.cube (at full strength; set lut_strength where you use it), to reuse in media.adjust or as the whole video's look (set_timeline look.adjust.lut)"),
}).strict();

/** Rows and columns of near-black at the edges of a frame: letterbox bars, which aren't part of the look. */
function withoutBars(frame: Uint8Array): Uint8Array | null {
  const dark = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * GRID + x) * 3;
      if (frame[i]! > 16 || frame[i + 1]! > 16 || frame[i + 2]! > 16) return false;
    }
    return true;
  };
  if (dark(0, 0, GRID, GRID)) return null; // a black frame (a fade) says nothing about the colors
  const most = Math.floor(GRID * 0.3);
  let top = 0, bottom = GRID, left = 0, right = GRID;
  while (top < most && dark(0, top, GRID, top + 1)) top++;
  while (GRID - bottom < most && dark(0, bottom - 1, GRID, bottom)) bottom--;
  while (left < most && dark(left, top, left + 1, bottom)) left++;
  while (GRID - right < most && dark(right - 1, top, right, bottom)) right--;
  const out = new Uint8Array((bottom - top) * (right - left) * 3);
  let o = 0;
  for (let y = top; y < bottom; y++) {
    out.set(frame.subarray((y * GRID + left) * 3, (y * GRID + right) * 3), o);
    o += (right - left) * 3;
  }
  return out;
}

/** RGB pixels of an image, or of frames spread across a video, without letterbox bars. */
async function samplePixels(m: Media): Promise<Uint8Array> {
  const times = m.kind === "video" && m.duration ? Array.from({ length: FRAMES }, (_, i) => ((i + 0.5) / FRAMES) * m.duration!) : [null];
  const frames = await Promise.all(times.map(async (t) => {
    const bytes = await execBytes([
      "ffmpeg", "-v", "error", ...(t === null ? [] : ["-ss", t.toFixed(3)]), "-i", m.path, "-frames:v", "1",
      "-vf", `scale=${GRID}:${GRID}:flags=area,format=rgb24`, "-f", "rawvideo", "-",
    ]);
    if (bytes.length !== GRID * GRID * 3) throw new Error(`could not read the colors of ${m.path}`);
    return bytes;
  }));
  const kept = frames.map(withoutBars).filter((f): f is Uint8Array => !!f);
  return concat(kept.length ? kept : frames);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Writes assets/luts/<name>.cube, refusing to replace a LUT this node didn't make. */
async function saveLut(name: string, text: string): Promise<void> {
  const dir = resolve("assets", "luts");
  const path = join(dir, `${name}.cube`);
  const existing = Bun.file(path);
  if ((await existing.exists()) && !(await existing.text()).includes(MARK)) {
    throw new Error(`assets/luts/${name}.cube is already there and wasn't made by Match colors: pick another name to save as`);
  }
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, text);
  await rename(tmp, path); // whole or not at all: a render may be reading it
}

export const match: NodeDef<z.infer<typeof MatchParams>> = {
  type: "media.match",
  title: "Match colors",
  group: "tools",
  hint: "Make the colors look like a reference: a frame of the film you are copying.",
  description:
    "Image or video → the same with its colors moved toward a reference picture: black and white levels, the tone curve, " +
    "the color cast in shadows, midtones and highlights, and how colorful it is. It measures the reference and the media " +
    "(frames spread across a video), builds a 3D LUT from one to the other (limited, so it can't blow out) and applies it " +
    "at `strength`. For a reference video, load it with media.load and wire video.frame (at: \"time\") as `reference`; " +
    "reference2 can add a second frame. A whole video also works as a reference (frames across it are measured). With " +
    "save_as the full match is saved to assets/luts/<save_as>.cube: use it in media.adjust on other clips, or as the whole " +
    "video's look (set_timeline look.adjust.lut, with lut_strength). To grade the whole video from it without grading one " +
    "clip twice, match a video.frame of that clip rather than the clip itself. Free and local.",
  category: "filter",
  version: 1,
  io: { takes: [["image", "video"], ["image", "video"]], gives: "same" },
  output: (_p, inputs) => inputs.media ?? null,
  inputs: {
    media: { kind: ["image", "video"], label: "Image or video", description: "what to recolor" },
    reference: { kind: ["image", "video"], label: "Reference", description: "the picture whose colors to copy, e.g. a frame from Grab frame" },
    reference2: { kind: ["image", "video"], label: "Another reference", optional: true, more: true, description: "a second reference, measured together with the first" },
  },
  params: MatchParams,
  async run(p, { media, reference, reference2 }, ctx) {
    const src = media!;
    const [mine, theirs] = await Promise.all([
      samplePixels(src),
      Promise.all([reference!, ...(reference2 ? [reference2] : [])].map(samplePixels)).then(concat),
    ]);
    const full = matchLut(measure(mine), measure(theirs), LUT_SIZE);
    const title = p.save_as ? `Matched colors: ${p.save_as}` : "Matched colors";
    if (p.save_as) {
      await saveLut(p.save_as, cubeText(full, LUT_SIZE, title, [MARK]));
      ctx.log(`saved the look as assets/luts/${p.save_as}.cube`);
    }
    // strength goes into the LUT itself: one lut3d pass, no blending of two pictures
    const lutPath = ctx.tmpPath("cube");
    await Bun.write(lutPath, cubeText(blendLut(full, LUT_SIZE, p.strength ?? 1), LUT_SIZE, title));
    const out = ctx.tmpPath(src.kind === "image" ? "png" : "mp4");
    await filter(src, `lut3d=file=${escapeFilterValue(lutPath)}`, out);
    return probe(out);
  },
};
