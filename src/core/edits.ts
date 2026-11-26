/**
 * Edits: changes made to a picture by marking parts of it and saying what to do there, like
 * Photoshop's AI markup or Higgsfield's Draw-to-Edit. They live on the node that makes the picture
 * (params.edits, applied in order after it), so a picture edited ten times is still one node, and
 * every step is a version of its own: cached under its own key, so going back to any step is free
 * and changing step 3 only re-makes 3 and what comes after it.
 */
import { z } from "zod";

/** Coordinates are fractions of the picture (0..1 from the top left), so marks fit any size of it. */
const unit = z.number().min(0).max(1);

export const MarkSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("box"),
    x: unit, y: unit, w: z.number().gt(0).max(1), h: z.number().gt(0).max(1),
  }).strict().describe("a rectangle: its top-left corner (x, y) and size (w, h)"),
  z.object({
    type: z.literal("brush"),
    points: z.array(z.tuple([unit, unit])).min(1).max(4000),
    size: z.number().gt(0).max(0.5).describe("brush width, as a fraction of the picture's width"),
  }).strict().describe("a painted stroke through these points"),
]);

export const NoteSchema = z.object({
  text: z.string().trim().min(1, "Say what to change.").max(2000).describe("what to change, in plain words"),
  marks: z.array(MarkSchema).max(60).optional().describe("where: none means the whole picture"),
  ref: z.string().optional().describe("a picture to take it from (e.g. assets/horn.png): the model is told to use it for this change"),
}).strict();

export const EditStepSchema = z.object({
  model: z.string().describe("image model that does the edit (list_models kind=image; it must take reference images)"),
  notes: z.array(NoteSchema).min(1).max(8),
  keep_rest: z.boolean().optional()
    .describe("only the marked areas may change: the rest is copied back from the picture before, pixel for pixel (default true; applies when every note is marked)"),
  resolution: z.string().optional().describe("model-specific tier, e.g. \"2K\" (default: the one closest to the picture's size)"),
  take: z.number().int().optional().describe("not sent to the model; bump for another try of the same edit"),
}).strict();

export type Mark = z.infer<typeof MarkSchema>;
export type Note = z.infer<typeof NoteSchema>;
export type EditStep = z.infer<typeof EditStepSchema>;

/** Most steps one node may carry. */
export const MAX_EDITS = 40;
export const EditsSchema = z.array(EditStepSchema).max(MAX_EDITS);

/** The type edit steps are recorded under (ledger, run times, takes' model). */
export const EDIT_TYPE = "image.edit";

/** One colour per note, in order, so "the red area" in the prompt is the red marks on the picture. */
export const NOTE_COLORS = [
  { name: "red", hex: "#ff2d55" },
  { name: "blue", hex: "#0a84ff" },
  { name: "yellow", hex: "#ffd60a" },
  { name: "green", hex: "#30d158" },
  { name: "purple", hex: "#bf5af2" },
  { name: "orange", hex: "#ff9f0a" },
  { name: "cyan", hex: "#64d2ff" },
  { name: "white", hex: "#ffffff" },
] as const;

/**
 * Image models that edit well, best first, with what they are good at: from side-by-side tries
 * on the same marked-up pictures. The editor offers these first; any model that takes two or
 * more reference images can edit.
 */
export const EDIT_MODELS: { id: string; note: string }[] = [
  { id: "google/gemini-nano-banana-2.1", note: "Best at keeping faces and small details, and at following marks and notes closely. Up to 4K." },
  { id: "openai/gpt-image-2.6-sunburst", note: "Best at big changes of shape (much wider clothes, a new silhouette). Smaller pictures, softer faces." },
  { id: "google/gemini-3-pro-image", note: "Strong all-rounder for edits." },
  { id: "black-forest-labs/flux-3-image", note: "Good detail; follows marks less closely." },
  { id: "bytedance-seed/seedream-5-5", note: "Cheap and quick; tends to ignore small marks and redraw more than asked." },
];

export const hasEdits = (params: Record<string, unknown> | undefined): boolean =>
  Array.isArray(params?.edits) && (params.edits as unknown[]).length > 0;

/** A node's own settings and its edit steps (unchecked: check() validates them). */
export function splitEdits(params: Record<string, unknown> | undefined): { base: Record<string, unknown>; edits: EditStep[] } {
  const { edits, ...base } = params ?? {};
  return { base, edits: Array.isArray(edits) ? (edits as EditStep[]) : [] };
}

/** The params with only the first n edit steps (0: none, the picture as the node makes it). */
export function keepEdits(params: Record<string, unknown>, n: number): Record<string, unknown> {
  const { base, edits } = splitEdits(params);
  return n > 0 ? { ...base, edits: edits.slice(0, n) } : base;
}

/** The "take" that a retake bumps: the last edit's when there are edits (the base stays as it is). */
export function takeOf(params: Record<string, unknown>): number {
  const { base, edits } = splitEdits(params);
  const last = edits.at(-1);
  return Number((last ? last.take : base.take) ?? 0);
}

/** Params for another try: the last edit's take when there are edits, else the node's own. take 0 = none. */
export function withTake(params: Record<string, unknown>, take: number): Record<string, unknown> {
  const { base, edits } = splitEdits(params);
  const last = edits.at(-1);
  if (!last) {
    const { take: _, ...rest } = base;
    return take ? { ...rest, take } : rest;
  }
  const { take: __, ...step } = last;
  return { ...base, edits: [...edits.slice(0, -1), take ? { ...step, take } : step] };
}

/** Params with another model: the last edit's when there are edits (a variant of the edit, not of the picture under it). */
export function withModel(params: Record<string, unknown>, model: string): Record<string, unknown> {
  const { base, edits } = splitEdits(params);
  const last = edits.at(-1);
  return last ? { ...base, edits: [...edits.slice(0, -1), { ...last, model }] } : { ...base, model };
}

/** Where a mark's area is, in fractions of the picture: for labels and masks. */
export function markBounds(m: Mark): { x: number; y: number; w: number; h: number } {
  if (m.type === "box") return { x: m.x, y: m.y, w: m.w, h: m.h };
  const xs = m.points.map((p) => p[0]);
  const ys = m.points.map((p) => p[1]);
  const half = m.size / 2;
  const x = Math.min(...xs) - half;
  const y = Math.min(...ys) - half;
  return { x, y, w: Math.max(...xs) + half - x, h: Math.max(...ys) + half - y };
}
