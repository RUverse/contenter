import { resolve } from "node:path";
import { z } from "zod";
import { exec, filter, kindFromPath, probe } from "../core/ffmpeg.ts";
import type { NodeDef } from "../core/types.ts";

// ------------------------------------------------------------------ media.load

const LoadParams = z.object({
  path: z.string().describe("image, video or audio file, relative to the project root (usually assets/<file>). Empty = a slot the user fills in the editor"),
  expects: z.enum(["image", "video", "audio"]).optional().describe("what an empty slot is waiting for"),
  label: z.string().max(60).optional().describe('what the slot is for, e.g. "Product photo"'),
}).strict();

const hashes = new Map<string, Promise<string>>();

export const load: NodeDef<z.infer<typeof LoadParams>> = {
  type: "media.load",
  title: "Your media",
  group: "media",
  hint: "A photo, video or sound of your own.",
  description: "Loads an image, video or audio file from disk (see list_assets). Starting point for most graphs.",
  category: "source",
  version: 1,
  io: { takes: [], gives: ["image", "video", "audio"] },
  output: ({ path, expects }) => (path ? kindFromPath(path) : expects ?? null),
  inputs: {},
  params: LoadParams,
  cache: false,
  async identity({ path, label }) {
    if (!path) throw new Error(`${label ?? "This media slot"} is empty: choose a file for it first.`);
    const f = Bun.file(resolve(path));
    if (!(await f.exists())) throw new Error(`file not found: ${path}`);
    // hash once per version of the file: projects are re-read often, and videos are large
    const stamp = `${resolve(path)}|${f.size}|${f.lastModified}`;
    let hash = hashes.get(stamp);
    if (!hash) {
      hash = f.arrayBuffer().then((b) => new Bun.CryptoHasher("sha256").update(b).digest("hex"));
      hashes.set(stamp, hash);
    }
    return hash;
  },
  run: async ({ path }) => probe(resolve(path)),
};

// ------------------------------------------------------------------ media.fit

const anchors = ["center", "top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"] as const;
type Anchor = (typeof anchors)[number];
const evenInt = z.number().int().positive().refine((n) => n % 2 === 0, "must be even");

const FitParams = z.object({
  crop: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().positive(), h: z.number().int().positive() })
    .strict().optional().describe("optional source region in pixels, cut out before fitting"),
  width: evenInt.describe("output width in px"),
  height: evenInt.describe("output height in px"),
  mode: z.enum(["cover", "contain"]).optional()
    .describe("cover (default) fills the frame and cuts overflow; contain fits inside and pads with background"),
  anchor: z.enum(anchors).optional().describe("which part survives (cover) or where content sits (contain). default center"),
  background: z.string().optional().describe('pad color for contain, e.g. "white" or "#fefefe" (default black)'),
}).strict();

function anchorFactor(anchor: Anchor, axis: "x" | "y"): string {
  if ((axis === "x" ? /left/ : /top/).test(anchor)) return "0";
  if ((axis === "x" ? /right/ : /bottom/).test(anchor)) return "1";
  return "0.5";
}

export const fit: NodeDef<z.infer<typeof FitParams>> = {
  type: "media.fit",
  title: "Crop & resize",
  group: "tools",
  hint: "Make it an exact shape: vertical, square or wide.",
  description:
    "Crops, scales and pads an image or video to an exact size. Use it to make 9:16 first frames from any image " +
    "(e.g. 720x1280), to letterbox a 9:16 frame into 16:9 for 16:9-only video models, or to crop a model's output back.",
  category: "filter",
  version: 1,
  io: { takes: [["image", "video"]], gives: "same" },
  output: (_p, inputs) => inputs.media ?? null,
  inputs: { media: { kind: ["image", "video"], label: "Image or video" } },
  params: FitParams,
  async run(p, { media }, ctx) {
    const src = media!;
    const steps: string[] = [];
    if (p.crop) {
      const { x, y, w, h } = p.crop;
      if (x + w > src.width || y + h > src.height) {
        throw new Error(`crop ${w}x${h}+${x}+${y} is outside the ${src.width}x${src.height} source`);
      }
      steps.push(`crop=${w}:${h}:${x}:${y}:exact=1`);
    }
    const anchor = p.anchor ?? "center";
    const ax = anchorFactor(anchor, "x");
    const ay = anchorFactor(anchor, "y");
    const W = p.width, H = p.height;
    if ((p.mode ?? "cover") === "cover") {
      steps.push(
        `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${W}:${H}:(iw-${W})*${ax}:(ih-${H})*${ay}:exact=1`,
      );
    } else {
      steps.push(
        `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos`,
        `pad=${W}:${H}:(ow-iw)*${ax}:(oh-ih)*${ay}:color=${p.background ?? "black"}`,
      );
    }
    steps.push("setsar=1");
    const out = ctx.tmpPath(src.kind === "image" ? "png" : "mp4");
    await filter(src, steps.join(","), out);
    return probe(out);
  },
};

