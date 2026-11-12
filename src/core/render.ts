import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonical, sha } from "./engine.ts";
import { exec, probe } from "./ffmpeg.ts";
import type { Project } from "./project.ts";
import { renderTextPng } from "./text.ts";
import type { Media } from "./types.ts";

const RENDER_VERSION = 2;
const fmt = (n: number) => Number(n.toFixed(4)).toString();
const STEREO = "aformat=sample_rates=48000:channel_layouts=stereo";

export interface ResolvedClip {
  node: string;
  key: string;
  media: Media;
  in: number;
  duration: number;
}

export interface ResolvedSound {
  node: string;
  key: string;
  media: Media;
  start: number;
  in: number;
  duration: number;
  volume: number;
}

export interface RenderParts {
  clips: ResolvedClip[];
  /** Sound-track clips (voiceover etc.), already checked and trimmed. */
  sounds: ResolvedSound[];
  /** Background music file and something that identifies its content (a node's cache key or a file hash). */
  music: { path: string; key: string } | null;
}

/** Turns timeline clips into exact in-points and durations; throws on impossible trims. */
export function resolveClips(project: Project, media: Record<string, Media>, keys: Record<string, string>): ResolvedClip[] {
  return project.timeline.clips.map((c, i) => {
    const m = media[c.node];
    if (!m) throw new Error(`clip ${i + 1}: node "${c.node}" has no output`);
    if (m.kind === "audio") throw new Error(`clip ${i + 1}: "${c.node}" is audio; put it on the sound track instead`);
    if (m.kind === "image") return { node: c.node, key: keys[c.node]!, media: m, in: 0, duration: c.duration ?? 3 };
    const len = m.duration ?? 0;
    const start = c.in ?? 0;
    const end = Math.min(c.out ?? len, len);
    if (end - start < 0.1) throw new Error(`clip ${i + 1} (${c.node}): in=${start}s out=${end}s leaves nothing (clip is ${fmt(len)}s)`);
    return { node: c.node, key: keys[c.node]!, media: m, in: start, duration: end - start };
  });
}

/** Sound-track clips that fall inside the piece, cut where the piece ends. */
export function resolveSounds(
  project: Project, media: Record<string, Media>, keys: Record<string, string>, total: number, log: (m: string) => void,
): ResolvedSound[] {
  const out: ResolvedSound[] = [];
  for (const [i, a] of (project.timeline.audio ?? []).entries()) {
    const m = media[a.node];
    if (!m) throw new Error(`sound ${i + 1}: node "${a.node}" has no output`);
    if (m.kind === "image" || (m.kind === "video" && !m.hasAudio)) throw new Error(`sound ${i + 1}: "${a.node}" has no audio`);
    if (a.start >= total) {
      log(`sound ${i + 1} (${a.node}) starts at ${a.start}s, after the piece ends (${fmt(total)}s); skipped`);
      continue;
    }
    const len = m.duration ?? 0;
    const from = a.in ?? 0;
    const duration = Math.min(Math.min(a.out ?? len, len) - from, total - a.start);
    if (duration < 0.05) throw new Error(`sound ${i + 1} (${a.node}): in=${from}s leaves nothing (it is ${fmt(len)}s long)`);
    out.push({ node: a.node, key: keys[a.node]!, media: m, start: a.start, in: from, duration, volume: a.volume ?? 1 });
  }
  return out;
}

/**
 * Renders the timeline in a single ffmpeg pass: per-clip trim + fit to the output format,
 * concat, text overlays (pre-rendered PNGs with alpha fades), then the mix of the clips' own
 * sound, the sound track and music (lowered while the sound track plays).
 * Cached by content: an unchanged timeline returns instantly.
 */
