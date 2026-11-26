/**
 * One edit step: a picture, notes on what to change (each with the areas it applies to, drawn as
 * boxes or brush strokes, and optionally a picture to take it from) → the edited picture.
 *
 * The image API has no masks, so the model is shown where to work the way people show each
 * other: a copy of the picture with numbered, coloured marks on it, next to the clean picture,
 * and a note per colour. Models that edit well (Nano Banana, GPT Image) follow that closely.
 * With keep_rest, the result is pasted back over the picture inside the marked areas only (with
 * soft edges), so nothing outside them can change, as with Photoshop's Generative Fill.
 *
 * Not a node of its own in the library: the engine runs it for the steps in a node's params.edits.
 */
import { resolve } from "node:path";
import { createCanvas, loadImage, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import { EDIT_TYPE, EditStepSchema, NOTE_COLORS, markBounds, type EditStep, type Mark, type Note } from "../core/edits.ts";
import { probe } from "../core/ffmpeg.ts";
import type { Media, NodeDef } from "../core/types.ts";
import { fileToDataUrl, generateImage, imageModel, type ImageModel } from "../providers/openrouter.ts";
import { imageBytes, imageCost, sniffExt } from "./image-generate.ts";
import { fileHash } from "./media.ts";

const colorOf = (i: number) => NOTE_COLORS[i % NOTE_COLORS.length]!;
const isMarked = (n: Note) => !!n.marks?.length;

/** "9:16" → 0.5625; "auto" and anything unreadable → null. */
function ratioValue(r: string): number | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(r);
  return m ? Number(m[1]) / Number(m[2]) : null;
}

/** The model's shape closest to the picture's, so the edit keeps its framing. */
export function closestRatio(values: string[], width: number, height: number): string | undefined {
  const target = width / height;
  let best: { r: string; d: number } | undefined;
  for (const r of values) {
    const v = ratioValue(r);
    if (!v) continue;
    const d = Math.abs(Math.log(v / target));
    if (!best || d < best.d) best = { r, d };
  }
  return best?.r;
}

/** Default quality tier: 2K when the model has it (sharp enough to build on, without 4K's price). */
function defaultResolution(values: string[]): string | undefined {
  if (values.includes("2K")) return "2K";
  const below = values.filter((v) => v !== "4K");
  return below.at(-1) ?? values[0];
}

/**
 * Whether the result is pasted back inside the marked areas only: asked for (the default) and
 * every note is marked (a note for the whole picture has to be able to change all of it).
 */
export const keepsRest = (step: EditStep) => step.keep_rest !== false && step.notes.length > 0 && step.notes.every(isMarked);

/** How many pictures a step sends: the marked-up copy (when anything is marked), the clean one, and each note's own picture. */
export function picturesSent(step: EditStep): number {
  return (step.notes.some(isMarked) ? 2 : 1) + step.notes.filter((n) => n.ref).length;
}

/** The words sent with the pictures. Exported for tests and for showing what was asked. */
export function editPrompt(step: EditStep): string {
  const marked = step.notes.some(isMarked);
  const lines: string[] = [];
  let next = marked ? 3 : 2;
  if (marked) {
    lines.push(
      "Image 1 is a photo with numbered, coloured marks drawn on it. The marks only show where to make each change; they are not part of the picture.",
      "Image 2 is the same photo without the marks. Edit image 2.",
    );
  } else lines.push("Edit image 1.");
  lines.push("", "Changes:");
  step.notes.forEach((n, i) => {
    const where = isMarked(n) ? `In the area marked in ${colorOf(i).name} with the number ${i + 1}` : "Across the whole picture";
    const ref = n.ref ? ` Use image ${next++} as the reference for this: match what it shows.` : "";
    lines.push(`${i + 1}. ${where}: ${n.text.trim().replace(/\s+$/, "")}${/[.!?]$/.test(n.text.trim()) ? "" : "."}${ref}`);
  });
  lines.push(
    "",
    "Change only what these notes ask for. Keep everything else exactly as it is in the photo: the same person, face, expression, " +
      "pose, body, clothing, framing, camera angle, lighting, colours, sharpness and background, and the same size and shape of picture." +
      (marked ? " Return the clean photo with the changes made, with no marks, outlines, numbers or text added." : ""),
  );
  return lines.join("\n");
}

