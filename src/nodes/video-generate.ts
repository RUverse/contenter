import { z } from "zod";
import { exec } from "../core/ffmpeg.ts";
import type { Media, NodeDef } from "../core/types.ts";
import { alwaysHasSound, videoModel } from "../providers/index.ts";
import { falConnected, falFile, falVideo, falVideoEndpoint } from "../providers/fal.ts";
import { klingConnected, klingVideo } from "../providers/kling.ts";
import { fileToDataUrl, openrouterVideo, pricePerSecond } from "../providers/openrouter.ts";
import { runVideoJob } from "./video-job.ts";

const Params = z.object({
  model: z.string().describe("OpenRouter video model id (list_models kind=video), e.g. google/veo-3.1-lite (native 9:16) or tbc/mischief-1 (cheapest, 16:9 only)"),
  prompt: z.string().optional().describe("the motion/action and camera; describe what happens, not just what is there"),
  duration: z.number().optional().describe("seconds; must be one of the model's supported durations"),
  resolution: z.string().optional().describe('e.g. "480p", "720p"'),
  aspect_ratio: z.string().optional().describe('e.g. "9:16"; match the first frame\'s aspect ratio'),
  size: z.string().optional().describe('exact "WIDTHxHEIGHT" alternative to resolution + aspect_ratio'),
  seed: z.number().int().optional(),
  generate_audio: z.boolean().optional().describe("only for models that support audio; costs more"),
  fit_frames: z.boolean().optional().describe("crop the start/end image to aspect_ratio before sending it (default true), so any image works"),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

export type VideoGenerateParams = z.infer<typeof Params>;

const REFS = ["ref1", "ref2", "ref3"] as const;

function check<T>(label: string, value: T | undefined, allowed: T[] | null | undefined, model: string) {
  if (value === undefined || !allowed) return;
  if (!allowed.includes(value)) {
    throw new Error(`${model} does not support ${label}=${value}. Supported: ${allowed.join(", ")}`);
  }
}

/**
 * Text/image → video through OpenRouter's async video API. Works with any video model;
 * params are validated against the model's published capabilities before submitting.
 */
export const videoGenerate: NodeDef<VideoGenerateParams> = {
  type: "video.generate",
  title: "Text → Video",
  titleFor: (inputs) => (inputs.firstFrame || inputs.lastFrame ? "Image → Video" : "Text → Video"),
  group: "video",
  hint: "A clip from your description, or a still image brought to life. Can include sound and speech.",
  description:
    "Text → video, or image (+ text) → video when firstFrame (and optionally lastFrame) is connected. " +
    "The first frame should already have the target aspect ratio (use media.fit). Turn on generate_audio for " +
    "sound, including speech: put the line in quotes in the prompt. ref1..ref3 guide the subject or style without " +
    "fixing a frame (only some models, e.g. Seedance; ignored when a frame is connected). Text from another node " +
    "(image.describe) connected to the text input is added to the end of the prompt. Paid, takes ~20s-2min.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["text", "image"], gives: ["video", "audio"] },
  textParams: ["prompt"],
  output: () => "video",
  sound: (p) => !!p.generate_audio || alwaysHasSound(p.model),
  inputs: {
    firstFrame: { kind: "image", optional: true, label: "Start image", description: "video starts on this image" },
    lastFrame: { kind: "image", optional: true, more: true, label: "End image", description: "video ends on this image (if the model supports it)" },
    ...Object.fromEntries(REFS.map((r, i) => [r, {
      kind: "image" as const, optional: true, more: true, label: `Reference ${i + 1}`, description: "reference image for subject or style",
    }])),
    text: {
      kind: "text", optional: true, label: "Text to add", into: "prompt",
      description: "words made by another node (image.describe: a style or a description); added to the end of the prompt when this runs",
    },
  },
  params: Params,

  async validate(p, inputs, running) {
    const m = await videoModel(p.model);
    check("duration", p.duration, m.supported_durations, m.id);
    check("resolution", p.resolution, m.supported_resolutions, m.id);
    check("aspect_ratio", p.aspect_ratio, m.supported_aspect_ratios, m.id);
    check("size", p.size, m.supported_sizes, m.id);
    if (p.generate_audio && !m.generate_audio) throw new Error(`${m.id} cannot generate audio`);
    if (p.seed !== undefined && !m.seed) throw new Error(`${m.id} does not accept a seed`);
    if (running && m.needs_first_frame && !inputs.firstFrame) throw new Error(`${m.name} animates a picture: connect a start image.`);
    if (running && m.provider === "kling") {
      if (!klingConnected()) throw new Error("This node uses Kling's own API, which isn't connected. Add the Kling key in Settings.");
      if (!m.needs_first_frame && !p.prompt?.trim() && !inputs.text) throw new Error("Describe what happens first.");
    }
    if (running && m.provider === "fal") {
      if (!falConnected()) throw new Error("This model runs through fal.ai, which isn't connected. Add the fal key in Settings.");
      if (!p.prompt?.trim()) throw new Error(`${m.name} needs words even with a picture: describe what happens.`);
    }
  },

  async estimateCost(p) {
    const m = await videoModel(p.model);
    // a direct provider's table is exact about its default; OpenRouter's defaults are the model's own
    const perSec = pricePerSecond(m, p.resolution ?? m.default_resolution ?? (m.provider ? m.supported_resolutions?.[0] : undefined), p.generate_audio, true);
    const secs = p.duration ?? m.default_duration ?? m.supported_durations?.[0];
    return perSec != null && secs ? perSec * secs : null;
  },

  async run(p, inputs, ctx) {
    const m = await videoModel(p.model);

    /** The start or end image as a file, cut to the clip's shape when it has another one. */
    const frame = async (input: "firstFrame" | "lastFrame", frameType: "first_frame" | "last_frame"): Promise<string | undefined> => {
      const img: Media | undefined = inputs[input];
      if (!img) return undefined;
      if (!m.supported_frame_images?.includes(frameType)) throw new Error(`${m.id} does not support ${frameType}`);
      // some models only accept an image exactly as their maker's image model made it, so say which happened
      const asIs = () => {
        ctx.log(`${input} sent unmodified (${img.width}x${img.height})`);
        return img.path;
      };
      if (!p.aspect_ratio) return asIs();
      const [aw, ah] = p.aspect_ratio.split(":").map(Number) as [number, number];
      if (!aw || !ah || Math.abs(img.width / img.height - aw / ah) <= 0.01) return asIs();
      if (p.fit_frames === false) {
        ctx.log(`warning: ${input} is ${img.width}x${img.height}, not ${p.aspect_ratio}; the model may crop or distort it`);
        return asIs();
      }
      // cut the middle out at the target shape, so any image can start a clip of any shape
      const wide = img.width / img.height > aw / ah;
      const w = Math.floor((wide ? img.height * aw / ah : img.width) / 2) * 2;
      const h = Math.floor((wide ? img.height : img.width * ah / aw) / 2) * 2;
      const path = ctx.tmpPath("png");
      await exec(["ffmpeg", "-v", "error", "-y", "-i", img.path, "-vf", `crop=${w}:${h}`, "-frames:v", "1", "-update", "1", path]);
      ctx.log(`${input} cropped from ${img.width}x${img.height} to ${w}x${h} (${p.aspect_ratio})`);
      return path;
    };
    const refs = REFS.map((r) => inputs[r]).filter((x): x is Media => !!x);

    if (m.provider === "kling") {
      return runVideoJob(m.name, ctx, klingVideo(m, { resolution: p.resolution, duration: p.duration }, async () => {
        if (refs.length > (m.max_references ?? 0)) throw new Error(`${m.name} takes ${m.max_references ? `at most ${m.max_references}` : "no"} reference images`);
        return {
          prompt: p.prompt, duration: p.duration, resolution: p.resolution, aspect_ratio: p.aspect_ratio,
          firstFrame: await frame("firstFrame", "first_frame"), lastFrame: await frame("lastFrame", "last_frame"),
          references: refs.map((r) => r.path),
        };
      }));
    }

    if (m.provider === "fal") {
      // fal's own defaults are 1080p and sound on; ask for what the card shows and was priced at instead
      const resolution = p.resolution ?? m.default_resolution ?? m.supported_resolutions![0]!;
      const duration = p.duration ?? m.default_duration ?? 5;
      const fromImage = !!(inputs.firstFrame || inputs.lastFrame);
      return runVideoJob(m.name, ctx, falVideo(falVideoEndpoint(m.id, fromImage), async () => {
        if (refs.length > (m.max_references ?? 0)) throw new Error(`${m.name} takes no reference images. Connect a start or end image instead.`);
        if (!p.prompt?.trim()) throw new Error(`${m.name} needs words even with a picture: describe what happens.`);
        const start = await frame("firstFrame", "first_frame");
        const end = await frame("lastFrame", "last_frame");
        return {
          prompt: p.prompt, resolution, duration, audio: !!p.generate_audio,
          ...(p.aspect_ratio ? { aspect_ratio: p.aspect_ratio } : {}),
          ...(start ? { start_image_url: await falFile(start) } : {}),
          ...(end ? { end_image_url: await falFile(end) } : {}),
        };
      }, (result) => {
        // billed per second made: the clip's real length when fal says it, else what was asked for
        const perSec = pricePerSecond(m, resolution, false, true);
        const secs = Number(result.duration ?? result.video?.duration) || duration;
        return perSec != null ? perSec * secs : null;
      }));
    }

    return runVideoJob(m.id, ctx, openrouterVideo(async () => {
      const frames: object[] = [];
      for (const [input, frameType] of [["firstFrame", "first_frame"], ["lastFrame", "last_frame"]] as const) {
        const path = await frame(input, frameType);
        if (path) frames.push({ type: "image_url", image_url: { url: await fileToDataUrl(path) }, frame_type: frameType });
      }
      if (!p.prompt && !frames.length) throw new Error("video.generate needs a prompt or a frame image");
      if (refs.length && frames.length) {
        ctx.log("warning: frames and references are both connected; the model uses the frames and ignores the references");
      }

      const body: Record<string, unknown> = { model: m.id };
      if (p.prompt) body.prompt = p.prompt;
      for (const k of ["duration", "resolution", "aspect_ratio", "size", "seed"] as const) {
        if (p[k] !== undefined) body[k] = p[k];
      }
      // models that can make sound do so by default (and charge for it), so say no unless asked
      if (m.generate_audio) body.generate_audio = p.generate_audio ?? false;
      if (frames.length) body.frame_images = frames;
      else if (refs.length) {
        body.input_references = await Promise.all(refs.map(async (r) => ({
          type: "image_url", image_url: { url: await fileToDataUrl(r.path) },
        })));
      }
      return body;
    }));
  },
};