export async function renderTimeline(
  root: string, project: Project, parts: RenderParts, log: (m: string) => void,
): Promise<{ path: string; duration: number; cached: boolean }> {
  const { width: W, height: H, fps } = project.format;
  const { clips, sounds, music } = parts;
  if (!clips.length) throw new Error("timeline has no clips");
  const total = clips.reduce((s, c) => s + c.duration, 0);
  const tl = project.timeline;

  const key = sha(canonical({
    v: RENDER_VERSION, format: project.format,
    clips: clips.map((c) => ({ k: c.key, in: c.in, d: c.duration })),
    texts: tl.texts, clipVolume: tl.clipVolume ?? 1,
    sounds: sounds.map((s) => ({ k: s.key, at: s.start, in: s.in, d: s.duration, v: s.volume })),
    music: tl.music && music ? { ...tl.music, key: music.key } : null,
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
      fc.push(`[${idx}:a]atrim=start=${fmt(c.in)}:duration=${fmt(c.duration)},asetpts=PTS-STARTPTS,${STEREO},apad,atrim=duration=${fmt(c.duration)}[a${i}]`);
    } else {
      fc.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmt(c.duration)}[a${i}]`);
    }
  });
  fc.push(`${clips.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${clips.length}:v=1:a=1[vcat][acat]`);

  let vLabel = "vcat";
  for (const [j, t] of tl.texts.entries()) {
    if (t.start >= total) {
      log(`text ${j + 1} starts at ${t.start}s, after the piece ends (${fmt(total)}s); skipped`);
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

  // ---- sound: clips' own audio, then the sound track, then music
  fc.push(`[acat]volume=${fmt(tl.clipVolume ?? 1)}[aclip]`);
  const mix = ["aclip"];

  let voice: string | null = null;
  sounds.forEach((s, k) => {
    const idx = input++;
    args.push("-i", s.media.path);
    fc.push(
      `[${idx}:a]atrim=start=${fmt(s.in)}:duration=${fmt(s.duration)},asetpts=PTS-STARTPTS,${STEREO},` +
      `volume=${fmt(s.volume)},adelay=${Math.round(s.start * 1000)}:all=1[s${k}]`,
    );
  });
  if (sounds.length === 1) voice = "s0";
  else if (sounds.length > 1) {
    fc.push(`${sounds.map((_, k) => `[s${k}]`).join("")}amix=inputs=${sounds.length}:duration=longest:dropout_transition=0:normalize=0[voice]`);
    voice = "voice";
  }

  let musicLabel: string | null = null;
  if (tl.music && music) {
    const m = tl.music;
    const idx = input++;
    args.push("-stream_loop", "-1", "-i", music.path);
    const off = m.offset ?? 0;
    const fi = Math.min(m.fadeIn ?? 0.3, total / 2);
    const fo = Math.min(m.fadeOut ?? 1, total / 2);
    fc.push(
      `[${idx}:a]atrim=start=${fmt(off)}:duration=${fmt(total)},asetpts=PTS-STARTPTS,${STEREO},` +
      `volume=${fmt(m.volume ?? 0.8)},afade=t=in:st=0:d=${fmt(fi)},afade=t=out:st=${fmt(total - fo)}:d=${fmt(fo)}[mus]`,
    );
    musicLabel = "mus";
    if (voice && (m.duck ?? true)) {
      // the voice both plays and steers a compressor on the music, so the music dips under speech
      fc.push(`[${voice}]asplit=2[voiceMix][voiceKey]`);
      fc.push(`[voiceKey]apad=whole_dur=${fmt(total)}[voiceKeyPad]`);
      fc.push(`[mus][voiceKeyPad]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[musDuck]`);
      voice = "voiceMix";
      musicLabel = "musDuck";
    }
  }
  if (voice) mix.push(voice);
  if (musicLabel) mix.push(musicLabel);
  let aLabel = "aclip";
  if (mix.length > 1) {
    fc.push(`${mix.map((l) => `[${l}]`).join("")}amix=inputs=${mix.length}:duration=first:dropout_transition=0:normalize=0[amix]`);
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
