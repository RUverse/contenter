import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonical, sha } from "./engine.ts";
import { exec, probe } from "./ffmpeg.ts";
import type { Project } from "./project.ts";
import { renderTextPng } from "./text.ts";
import type { Media } from "./types.ts";

const RENDER_VERSION = 1;
const fmt = (n: number) => Number(n.toFixed(4)).toString();

export interface ResolvedClip {
  node: string;
  key: string;
  media: Media;
  in: number;
  duration: number;
}

/** Turns timeline clips into exact in-points and durations; throws on impossible trims. */
export function resolveClips(project: Project, media: Record<string, Media>, keys: Record<string, string>): ResolvedClip[] {
  return project.timeline.clips.map((c, i) => {
    const m = media[c.node];
    if (!m) throw new Error(`clip ${i + 1}: node "${c.node}" has no output`);
    if (m.kind === "image") return { node: c.node, key: keys[c.node]!, media: m, in: 0, duration: c.duration ?? 3 };
    const len = m.duration ?? 0;
    const start = c.in ?? 0;
    const end = Math.min(c.out ?? len, len);
    if (end - start < 0.1) throw new Error(`clip ${i + 1} (${c.node}): in=${start}s out=${end}s leaves nothing (clip is ${fmt(len)}s)`);
    return { node: c.node, key: keys[c.node]!, media: m, in: start, duration: end - start };
  });
}

/**
 * Renders the timeline in a single ffmpeg pass: per-clip trim + fit to the reel format,
 * concat, text overlays (pre-rendered PNGs with alpha fades), clip audio + music mix.
 * Cached by content: an unchanged timeline returns instantly.
 */
export async function renderTimeline(
  root: string, project: Project, clips: ResolvedClip[], log: (m: string) => void,
): Promise<{ path: string; duration: number; cached: boolean }> {
  const { width: W, height: H, fps } = project.format;
  if (!clips.length) throw new Error("timeline has no clips");
  const total = clips.reduce((s, c) => s + c.duration, 0);
  const tl = project.timeline;

  let musicHash: string | null = null;
  let musicPath: string | null = null;
  if (tl.music) {
    musicPath = resolve(root, tl.music.path);
    const f = Bun.file(musicPath);
    if (!(await f.exists())) throw new Error(`music file not found: ${tl.music.path}`);
    musicHash = sha(await f.arrayBuffer());
  }

  const key = sha(canonical({
    v: RENDER_VERSION, format: project.format,
    clips: clips.map((c) => ({ k: c.key, in: c.in, d: c.duration })),
    texts: tl.texts, music: tl.music ? { ...tl.music, musicHash } : null, clipVolume: tl.clipVolume ?? 1,
  }));
  const dir = join(root, ".cache", "renders");
  const out = join(dir, `${key}.mp4`);
  if (await Bun.file(out).exists()) return { path: out, duration: total, cached: true };
  await mkdir(dir, { recursive: true });

  const args = ["ffmpeg", "-v", "error", "-y"];
  const fc: string[] = [];
  let input = 0;

  clips.forEach((c, i) => {
    const idx = input++;
    if (c.media.kind === "image") {
      args.push("-loop", "1", "-framerate", String(fps), "-t", fmt(c.duration), "-i", c.media.path);
    } else {
      args.push("-i", c.media.path);
    }
    const trim = c.media.kind === "video" ? `trim=start=${fmt(c.in)}:duration=${fmt(c.duration)},setpts=PTS-STARTPTS,` : "";
    fc.push(`[${idx}:v]${trim}scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},setsar=1,fps=${fps},format=yuv420p[v${i}]`);
    if (c.media.hasAudio) {
      fc.push(`[${idx}:a]atrim=start=${fmt(c.in)}:duration=${fmt(c.duration)},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${fmt(c.duration)}[a${i}]`);
    } else {
      fc.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmt(c.duration)}[a${i}]`);
    }
  });
  fc.push(`${clips.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${clips.length}:v=1:a=1[vcat][acat]`);

  let vLabel = "vcat";
  for (const [j, t] of tl.texts.entries()) {
    if (t.start >= total) {
      log(`text ${j + 1} starts at ${t.start}s, after the reel ends (${fmt(total)}s); skipped`);
      continue;
    }
    const end = Math.min(t.end, total);
    const png = await renderTextPng(root, t, W, H);
    const idx = input++;
    args.push("-loop", "1", "-framerate", String(fps), "-t", fmt(total), "-i", png);
    const fade = Math.min(t.fade ?? 0.15, (end - t.start) / 2);
    const fades = fade > 0
      ? `,fade=t=in:st=${fmt(t.start)}:d=${fmt(fade)}:alpha=1,fade=t=out:st=${fmt(end - fade)}:d=${fmt(fade)}:alpha=1`
      : "";
    fc.push(`[${idx}:v]format=rgba${fades}[t${j}]`);
    fc.push(`[${vLabel}][t${j}]overlay=0:0:enable='between(t,${fmt(t.start)},${fmt(end)})'[vt${j}]`);
    vLabel = `vt${j}`;
  }

  fc.push(`[acat]volume=${fmt(tl.clipVolume ?? 1)}[aclip]`);
  let aLabel = "aclip";
  if (tl.music && musicPath) {
    const m = tl.music;
    const idx = input++;
    args.push("-stream_loop", "-1", "-i", musicPath);
    const off = m.offset ?? 0;
    const fi = Math.min(m.fadeIn ?? 0.3, total / 2);
    const fo = Math.min(m.fadeOut ?? 1, total / 2);
    fc.push(
      `[${idx}:a]atrim=start=${fmt(off)}:duration=${fmt(total)},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,` +
      `volume=${fmt(m.volume ?? 0.8)},afade=t=in:st=0:d=${fmt(fi)},afade=t=out:st=${fmt(total - fo)}:d=${fmt(fo)}[mus]`,
    );
    fc.push(`[aclip][mus]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amix]`);
    aLabel = "amix";
  }

  const tmp = join(dir, `${key}.tmp-${process.pid}.mp4`);
  args.push(
    "-filter_complex", fc.join(";"),
    "-map", `[${vLabel}]`, "-map", `[${aLabel}]`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", String(fps),
    "-c:a", "aac", "-b:a", "192k", "-t", fmt(total), "-movflags", "+faststart", tmp,
  );
  const started = performance.now();
  try {
    await exec(args);
    await rename(tmp, out);
  } finally {
    await rm(tmp, { force: true });
  }
  const final = await probe(out);
  log(`rendered ${fmt(final.duration ?? total)}s ${W}x${H} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  return { path: out, duration: final.duration ?? total, cached: false };
}
