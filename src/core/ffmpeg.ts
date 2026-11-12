import type { Media, MediaKind } from "./types.ts";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"]);

export function kindFromPath(path: string): MediaKind | "audio" {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXT.has(ext) ? "image" : AUDIO_EXT.has(ext) ? "audio" : "video";
}

export async function exec(cmd: string[]): Promise<string> {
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
  const info = await ffprobe(path);
  const video = info.streams?.find((s) => s.codec_type === "video");
  if (!video?.width || !video.height) throw new Error(`No image/video stream in ${path}`);
  const kind = kindFromPath(path) === "image" ? "image" : "video";
  const media: Media = { kind, path, width: video.width, height: video.height };
  if (kind === "video") {
    media.duration = Number(info.format?.duration ?? 0);
    media.hasAudio = info.streams?.some((s) => s.codec_type === "audio") ?? false;
  }
  return media;
}

/** Lightweight description of any media file, including audio (for asset listings). */
export async function describe(path: string): Promise<{ kind: string; width?: number; height?: number; duration?: number }> {
  const kind = kindFromPath(path);
  if (kind !== "audio") {
    const m = await probe(path);
    return { kind: m.kind, width: m.width, height: m.height, duration: m.duration };
  }
  const info = await ffprobe(path);
  return { kind, duration: Number(info.format?.duration ?? 0) };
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
