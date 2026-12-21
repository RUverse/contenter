import { copyFile, unlink } from "node:fs/promises";
import { z } from "zod";
import { exec, modelViews, probe } from "../core/ffmpeg.ts";
import { MODEL_VIEWS, type Media, type ModelView, type NodeContext, type NodeDef } from "../core/types.ts";
import { USD_PER_CREDIT, meshyConnected, meshyCreate, meshyDownload, meshyImage, meshyTask, type MeshyTask } from "../providers/meshy.ts";

/**
 * Pictures → a 3D model, through Meshy. One picture uses Image to 3D; two to four pictures of the
 * same thing from different sides (a character sheet's front, side and back) use Multi-Image to 3D,
 * which gets the sides and back right instead of guessing them. The result is a GLB file plus
 * pictures of it from the front, right, back and left, which 3D → Image hands on to the rest of
 * the graph (reference images, start frames).
 */

const PICTURES = ["image1", "image2", "image3", "image4"] as const;

/** Meshy's models for 3D generation, best first. */
export const MESHY_MODELS = ["meshy-7.5", "meshy-7.1", "meshy-6-lite"] as const;

const Params = z.object({
  model: z.enum(MESHY_MODELS).optional().describe(
    "meshy-7.5 (default): the most detail, 30 credits (about $0.60) textured; meshy-7.1: the one before it, same price; " +
    "meshy-6-lite: cheapest and fastest, 15 credits (about $0.30) textured, less detail"),
  texture: z.boolean().optional().describe("paint it with colors from the pictures (default true); false gives a plain grey shape for 10 credits less"),
  pbr: z.boolean().optional().describe("also make metal, roughness and bump maps, for realistic light in 3D tools (needs texture)"),
  detail: z.enum(["standard", "2k", "4k"]).optional().describe(
    "geometry detail: standard (default), 2k or 4k Ultra for finer surfaces, +5 credits; Ultra needs meshy-7.5 or meshy-7.1 (4k from several pictures needs meshy-7.5)"),
  pose: z.enum(["a-pose", "t-pose"]).optional().describe("for a person or creature that will be rigged and animated: stand it in an A or T pose"),
  polycount: z.number().int().min(100).max(300_000).optional().describe("aim for about this many faces (a lighter file, e.g. 10000 for games or the web); unset keeps the full detail"),
  texture_prompt: z.string().max(800).optional().describe("paint the surface from these words instead of the pictures' colors, e.g. \"weathered bronze statue\""),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new variation with otherwise identical settings"),
}).strict();

export type ModelParams = z.infer<typeof Params>;

/** Meshy's credits for a request like this (its published prices). */
export function modelCredits(p: ModelParams): number {
  const lite = p.model === "meshy-6-lite";
  const textured = p.texture !== false;
  let credits = lite ? (textured ? 15 : 5) : (textured ? 30 : 20);
  if (!lite && p.detail && p.detail !== "standard") credits += 5;
  return credits;
}

const DONE = new Set(["SUCCEEDED", "FAILED", "CANCELED"]);

/**
 * Starts the Meshy task (or picks up the one already started for exactly these settings), waits
 * for it and downloads the model and its pictures. The task id is written to disk before waiting,
 * so an interrupted run resumes the same task instead of paying twice.
 */
