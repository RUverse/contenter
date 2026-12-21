import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { kindFromPath } from "./ffmpeg.ts";
import { FormatSchema, GraphNodeSchema, PositionSchema, ProjectSchema, TimelineSchema, type Project } from "./project.ts";
import { StoryboardSchema } from "./storyboard.ts";
import { makeFields, type FieldSpec } from "./workflow-fields.ts";

/**
 * A workflow is a saved project you can start from: its nodes, timeline and layout, plus the
 * things to fill in before it is yours. `inputs` are media slots (a product photo), `fields`
 * are words dropped into prompts and texts wherever {{id}} appears.
 */
export const WorkflowSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  title: z.string(),
  description: z.string(),
  /** Rough cost of generating everything, as a plain phrase: "about $0.60". */
  cost: z.string().optional(),
  inputs: z.array(z.object({
    id: z.string(),
    label: z.string(),
    kind: z.enum(["image", "video", "audio", "model"]),
    /** The media.load node this fills. */
    node: z.string(),
    hint: z.string().optional(),
  })).default([]),
  fields: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/),
    label: z.string(),
    default: z.string(),
    hint: z.string().optional(),
    multiline: z.boolean().optional(),
  })).default([]),
  project: z.object({
    format: FormatSchema,
    graph: z.object({ nodes: z.record(z.string(), GraphNodeSchema) }),
    timeline: TimelineSchema,
    storyboard: StoryboardSchema.optional(),
    ui: z.object({
      positions: z.record(z.string(), PositionSchema).optional(),
      scenePositions: z.record(z.string(), z.record(z.string(), PositionSchema)).optional(),
    }).optional(),
  }),
});

export type Workflow = z.infer<typeof WorkflowSchema>;

const dir = (root: string) => join(root, "workflows");

export async function listWorkflows(root: string): Promise<Workflow[]> {
  const files = (await readdir(dir(root)).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
  const out: Workflow[] = [];
  for (const f of files) {
    try {
      out.push(WorkflowSchema.parse(await Bun.file(join(dir(root), f)).json()));
    } catch (e) {
      console.error(`workflows/${f} is not a valid workflow: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

export async function loadWorkflow(root: string, id: string): Promise<Workflow> {
  const w = (await listWorkflows(root)).find((x) => x.id === id);
  if (!w) throw new Error(`workflow "${id}" not found`);
  return w;
}

/** Replaces {{field}} in every string of a JSON value. */
function fill<T>(value: T, words: Record<string, string>): T {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (all, k: string) => words[k] ?? all) as T;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, words)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, words)])) as T;
  }
  return value;
}

/** A new project from a workflow. Media slots left out stay empty for the user to fill in the editor. */
export function instantiate(
  w: Workflow, name: string, title: string | undefined,
  given: { inputs?: Record<string, string>; fields?: Record<string, string> } = {},
): Project {
  const words = Object.fromEntries(w.fields.map((f) => [f.id, given.fields?.[f.id]?.trim() || f.default]));
  const body = fill(structuredClone(w.project), words);
  for (const slot of w.inputs) {
    const node = body.graph.nodes[slot.node];
    if (!node || node.type !== "media.load") throw new Error(`workflow "${w.id}": input "${slot.id}" points at "${slot.node}", which is not a media node`);
    const path = given.inputs?.[slot.id] ?? (typeof node.params?.path === "string" ? node.params.path : "");
    node.params = { path, expects: slot.kind, label: slot.label };
  }
  return ProjectSchema.parse({ name, ...(title ? { title } : {}), ...body });
}

/**
 * Saves a project as a workflow: every one of its media files becomes a slot (keeping the file as
 * the default), and each field's text becomes {{field}} wherever it appears (see workflow-fields.ts).
 * An existing workflow is never overwritten: the id gets a number instead.
 */
export async function saveWorkflow(
  root: string, project: Project,
  { fields: specs = [], ...meta }: { id: string; title: string; description: string; cost?: string; fields?: FieldSpec[] },
): Promise<Workflow & { places: Record<string, number> }> {
  const body = structuredClone({ format: project.format, graph: project.graph, timeline: project.timeline, storyboard: project.storyboard, ui: project.ui });
  if (body.storyboard) {
    delete body.storyboard.reviews;
    delete body.storyboard.autopilot;
    for (const s of body.storyboard.shots) delete s.reviews;
  }
  const { fields, places } = makeFields(body, specs);
  const inputs = Object.entries(body.graph.nodes).filter(([, n]) => n.type === "media.load").map(([id, n]) => {
    const path = typeof n.params?.path === "string" ? n.params.path : "";
    const kind = path ? kindFromPath(path) : (n.params?.expects as "image" | "video" | "audio" | "model" | undefined) ?? "image";
    return { id, label: typeof n.params?.label === "string" ? n.params.label : id.replace(/[_-]+/g, " "), kind, node: id };
  });
  await mkdir(dir(root), { recursive: true });
  let id = meta.id;
  for (let i = 2; await Bun.file(join(dir(root), `${id}.json`)).exists(); i++) id = `${meta.id}-${i}`;
  const w = WorkflowSchema.parse({ ...meta, id, inputs, fields, project: body });
  await Bun.write(join(dir(root), `${w.id}.json`), JSON.stringify({ ...meta, id, inputs, fields, project: body }, null, 2) + "\n");
  return { ...w, places };
}
