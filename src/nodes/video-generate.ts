import { rm } from "node:fs/promises";
import { z } from "zod";
import { probe } from "../core/ffmpeg.ts";
import type { Media, NodeDef } from "../core/types.ts";
import {
  downloadVideo, fileToDataUrl, getVideoJob, pricePerSecond, submitVideo, videoModel, type VideoJob,
} from "../providers/openrouter.ts";

const Params = z.object({
  model: z.string().describe("OpenRouter video model id (list_models kind=video), e.g. google/veo-3.1-lite (native 9:16) or tbc/mischief-1 (cheapest, 16:9 only)"),
  prompt: z.string().optional().describe("the motion/action and camera; describe what happens, not just what is there"),
  duration: z.number().optional().describe("seconds; must be one of the model's supported durations"),
  resolution: z.string().optional().describe('e.g. "480p", "720p"'),
  aspect_ratio: z.string().optional().describe('e.g. "9:16"; match the first frame\'s aspect ratio'),
  size: z.string().optional().describe('exact "WIDTHxHEIGHT" alternative to resolution + aspect_ratio'),
  seed: z.number().int().optional(),
  generate_audio: z.boolean().optional().describe("only for models that support audio; costs more"),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

export type VideoGenerateParams = z.infer<typeof Params>;

const DONE = new Set(["completed", "failed", "cancelled", "expired"]);

function check<T>(label: string, value: T | undefined, allowed: T[] | null | undefined, model: string) {
  if (value === undefined || !allowed) return;
  if (!allowed.includes(value)) {
    throw new Error(`${model} does not support ${label}=${value}. Supported: ${allowed.join(", ")}`);
  }
}

/**
 * Text/image → video through OpenRouter's async video API. Works with any video model;
 * params are validated against the model's published capabilities before submitting.
 * The job id is persisted, so an interrupted run resumes polling instead of paying again.
 */
export const videoGenerate: NodeDef<VideoGenerateParams> = {
  type: "video.generate",
  title: "Generate video",
  description:
    "Text → video, or image (+ text) → video when firstFrame (and optionally lastFrame) is connected. " +
    "The first frame should already have the target aspect ratio (use media.fit). Paid, takes ~20s-2min.",
  category: "generate",
  paid: true,
  version: 1,
  inputs: {
    firstFrame: { kind: "image", optional: true, description: "video starts on this image" },
    lastFrame: { kind: "image", optional: true, description: "video ends on this image (if the model supports it)" },
  },
  params: Params,

  async validate(p) {
    const m = await videoModel(p.model);
    check("duration", p.duration, m.supported_durations, m.id);
    check("resolution", p.resolution, m.supported_resolutions, m.id);
    check("aspect_ratio", p.aspect_ratio, m.supported_aspect_ratios, m.id);
    check("size", p.size, m.supported_sizes, m.id);
    if (p.generate_audio && !m.generate_audio) throw new Error(`${m.id} cannot generate audio`);
    if (p.seed !== undefined && !m.seed) throw new Error(`${m.id} does not accept a seed`);
  },

  async estimateCost(p) {
    const m = await videoModel(p.model);
    const perSec = pricePerSecond(m, p.resolution, p.generate_audio, true);
    const secs = p.duration ?? m.supported_durations?.[0];
    return perSec != null && secs ? perSec * secs : null;
  },

  async run(p, inputs, ctx) {
    const m = await videoModel(p.model);
    const jobFile = Bun.file(ctx.statePath("job.json"));

    let jobId: string;
    if (await jobFile.exists()) {
      jobId = ((await jobFile.json()) as VideoJob).id;
      ctx.log(`resuming job ${jobId}`);
    } else {
      const frames: object[] = [];
      for (const [input, frameType] of [["firstFrame", "first_frame"], ["lastFrame", "last_frame"]] as const) {
        const img: Media | undefined = inputs[input];
        if (!img) continue;
        if (!m.supported_frame_images?.includes(frameType)) throw new Error(`${m.id} does not support ${frameType}`);
        if (p.aspect_ratio) {
          const [aw, ah] = p.aspect_ratio.split(":").map(Number) as [number, number];
          if (Math.abs(img.width / img.height - aw / ah) > 0.01) {
            ctx.log(`warning: ${input} is ${img.width}x${img.height}, not ${p.aspect_ratio}; the model may crop or distort it`);
          }
        }
        frames.push({ type: "image_url", image_url: { url: await fileToDataUrl(img.path) }, frame_type: frameType });
      }
      if (!p.prompt && !frames.length) throw new Error("video.generate needs a prompt or a frame image");

      const body: Record<string, unknown> = { model: m.id };
      if (p.prompt) body.prompt = p.prompt;
      for (const k of ["duration", "resolution", "aspect_ratio", "size", "seed"] as const) {
        if (p[k] !== undefined) body[k] = p[k];
      }
      // only send generate_audio to models that expose the switch; others reject unknown params
      if (m.generate_audio && p.generate_audio !== undefined) body.generate_audio = p.generate_audio;
      if (frames.length) body.frame_images = frames;

      const job = await submitVideo(body);
      jobId = job.id;
      await Bun.write(jobFile, JSON.stringify(job));
      ctx.log(`submitted ${m.id} job ${jobId}`);
    }

    // poll: quick at first (fast models finish in well under a minute), then back off
    const started = Date.now();
    let job: VideoJob;
    for (let i = 0; ; i++) {
      job = await getVideoJob(jobId);
      if (DONE.has(job.status)) break;
      const elapsed = (Date.now() - started) / 1000;
      if (elapsed > 30 * 60) throw new Error(`job ${jobId} still ${job.status} after 30 min; rerun later to resume`);
      if (i % 3 === 0) ctx.log(`${job.status}… ${elapsed.toFixed(0)}s`);
      await Bun.sleep(elapsed < 60 ? 4000 : 10000);
    }

    if (job.status !== "completed") {
      await rm(jobFile.name!, { force: true }); // allow a clean retry
      throw new Error(`job ${jobId} ${job.status}: ${job.error ?? "no error message"}`);
    }

    const out = ctx.tmpPath("mp4");
    await downloadVideo(jobId, out);
    const cost = job.usage?.cost;
    if (typeof cost === "number") {
      ctx.addCost(cost);
      ctx.log(`completed, cost $${cost.toFixed(3)}`);
    }
    // keep the finished job record (id + cost) next to the cached clip for provenance
    await Bun.write(jobFile, JSON.stringify(job));
    return probe(out);
  },
};
