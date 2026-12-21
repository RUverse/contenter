import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha } from "./engine.ts";
import { execBytes, kindFromPath, modelViews, probe } from "./ffmpeg.ts";
import type { Media } from "./types.ts";

/** Filter graph that draws a sound's loudness over time on the editor's dark background. */
const waveform = (w: number, h: number) =>
  `color=c=0x1c2026:s=${w}x${h}[bg];[0:a]aformat=channel_layouts=mono,showwavespic=s=${w}x${h}:colors=0x9aa3b0[wave];[bg][wave]overlay=format=auto`;

/**
 * A single JPEG strip of evenly spaced frames, small enough to hand to an AI so it can judge
 * motion, framing and artifacts without downloading the video.
 */
export async function contactSheet(media: Media, frames: number, width: number): Promise<{ jpeg: Uint8Array; times: number[] }> {
  if (media.kind === "model") {
    // a 3D model: its pictures from around it, side by side (front, right, back, left)
    const views = Object.values(media.views ?? modelViews(media.path));
    if (!views.length) throw new Error("This 3D model has no pictures to show. Open it in the editor to turn it around.");
    const args = ["ffmpeg", "-v", "error"];
    for (const v of views) args.push("-i", v);
    const chains = views.map((_, i) => `[${i}:v]scale=${width}:-2:flags=lanczos,setsar=1[f${i}]`);
    const stack = views.length === 1 ? "[f0]copy[out]" : `${views.map((_, i) => `[f${i}]`).join("")}hstack=inputs=${views.length}[out]`;
    args.push("-filter_complex", [...chains, stack].join(";"), "-map", "[out]", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-");
    return { jpeg: await execBytes(args), times: [] };
  }
  if (media.kind === "audio") {
    const jpeg = await execBytes([
      "ffmpeg", "-v", "error", "-i", media.path, "-filter_complex", waveform(Math.max(480, width * 3), 120),
      "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-",
    ]);
    return { jpeg, times: [] };
  }
  if (media.kind === "image" || !media.duration) {
    const jpeg = await execBytes([
      "ffmpeg", "-v", "error", "-i", media.path, "-vf", `scale=${width}:-2:flags=lanczos`,
      "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-",
    ]);
    return { jpeg, times: [] };
  }
  const n = Math.max(1, Math.min(frames, 12));
  const times = Array.from({ length: n }, (_, i) => Number((((i + 0.5) / n) * media.duration!).toFixed(2)));
  const args = ["ffmpeg", "-v", "error"];
  for (const t of times) args.push("-ss", String(t), "-i", media.path);
  const chains = times.map((_, i) => `[${i}:v]trim=end_frame=1,scale=${width}:-2:flags=lanczos,setsar=1[f${i}]`);
  const stack = n === 1 ? "[f0]copy[out]" : `${times.map((_, i) => `[f${i}]`).join("")}hstack=inputs=${n}[out]`;
  args.push(
    "-filter_complex", [...chains, stack].join(";"), "-map", "[out]",
    "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-",
  );
  return { jpeg: await execBytes(args), times };
}

/**
 * Small cached JPEG for node cards and timeline clips. Keyed by path, size and mtime, so a
 * re-rendered file gets a new thumbnail. Videos use a frame at 40% of their length.
 */
export async function thumbnail(cacheRoot: string, path: string, width: number, wave = false): Promise<string> {
  if (kindFromPath(path) === "model") {
    // a 3D model is shown by its picture from the front; one without pictures has no thumbnail
    const view = modelViews(path).front ?? Object.values(modelViews(path))[0];
    if (!view) throw new Error("this 3D model has no pictures");
    return thumbnail(cacheRoot, view, width);
  }
  const st = await stat(path);
  const out = join(cacheRoot, "thumbs", `${sha(`${path}|${st.size}|${st.mtimeMs}|${width}${wave ? "|wave" : ""}`)}.jpg`);
  if (await Bun.file(out).exists()) return out;
  await mkdir(join(cacheRoot, "thumbs"), { recursive: true });
  const args = ["ffmpeg", "-v", "error", "-y"];
  if (wave || kindFromPath(path) === "audio") {
    // sound has no picture: draw its waveform instead
    args.push("-i", path, "-filter_complex", waveform(width, Math.max(2, Math.round(width * 0.3 / 2) * 2)), "-frames:v", "1", "-q:v", "4", out);
  } else {
    if (kindFromPath(path) === "video") {
      const m = await probe(path);
      args.push("-ss", String(((m.duration ?? 0) * 0.4).toFixed(2)));
    }
    args.push("-i", path, "-frames:v", "1", "-vf", `scale=${width}:-2:flags=lanczos`, "-q:v", "4", out);
  }
  const proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error(`thumbnail failed: ${await new Response(proc.stderr).text()}`);
  return out;
}

/**
 * Horizontal strip of `frames` evenly spaced frames at `height` px, one decode pass, cached.
 * The timeline stretches it across a clip's full length so trims show the right frames.
 */
export async function filmstrip(cacheRoot: string, path: string, frames: number, height: number): Promise<string> {
  const st = await stat(path);
  const n = Math.max(1, Math.min(48, Math.round(frames)));
  const out = join(cacheRoot, "thumbs", `strip-${sha(`${path}|${st.size}|${st.mtimeMs}|${n}|${height}`)}.jpg`);
  if (await Bun.file(out).exists()) return out;
  await mkdir(join(cacheRoot, "thumbs"), { recursive: true });
  const m = await probe(path);
  const vf = m.kind === "video" && m.duration
    ? `fps=${((n + 0.5) / m.duration).toFixed(4)},scale=-2:${height}:flags=lanczos,tile=${n}x1`
    : `scale=-2:${height}:flags=lanczos`;
  const proc = Bun.spawn(["ffmpeg", "-v", "error", "-y", "-i", path, "-vf", vf, "-frames:v", "1", "-q:v", "5", out], { stdout: "ignore", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error(`filmstrip failed: ${await new Response(proc.stderr).text()}`);
  return out;
}
