import { existsSync } from "node:fs";
import { MODEL_VIEWS, type Media, type MediaKind, type ModelView } from "./types.ts";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"]);
/** 3D models: binary glTF, one self-contained file (what Meshy and most tools export). */
const MODEL_EXT = new Set(["glb"]);

/** What a media file is, by its extension. */
export function kindFromPath(path: string): Exclude<MediaKind, "text"> {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXT.has(ext) ? "image" : AUDIO_EXT.has(ext) ? "audio" : MODEL_EXT.has(ext) ? "model" : "video";
}

/** Where a picture of a 3D model from one side is kept: next to the model, `chair.glb` → `chair.view-front.png`. */
export const modelViewPath = (model: string, view: ModelView) => model.replace(/\.[^./]+$/, `.view-${view}.png`);

/** The pictures of a 3D model that exist next to it. */
export function modelViews(model: string): Partial<Record<ModelView, string>> {
  return Object.fromEntries(MODEL_VIEWS.map((v) => [v, modelViewPath(model, v)] as const).filter(([, p]) => existsSync(p)));
}

export async function exec(cmd: string[]): Promise<string> {
  if (process.env.DEBUG_FFMPEG) console.error(cmd.map((c) => (/[\s;'[\]]/.test(c) ? JSON.stringify(c) : c)).join(" "));
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${err.trim().split("\n").slice(-6).join("\n")}`);
  return out;
}

/** Runs a command and returns stdout bytes (e.g. a PNG piped from ffmpeg). */
export async function execBytes(cmd: string[]): Promise<Uint8Array> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${err.trim().split("\n").slice(-6).join("\n")}`);
  return out;
}

interface ProbeInfo {
  streams?: { codec_type: string; width?: number; height?: number }[];
  format?: { duration?: string };
}

async function ffprobe(path: string): Promise<ProbeInfo> {
  return JSON.parse(await exec([
    "ffprobe", "-v", "error",
    "-show_entries", "stream=codec_type,width,height:format=duration",
    "-of", "json", path,
  ])) as ProbeInfo;
}

export async function probe(path: string): Promise<Media> {
  if (kindFromPath(path) === "model") {
    if (!(await Bun.file(path).exists())) throw new Error(`No such file: ${path}`);
    // a 3D model has no frames of its own; its size is that of its pictures, when it has them
    const views = modelViews(path);
    const front = views.front ?? Object.values(views)[0];
    const size = front ? await probe(front).catch(() => null) : null;
    return { kind: "model", path, width: size?.width ?? 0, height: size?.height ?? 0, ...(front ? { views } : {}) };
  }
  const info = await ffprobe(path);
  const video = info.streams?.find((s) => s.codec_type === "video");
  const hasAudio = info.streams?.some((s) => s.codec_type === "audio") ?? false;
  // by extension first: an mp3 with cover art also has a "video" stream
  if (kindFromPath(path) === "audio" || (!video && hasAudio)) {
    return { kind: "audio", path, width: 0, height: 0, duration: Number(info.format?.duration ?? 0) };
  }
  if (!video?.width || !video.height) throw new Error(`No image, video or audio stream in ${path}`);
  const kind = kindFromPath(path) === "image" ? "image" : "video";
  const media: Media = { kind, path, width: video.width, height: video.height };
  if (kind === "video") {
    media.duration = Number(info.format?.duration ?? 0);
    media.hasAudio = hasAudio;
  }
  return media;
}

/** Lightweight description of any media file (for asset listings). */
export async function describe(path: string): Promise<{ kind: string; width?: number; height?: number; duration?: number }> {
  const m = await probe(path);
  return m.kind === "audio" ? { kind: m.kind, duration: m.duration }
    : m.kind === "model" ? { kind: m.kind, width: m.width, height: m.height }
    : { kind: m.kind, width: m.width, height: m.height, duration: m.duration };
}

/** Raw 16-bit little-endian PCM (what several speech models return) wrapped in a WAV header. */
export function pcmToWav(pcm: Uint8Array, sampleRate = 24000, channels = 1): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const ascii = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  ascii(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); ascii(8, "WAVE");
  ascii(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * channels * 2, true);
  v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  ascii(36, "data"); v.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** File extension for audio bytes, from their magic numbers; null when it looks like headerless PCM. */
export function sniffAudioExt(b: Uint8Array): string | null {
  const tag = String.fromCharCode(...b.slice(0, 4));
  if (tag === "RIFF") return "wav";
  if (tag === "OggS") return "ogg";
  if (tag === "fLaC") return "flac";
  if (tag.startsWith("ID3") || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return "mp3";
  if (String.fromCharCode(...b.slice(4, 8)) === "ftyp") return "m4a";
  return null;
}

/** Apply a -vf filter chain to an image or video; videos are re-encoded to H.264 with audio copied. */
export async function filter(input: Media, vf: string, outPath: string): Promise<void> {
  const args = ["ffmpeg", "-v", "error", "-y", "-i", input.path, "-vf", vf];
  if (input.kind === "image") {
    args.push("-frames:v", "1", "-update", "1");
  } else {
    args.push(
      "-map", "0:v:0", "-map", "0:a?",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
      "-c:a", "copy", "-movflags", "+faststart",
    );
  }
  args.push(outPath);
  await exec(args);
}