async function runTask(ctx: NodeContext, endpoint: string, body: () => Promise<Record<string, unknown>>): Promise<{ glb: string; task: MeshyTask }> {
  const jobFile = Bun.file(ctx.statePath("job.json"));
  let id: string;
  if (await jobFile.exists()) {
    id = ((await jobFile.json()) as { id: string }).id;
    ctx.log(`resuming Meshy task ${id}`);
  } else {
    id = await meshyCreate(endpoint, await body());
    await Bun.write(jobFile, JSON.stringify({ id, endpoint, status: "PENDING" }));
    ctx.log(`started Meshy task ${id}`);
  }

  const started = Date.now();
  let task: MeshyTask;
  for (let i = 0; ; i++) {
    task = await meshyTask(endpoint, id);
    if (DONE.has(task.status)) break;
    const elapsed = (Date.now() - started) / 1000;
    if (elapsed > 30 * 60) throw new Error(`Meshy task ${id} is still ${task.status.toLowerCase().replace("_", " ")} after 30 minutes; run it again later to pick it up`);
    if (i % 3 === 0) ctx.log(`${task.status.toLowerCase().replace("_", " ")}${task.progress ? ` ${task.progress}%` : ""}… ${elapsed.toFixed(0)}s`);
    await Bun.sleep(elapsed < 60 ? 4000 : 8000);
  }

  if (task.status !== "SUCCEEDED") {
    await unlink(jobFile.name!).catch(() => {}); // a clean retry starts a new task
    const why = task.task_error?.message?.trim();
    throw new Error(`Meshy ${task.status === "CANCELED" ? "canceled" : "couldn't make"} the 3D model${why ? `: ${why}` : ""}.`);
  }
  const url = task.model_urls?.glb;
  if (!url) throw new Error("Meshy finished the model but gave no GLB file");
  const glb = ctx.tmpPath("glb");
  await meshyDownload(url, glb);

  // the pictures from around it, kept next to the model where previews and 3D → Image find them
  const pictures: Partial<Record<ModelView, string>> = { ...task.thumbnail_urls };
  if (!pictures.front && task.thumbnail_url) pictures.front = task.thumbnail_url;
  await Promise.all(Object.entries(pictures).map(async ([view, link]) => {
    if (!link) return;
    try {
      await meshyDownload(link, ctx.statePath(`view-${view}.png`));
    } catch (e) {
      ctx.log(`couldn't download the ${view} picture: ${e instanceof Error ? e.message : e}`);
    }
  }));

  const credits = task.consumed_credits;
  if (typeof credits === "number" && credits > 0) {
    ctx.addCost(Number((credits * USD_PER_CREDIT).toFixed(4)));
    ctx.log(`done, ${credits} credits`);
  }
  await Bun.write(jobFile, JSON.stringify({ id, endpoint, status: task.status, consumed_credits: credits }));
  return { glb, task };
}

