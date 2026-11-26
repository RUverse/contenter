import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { sha } from "./engine.ts";
import { kindFromPath } from "./ffmpeg.ts";

/**
 * Takes a video apart so it can be copied, for free and on this machine: where its continuous
 * takes start and end, which picture changes are hard cuts and which are fast camera moves inside
 * one take (snap-zooms, whip-pans, push-ins), where it crossfades, a few frames per take, a contact sheet, a
 * spectrogram, its loudness and what its sound is like.
 *
 * Takes matter because each one is one video generation. A 17-second reel that looks like a dozen
 * quick cuts can be three continuous takes full of fast moves, and a plain scene detector fires
 * on every whip-pan. Here a cut is a change that happens within one frame while the frames around
 * it are calm; a fast move is a change spread over several frames.
 *
 * Results are cached per file content under .cache/analysis/.
 */

/** Bump when the analysis changes, so cached results are made again. */
const VERSION = 1;

export interface Boundary {
  /**
   * Seconds. A cut: the first frame of the new take. A dissolve: the middle of the crossfade.
   * A fast move: its strongest moment.
   */
  time: number;
  /** cut and dissolve (a crossfade or a fade through black) start a new take; a fast move happens inside one. */
  kind: "cut" | "dissolve" | "fast_move";
  /** How much of the picture changed, 0 to 1. */
  score: number;
  /** Dissolves and fast moves: when they start and end. */
  start?: number;
  end?: number;
}

export interface Take {
  start: number;
  end: number;
  seconds: number;
  /** Fast camera moves inside this take. */
  moves: number;
  /** A few frames from the take (the first one is how it opens), as JPEG files relative to the root. */
  keyframes: { time: number; file: string }[];
}

export interface AudioSummary {
  loudnessLufs: number | null;
  /** How much the loudness varies (LU). */
  loudnessRange: number | null;
  truePeakDb: number | null;
  /** Stretches quieter than -50 dBFS lasting at least 0.4 s. */
  silence: { start: number; end: number }[];
  /** Sudden sounds (impacts, effects, accents), at most 12, in time order. strength: 0 to 1. */
  hits: { time: number; strength: number }[];
  /** Share of the running time that sounds like each, judged second by second. A cheap guess, not a transcription. */
  shares: { speech: number; music: number; effects: number; silence: number };
  /** What the sound mostly is. "music" covers any tonal sound: a score, a drone, a hum. */
  kind: "speech" | "music" | "effects" | "silent";
}

export interface Analysis {
  version: number;
  /** The file, as it was given. */
  file: string;
  /** Content hash: the same video under another name is the same analysis. */
  hash: string;
  duration: number;
  fps: number;
  width: number;
  height: number;
  hasAudio: boolean;
  loudnessLufs: number | null;
  /** Hard cuts and fast camera moves, in time order. */
  boundaries: Boundary[];
  /** Continuous takes between the cuts: one video generation each. */
  takes: Take[];
  /** One JPEG: a row of frames per take, with times. */
  contactSheet: string;
  /** PNG of the sound's frequencies over time; null without sound. */
  spectrogram: string | null;
  audio: AudioSummary | null;
  /** The findings in two or three plain sentences. */
  summary: string;
}

// ------------------------------------------------------------ helpers

