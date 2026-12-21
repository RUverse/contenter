import { z } from "zod";
import { probe } from "../core/ffmpeg.ts";
import type { Media, NodeDef } from "../core/types.ts";
import { ROOT } from "../core/env.ts";
import { typicalCost } from "../core/ledger.ts";
import { fileToDataUrl, generateImage, imageModel, imagePrice, type ImageResult } from "../providers/openrouter.ts";

const Params = z.object({
  model: z.string().describe("OpenRouter image model id (list_models kind=image). Cheap default: bytedance-seed/seedream-5-0-flash"),
  prompt: z.string().describe("what to generate; when references are connected, say how to use them (e.g. 'the man from the reference image, sitting in a cafe')"),
  aspect_ratio: z.string().optional().describe('e.g. "9:16" for reels'),
  resolution: z.string().optional().describe('model-specific tier, e.g. "1K" or "2K"'),
  seed: z.number().int().optional(),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

type P = z.infer<typeof Params>;
/** Eight: a character sheet (face, front, three-quarter, side, back) plus a product, a place or a style. */
const REFS = ["ref1", "ref2", "ref3", "ref4", "ref5", "ref6", "ref7", "ref8"] as const;

export function sniffExt(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "webp";
  return "png";
}

function checkEnum(m: Awaited<ReturnType<typeof imageModel>>, key: string, value: string | undefined) {
  if (value === undefined) return;
  const spec = m.supported_parameters[key];
  if (!spec) throw new Error(`${m.id} does not accept ${key}`);
  if (spec.type === "enum" && !spec.values.includes(value)) {
    throw new Error(`${m.id} does not support ${key}=${value}. Supported: ${spec.values.join(", ")}`);
  }
}

/** The picture an image API call returned. */
export async function imageBytes(res: ImageResult): Promise<Uint8Array> {
  const first = res.data?.[0];
  if (first?.b64_json) return Buffer.from(first.b64_json, "base64");
  if (first?.url) return new Uint8Array(await (await fetch(first.url, { signal: AbortSignal.timeout(120_000) })).arrayBuffer());
  throw new Error("image API returned no image");
}

/** What one picture from a model costs: its listed price, or for models billed by the token what it usually cost here. */
export async function imageCost(model: string): Promise<number | null> {
  return (await imagePrice(model)) ?? (await typicalCost(ROOT, model));
}

/** Text (+ optional reference images) → image through OpenRouter's image API. */
export const imageGenerate: NodeDef<P> = {
  type: "image.generate",
  title: "Text → Image",
  titleFor: (inputs) => (Object.keys(inputs).length ? "Image → Image" : "Text → Image"),
  group: "image",
  hint: "A new picture from your description. Connect a photo to keep a person or product the same, or to edit it.",
  description:
    "Text → image, or text + reference images → image (connect up to 8 images to ref1..ref8; the model must take that many, see list_models). Use it to put a " +
    "character into a new scene or pose for a first frame, keeping their identity from the reference. " +
    "Text from another node (image.describe) connected to the text input is added to the end of the prompt. Paid.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["text", "image"], gives: ["image"] },
  textParams: ["prompt"],
  output: () => "image",
  inputs: {
    ...Object.fromEntries(REFS.map((r, i) => [r, {
      kind: "image" as const, optional: true, more: i > 0, label: i ? `Reference ${i + 1}` : "Reference image",
      description: "reference image: a character, product or style to keep",
    }])),
    text: {
      kind: "text", optional: true, label: "Text to add", into: "prompt",
      description: "words made by another node (image.describe: a style or a description); added to the end of the prompt when this runs",
    },
  },
  params: Params,

  async validate(p, inputs, running) {
    if (running && !p.prompt.trim() && !inputs.text) throw new Error("Write a prompt first.");
    const m = await imageModel(p.model);
    checkEnum(m, "aspect_ratio", p.aspect_ratio);
    checkEnum(m, "resolution", p.resolution);
    if (p.seed !== undefined && !m.supported_parameters.seed) throw new Error(`${m.id} does not accept a seed`);
  },

  estimateCost: (p) => imageCost(p.model),

  async run(p, inputs, ctx) {
    const m = await imageModel(p.model);
    const refs = REFS.map((r) => inputs[r]).filter((x): x is Media => !!x);
    const refSpec = m.supported_parameters.input_references;
    const maxRefs = refSpec?.type === "range" ? refSpec.max : 0;
    if (refs.length > maxRefs) throw new Error(`${m.id} accepts at most ${maxRefs} reference images`);

    const body: Record<string, unknown> = { model: m.id, prompt: p.prompt, n: 1 };
    if (p.aspect_ratio) body.aspect_ratio = p.aspect_ratio;
    if (p.resolution) body.resolution = p.resolution;
    if (p.seed !== undefined) body.seed = p.seed;
    if (refs.length) {
      body.input_references = await Promise.all(refs.map(async (r) => ({
        type: "image_url", image_url: { url: await fileToDataUrl(r.path) },
      })));
    }

    ctx.log(`generating with ${m.id}${refs.length ? ` (+${refs.length} reference)` : ""}`);
    const res = await generateImage(body);
    const bytes = await imageBytes(res);

    const out = ctx.tmpPath(sniffExt(bytes));
    await Bun.write(out, bytes);
    if (typeof res.usage?.cost === "number") {
      ctx.addCost(res.usage.cost);
      ctx.log(`completed, cost $${res.usage.cost.toFixed(3)}`);
    }
    return probe(out);
  },
};
