import { z } from "zod";
import { exec, probe } from "../core/ffmpeg.ts";
import type { Media, NodeContext, NodeDef } from "../core/types.ts";
import { falConnected, falUpload, falVideo } from "../providers/fal.ts";
import { runVideoJob } from "./video-job.ts";

/**
 * A rough 3D blockout (a Blender render of grey boxes and a mannequin, a phone video of toys, a game
 * capture) → a finished shot with the same camera, staging and motion. The blockout says where things
 * are and how the camera moves, which a prompt can't; the pictures and words say what they look like.
 * All engines run on fal.ai.
 */

const ENGINES = {
  /** Made for Blender previs: lays out the scene and camera from the render, the look from references. */
  "h3-max-3d": {
    name: "MiniMax H3 Max 3D to Video", endpoint: "minimax/h3-max/3d-to-video",
    resolutions: ["480p", "720p", "1080p"], seconds: [1, 15], startImage: false, references: 10,
  },
  /** LTX 2.3 with Lightricks' render-to-real adapter: cheapest, keeps the render's motion most exactly. */
  "ltx-render-to-real": {
    name: "LTX 2.3 Render to Real", endpoint: "fal-ai/ltx-2.3-quality/render-to-real",
    resolutions: ["480p", "720p"], seconds: [1, 15], startImage: true, references: 0,
  },
  /** Kling 4.0's video editing: follows reference pictures of a character or place most closely. */
  "kling-4-edit": {
    name: "Kling 4.0 Video Edit", endpoint: "kling/v4/video-to-video/edit",
    resolutions: ["720p", "1080p"], seconds: [3, 30], startImage: true, references: 9,
  },
  "kling-4-flash-edit": {
    name: "Kling 4.0 Flash Video Edit", endpoint: "kling/v4/flash/video-to-video",
    resolutions: ["720p"], seconds: [3, 20], startImage: false, references: 10,
  },
} as const;
type Engine = keyof typeof ENGINES;

const REFS = ["ref1", "ref2", "ref3", "ref4"] as const;