async function run(cmd: string[]): Promise<{ stdout: ArrayBuffer; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${stderr.trim().split("\n").slice(-6).join("\n")}`);
  return { stdout, stderr };
}

const round = (x: number, digits = 2) => Number(x.toFixed(digits));
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

const hashes = new Map<string, Promise<string>>();

/** Hash of the file's bytes, remembered per path, size and modification time. */
async function contentHash(path: string): Promise<string> {
  const st = await stat(path);
  const stamp = `${path}|${st.size}|${st.mtimeMs}`;
  let h = hashes.get(stamp);
  if (!h) {
    h = (async () => {
      const hasher = new Bun.CryptoHasher("sha256");
      for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
      return hasher.digest("hex").slice(0, 32);
    })();
    hashes.set(stamp, h);
    h.catch(() => hashes.delete(stamp));
  }
  return h;
}

interface VideoInfo { duration: number; width: number; height: number; fps: number; rate: string; hasAudio: boolean }

async function probeVideo(path: string): Promise<VideoInfo> {
  const { stdout } = await run([
    "ffprobe", "-v", "error",
    "-show_entries", "stream=codec_type,width,height,avg_frame_rate,r_frame_rate:format=duration",
    "-of", "json", path,
  ]);
  const info = JSON.parse(new TextDecoder().decode(stdout)) as {
    streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const v = info.streams?.find((s) => s.codec_type === "video");
  if (!v?.width || !v.height) throw new Error("This file has no picture to analyze. Pick a video.");
  const ratio = (r?: string) => {
    const [a, b] = (r ?? "").split("/").map(Number);
    return a && b ? a / b : 0;
  };
  // the average rate is what the frames really come at; r_frame_rate can be a timebase like 90000
  const avg = ratio(v.avg_frame_rate);
  const fps = avg > 0 && avg <= 240 ? avg : ratio(v.r_frame_rate) || 25;
  // decode at the video's own rate up to 30 per second: enough to tell a one-frame cut from a move
  const rate = fps <= 30.01 ? (v.avg_frame_rate && avg > 0 ? v.avg_frame_rate : String(round(fps, 3))) : "30";
  const duration = Number(info.format?.duration ?? 0);
  if (!(duration > 0)) throw new Error("This video has no length; is it a still image?");
  return {
    duration, width: v.width, height: v.height, fps: round(fps, 3), rate,
    hasAudio: info.streams?.some((s) => s.codec_type === "audio") ?? false,
  };
}

// ------------------------------------------------------------ picture changes

const SIDE = 64;
/** Frames kept for the crossfade test: 32x32, up to five minutes at 30 per second. */
const SMALL = 32, KEEP = 9000;

/** What one decode pass learns about the picture. Index i is the change from frame i-1 to i (index 0 is 0). */
export interface FrameChanges {
  /** Mean pixel difference, 0 to 1. */
  diff: number[];
  /** How much of the colour histogram moved, 0 to 1. */
  hist: number[];
  rate: number;
  /** Each frame at 32x32 RGB and its colour histogram, for spotting crossfades; empty for very long videos. */
  small: Uint8Array[];
  hists: Uint16Array[];
}

const histDistance = (a: Uint16Array, b: Uint16Array, pixels: number) => {
  let common = 0;
  for (let i = 0; i < 512; i++) common += Math.min(a[i]!, b[i]!);
  return 1 - common / pixels;
};

/** How much the picture changes from each frame to the next, in one decode pass at 64x64. */
async function frameChanges(path: string, rate: string): Promise<FrameChanges> {
  const proc = Bun.spawn([
    "ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0",
    "-vf", `fps=${rate},scale=${SIDE}:${SIDE}:flags=area,format=rgb24`, "-f", "rawvideo", "-",
  ], { stdout: "pipe", stderr: "pipe" });
  const errText = new Response(proc.stderr).text();
  const FRAME = SIDE * SIDE * 3;
  const diff: number[] = [];
  const hist: number[] = [];
  const small: Uint8Array[] = [];
  const hists: Uint16Array[] = [];
  let prev: Uint8Array | null = null;
  let prevHist: Uint16Array | null = null;
  let cur = new Uint8Array(FRAME);
  let fill = 0;
  const onFrame = (f: Uint8Array) => {
    const h = new Uint16Array(512);
    for (let i = 0; i < FRAME; i += 3) h[((f[i]! >> 5) << 6) | ((f[i + 1]! >> 5) << 3) | (f[i + 2]! >> 5)]!++;
    if (!prev || !prevHist) {
      diff.push(0);
      hist.push(0);
    } else {
      let d = 0;
      for (let i = 0; i < FRAME; i++) d += Math.abs(f[i]! - prev[i]!);
      diff.push(d / FRAME / 255);
      hist.push(histDistance(h, prevHist, SIDE * SIDE));
    }
    if (small.length < KEEP) {
      const s = new Uint8Array(SMALL * SMALL * 3);
      for (let y = 0; y < SMALL; y++) {
        for (let x = 0; x < SMALL; x++) {
          for (let c = 0; c < 3; c++) {
            const at = (yy: number, xx: number) => f[((2 * y + yy) * SIDE + 2 * x + xx) * 3 + c]!;
            s[(y * SMALL + x) * 3 + c] = (at(0, 0) + at(0, 1) + at(1, 0) + at(1, 1) + 2) >> 2;
          }
        }
      }
      small.push(s);
      hists.push(h);
    }
    prev = f;
    prevHist = h;
  };
  for await (const chunk of proc.stdout) {
    let off = 0;
    while (off < chunk.length) {
      const n = Math.min(FRAME - fill, chunk.length - off);
      cur.set(chunk.subarray(off, off + n), fill);
      fill += n;
      off += n;
      if (fill === FRAME) {
        onFrame(cur);
        cur = new Uint8Array(FRAME);
        fill = 0;
      }
    }
  }
  if ((await proc.exited) !== 0) throw new Error(`ffmpeg could not read the video: ${(await errText).trim().split("\n").slice(-3).join("\n")}`);
  const [a, b] = rate.split("/").map(Number);
  const complete = small.length === diff.length;
  return { diff, hist, rate: b ? a! / b : Number(rate), small: complete ? small : [], hists: complete ? hists : [] };
}

/**
 * Crossfades and fades: stretches where every frame is a mix of the frame before and the frame
 * after (F = a*A + (1-a)*B, with a falling from 1 to 0), and A and B are different pictures.
 * Camera moves fail this test (a moved picture is not a mix of two pictures), and so does a light
 * change in one shot (A and B have the same layout). Returns [start, crossing, end] frame indices.
 */
function findDissolves(small: Uint8Array[], hists: Uint16Array[], cuts: Set<number>): [number, number, number][] {
  const n = small.length;
  const L = SMALL * SMALL * 3;
  const layout = (a: Uint8Array, b: Uint8Array) => {
    // correlation of the two pictures after removing brightness and contrast
    let ma = 0, mb = 0;
    for (let i = 0; i < L; i++) { ma += a[i]!; mb += b[i]!; }
    ma /= L; mb /= L;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < L; i++) {
      const x = a[i]! - ma, y = b[i]! - mb;
      sab += x * y; saa += x * x; sbb += y * y;
    }
    // a near-flat frame (a fade to black) shares no layout with anything
    return saa < L * 16 || sbb < L * 16 ? 0 : sab / Math.sqrt(saa * sbb);
  };
  // cuts so far, per frame: a window [a, b] holds a cut when the count changes
  const cutAt = new Int32Array(n);
  for (let i = 1; i < n; i++) cutAt[i] = cutAt[i - 1]! + (cuts.has(i) ? 1 : 0);
  const found: { a: number; b: number; cross: number; span: number }[] = [];
  for (let m = 1; m < n - 1; m++) {
    for (const k of [2, 3, 4, 6, 8, 11, 15]) {
      const a = m - k, b = m + k;
      if (a < 0 || b >= n) break;
      if (cutAt[b]! - cutAt[a]! > 0) break;
      if (histDistance(hists[a]!, hists[b]!, SIDE * SIDE) < 0.2) continue;
      const A = small[a]!, B = small[b]!;
      let denom = 0, dist = 0;
      for (let i = 0; i < L; i++) {
        const d = A[i]! - B[i]!;
        denom += d * d;
        dist += Math.abs(d);
      }
      dist /= L;
      if (dist < 0.06 * 255 || layout(A, B) > 0.6) continue;
      // test the middle frame first: most stretches that aren't crossfades fail right there
      const order = [m, ...Array.from({ length: b - a - 1 }, (_, i) => a + 1 + i).filter((j) => j !== m)];
      const alpha = new Map<number, number>();
      let ok = true;
      const limit = 0.3 * dist * L;
      for (const j of order) {
        const F = small[j]!;
        let dot = 0;
        for (let i = 0; i < L; i++) dot += (F[i]! - B[i]!) * (A[i]! - B[i]!);
        const w = clamp01(dot / denom);
        let res = 0;
        for (let i = 0; i < L && res <= limit; i++) res += Math.abs(F[i]! - B[i]! - w * (A[i]! - B[i]!));
        if (res > limit) { ok = false; break; }
        alpha.set(j, w);
      }
      if (!ok) continue;
      const ws = Array.from({ length: b - a - 1 }, (_, i) => alpha.get(a + 1 + i)!);
      // a real mix in between (a hard cut has none), falling steadily
      if (!ws.some((w) => w > 0.2 && w < 0.8)) continue;
      if (ws.some((w, i) => i > 0 && w > ws[i - 1]! + 0.15)) continue;
      const cross = a + 1 + Math.max(0, ws.findIndex((w) => w < 0.5));
      found.push({ a, b, cross, span: k });
    }
  }
  // one per crossfade: the widest window that passed, overlapping finds merged
  const out: [number, number, number][] = [];
  for (const f of found.sort((x, y) => y.span - x.span)) {
    if (out.some(([s, , e]) => f.cross >= s - 2 && f.cross <= e + 2)) continue;
    out.push([f.a, f.cross, f.b]);
  }
  out.sort((x, y) => x[1] - y[1]);
  // a fade out and back in (through black) is one change of take
  const merged: [number, number, number][] = [];
  for (const d of out) {
    const last = merged.at(-1);
    if (last && d[0] - last[2] <= 4) merged[merged.length - 1] = [last[0], Math.round((last[1] + d[1]) / 2), d[2]];
    else merged.push(d);
  }
  return merged;
}

/**
 * Sorts picture changes into hard cuts, crossfades and fast camera moves.
 *
 * A cut is an isolated spike: the colour histogram (or, for two shots of the same place, the
 * pixels) jumps at one frame while the three frames on each side stay calm. A crossfade is a
 * stretch of frames that are mixes of the pictures on either side (see findDissolves; needs the
 * small frames). A fast move raises the change over several frames in a row, measured against
 * how much this video usually moves, so handheld footage doesn't count as one long move.
 */
export function findBoundaries(c: Pick<FrameChanges, "diff" | "hist" | "rate"> & Partial<Pick<FrameChanges, "small" | "hists">>): Boundary[] {
  const { diff, hist, rate } = c;
  const n = Math.min(diff.length, hist.length);
  const change = (i: number) => Math.max(hist[i]!, Math.min(1, diff[i]! * 4));
  const NEAR = 3;
  const cuts: number[] = [];
  for (let i = 1; i < n; i++) {
    let nh = 0, nd = 0;
    for (let j = i - NEAR; j <= i + NEAR; j++) {
      if (j === i || j < 1 || j >= n) continue;
      nh = Math.max(nh, hist[j]!);
      nd = Math.max(nd, diff[j]!);
    }
    const byColour = hist[i]! >= 0.25 && hist[i]! - nh >= 0.18 && hist[i]! >= 2.2 * nh;
    const byPixels = diff[i]! >= 0.09 && diff[i]! >= 3 * nd && hist[i]! >= 0.08;
    if (!byColour && !byPixels) continue;
    // a take needs a few frames; of two cuts this close, keep the stronger
    const last = cuts.at(-1);
    if (last !== undefined && i - last < 4) {
      if (change(i) > change(last)) cuts[cuts.length - 1] = i;
      continue;
    }
    cuts.push(i);
  }
  const isCut = new Set(cuts.filter((i) => i >= 3 && n - i >= 3));
  const dissolves = c.small?.length === n && c.hists?.length === n
    ? findDissolves(c.small, c.hists, isCut).filter(([, x]) => x >= 3 && n - x >= 3)
    : [];
  const inDissolve = (i: number) => dissolves.some(([s, , e]) => i > s && i <= e);

  // fast moves: runs of frames that change much more than this video usually does
  const rest = Array.from({ length: n - 1 }, (_, k) => k + 1).filter((i) => !isCut.has(i) && !inDissolve(i));
  const dLimit = Math.max(0.04, 2.5 * median(rest.map((i) => diff[i]!)));
  const hLimit = Math.max(0.09, 3 * median(rest.map((i) => hist[i]!)));
  const moving = (i: number) => !isCut.has(i) && !inDissolve(i) && (diff[i]! >= dLimit || hist[i]! >= hLimit);
  const moves: Boundary[] = [];
  for (let i = 1; i < n; i++) {
    if (!moving(i)) continue;
    let last = i, count = 1;
    for (let j = i + 1; j < n && j - last <= 3 && !isCut.has(j) && !inDissolve(j); j++) {
      if (moving(j)) { last = j; count++; }
    }
    if (count >= 3) {
      let peak = i;
      for (let j = i; j <= last; j++) if (change(j) > change(peak)) peak = j;
      moves.push({
        time: round(peak / rate, 3), kind: "fast_move", score: round(change(peak), 3),
        start: round((i - 1) / rate, 3), end: round(last / rate, 3),
      });
    }
    i = last;
  }
  return [
    ...[...isCut].map((i): Boundary => ({ time: round(i / rate, 3), kind: "cut", score: round(change(i), 3) })),
    ...dissolves.map(([s, x, e]): Boundary => ({
      time: round(x / rate, 3), kind: "dissolve", score: round(histDistance(c.hists![s]!, c.hists![e]!, SIDE * SIDE), 3),
      start: round(s / rate, 3), end: round(e / rate, 3),
    })),
    ...moves,
  ].sort((a, b) => a.time - b.time);
}

/** The continuous takes between cuts, with the times of a few frames that show each one. */
function planTakes(boundaries: Boundary[], duration: number, rate: number): (Omit<Take, "keyframes"> & { frames: number[] })[] {
  const cuts = boundaries.filter((b) => b.kind !== "fast_move").map((b) => b.time);
  const edges = [0, ...cuts, duration];
  const takes = edges.slice(0, -1).map((start, k) => ({ start, end: edges[k + 1]! }));
  // more takes, fewer frames each, so a fast-cut video still makes a small set
  const perTake = Math.max(1, Math.min(5, Math.floor(30 / takes.length)));
  const frame = 1 / rate;
  return takes.map(({ start, end }) => {
    const len = end - start;
    const moves = boundaries.filter((b) => b.kind === "fast_move" && b.time > start && b.time < end);
    const first = start + Math.min(1.5 * frame, len / 4);
    const pts = [first];
    if (perTake > 1 && len > 0.5) pts.push(end - Math.min(2 * frame, len / 4));
    // the framing right after each strong move, then even gaps
    for (const m of [...moves].sort((a, b) => b.score - a.score)) {
      if (pts.length >= perTake) break;
      const t = Math.min((m.end ?? m.time) + 1.5 * frame, end - frame);
      if (pts.every((p) => Math.abs(p - t) > 0.3)) pts.push(t);
    }
    const want = Math.min(perTake, Math.max(2, Math.ceil(len / 1.5) + 1));
    while (pts.length < want && len > 0.6) {
      pts.sort((a, b) => a - b);
      let gap = 0, at = 0;
      for (let k = 1; k < pts.length; k++) if (pts[k]! - pts[k - 1]! > gap) { gap = pts[k]! - pts[k - 1]!; at = k; }
      if (gap < 0.6) break;
      pts.push((pts[at]! + pts[at - 1]!) / 2);
    }
    return {
      start: round(start, 3), end: round(end, 3), seconds: round(len, 2), moves: moves.length,
      frames: pts.sort((a, b) => a - b).map((t) => round(t, 3)),
    };
  });
}

/** Saves one JPEG per time, longest side 512 px, in as few ffmpeg runs as possible. */
async function grabFrames(path: string, shots: { time: number; out: string }[], w: number, h: number): Promise<void> {
  const long = 512;
  const [tw, th] = w >= h
    ? [long, Math.max(2, Math.round((long * h) / w / 2) * 2)]
    : [Math.max(2, Math.round((long * w) / h / 2) * 2), long];
  for (let k = 0; k < shots.length; k += 24) {
    const batch = shots.slice(k, k + 24);
    const args = ["ffmpeg", "-v", "error", "-y"];
    for (const s of batch) args.push("-ss", s.time.toFixed(3), "-i", path);
    batch.forEach((s, i) => args.push("-map", `${i}:v:0`, "-frames:v", "1", "-vf", `scale=${tw}:${th}:flags=lanczos`, "-q:v", "3", s.out));
    await run(args);
  }
}

const SHEET = { bg: "#18181b", panel: "#202024", text: "#ededf0", muted: "#a0a0aa", cut: "#ededf0", move: "#f5c542" };
const FONT = `"Helvetica Neue", Helvetica, Arial, sans-serif`;
const fmt = (t: number) => `${t.toFixed(2)} s`;

/** A row of frames per take, with the take's times on the left and a bar of the whole video on top. */
async function drawContactSheet(
  takes: Take[], boundaries: Boundary[], duration: number, aspect: number, abs: (rel: string) => string,
): Promise<Uint8Array> {
  const tw = Math.round(Math.sqrt(22400 * aspect));
  const th = Math.round(tw / aspect);
  const pad = 10, labelW = 150, capH = 18, barH = 30;
  const cols = Math.max(1, ...takes.map((t) => t.keyframes.length));
  const W = pad + labelW + cols * (tw + pad);
  const rowH = th + capH + pad;
  const H = pad + barH + pad + takes.length * rowH;
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  g.fillStyle = SHEET.bg;
  g.fillRect(0, 0, W, H);

  // the whole video: takes in alternating shades, cuts as white lines, fast moves in yellow
  const bx = pad + labelW, bw = W - bx - pad, x = (t: number) => bx + (t / duration) * bw;
  takes.forEach((t, k) => {
    g.fillStyle = k % 2 ? "#3a3a41" : "#2c2c32";
    g.fillRect(x(t.start), pad + 8, Math.max(1, x(t.end) - x(t.start)), barH - 8);
  });
  for (const b of boundaries) {
    if (b.kind === "fast_move") {
      g.fillStyle = SHEET.move;
      g.fillRect(x(b.start ?? b.time), pad + 18, Math.max(2, x(b.end ?? b.time) - x(b.start ?? b.time)), barH - 18);
    } else if (b.kind === "dissolve") {
      g.fillStyle = "rgba(237, 237, 240, 0.45)";
      g.fillRect(x(b.start ?? b.time), pad + 4, Math.max(2, x(b.end ?? b.time) - x(b.start ?? b.time)), barH - 4);
      g.fillStyle = SHEET.cut;
      g.fillRect(x(b.time) - 1, pad + 4, 2, barH - 4);
    } else {
      g.fillStyle = SHEET.cut;
      g.fillRect(x(b.time) - 1, pad + 4, 2, barH - 4);
    }
  }
  g.font = `12px ${FONT}`;
  g.fillStyle = SHEET.muted;
  g.textBaseline = "middle";
  g.fillText(`${fmt(duration)}, ${takes.length} ${takes.length === 1 ? "take" : "takes"}`, pad, pad + barH / 2 + 4);

  for (const [k, t] of takes.entries()) {
    const y = pad + barH + pad + k * rowH;
    g.fillStyle = SHEET.text;
    g.font = `bold 14px ${FONT}`;
    g.textBaseline = "top";
    g.fillText(`Take ${k + 1}`, pad, y + 4);
    g.font = `12px ${FONT}`;
    g.fillStyle = SHEET.muted;
    g.fillText(`${fmt(t.start)} to ${fmt(t.end)}`, pad, y + 24);
    g.fillText(`${t.seconds.toFixed(1)} s long`, pad, y + 40);
    if (t.moves) g.fillText(`${t.moves} fast ${t.moves === 1 ? "move" : "moves"}`, pad, y + 56);
    for (const [j, f] of t.keyframes.entries()) {
      const fx = pad + labelW + j * (tw + pad);
      const img = await loadImage(await Bun.file(abs(f.file)).arrayBuffer().then((b) => Buffer.from(b)));
      g.drawImage(img, fx, y, tw, th);
      g.fillStyle = SHEET.muted;
      g.font = `11px ${FONT}`;
      g.fillText(fmt(f.time), fx, y + th + 3);
    }
  }
  return canvas.encode("jpeg", 82);
}

// ------------------------------------------------------------ sound

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const p = i + k, q = p + half;
        const vr = re[q]! * cr - im[q]! * ci, vi = re[q]! * ci + im[q]! * cr;
        re[q] = re[p]! - vr; im[q] = im[p]! - vi;
        re[p] = re[p]! + vr; im[p] = im[p]! + vi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

const SR = 16000, WIN = 512, HOP = 256;
const dbOf = (x: number) => 20 * Math.log10(x + 1e-9);

/**
 * Speech, music or effects, second by second, from cheap signal features: speech jumps between
 * voiced sounds and hissy consonants (the spectrum's centre of mass swings, and there is
 * high-frequency energy in short bursts) and pauses between syllables; music and drones are
 * tonal (a peaky spectrum) and sustained. Also finds sudden sounds and silences.
 */
function listen(pcm: Float32Array): Pick<AudioSummary, "silence" | "hits" | "shares" | "kind"> {
  const win = Float64Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)));
  const lo = Math.round((100 * WIN) / SR), hi = Math.round((5000 * WIN) / SR), hf = Math.round((3000 * WIN) / SR);
  const rms: number[] = [], flat: number[] = [], cent: number[] = [], hiShare: number[] = [], flux: number[] = [];
  let prevMag: Float64Array | null = null;
  for (let s = 0; s + WIN <= pcm.length; s += HOP) {
    const re = new Float64Array(WIN), im = new Float64Array(WIN);
    let e = 0;
    for (let i = 0; i < WIN; i++) {
      const v = pcm[s + i]!;
      e += v * v;
      re[i] = v * win[i]!;
    }
    rms.push(Math.sqrt(e / WIN));
    fft(re, im);
    const mag = new Float64Array(WIN / 2);
    let logSum = 0, sum = 0, moment = 0, high = 0, fl = 0;
    for (let k = 0; k < WIN / 2; k++) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      mag[k] = Math.log1p(Math.sqrt(p) * 10);
      if (prevMag) fl += Math.max(0, mag[k]! - prevMag[k]!);
      if (k >= lo && k < hi) {
        logSum += Math.log(p + 1e-12);
        sum += p + 1e-12;
        moment += k * p;
      }
      if (k >= hf) high += p;
    }
    const bins = hi - lo;
    flat.push(Math.exp(logSum / bins) / (sum / bins));
    cent.push(Math.max(1, ((moment / sum) * SR) / WIN));
    hiShare.push(high / (sum + high));
    flux.push(fl);
    prevMag = mag;
  }
  const perSec = SR / HOP;
  const frames = rms.length;
  const t = (i: number) => round((i * HOP) / SR, 2);

  // silence: at least 0.4 s under -50 dBFS
  const silence: { start: number; end: number }[] = [];
  for (let i = 0; i < frames; i++) {
    if (dbOf(rms[i]!) >= -50) continue;
    let j = i;
    while (j + 1 < frames && dbOf(rms[j + 1]!) < -50) j++;
    if ((j - i + 1) / perSec >= 0.4) silence.push({ start: t(i), end: t(j + 1) });
    i = j;
  }

  // sudden sounds: spectral flux peaks well above its usual level, at least 0.25 s apart
  const fm = median(flux);
  const mad = median(flux.map((v) => Math.abs(v - fm))) || 1e-9;
  const near = Math.round(0.15 * perSec);
  const peaks: { i: number; z: number }[] = [];
  for (let i = 1; i < frames - 1; i++) {
    const z = (flux[i]! - fm) / mad;
    if (z < 6 || dbOf(rms[i]!) < -45) continue;
    let top = true;
    for (let j = Math.max(0, i - near); j <= Math.min(frames - 1, i + near); j++) if (flux[j]! > flux[i]!) top = false;
    if (top) peaks.push({ i, z });
  }
  const kept: typeof peaks = [];
  for (const p of [...peaks].sort((a, b) => b.z - a.z)) {
    if (kept.length >= 12) break;
    if (kept.every((k) => Math.abs(k.i - p.i) / perSec >= 0.25)) kept.push(p);
  }
  const zTop = Math.max(1, ...kept.map((k) => k.z));
  const hits = kept.sort((a, b) => a.i - b.i).map((k) => ({ time: t(k.i), strength: round(k.z / zTop) }));

  // what each second sounds like
  const counts = { speech: 0, music: 0, effects: 0, silence: 0 };
  const W = Math.round(perSec);
  let windows = 0;
  for (let w = 0; w < frames; w += W) {
    const r = rms.slice(w, w + W);
    if (r.length < W / 2) break;
    windows++;
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    if (dbOf(mean) < -50) { counts.silence++; continue; }
    const loud = r.map((v, i) => (v > 0.3 * mean ? w + i : -1)).filter((i) => i >= 0);
    const lc = loud.map((i) => Math.log(cent[i]!));
    const lm = lc.reduce((a, b) => a + b, 0) / Math.max(1, lc.length);
    const swing = Math.sqrt(lc.reduce((a, b) => a + (b - lm) ** 2, 0) / Math.max(1, lc.length));
    const hiss = loud.filter((i) => hiShare[i]! > 0.3).length / Math.max(1, loud.length);
    const pauses = r.filter((v) => v < 0.5 * mean).length / r.length;
    const speechiness = 0.4 * clamp01((swing - 0.35) / 0.4) + 0.4 * clamp01(hiss / 0.06) + 0.2 * clamp01((pauses - 0.1) / 0.25);
    if (speechiness >= 0.5) counts.speech++;
    else if (median(flat.slice(w, w + W)) < 0.05) counts.music++;
    else counts.effects++;
  }
  const share = (n: number) => (windows ? round(n / windows) : 0);
  const shares = { speech: share(counts.speech), music: share(counts.music), effects: share(counts.effects), silence: share(counts.silence) };
  const heard = 1 - shares.silence;
  const kind: AudioSummary["kind"] = heard < 0.1 ? "silent"
    : shares.speech >= 0.3 * heard ? "speech"
    : shares.music >= 0.5 * heard ? "music"
    : "effects";
  return { silence, hits, shares, kind };
}

async function analyzeSound(path: string, spectrogramOut: string): Promise<AudioSummary> {
  const [pcm, loud] = await Promise.all([
    run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"])
      .then((r) => new Float32Array(r.stdout, 0, Math.floor(r.stdout.byteLength / 4))),
    run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-map", "0:a:0", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"])
      .then((r) => r.stderr.slice(r.stderr.lastIndexOf("Summary:"))),
    run([
      "ffmpeg", "-v", "error", "-y", "-i", path,
      "-lavfi", "[0:a:0]showspectrumpic=s=960x200:legend=1:color=intensity:scale=log:fscale=log:drange=90", spectrogramOut,
    ]),
  ]);
  const num = (re: RegExp) => {
    const m = re.exec(loud);
    return m ? Number(m[1]) : null;
  };
  const lufs = num(/I:\s+(-?[\d.]+) LUFS/);
  return {
    loudnessLufs: lufs !== null && lufs > -69 ? lufs : null,
    loudnessRange: num(/LRA:\s+(-?[\d.]+) LU/),
    truePeakDb: num(/Peak:\s+(-?[\d.]+) dBFS/),
    ...listen(pcm),
  };
}

// ------------------------------------------------------------ the analysis

const SOUND_WORDS: Record<AudioSummary["kind"], string> = {
  speech: "someone speaks",
  music: "music or another tonal sound (a score, a drone), no speech",
  effects: "sound effects or noise, no speech or music",
  silent: "silent",
};

function describe(a: Omit<Analysis, "summary">): string {
  const joins = a.boundaries.filter((b) => b.kind !== "fast_move");
  const fades = joins.filter((b) => b.kind === "dissolve").length;
  const moves = a.boundaries.filter((b) => b.kind === "fast_move").length;
  const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
  const how = fades === 0 ? `${joins.length} hard ${joins.length === 1 ? "cut" : "cuts"}`
    : fades === joins.length ? `${fades} ${fades === 1 ? "crossfade" : "crossfades"}`
    : `${joins.length - fades} hard cuts and ${fades} crossfades`;
  const parts = [
    a.takes.length === 1
      ? `One continuous take of ${a.takes[0]!.seconds.toFixed(1)} s, with no cuts.`
      : `${a.takes.length} continuous takes (${list(a.takes.map((t) => `${t.seconds.toFixed(1)} s`))}) joined by ${how} at ${list(joins.map((c) => `${c.time.toFixed(2)} s`))}.`,
    moves === 1 ? "1 fast camera move (a snap-zoom, whip-pan, push-in or fast action) happens inside a take; it is not a cut."
      : moves ? `${moves} fast camera moves (snap-zooms, whip-pans, push-ins or fast action) happen inside the takes; they are not cuts.` : "",
    a.audio
      ? `Sound: ${SOUND_WORDS[a.audio.kind]}${a.audio.loudnessLufs !== null ? `, about ${Math.round(a.audio.loudnessLufs)} LUFS` : ""}.`
      : "No sound.",
  ];
  return parts.filter(Boolean).join(" ");
}

const inflight = new Map<string, Promise<Analysis>>();

/**
 * Analyzes a video file (absolute, or relative to `root`). Free and local; the result and its
 * images are cached under root/.cache/analysis/, keyed by the file's content.
 */
export async function analyzeVideo(root: string, path: string): Promise<Analysis> {
  const abs = resolve(root, path);
  if (!(await Bun.file(abs).exists())) throw new Error(`file not found: ${path}`);
  const ext = kindFromPath(abs);
  if (ext !== "video") throw new Error(`That's ${ext === "image" ? "a picture" : "a sound file"}. Pick a video to copy.`);
  const hash = await contentHash(abs);
  const key = sha(`${hash}|analysis v${VERSION}`);
  const rel = join(".cache", "analysis", key);
  const dir = join(root, rel);
  const cached = Bun.file(join(dir, "analysis.json"));
  if (await cached.exists()) return { ...((await cached.json()) as Analysis), file: path };
  let p = inflight.get(key);
  if (!p) {
    p = analyzeNow(abs, path, hash, root, rel).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return { ...(await p), file: path };
}

async function analyzeNow(abs: string, given: string, hash: string, root: string, rel: string): Promise<Analysis> {
  const info = await probeVideo(abs);
  // everything is written to a scratch folder first, so a failed run never leaves half a cache
  const tmp = join(root, ".cache", "analysis", `.tmp-${crypto.randomUUID()}`);
  await mkdir(tmp, { recursive: true });
  try {
    const [changes, audio] = await Promise.all([
      frameChanges(abs, info.rate),
      info.hasAudio
        ? analyzeSound(abs, join(tmp, "spectrogram.png")).catch((e) => {
          // the picture analysis is still worth having
          console.error(`analyze: could not read the sound of ${given}: ${e instanceof Error ? e.message : e}`);
          return null;
        }) : Promise.resolve(null),
    ]);
    // the decoded frame count is the truth about length when the container's duration is off
    const duration = round(Math.min(info.duration, changes.diff.length / changes.rate + 0.5 / changes.rate) || info.duration, 3);
    const boundaries = findBoundaries(changes);
    const planned = planTakes(boundaries, duration, changes.rate);
    const shots = planned.flatMap((t, k) => t.frames.map((time, j) => ({ time, out: join(tmp, `take${k + 1}-${j + 1}.jpg`), name: `take${k + 1}-${j + 1}.jpg` })));
    await grabFrames(abs, shots, info.width, info.height);
    let at = 0;
    const takes: Take[] = planned.map(({ frames, ...t }) => ({
      ...t,
      keyframes: frames.map((time) => ({ time, file: join(rel, shots[at++]!.name) })),
    }));
    const sheet = await drawContactSheet(takes, boundaries, duration, info.width / info.height, (f) => join(tmp, f.slice(rel.length + 1)));
    await Bun.write(join(tmp, "sheet.jpg"), sheet);
    const base = {
      version: VERSION, file: given, hash,
      duration, fps: info.fps, width: info.width, height: info.height, hasAudio: info.hasAudio,
      loudnessLufs: audio?.loudnessLufs ?? null,
      boundaries, takes,
      contactSheet: join(rel, "sheet.jpg"),
      spectrogram: audio ? join(rel, "spectrogram.png") : null,
      audio,
    };
    const analysis: Analysis = { ...base, summary: describe(base) };
    await Bun.write(join(tmp, "analysis.json"), JSON.stringify(analysis, null, 1));
    await rename(tmp, join(root, rel)).catch(async () => {
      // another process finished the same file first; theirs is just as good
      await rm(tmp, { recursive: true, force: true });
    });
    return analysis;
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    throw e;
  }
}