export const modelGenerate: NodeDef<ModelParams> = {
  type: "model.generate",
  title: "Image → 3D",
  group: "3d",
  hint: "A 3D model of the thing or person in a picture. Give it more sides (front, side, back) for a better back.",
  description:
    "1-4 pictures of one object or person → a textured 3D model (GLB) via Meshy, with pictures of it from the front, right, " +
    "back and left. image1 is the front; add the same thing from other sides as image2..image4 (a character sheet's side " +
    "and back views, a product from behind) so Meshy doesn't have to guess them. Plain backgrounds and the whole object in " +
    "frame work best. Use model.view to get a picture of it from one side for image.generate or video.generate (a turnaround " +
    "from one photo). Needs the Meshy key (a Meshy Pro plan or credits). Paid in Meshy credits: 30 (about $0.60) textured " +
    "with meshy-7.5, 15 with meshy-6-lite; takes 1-4 minutes.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["image"], gives: ["model"] },
  textParams: ["texture_prompt"],
  titleFor: (inputs) => (PICTURES.filter((k) => inputs[k]).length > 1 ? "Images → 3D" : "Image → 3D"),
  output: () => "model",
  inputs: Object.fromEntries(PICTURES.map((k, i) => [k, {
    kind: "image" as const, optional: i > 0, more: i > 0,
    label: i === 0 ? "Front" : `Another side`,
    description: i === 0 ? "the object or person from the front, whole and on a plain background" : "the same from another side (left, back, right, top or bottom)",
  }])),
  params: Params,

  validate(p, inputs, running) {
    if (p.pbr && p.texture === false) throw new Error("Material maps (pbr) need the texture on.");
    const ultra = p.detail && p.detail !== "standard";
    if (ultra && p.model === "meshy-6-lite") throw new Error("Ultra detail needs meshy-7.5 or meshy-7.1, not meshy-6-lite.");
    const several = PICTURES.filter((k) => inputs[k]).length > 1;
    if (several && p.detail === "4k" && p.model === "meshy-7.1") throw new Error("4k detail from several pictures needs meshy-7.5.");
    if (running && !meshyConnected()) throw new Error("Image → 3D runs on Meshy, which isn't connected. Add the Meshy key in Settings.");
    if (running && !inputs.image1) throw new Error("Connect a picture of the front to Front.");
  },

  estimateCost: (p) => modelCredits(p) * USD_PER_CREDIT,

  async run(p, inputs, ctx) {
    const pictures = PICTURES.map((k) => inputs[k]).filter((m): m is Media => !!m);
    if (!pictures.length) throw new Error("Connect a picture of the front to Front.");
    const several = pictures.length > 1;

    /** A picture as a JPEG no larger than 2048 px: plenty for Meshy, and a fraction of a PNG's upload. */
    const picture = async (m: Media) => {
      if (/\.jpe?g$/i.test(m.path) && Math.max(m.width, m.height) <= 2048) return meshyImage(m.path);
      const out = ctx.tmpPath("jpg");
      await exec(["ffmpeg", "-v", "error", "-y", "-i", m.path, "-vf", "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease",
        "-q:v", "2", "-frames:v", "1", "-update", "1", out]);
      return meshyImage(out);
    };

    const model = p.model ?? "meshy-7.5";
    ctx.log(`making a 3D model from ${pictures.length} picture${several ? "s" : ""} with ${model} (${modelCredits(p)} credits)`);
    const { glb } = await runTask(ctx, several ? "multi-image-to-3d" : "image-to-3d", async () => {
      const body: Record<string, unknown> = {
        ...(several ? { image_urls: await Promise.all(pictures.map(picture)) } : { image_url: await picture(pictures[0]!) }),
        ai_model: model,
        should_texture: p.texture !== false,
        target_formats: ["glb"],
        multi_view_thumbnails: true,
        thumbnail_resolution: 1024,
      };
      if (p.texture !== false && p.pbr) body.enable_pbr = true;
      if (p.detail && p.detail !== "standard") body.geometry_resolution = p.detail;
      if (p.pose) body.pose_mode = p.pose;
      if (p.polycount) Object.assign(body, { should_remesh: true, target_polycount: p.polycount });
      if (p.texture !== false && p.texture_prompt?.trim()) body.texture_prompt = p.texture_prompt.trim();
      return body;
    });
    const views = Object.fromEntries(MODEL_VIEWS.flatMap((v) => {
      const path = ctx.statePath(`view-${v}.png`);
      return Bun.file(path).size > 0 ? [[v, path]] : [];
    }));
    const front = views.front ? await probe(views.front).catch(() => null) : null;
    return { kind: "model", path: glb, width: front?.width ?? 0, height: front?.height ?? 0, ...(Object.keys(views).length ? { views } : {}) };
  },
};

// ------------------------------------------------------------------ model.view

const ViewParams = z.object({
  view: z.enum(MODEL_VIEWS).optional().describe("which side: front (default), right, back or left"),
}).strict();

export const modelView: NodeDef<z.infer<typeof ViewParams>> = {
  type: "model.view",
  title: "3D → Image",
  group: "3d",
  hint: "A picture of a 3D model from one side: front, right, back or left.",
  description:
    "3D model → image: the model seen from the front, right, back or left, on a plain background. Feed it to image.generate " +
    "as a reference (the same product or character from another side) or to video.generate as a start image. Free and local.",
  category: "filter",
  version: 1,
  io: { takes: ["model"], gives: ["image"] },
  output: () => "image",
  inputs: { model: { kind: "model", label: "3D model" } },
  params: ViewParams,
  async run(p, { model }, ctx) {
    const view = p.view ?? "front";
    const views = model!.views ?? modelViews(model!.path);
    const src = views[view];
    if (!src || !(await Bun.file(src).exists())) {
      const have = Object.keys(views);
      throw new Error(have.length
        ? `This 3D model has no picture from the ${view}; it has ${have.join(", ")}.`
        : "This 3D model has no pictures of itself. Models made with Image → 3D have them; a .glb file of your own doesn't.");
    }
    const out = ctx.tmpPath("png");
    await copyFile(src, out);
    return probe(out);
  },
};
