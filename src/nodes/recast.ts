import { z } from "zod";
import { exec, probe } from "../core/ffmpeg.ts";
import type { Media, NodeDef } from "../core/types.ts";
import { falConnected, falFile, falVideo } from "../providers/fal.ts";
import { runVideoJob } from "./video-job.ts";

/**
 * Video + photos of people → the same video with those people in it: MiniMax H3 Max Recast on fal.ai,
 * the model behind ElevenLabs' Recast. It tracks pose, hands and face, cuts the old person out and
 * lights the new one into the shot, keeping the camera, cuts, length and sound.
 */

const ENDPOINT = "minimax/h3-max/recast";
const PEOPLE = ["person1", "person2", "person3", "person4"] as const;

/** fal's published prices, in USD. */
const PRICE = {
  perSecond: { "768P": 0.085, "1080P": 0.17 } as Record<string, number>,
  minSeconds: 5,
  perInputToken: 0.022 / 1000,
  freeInputTokens: 4096,
  inputTokensPerSecond: 6750,
  /** each shot counts as at least this long */
  minShotSeconds: 2.5,
};

const Params = z.object({
  prompt: z.string().max(2000).optional().describe(
    "who becomes whom, and what else to keep or change, e.g. \"Only the woman on the left becomes the woman in photo 1; the woman on the right stays exactly as she is.\" " +
    "Without it, the photos replace the main people from left to right"),
  resolution: z.enum(["768P", "1080P"]).optional().describe("output quality; 1080P (default) costs twice as much per second"),
  enhance_realism: z.boolean().optional().describe("more natural skin and better blending into the scene (default true)"),
  seed: z.number().int().min(0).optional(),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

export type RecastParams = z.infer<typeof Params>;

/** What fal charges for a recast of a single-shot video this long. */
export function recastCost(seconds: number, resolution = "1080P"): number {
  const out = Math.max(PRICE.minSeconds, seconds) * PRICE.perSecond[resolution]!;
  const tokens = Math.max(PRICE.minShotSeconds, seconds) * PRICE.inputTokensPerSecond;
  return out + Math.max(0, tokens - PRICE.freeInputTokens) * PRICE.perInputToken;
}

export const recast: NodeDef<RecastParams> = {
  type: "video.recast",
  title: "Recast",
  group: "video",
  hint: "Swap the people in a video for the people in your photos, keeping the moves, camera and sound.",
  description:
    "Video + one photo per new person → the same video with those people in it (MiniMax H3 Max Recast via fal.ai). " +
    "Keeps the motion, gestures, camera, cuts, length and the original sound. person1..person4 replace the main people " +
    "from left to right; say in the prompt who becomes whom, or that someone stays as they are. Use a clear full-body " +
    "photo per person (a character's front view). The source must be 5-30 s with no single shot longer than 15 s. " +
    "Needs the fal.ai key. Paid: about $0.17/s at 1080P plus ~$0.15 per second of source; takes a few minutes.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["video", "image", "text"], gives: ["video"] },
  textParams: ["prompt"],
  output: () => "video",
  inputs: {
    media: { kind: "video", label: "Video", description: "the video whose people are replaced, 5-30 s" },
    ...Object.fromEntries(PEOPLE.map((p, i) => [p, {
      kind: "image" as const, optional: i > 0, more: i > 0, label: `Person ${i + 1}`,
      description: i === 0 ? "photo of the new person (the leftmost person by default)" : "photo of another new person",
    }])),
  },
  params: Params,

  validate(_p, inputs, running) {
    if (running && !falConnected()) throw new Error("Recast runs on fal.ai, which isn't connected. Add the fal.ai key in Settings.");
    if (running && !inputs.person1) throw new Error("Connect a photo of the new person to Person 1.");
  },

  estimateCost(p, inputs) {
    const seconds = inputs?.media?.duration;
    return seconds ? recastCost(seconds, p.resolution ?? "1080P") : null;
  },

  async run(p, inputs, ctx) {
    const video = inputs.media;
    if (!video || video.kind !== "video") throw new Error("Connect the video to recast.");
    const seconds = video.duration ?? 0;
    if (seconds < 5 || seconds > 30) throw new Error(`Recast takes a video of 5 to 30 seconds; this one is ${seconds.toFixed(1)} s. Trim or join clips first.`);
    if (Bun.file(video.path).size > 60e6) throw new Error("The video is over 60 MB; export it smaller (e.g. with Crop & resize) before recasting.");
    const people = PEOPLE.map((k) => inputs[k]).filter((m): m is Media => !!m);
    const resolution = p.resolution ?? "1080P";

    /** A photo as a JPEG no larger than 2048 px: plenty for the model, and a fraction of a PNG's upload. */
    const photo = async (m: Media) => {
      if (/\.jpe?g$/i.test(m.path) && Math.max(m.width, m.height) <= 2048) return falFile(m.path);
      const out = ctx.tmpPath("jpg");
      await exec(["ffmpeg", "-v", "error", "-y", "-i", m.path, "-vf", "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease",
        "-q:v", "2", "-frames:v", "1", "-update", "1", out]);
      return falFile(out);
    };

    ctx.log(`recasting ${seconds.toFixed(1)} s at ${resolution} with ${people.length} photo${people.length === 1 ? "" : "s"}`);
    const result = await runVideoJob("H3 Max Recast", ctx, falVideo(ENDPOINT, async () => {
      const input: Record<string, unknown> = {
        video_url: await falFile(video.path),
        reference_image_urls: await Promise.all(people.map(photo)),
        resolution,
        enhance_realism: p.enhance_realism ?? true,
      };
      if (p.prompt?.trim()) input.prompt = p.prompt.trim();
      if (p.seed !== undefined) input.seed = p.seed;
      return input;
    }, () => recastCost(seconds, resolution)));
    return probe(result.path);
  },
};
