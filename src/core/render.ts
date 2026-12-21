import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonical, sha } from "./engine.ts";
import { exec, probe } from "./ffmpeg.ts";
import { lookFilter } from "./grade.ts";
import type { Clip, Overlay, Project } from "./project.ts";
import { renderTextPng } from "./text.ts";
import { clipTiming, layoutClips } from "./timing.ts";
import type { Media } from "./types.ts";

const RENDER_VERSION = 4;
const fmt = (n: number) => Number(n.toFixed(4)).toString();
const STEREO = "aformat=sample_rates=48000:channel_layouts=stereo";

/** ffmpeg xfade names for the timeline's transitions. */
const XFADE: Record<NonNullable<Clip["transition"]>["type"], string> = {
  crossfade: "fade", "fade-black": "fadeblack", "fade-white": "fadewhite", "slide-left": "slideleft",
  "slide-up": "slideup", "wipe-left": "wipeleft", zoom: "zoomin", blur: "hblur",
};

export interface ResolvedClip {
  id: string;
  node?: string;
  /** Identifies the content (a node's cache key), or "empty" for a placeholder. */
  key: string;
  /** null: nothing to show yet (draft previews draw a placeholder). */
  media: Media | null;
  in: number;
  src: number;
  speed: number;
  /** Seconds on the timeline. */
  len: number;
  at: number;
  /** Seconds this clip overlaps the previous one. */
  overlap: number;
  transition?: NonNullable<Clip["transition"]>["type"];
  volume: number;
  motion?: Clip["motion"];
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

export interface ResolvedOverlay {
  id: string;
  key: string;
  /** null: nothing to show yet (draft previews draw a placeholder). */
  media: Media | null;
  in: number;
  src: number;
  speed: number;
  len: number;
  /** Seconds from the start of the piece. */
  start: number;
  volume: number;
  motion?: Overlay["motion"];
}

/** Overlays that fall inside the piece, cut where the piece ends. */
export function resolveOverlays(
  project: Project, media: Record<string, Media | undefined>, keys: Record<string, string | undefined>, total: number,
  opts: { allowMissing?: boolean; expected?: (o: Overlay) => { kind: string; duration?: number } | null } = {},
): ResolvedOverlay[] {
  const out: ResolvedOverlay[] = [];
  for (const [i, o] of (project.timeline.overlays ?? []).entries()) {
    const m = o.node ? media[o.node] : undefined;
    const name = `overlay ${i + 1}${o.title ? ` (${o.title})` : ""}`;
    if (!m && !opts.allowMissing) throw new Error(o.node ? `${name}: node "${o.node}" has no output yet` : `${name} is empty: add something to it or remove it`);
    if (m?.kind === "audio") throw new Error(`${name}: "${o.node}" is audio; put it on the sound track instead`);
    if (m?.kind === "model") throw new Error(`${name}: "${o.node}" is a 3D model; show it through a 3D → Image node`);
    if (o.start >= total) continue;
    const t = clipTiming(o, m ?? opts.expected?.(o) ?? null);
    const len = Math.min(t.len, total - o.start);
    if (len < 0.1) continue;
    out.push({
      id: o.id, key: (m && o.node && keys[o.node]) || "empty", media: m ?? null, in: t.in, src: Math.min(t.src, len * t.speed),
      speed: t.speed, len, start: o.start, volume: o.volume ?? 0,
      ...(o.motion && m?.kind === "image" ? { motion: o.motion } : {}),
    });
  }
  return out;
}

export interface RenderParts {
  clips: ResolvedClip[];
  /** Pictures laid over the main video. */
  overlays?: ResolvedOverlay[];
  /** Sound-track clips (voiceover etc.), already checked and trimmed. */
  sounds: ResolvedSound[];
  /** Background music file and something that identifies its content (a node's cache key or a file hash). */
  music: { path: string; key: string } | null;
}

/**
 * Turns timeline clips into exact in-points, lengths and start times.
 * `expected`: for clips with no output yet, what they will be (kind and planned length); only
 * used when `allowMissing` is set (draft previews). Otherwise missing clips are an error.
 */
export function resolveClips(
  project: Project, media: Record<string, Media | undefined>, keys: Record<string, string | undefined>,
  opts: { allowMissing?: boolean; expected?: (c: Clip) => { kind: string; duration?: number } | null } = {},
): ResolvedClip[] {
  const timed = project.timeline.clips.map((c, i) => {
    const m = c.node ? media[c.node] : undefined;
    if (!m && !opts.allowMissing) {
      throw new Error(c.node
        ? `clip ${i + 1}: node "${c.node}" has no output yet`
        : `clip ${i + 1}${c.title ? ` (${c.title})` : ""} is empty: add something to it or remove it from the timeline`);
    }
    if (m?.kind === "audio") throw new Error(`clip ${i + 1}: "${c.node}" is audio; put it on the sound track instead`);
    if (m?.kind === "model") throw new Error(`clip ${i + 1}: "${c.node}" is a 3D model; show it through a 3D → Image node`);
    const t = clipTiming(c, m ?? opts.expected?.(c) ?? null);
    if (m?.kind === "video" && t.src < 0.1) {
      throw new Error(`clip ${i + 1} (${c.node}): in=${fmt(t.in)}s out=${fmt(t.in + t.src)}s leaves nothing (clip is ${fmt(m.duration ?? 0)}s)`);
    }
    return { c, m: m ?? null, t };
  });
  const lay = layoutClips(timed.map(({ c, t }) => ({ len: t.len, transition: c.transition })));
  return timed.map(({ c, m, t }, i) => ({
    id: c.id, node: c.node, key: (m && c.node && keys[c.node]) || "empty", media: m,
    in: t.in, src: t.src, speed: t.speed, len: t.len, at: lay.at[i]!, overlap: lay.overlap[i]!,
    ...(lay.overlap[i]! > 0 && c.transition ? { transition: c.transition.type } : {}),
    volume: c.volume ?? 1,
    ...(c.motion && m?.kind === "image" ? { motion: c.motion } : {}),
  }));
}

export const totalLength = (clips: ResolvedClip[]) => (clips.length ? clips.at(-1)!.at + clips.at(-1)!.len : 0);

/** Sound-track clips that fall inside the piece, cut where the piece ends. */
export function resolveSounds(
  project: Project, media: Record<string, Media | undefined>, keys: Record<string, string | undefined>, total: number,
  log: (m: string) => void, opts: { allowMissing?: boolean } = {},
): ResolvedSound[] {
  const out: ResolvedSound[] = [];
  for (const [i, a] of (project.timeline.audio ?? []).entries()) {
    const m = media[a.node];
    if (!m) {
      if (opts.allowMissing) continue;
      throw new Error(`sound ${i + 1}: node "${a.node}" has no output yet`);
    }
    if (m.kind === "image" || (m.kind === "video" && !m.hasAudio)) throw new Error(`sound ${i + 1}: "${a.node}" has no audio`);
    if (a.start >= total) {
      log(`sound ${i + 1} (${a.node}) starts at ${a.start}s, after the piece ends (${fmt(total)}s); skipped`);
      continue;
    }
    const len = m.duration ?? 0;
    const from = a.in ?? 0;
    const duration = Math.min(Math.min(a.out ?? len, len) - from, total - a.start);
    if (duration < 0.05) {
      if (opts.allowMissing) continue;
      throw new Error(`sound ${i + 1} (${a.node}): in=${from}s leaves nothing (it is ${fmt(len)}s long)`);
    }
    out.push({ node: a.node, key: keys[a.node] ?? "", media: m, start: a.start, in: from, duration, volume: a.volume ?? 1 });
  }
  return out;
}

/** atempo only takes 0.5..100 per instance; slower speeds chain two. */
function atempo(speed: number): string {
  if (speed === 1) return "";
  return speed < 0.5 ? `atempo=0.5,atempo=${fmt(speed / 0.5)},` : `atempo=${fmt(speed)},`;
}

/** Slow camera move over a still: zoompan over a 2x upscale so the motion stays smooth. */
function kenBurns(motion: NonNullable<Clip["motion"]>, frames: number, W: number, H: number, fps: number): string {
  const p = `on/${frames}`;
  const cx = "(iw-iw/zoom)/2", cy = "(ih-ih/zoom)/2";
  const z = motion === "zoom-in" ? `1+0.16*${p}` : motion === "zoom-out" ? `1.16-0.16*${p}` : "1.16";
  const x = motion === "pan-left" ? `(iw-iw/zoom)*(1-${p})` : motion === "pan-right" ? `(iw-iw/zoom)*${p}` : cx;
  const y = motion === "pan-up" ? `(ih-ih/zoom)*(1-${p})` : motion === "pan-down" ? `(ih-ih/zoom)*${p}` : cy;
  return `scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W * 2}:${H * 2},` +
    `zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${W}x${H}:fps=${fps}`;
}

export interface RenderOptions {
  /** Quick half-size preview for the editor's player instead of the full-quality export. */
  draft?: boolean;
}

/**
 * Renders the timeline in a single ffmpeg pass: per-clip trim, speed and fit to the output
 * format, cuts and transitions, overlays, the whole video's look, text overlays (pre-rendered
 * PNGs with alpha fades), then the mix of the clips' own sound, the sound track and music
 * (lowered while the sound track plays).
 * Cached by content: an unchanged timeline returns instantly.
 */
export async function renderTimeline(
  root: string, project: Project, parts: RenderParts, log: (m: string) => void, opts: RenderOptions = {},
): Promise<{ path: string; duration: number; cached: boolean }> {
  const { fps } = project.format;
  const scale = opts.draft ? 0.5 : 1;
  const W = Math.round((project.format.width * scale) / 2) * 2;
  const H = Math.round((project.format.height * scale) / 2) * 2;
  const { clips, sounds, music } = parts;
  const overlays = parts.overlays ?? [];
  if (!clips.length) throw new Error("timeline has no clips");
  const total = totalLength(clips);
  const tl = project.timeline;
  // the whole video's look; only part of the key when there is one, so other renders keep their cache
  const look = await lookFilter(root, tl.look, { width: W, height: H });

  const key = sha(canonical({
    v: RENDER_VERSION, W, H, fps, draft: !!opts.draft,
    clips: clips.map((c) => ({ k: c.key, in: c.in, s: c.src, sp: c.speed, l: c.len, ov: c.overlap, t: c.transition ?? "", vol: c.volume, m: c.motion ?? "" })),
    overlays: overlays.map((o) => ({ k: o.key, at: o.start, in: o.in, s: o.src, sp: o.speed, l: o.len, vol: o.volume, m: o.motion ?? "" })),
    texts: tl.texts, clipVolume: tl.clipVolume ?? 1,
    sounds: sounds.map((s) => ({ k: s.key, at: s.start, in: s.in, d: s.duration, v: s.volume })),
    music: tl.music && music ? { ...tl.music, key: music.key } : null,
    ...(look ? { look: look.key } : {}),
  }));
  const dir = join(root, ".cache", "renders");
  const out = join(dir, `${key}.mp4`);
  if (await Bun.file(out).exists()) return { path: out, duration: total, cached: true };
  await mkdir(dir, { recursive: true });

  const args = ["ffmpeg", "-v", "error", "-y"];
  const fc: string[] = [];
  let input = 0;
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=${opts.draft ? "bilinear" : "lanczos"},crop=${W}:${H}`;
  // every stream ends on fps, so they all share the 1/fps timebase that xfade insists on
  const tail = `setsar=1,format=yuv420p,fps=${fps}`;

  clips.forEach((c, i) => {
    const idx = input++;
    const m = c.media;
    if (!m) {
      args.push("-f", "lavfi", "-t", fmt(c.len), "-i", `color=c=0x2a2a2e:s=${W}x${H}:r=${fps}`);
      fc.push(`[${idx}:v]${tail}[v${i}]`);
    } else if (m.kind === "image" && c.motion) {
      args.push("-i", m.path);
      const frames = Math.max(2, Math.ceil(c.len * fps));
      fc.push(`[${idx}:v]${kenBurns(c.motion, frames, W, H, fps)},trim=duration=${fmt(c.len)},${tail}[v${i}]`);
    } else if (m.kind === "image") {
      args.push("-loop", "1", "-framerate", String(fps), "-t", fmt(c.len), "-i", m.path);
      fc.push(`[${idx}:v]${fit},${tail}[v${i}]`);
    } else {
      args.push("-i", m.path);
      const pts = c.speed === 1 ? "PTS-STARTPTS" : `(PTS-STARTPTS)/${fmt(c.speed)}`;
      fc.push(`[${idx}:v]trim=start=${fmt(c.in)}:duration=${fmt(c.src)},setpts=${pts},${fit},${tail},trim=duration=${fmt(c.len)}[v${i}]`);
    }
    if (m?.hasAudio && c.volume > 0) {
      fc.push(
        `[${idx}:a]atrim=start=${fmt(c.in)}:duration=${fmt(c.src)},asetpts=PTS-STARTPTS,${atempo(c.speed)}${STEREO},` +
        `volume=${fmt(c.volume)},apad,atrim=duration=${fmt(c.len)}[a${i}]`,
      );
    } else {
      fc.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmt(c.len)}[a${i}]`);
    }
  });

  // runs of clips joined by hard cuts are concatenated; transitions blend one run into the next
  const runs: { from: number; to: number }[] = [];
  clips.forEach((c, i) => {
    if (i === 0 || c.overlap > 0) runs.push({ from: i, to: i });
    else runs.at(-1)!.to = i;
  });
  const blended = runs.length > 1;
  const runLabels = runs.map((r, j) => {
    const n = r.to - r.from + 1;
    if (n === 1) return { v: `v${r.from}`, a: `a${r.from}` };
    const ins = Array.from({ length: n }, (_, k) => `[v${r.from + k}][a${r.from + k}]`).join("");
    fc.push(`${ins}concat=n=${n}:v=1:a=1[rv${j}][ra${j}]`);
    if (!blended) return { v: `rv${j}`, a: `ra${j}` };
    fc.push(`[rv${j}]fps=${fps}[rvt${j}]`);
    return { v: `rvt${j}`, a: `ra${j}` };
  });
  let vLabel = runLabels[0]!.v;
  let aCat = runLabels[0]!.a;
  let length = clips.slice(runs[0]!.from, runs[0]!.to + 1).reduce((s, c) => s + c.len, 0);
  for (let j = 1; j < runs.length; j++) {
    const first = clips[runs[j]!.from]!;
    const runLen = clips.slice(runs[j]!.from, runs[j]!.to + 1).reduce((s, c) => s + c.len, 0);
    fc.push(`[${vLabel}][${runLabels[j]!.v}]xfade=transition=${XFADE[first.transition ?? "crossfade"]}:duration=${fmt(first.overlap)}:offset=${fmt(length - first.overlap)}[xv${j}]`);
    fc.push(`[${aCat}][${runLabels[j]!.a}]acrossfade=d=${fmt(first.overlap)}:c1=tri:c2=tri[xa${j}]`);
    vLabel = `xv${j}`;
    aCat = `xa${j}`;
    length += runLen - first.overlap;
  }

  // pictures laid over the main video: each is shifted to its start time and shown only while it lasts
  const overlaySound: string[] = [];
  overlays.forEach((o, k) => {
    const idx = input++;
    const m = o.media;
    const shift = `setpts=PTS+${fmt(o.start)}/TB`;
    if (!m) {
      args.push("-f", "lavfi", "-t", fmt(o.len), "-i", `color=c=0x3c3c44:s=${W}x${H}:r=${fps}`);
      fc.push(`[${idx}:v]${tail},${shift}[ov${k}]`);
    } else if (m.kind === "image" && o.motion) {
      args.push("-i", m.path);
      fc.push(`[${idx}:v]${kenBurns(o.motion, Math.max(2, Math.ceil(o.len * fps)), W, H, fps)},trim=duration=${fmt(o.len)},${tail},${shift}[ov${k}]`);
    } else if (m.kind === "image") {
      args.push("-loop", "1", "-framerate", String(fps), "-t", fmt(o.len), "-i", m.path);
      fc.push(`[${idx}:v]${fit},${tail},${shift}[ov${k}]`);
    } else {
      args.push("-i", m.path);
      const pts = o.speed === 1 ? "PTS-STARTPTS" : `(PTS-STARTPTS)/${fmt(o.speed)}`;
      fc.push(`[${idx}:v]trim=start=${fmt(o.in)}:duration=${fmt(o.src)},setpts=${pts},${fit},${tail},trim=duration=${fmt(o.len)},${shift}[ov${k}]`);
    }
    fc.push(`[${vLabel}][ov${k}]overlay=0:0:enable='between(t,${fmt(o.start)},${fmt(o.start + o.len)})':eof_action=pass[vo${k}]`);
    vLabel = `vo${k}`;
    if (m?.hasAudio && o.volume > 0) {
      fc.push(
        `[${idx}:a]atrim=start=${fmt(o.in)}:duration=${fmt(o.src)},asetpts=PTS-STARTPTS,${atempo(o.speed)}${STEREO},` +
        `volume=${fmt(o.volume)},adelay=${Math.round(o.start * 1000)}:all=1[oa${k}]`,
      );
      overlaySound.push(`oa${k}`);
    }
  });

  // the look of the whole video goes over everything but the texts, so titles stay clean
  if (look) {
    fc.push(`[${vLabel}]${look.vf}[vlook]`);
    vLabel = "vlook";
  }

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
  fc.push(`[${aCat}]volume=${fmt(tl.clipVolume ?? 1)}[aclip]`);
  const mix = ["aclip", ...overlaySound];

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
    const clipsHeard = clips.some((c) => c.media?.hasAudio && c.volume > 0) && (tl.clipVolume ?? 1) > 0;
    if ((voice || clipsHeard) && (m.duck ?? true)) {
      // whatever is said (a clip's own sound, the sound track) both plays and steers a compressor
      // on the music, so the music dips while someone is talking
      const keys: string[] = [];
      if (clipsHeard) {
        fc.push("[aclip]asplit=2[aclipMix][aclipKey]");
        mix[0] = "aclipMix";
        keys.push("aclipKey");
      }
      if (voice) {
        fc.push(`[${voice}]asplit=2[voiceMix][voiceKey]`);
        voice = "voiceMix";
        keys.push("voiceKey");
      }
      let key = keys[0]!;
      if (keys.length > 1) {
        fc.push(`${keys.map((k) => `[${k}]`).join("")}amix=inputs=${keys.length}:duration=longest:dropout_transition=0:normalize=0[duckKey]`);
        key = "duckKey";
      }
      fc.push(`[${key}]apad=whole_dur=${fmt(total)}[duckKeyPad]`);
      fc.push("[mus][duckKeyPad]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[musDuck]");
      musicLabel = "musDuck";
    }
  }
  if (voice) mix.push(voice);
  if (musicLabel) mix.push(musicLabel);
  let aLabel = mix[0]!;
  if (mix.length > 1) {
    fc.push(`${mix.map((l) => `[${l}]`).join("")}amix=inputs=${mix.length}:duration=first:dropout_transition=0:normalize=0[amix]`);
    aLabel = "amix";
  }

  const tmp = join(dir, `${key}.tmp-${process.pid}.mp4`);
  args.push(
    "-filter_complex", fc.join(";"),
    "-map", `[${vLabel}]`, "-map", `[${aLabel}]`,
    "-c:v", "libx264", "-preset", opts.draft ? "ultrafast" : "veryfast", "-crf", opts.draft ? "28" : "18",
    "-pix_fmt", "yuv420p", "-r", String(fps),
    "-c:a", "aac", "-b:a", opts.draft ? "128k" : "192k", "-t", fmt(total), "-movflags", "+faststart", tmp,
  );
  const started = performance.now();
  try {
    await exec(args);
    await rename(tmp, out);
  } finally {
    await rm(tmp, { force: true });
  }
  const final = await probe(out);
  if (!opts.draft) log(`rendered ${fmt(final.duration ?? total)}s ${W}x${H} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  return { path: out, duration: final.duration ?? total, cached: false };
}