const Params = z.object({
  engine: z.enum(Object.keys(ENGINES) as [Engine, ...Engine[]]).optional().describe(
    "h3-max-3d (default; made for Blender previs, ~$0.08/s at 720p, up to 15 s, takes reference pictures), " +
    "ltx-render-to-real (cheapest, ~$0.05/s at 720p, keeps the motion most exactly, takes a start image but no references; 720p up to 6 s, 480p up to 15 s), " +
    "kling-4-edit (follows reference pictures of a character most closely, ~$0.19/s at 720p, 3-30 s), " +
    "kling-4-flash-edit (cheaper Kling, ~$0.13/s, 720p only, 3-20 s)"),
  prompt: z.string().max(2500).optional().describe(
    "what the finished shot looks like: who each figure is and wears, the place, materials, light, lens and film look. " +
    "Say what the blockout's stand-ins are (\"the grey mannequin is a woman in a red raincoat\") and which way each faces and moves (\"she walks toward the camera\"): a faceless mannequin is easily read backwards. Kling: refer to the pictures as @Image1, @Image2…"),
  resolution: z.enum(["480p", "720p", "1080p"]).optional().describe("default 720p; h3 does 480p/720p(768P)/1080p, ltx 480p/720p, kling-4-edit 720p/1080p, flash 720p"),
  intensity: z.enum(["light", "strong", "strong-v2"]).optional().describe("ltx only: how far from the render's look to go (default strong-v2; light keeps more of the render)"),
  sound: z.boolean().optional().describe("ltx only: also make sound (default off)"),
  seed: z.number().int().min(0).optional(),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

export type BlockoutParams = z.infer<typeof Params>;

/** H3's native sizes are 480P, 768P and 1080P. */
const H3_RES: Record<string, string> = { "480p": "480P", "720p": "768P", "1080p": "1080P" };
const H3_PER_SECOND: Record<string, number> = { "480p": 0.05, "720p": 0.08, "1080p": 0.16 };
/** fal: each request includes 4,096 reference tokens; beyond that $0.02 per 1,000. ~1,000 tokens a picture is our guess. */
const H3_REF_TOKENS = 1000;
const KLING_PER_SECOND: Record<string, number> = { "720p": 0.094, "1080p": 0.141 };
const KLING_FLASH_PER_SECOND = 0.063;
const LTX_PER_MEGAPIXEL = 0.0024075;
/** LTX makes 8n+1 frames at 24 fps, and caps resolution × frames: about 6 s at 720p and 15 s at 480p. */
const LTX_MAX_FRAMES: Record<string, number> = { "480p": 361, "720p": 145 };

const resolutionOf = (p: BlockoutParams) => p.resolution ?? "720p";
const engineOf = (p: BlockoutParams): Engine => p.engine ?? "h3-max-3d";

function ltxFrames(seconds: number, resolution: string): number {
  return Math.min(LTX_MAX_FRAMES[resolution] ?? 145, Math.max(9, Math.floor((seconds * 24) / 8) * 8 + 1));
}

/** LTX keeps the source's shape with the short side at the resolution. */
function ltxSize(src: { width: number; height: number }, resolution: string): [number, number] {
  const short = resolution === "480p" ? 480 : 720;
  const ratio = Math.max(src.width, src.height) / Math.max(1, Math.min(src.width, src.height));
  const long = Math.round((short * ratio) / 32) * 32;
  return src.width >= src.height ? [long, short] : [short, long];
}

/** What fal charges for this engine on a blockout this long. */
export function blockoutCost(p: BlockoutParams, src: { width: number; height: number; duration: number }, references = 0): number {
  const res = resolutionOf(p);
  switch (engineOf(p)) {
    case "h3-max-3d":
      return src.duration * (H3_PER_SECOND[res] ?? 0.08) + Math.max(0, references * H3_REF_TOKENS - 4096) * 0.02 / 1000;
    case "ltx-render-to-real": {
      const [w, h] = ltxSize(src, res);
      return Math.ceil((w * h * ltxFrames(src.duration, res)) / 1e6) * LTX_PER_MEGAPIXEL;
    }
    // billed on input + output seconds (at least twice the output); the output is as long as the input
    case "kling-4-edit":
      return 2 * src.duration * (KLING_PER_SECOND[res] ?? 0.094);
    case "kling-4-flash-edit":
      return 2 * src.duration * KLING_FLASH_PER_SECOND;
  }
}

const KLING_LEAD =
  "@Video1 is a rough 3D blockout: grey stand-ins and flat-colored boxes. Remake it as a finished live-action shot. " +
  "Keep its camera move, framing, staging, timing and every figure's motion exactly; replace the stand-ins and blocks with real people, " +
  "materials and light.";
const DEFAULT_LOOK = "A photoreal live-action shot with natural skin, real materials and believable light.";

/**
 * The blockout as a video the engine accepts: Kling wants at least 700 px on each side and 24 fps or
 * more; everything goes up as H.264 so an odd render codec can't be refused.
 */
async function prepare(video: Media, engine: Engine, ctx: NodeContext): Promise<string> {
  const kling = engine.startsWith("kling");
  const small = kling && Math.min(video.width, video.height) < 720;
  const ok = /\.mp4$/i.test(video.path) && !small;
  if (ok && !kling) return video.path;
  const out = ctx.tmpPath("mp4");
  const scale = small ? (video.width < video.height ? "scale=720:-2:flags=lanczos," : "scale=-2:720:flags=lanczos,") : "";
  await exec(["ffmpeg", "-v", "error", "-y", "-i", video.path, "-vf", `${scale}fps=24,format=yuv420p`, "-an", "-c:v", "libx264", "-crf", "16", "-preset", "fast", out]);
  if (small) ctx.log(`blockout scaled up to a 720 px short side for ${ENGINES[engine].name}`);
  return out;
}

/** LTX rounds its size to its own grid (704x1152 for 9:16): cut the result back to the blockout's shape. */
async function keepShape(result: Media, src: Media, ctx: NodeContext): Promise<Media> {
  const want = src.width / src.height;
  if (Math.abs(result.width / result.height - want) / want < 0.01) return result;
  const wide = result.width / result.height > want;
  const w = Math.floor((wide ? result.height * want : result.width) / 2) * 2;
  const h = Math.floor((wide ? result.height : result.width / want) / 2) * 2;
  const out = ctx.tmpPath("mp4");
  await exec(["ffmpeg", "-v", "error", "-y", "-i", result.path, "-vf", `crop=${w}:${h}`, "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-c:a", "copy", out]);
  ctx.log(`cropped from ${result.width}x${result.height} to ${w}x${h}, the blockout's shape`);
  return probe(out);
}

export const blockout: NodeDef<BlockoutParams> = {
  type: "video.blockout",
  title: "Blockout → Video",
  group: "video",
  hint: "Turn a rough 3D blockout (grey boxes and a mannequin) into a finished shot with the same camera and moves.",
  description:
    "Blockout video → finished video with the same camera move, framing, staging and motion. The blockout is a rough render " +
    "(Blender grey-box, a mannequin, flat-colored blocks; see scene.blender) and says where everything is and how the camera " +
    "moves; the prompt, an optional finished first frame and reference pictures (a character's front view, a place, a style) say " +
    "what it all looks like. Make the first frame with image.generate from video.frame(first) of the blockout plus the character, " +
    "then connect it as firstFrame: that fixes the look the strongest. Engines (fal.ai): h3-max-3d (default, made for previs, " +
    "references), ltx-render-to-real (cheapest, most faithful motion, first frame only), kling-4-edit / kling-4-flash-edit " +
    "(follow character pictures closely; write @Image1.. in the prompt). Output is as long as the blockout. Paid; a few minutes.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["video", "image", "text"], gives: ["video"] },
  textParams: ["prompt"],
  output: () => "video",
  sound: (p) => engineOf(p) === "ltx-render-to-real" && !!p.sound,
  inputs: {
    media: { kind: "video", label: "Blockout", description: "the rough 3D render whose camera, staging and motion are kept" },
    firstFrame: { kind: "image", optional: true, label: "Finished first frame", description: "the blockout's first frame already made photoreal (ltx and kling-4-edit open on it; h3 and flash use it as a reference)" },
    ...Object.fromEntries(REFS.map((r, i) => [r, {
      kind: "image" as const, optional: true, more: i > 0, label: `Reference ${i + 1}`,
      description: "a character (front view), a place, a prop or a style the shot should look like",
    }])),
  },
  params: Params,

  validate(p, inputs, running) {
    const e = ENGINES[engineOf(p)];
    const res = resolutionOf(p);
    if (!(e.resolutions as readonly string[]).includes(res)) throw new Error(`${e.name} makes ${e.resolutions.join(" or ")}, not ${res}.`);
    if (p.intensity && engineOf(p) !== "ltx-render-to-real") throw new Error("intensity is only for ltx-render-to-real.");
    if (running && !falConnected()) throw new Error("Blockout → Video runs on fal.ai, which isn't connected. Add the fal.ai key in Settings.");
    if (running && !inputs.media) throw new Error("Connect the blockout video.");
  },

  estimateCost(p, inputs) {
    const v = inputs?.media;
    if (!v?.duration) return null;
    const refs = REFS.filter((r) => inputs?.[r]).length + (inputs?.firstFrame ? 1 : 0);
    return blockoutCost(p, { width: v.width, height: v.height, duration: v.duration }, refs);
  },

  async run(p, inputs, ctx) {
    const video = inputs.media;
    if (!video || video.kind !== "video") throw new Error("Connect the blockout video.");
    const engine = engineOf(p);
    const e = ENGINES[engine];
    const res = resolutionOf(p);
    const seconds = video.duration ?? 0;
    const [min, max] = e.seconds;
    if (seconds < min || seconds > max) throw new Error(`${e.name} takes a blockout of ${min} to ${max} s; this one is ${seconds.toFixed(1)} s.`);
    if (engine === "ltx-render-to-real" && res === "720p" && seconds > 6.1) {
      throw new Error(`LTX makes at most about 6 s at 720p; this blockout is ${seconds.toFixed(1)} s. Use 480p (up to 15 s) or another engine.`);
    }
    const refs = REFS.map((r) => inputs[r]).filter((m): m is Media => !!m);
    const first = inputs.firstFrame;
    if (refs.length && !e.references) ctx.log(`warning: ${e.name} takes no reference pictures; ${refs.length} ignored (connect a finished first frame instead)`);

    const cost = blockoutCost(p, { width: video.width, height: video.height, duration: seconds }, refs.length + (first ? 1 : 0));
    ctx.log(`${e.name}: ${seconds.toFixed(1)} s at ${res}${first ? ", with a finished first frame" : ""}${refs.length ? `, ${refs.length} reference${refs.length > 1 ? "s" : ""}` : ""}`);

    const result = await runVideoJob(e.name, ctx, falVideo(e.endpoint, async () => {
      const videoUrl = await falUpload(await prepare(video, engine, ctx));
      const pics = async (ms: Media[]) => Promise.all(ms.map((m) => falUpload(m.path)));
      const prompt = p.prompt?.trim();
      const input: Record<string, unknown> = {};
      switch (engine) {
        case "h3-max-3d": {
          const refUrls = await pics([...(first ? [first] : []), ...refs]);
          Object.assign(input, { video_url: videoUrl, resolution: H3_RES[res] });
          if (refUrls.length) input.reference_image_urls = refUrls;
          if (prompt) input.prompt = prompt;
          break;
        }
        case "ltx-render-to-real": {
          const frames = ltxFrames(seconds, res);
          if (frames / 24 < seconds - 0.2) ctx.log(`LTX makes ${frames} frames (${(frames / 24).toFixed(1)} s) of this ${seconds.toFixed(1)} s blockout`);
          Object.assign(input, {
            video_url: videoUrl, resolution: res, num_frames: frames, frames_per_second: 24,
            intensity: p.intensity ?? "strong-v2", generate_audio: !!p.sound, video_quality: "high",
            prompt: `3DREAL. ${prompt || DEFAULT_LOOK}`,
          });
          if (first) input.image_url = (await pics([first]))[0];
          break;
        }
        case "kling-4-edit":
        case "kling-4-flash-edit": {
          const full = prompt ? (prompt.includes("@Video1") ? prompt : `${KLING_LEAD} ${prompt}`) : `${KLING_LEAD} ${DEFAULT_LOOK}`;
          Object.assign(input, { video_url: videoUrl, prompt: full, keep_audio: false });
          if (engine === "kling-4-edit") input.resolution = res;
          // Flash can't open on a frame, so the finished first frame goes in as the first reference
          const asRefs = first && !e.startImage ? [first, ...refs] : refs;
          if (asRefs.length) input.image_urls = await pics(asRefs.slice(0, e.references));
          if (first && e.startImage) input.start_image_url = (await pics([first]))[0];
          break;
        }
      }
      if (p.seed !== undefined && engine === "ltx-render-to-real") input.seed = p.seed;
      return input;
    }, () => cost));
    return keepShape(result, video, ctx);
  },
};
