import { join } from "node:path";
import { z } from "zod";
import { ROOT } from "../core/env.ts";
import { exec } from "../core/ffmpeg.ts";
import type { NodeDef } from "../core/types.ts";
import { DEFAULT_VISION_MODEL, chat, chatPrice, fileToDataUrl, imagePart, textModel } from "../providers/openrouter.ts";

/**
 * Image → text: a vision model writes down what a picture looks like, as words another node's
 * prompt can use. The usual use is copying a look: describe the style of a reference picture and
 * wire the text into the image and video nodes that should match it.
 */

export const DESCRIBE_WHAT = ["style", "subject", "everything"] as const;

const Params = z.object({
  what: z.enum(DESCRIBE_WHAT).optional().describe(
    "style (default): only how it looks (medium, light, colour, lens, texture), to give other pictures the same look; " +
    "subject: only what is in it (who, what, where, pose), to redo it in another style; everything: a full prompt that would remake the picture"),
  instructions: z.string().max(1000).optional().describe('more to tell the model: what to look at or leave out, e.g. "only the lighting and the colours" or "the outfit in detail"'),
  model: z.string().optional().describe("OpenRouter chat model that takes images; default: visionModel in config.json. A small one (e.g. anthropic/claude-haiku-5.5) is enough for most pictures"),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new description with otherwise identical settings"),
}).strict();

type P = z.infer<typeof Params>;

const RULES =
  "Write concrete, visual phrases an image model can follow, as one paragraph with no line breaks, lists or headings. " +
  "No preamble, no quotation marks, and never \"the image shows\". Don't name real people, artists or brands; say how things look instead. " +
  "Reply with the description only.";

const SYSTEM: Record<(typeof DESCRIBE_WHAT)[number], string> = {
  style:
    "You look at a picture and write down its visual style, so an image or video model can make pictures of other subjects that look the same. " +
    "Describe only how it looks, never what is in it: the medium and era (35mm film still, 3D render, watercolour, 90s anime cel, phone photo), " +
    "lens and depth of field, how it is framed, the light (direction, hardness, colour), the colour palette and grade, contrast, " +
    "texture and finish (grain, halation, brush strokes, paper, compression), and the mood these give. " +
    "Leave out the subject, people, objects, the place and any writing in the picture. 40 to 80 words. " + RULES,
  subject:
    "You look at a picture and write down what is in it, so an image model can make the same subject in a different style. " +
    "Describe who or what is there (people by age, build, hair, face and clothing), what they are doing, their pose and expression, " +
    "the objects, the place, and how the frame is composed. Copy any writing in the picture exactly. " +
    "Leave out the style: no medium, lens, light quality, colour grade or texture. 50 to 100 words. " + RULES,
  everything:
    "You look at a picture and write the prompt that would make it again with an image model. In this order: the subject and what they are doing, " +
    "the place, composition and lens, the light, the colours, then the medium, texture and finish. Copy any writing in the picture exactly. " +
    "60 to 120 words. " + RULES,
};

/** The model that looks at pictures when the node names none: visionModel in config.json. */
async function defaultModel(): Promise<string> {
  try {
    const cfg = (await Bun.file(join(ROOT, "config.json")).json()) as { visionModel?: unknown };
    if (typeof cfg.visionModel === "string" && cfg.visionModel.trim()) return cfg.visionModel.trim();
  } catch {}
  return DEFAULT_VISION_MODEL;
}

async function visionModel(p: P) {
  const m = await textModel(p.model?.trim() || (await defaultModel()));
  if (!m.architecture.input_modalities.includes("image")) {
    throw new Error(`${m.id} can't look at pictures. Pick a model that takes images${p.model ? "" : " (visionModel in config.json)"}.`);
  }
  return m;
}

/** Longest side of the picture as it is sent: plenty to read a style from, and a fraction of the tokens. */
const SEND_PX = 1024;

export const describeImage: NodeDef<P> = {
  type: "image.describe",
  title: "Describe image",
  group: "image",
  hint: "Reads a picture and writes its style (or everything in it) as words. Connect the text to an image or video node to reuse it there.",
  description:
    "Image → text: a vision model writes down a picture's style (default), its subject, or a full prompt for it (a reverse prompt). " +
    "The result is text: connect it to the text input of image.generate or video.generate and it is added to the end of that node's " +
    "prompt when it runs, so one reference picture can give several nodes the same look without pasting words around. " +
    "Changing the picture or the settings here puts the nodes that use the text out of date. To describe a video, put video.frame before it. Paid, under a cent.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["image"], gives: ["text"] },
  textParams: ["instructions"],
  output: () => "text",
  inputs: {
    image: { kind: "image", label: "Image", description: "the picture to describe" },
  },
  params: Params,

  // the default model is not in the params, so a change of visionModel must still make a new description
  identity: async (p) => p.model?.trim() || (await defaultModel()),

  async validate(p, _inputs, running) {
    if (p.model?.trim() || running) await visionModel(p);
  },

  async estimateCost(p, inputs) {
    const m = await visionModel(p);
    const img = inputs?.image;
    const scale = img ? Math.min(1, SEND_PX / Math.max(img.width, img.height, 1)) : 1;
    const size = img ? { width: Math.round(img.width * scale), height: Math.round(img.height * scale) } : { width: SEND_PX, height: SEND_PX };
    return chatPrice(m, { promptTokens: 350, completionTokens: 220, images: [size] });
  },

  async run(p, { image }, ctx) {
    if (!image || image.kind !== "image") throw new Error("Connect the picture to describe.");
    const m = await visionModel(p);
    const what = p.what ?? "style";
    const small = ctx.tmpPath("jpg");
    await exec(["ffmpeg", "-v", "error", "-y", "-i", image.path,
      "-vf", `scale='min(${SEND_PX},iw)':'min(${SEND_PX},ih)':force_original_aspect_ratio=decrease`, "-q:v", "3", "-frames:v", "1", "-update", "1", small]);
    const extra = p.instructions?.trim();
    ctx.log(`describing the ${what === "everything" ? "picture" : what} with ${m.id}`);
    const { text, cost } = await chat({
      model: m.id,
      max_tokens: 500,
      temperature: 0.3,
      messages: [
        { role: "system", content: SYSTEM[what] },
        {
          role: "user",
          content: [
            { type: "text", text: extra ? `Describe this picture. Also follow this, and where it differs from your instructions it comes first: ${extra}` : "Describe this picture." },
            imagePart(await fileToDataUrl(small)),
          ],
        },
      ],
    });
    // one paragraph, without the quotes or code fence some models wrap an answer in
    const words = text.replace(/^```[a-z]*\s*|\s*```$/gi, "").replace(/^["“]+|["”]+$/g, "").replace(/\s*\n+\s*/g, " ").trim();
    if (!words) throw new Error("the model returned nothing");
    const out = ctx.tmpPath("txt");
    await Bun.write(out, words);
    if (cost > 0) {
      ctx.addCost(cost);
      ctx.log(`completed, cost $${cost.toFixed(4)}`);
    }
    return { kind: "text", path: out, width: 0, height: 0, text: words };
  },
};
