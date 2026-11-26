import { z } from "zod";
import type { NodeDef } from "../core/types.ts";
import { fileToDataUrl, openrouterVideo, pricePerSecond, videoModel } from "../providers/openrouter.ts";
import { runVideoJob } from "./video-job.ts";

/** The voices HeyGen offers without an account of your own (name → provider voice id). */
const VOICES = {
  "Andrew (English, male)": "6be73833ef9a4eb0aeee399b8fe9d62b",
  "Cassidy (English, female)": "16a09e4706f74997ba4ed05ea11470f6",
  "Orus (multilingual, male)": "3097f9a8fd3b4340b6bbe913177b378f",
  "Kore (multilingual, female)": "80441555167a467e967ab9487d844a30",
  "Antonio (Spanish, male)": "707365599f8545d5b6ce7a32a20e9c93",
  "Amelia (Spanish, female)": "246cdbf530954380a62109f3107fce0d",
  "Thomas (French, male)": "29b464727cc249f3bdf42f82562409f8",
  "Chloe (French, female)": "4b1de1582d2c477485ad2e0c2717f0ff",
  "Otto (German, male)": "0971fe1493314d1f9a43602cf4a3b210",
  "Leonie (German, female)": "5d25200b1d4442d6b7265a9ff5fad582",
  "Satoshi (Japanese, male)": "662e1397965c484e8f65fa58c77effde",
  "Kyoko (Japanese, female)": "926a3d25100b4687a80fc76ec8f2bf38",
} as const;
const VOICE_NAMES = Object.keys(VOICES) as [keyof typeof VOICES, ...(keyof typeof VOICES)[]];

const Params = z.object({
  model: z.string().describe("talking-avatar model id; default heygen/avatar-iv"),
  script: z.string().describe("exactly what the person says; the clip is as long as the script takes to speak"),
  voice: z.enum(VOICE_NAMES).optional().describe("built-in voice; keep it the same across clips for a consistent character"),
  voice_id: z.string().optional().describe("a provider voice id, instead of one of the built-in voices"),
  resolution: z.string().optional().describe('"720p" (default) or "1080p"'),
  aspect_ratio: z.string().optional().describe('"9:16", "16:9" or "1:1"; match the photo'),
  motion_prompt: z.string().optional().describe('body language and expression, e.g. "raises one eyebrow, slight smirk"'),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

/** Average speaking rate, for the price estimate (the clip is billed by its real length). */
const WORDS_PER_SECOND = 2.5;

export const avatar: NodeDef<z.infer<typeof Params>> = {
  type: "video.avatar",
  title: "Talking photo",
  group: "video",
  hint: "A photo of a person that says exactly your script, with lip sync.",
  description:
    "Image + text → video + audio: turns one photo of a person or character into a lip-synced talking clip that " +
    "says exactly the script in a built-in voice, as long as the script takes. Use it when the exact words matter " +
    "(a spokesperson, a testimonial, a hook line); use video.generate for action shots. Paid, about $0.05 per second.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["image", "text"], gives: ["video", "audio"] },
  textParams: ["script"],
  output: () => "video",
  sound: () => true,
  inputs: {
    photo: { kind: "image", label: "Photo of the person", description: "the face to animate, framed the way the clip should be" },
  },
  params: Params,

  async validate(p, _inputs, running) {
    if (running && !p.script.trim()) throw new Error("Type the script first.");
    const m = await videoModel(p.model);
    if (p.resolution && m.supported_resolutions && !m.supported_resolutions.includes(p.resolution)) {
      throw new Error(`${m.id} does not support resolution=${p.resolution}. Supported: ${m.supported_resolutions.join(", ")}`);
    }
    if (p.aspect_ratio && m.supported_aspect_ratios && !m.supported_aspect_ratios.includes(p.aspect_ratio)) {
      throw new Error(`${m.id} does not support aspect_ratio=${p.aspect_ratio}. Supported: ${m.supported_aspect_ratios.join(", ")}`);
    }
    if (!p.voice && !p.voice_id) throw new Error(`Pick a voice: ${VOICE_NAMES.join("; ")}`);
  },

  async estimateCost(p) {
    const m = await videoModel(p.model);
    const perSec = pricePerSecond(m, p.resolution, true, true);
    const words = p.script.trim().split(/\s+/).filter(Boolean).length;
    return perSec != null ? perSec * Math.max(2, words / WORDS_PER_SECOND) : null;
  },

  async run(p, { photo }, ctx) {
    const m = await videoModel(p.model);
    return runVideoJob(m.id, ctx, openrouterVideo(async () => {
      // a recording could drive the lips instead of a built-in voice (an audio_url reference), but the
      // API only takes that as a public https link, and this app keeps your media on your machine
      const options: Record<string, unknown> = { voice_id: p.voice_id ?? VOICES[p.voice!] };
      const body: Record<string, unknown> = {
        model: m.id,
        prompt: p.script,
        input_references: [{ type: "image_url", image_url: { url: await fileToDataUrl(photo!.path) } }],
      };
      if (p.resolution) body.resolution = p.resolution;
      if (p.aspect_ratio) body.aspect_ratio = p.aspect_ratio;
      if (p.motion_prompt) options.motion_prompt = p.motion_prompt;
      // provider options are keyed by the provider's slug, which is the first part of the model id
      body.provider = { options: { [m.id.split("/")[0]!]: options } };
      return body;
    }));
  },
};