// ------------------------------------------------------------------ media.adjust

const curvePresets = [
  "lighter", "darker", "increase_contrast", "linear_contrast", "medium_contrast", "strong_contrast",
  "vintage", "cross_process", "color_negative", "negative",
] as const;

const AdjustParams = z.object({
  brightness: z.number().min(-1).max(1).optional().describe("-1..1, default 0"),
  contrast: z.number().min(0).max(3).optional().describe("0..3, default 1"),
  saturation: z.number().min(0).max(3).optional().describe("0..3, default 1 (0 = black and white)"),
  gamma: z.number().min(0.1).max(10).optional().describe("0.1..10, default 1"),
  curves: z.enum(curvePresets).optional().describe("optional tone-curve preset applied after the adjustments"),
}).strict();

export const adjust: NodeDef<z.infer<typeof AdjustParams>> = {
  type: "media.adjust",
  title: "Adjust colors",
  group: "tools",
  hint: "Brightness, contrast, saturation and looks.",
  description: "Brightness, contrast, saturation, gamma and tone-curve presets for an image or video. Free and local.",
  category: "filter",
  version: 1,
  io: { takes: [["image", "video"]], gives: "same" },
  output: (_p, inputs) => inputs.media ?? null,
  inputs: { media: { kind: ["image", "video"], label: "Image or video" } },
  params: AdjustParams,
  async run(p, { media }, ctx) {
    const src = media!;
    const steps = [
      `eq=brightness=${p.brightness ?? 0}:contrast=${p.contrast ?? 1}:saturation=${p.saturation ?? 1}:gamma=${p.gamma ?? 1}`,
    ];
    if (p.curves) steps.push(`curves=preset=${p.curves}`);
    const out = ctx.tmpPath(src.kind === "image" ? "png" : "mp4");
    await filter(src, steps.join(","), out);
    return probe(out);
  },
};

// ------------------------------------------------------------------ video.frame

const FrameParams = z.object({
  at: z.enum(["first", "last", "time"]).optional().describe("which frame: the last one (default), the first one, or the one at `time`"),
  time: z.number().min(0).optional().describe("seconds into the video, when at = time"),
}).strict();

export const frame: NodeDef<z.infer<typeof FrameParams>> = {
  type: "video.frame",
  title: "Grab frame",
  group: "tools",
  hint: "One still picture from a video. Use the last frame to start the next clip where this one ends.",
  description:
    "Video → image: one frame of a video (the last by default). Feed it to the next video.generate as firstFrame so " +
    "two clips join seamlessly, or use it as a thumbnail. Free and local.",
  category: "filter",
  version: 1,
  io: { takes: ["video"], gives: ["image"] },
  output: () => "image",
  inputs: { video: { kind: "video", label: "Video" } },
  params: FrameParams,
  async run(p, { video }, ctx) {
    const src = video!;
    const out = ctx.tmpPath("png");
    const args = ["ffmpeg", "-v", "error", "-y"];
    const at = p.at ?? "last";
    if (at === "last") args.push("-sseof", "-0.25", "-i", src.path, "-update", "1", "-q:v", "1", out); // keeps the final decoded frame
    else args.push("-ss", String(at === "first" ? 0 : Math.min(p.time ?? 0, Math.max(0, (src.duration ?? 0) - 0.05))), "-i", src.path, "-frames:v", "1", "-update", "1", out);
    await exec(args);
    return probe(out);
  },
};