function tracePath(ctx: SKRSContext2D, m: Extract<Mark, { type: "brush" }>, W: number, H: number) {
  ctx.beginPath();
  const [x0, y0] = m.points[0]!;
  ctx.moveTo(x0 * W, y0 * H);
  // a single click is a dot
  if (m.points.length === 1) ctx.lineTo(x0 * W + 0.01, y0 * H);
  for (const [x, y] of m.points.slice(1)) ctx.lineTo(x * W, y * H);
}

/** The picture with each note's marks in its colour and its number next to them: what the model is shown. */
export function markedUp(img: Image, notes: Note[]): Buffer {
  const W = img.width;
  const H = img.height;
  const c = createCanvas(W, H);
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0, W, H);
  const line = Math.max(3, Math.round(Math.min(W, H) * 0.006));
  notes.forEach((n, i) => {
    if (!n.marks?.length) return;
    const color = colorOf(i).hex;
    for (const m of n.marks) {
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = color;
      if (m.type === "box") {
        ctx.globalAlpha = 0.16;
        ctx.fillRect(m.x * W, m.y * H, m.w * W, m.h * H);
        ctx.globalAlpha = 1;
        ctx.lineWidth = line;
        ctx.strokeRect(m.x * W, m.y * H, m.w * W, m.h * H);
      } else {
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = Math.max(2, m.size * W);
        ctx.lineCap = ctx.lineJoin = "round";
        tracePath(ctx, m, W, H);
        ctx.stroke();
      }
      ctx.restore();
    }
    // the number, at the top-left of the note's first mark, kept inside the picture
    const b = markBounds(n.marks[0]!);
    const r = Math.max(14, Math.round(Math.min(W, H) * 0.024));
    const cx = Math.min(W - r - 2, Math.max(r + 2, b.x * W));
    const cy = Math.min(H - r - 2, Math.max(r + 2, b.y * H));
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = Math.max(2, r * 0.14);
    ctx.strokeStyle = "#000";
    ctx.stroke();
    ctx.fillStyle = colorOf(i).name === "white" || colorOf(i).name === "yellow" || colorOf(i).name === "cyan" ? "#000" : "#fff";
    ctx.font = `bold ${Math.round(r * 1.25)}px Helvetica, Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(i + 1), cx, cy + r * 0.05);
    ctx.restore();
  });
  return c.toBuffer("image/jpeg", 92);
}

/**
 * Where the edit may change the picture: every mark, grown a little and with soft edges, so the
 * pasted-back result blends in. Opaque = the edit, transparent = the picture before.
 */
function maskOf(notes: Note[], W: number, H: number) {
  const c = createCanvas(W, H);
  const ctx = c.getContext("2d");
  const pad = Math.round(Math.min(W, H) * 0.02);
  const feather = Math.max(2, Math.round(Math.min(W, H) * 0.012));
  ctx.filter = `blur(${feather}px)`;
  ctx.fillStyle = ctx.strokeStyle = "#fff";
  for (const n of notes) {
    for (const m of n.marks ?? []) {
      if (m.type === "box") ctx.fillRect(m.x * W - pad, m.y * H - pad, m.w * W + 2 * pad, m.h * H + 2 * pad);
      else {
        ctx.lineWidth = m.size * W + 2 * pad;
        ctx.lineCap = ctx.lineJoin = "round";
        tracePath(ctx, m, W, H);
        ctx.stroke();
      }
    }
  }
  return c;
}

/** The edit pasted over the picture inside the marked areas only. The edit is scaled to cover the picture if its size differs. */
export function pasteMarked(before: Image, after: Image, notes: Note[]): Buffer {
  const W = before.width;
  const H = before.height;
  const out = createCanvas(W, H);
  const o = out.getContext("2d");
  o.drawImage(before, 0, 0, W, H);
  const layer = createCanvas(W, H);
  const l = layer.getContext("2d");
  const scale = Math.max(W / after.width, H / after.height);
  const dw = after.width * scale;
  const dh = after.height * scale;
  l.drawImage(after, (W - dw) / 2, (H - dh) / 2, dw, dh);
  l.globalCompositeOperation = "destination-in";
  l.drawImage(maskOf(notes, W, H), 0, 0);
  o.drawImage(layer, 0, 0);
  return out.toBuffer("image/png");
}

function checkModel(m: ImageModel, step: EditStep) {
  const refs = m.supported_parameters.input_references;
  const max = refs?.type === "range" ? refs.max : 0;
  const need = picturesSent(step);
  if (max < 1) throw new Error(`${m.id} can't edit pictures (it takes no reference images). Pick another model.`);
  if (need > max) {
    throw new Error(`${m.id} takes at most ${max} picture${max === 1 ? "" : "s"}, and this edit sends ${need}` +
      `${step.notes.some(isMarked) ? " (the marked-up picture, the clean one and each note's own picture)" : ""}. Pick another model or use fewer pictures.`);
  }
  if (step.resolution) {
    const spec = m.supported_parameters.resolution;
    if (!spec || spec.type !== "enum") throw new Error(`${m.id} has no quality setting`);
    if (!spec.values.includes(step.resolution)) throw new Error(`${m.id} does not support quality ${step.resolution}. Supported: ${spec.values.join(", ")}`);
  }
}

export const imageEdit: NodeDef<EditStep> = {
  type: EDIT_TYPE,
  title: "Edit picture",
  group: "image",
  hint: "Mark parts of a picture and say what to change there.",
  description: "One edit step of a picture: notes on what to change, each with the areas it applies to. Runs from a node's params.edits.",
  category: "filter",
  paid: true,
  version: 1,
  io: { takes: ["image", "text"], gives: ["image"] },
  output: () => "image",
  inputs: { image: { kind: "image", label: "Picture" } },
  params: EditStepSchema,

  async identity(step) {
    // a note's picture is part of what the edit is: the same file name with other contents is another edit
    const refs = step.notes.map((n) => n.ref).filter((r): r is string => !!r);
    if (!refs.length) return "";
    return (await Promise.all(refs.map((r) => fileHash(r).catch(() => {
      throw new Error(`The picture for a note is missing: ${r}`);
    })))).join(",");
  },

  async validate(step) {
    checkModel(await imageModel(step.model), step);
    for (const n of step.notes) {
      if (n.ref && !(await Bun.file(resolve(n.ref)).exists())) throw new Error(`The picture for a note is missing: ${n.ref}`);
    }
  },

  estimateCost: (step) => imageCost(step.model),

  async run(step, inputs, ctx) {
    const before = inputs.image;
    if (!before || before.kind !== "image") throw new Error("Only pictures can be edited this way.");
    const m = await imageModel(step.model);
    checkModel(m, step);
    const marked = step.notes.some(isMarked);
    const img = await loadImage(before.path);

    const pictures: string[] = [];
    if (marked) pictures.push(`data:image/jpeg;base64,${markedUp(img, step.notes).toString("base64")}`);
    pictures.push(await fileToDataUrl(before.path));
    for (const n of step.notes) if (n.ref) pictures.push(await fileToDataUrl(resolve(n.ref)));

    const body: Record<string, unknown> = {
      model: m.id, prompt: editPrompt(step), n: 1,
      input_references: pictures.map((url) => ({ type: "image_url", image_url: { url } })),
    };
    const ratios = m.supported_parameters.aspect_ratio;
    if (ratios?.type === "enum") {
      const r = closestRatio(ratios.values, before.width, before.height);
      if (r) body.aspect_ratio = r;
    }
    const tiers = m.supported_parameters.resolution;
    if (tiers?.type === "enum") body.resolution = step.resolution ?? defaultResolution(tiers.values);

    ctx.log(`editing with ${m.id}: ${step.notes.length} note${step.notes.length === 1 ? "" : "s"}${marked ? ", marked" : ""}`);
    const res = await generateImage(body);
    const bytes = await imageBytes(res);
    if (typeof res.usage?.cost === "number") {
      ctx.addCost(res.usage.cost);
      ctx.log(`completed, cost $${res.usage.cost.toFixed(3)}`);
    }

    let out: string;
    if (keepsRest(step)) {
      // only the marked areas change: the rest is the picture before, exactly
      const after = await loadImage(Buffer.from(bytes));
      out = ctx.tmpPath("png");
      await Bun.write(out, pasteMarked(img, after, step.notes));
    } else {
      out = ctx.tmpPath(sniffExt(bytes));
      await Bun.write(out, bytes);
    }
    return probe(out);
  },
};
