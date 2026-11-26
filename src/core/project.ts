import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LookSchema, normalizeLook, type Look } from "./grade.ts";
import { StoryboardSchema } from "./storyboard.ts";

const even = (label: string) => z.number().int().positive().refine((n) => n % 2 === 0, `${label} must be even`);

export const FormatSchema = z.object({
  width: even("width").describe("output width in px, e.g. 1080"),
  height: even("height").describe("output height in px, e.g. 1920"),
  fps: z.number().positive().max(60).describe("output frame rate, e.g. 30"),
});

const ITEM_ID = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const itemId = z.string().regex(ITEM_ID, "id: letters, digits, _ and -, starting with a letter");

export const TRANSITIONS = ["crossfade", "fade-black", "fade-white", "slide-left", "slide-up", "wipe-left", "zoom", "blur"] as const;
export const MOTIONS = ["zoom-in", "zoom-out", "pan-left", "pan-right", "pan-up", "pan-down"] as const;

export const TransitionSchema = z.object({
  type: z.enum(TRANSITIONS).describe("how this clip comes in from the one before it"),
  duration: z.number().min(0.1).max(2).optional().describe("seconds the two clips overlap (default 0.5)"),
}).strict();

export const ClipSchema = z.object({
  id: itemId.optional().describe("stable id of this clip; it is also the id of the clip's own canvas (scene). Assigned when omitted"),
  title: z.string().max(80).optional().describe("short name shown on the timeline, e.g. \"Hook\""),
  node: z.string().optional().describe("id of the graph node whose output (video or image) this clip shows. Omit for an empty clip that is filled later"),
  in: z.number().min(0).optional().describe("videos: start offset into the clip in seconds (default 0)"),
  out: z.number().positive().optional().describe("videos: end offset into the clip in seconds (default: clip end)"),
  duration: z.number().positive().max(60).optional().describe("images and empty clips: seconds to show it (default 3)"),
  speed: z.number().min(0.25).max(4).optional().describe("videos: playback speed, 1 = normal, 2 = twice as fast (default 1)"),
  volume: z.number().min(0).max(2).optional().describe("volume of this clip's own sound (default 1; 0 mutes it)"),
  transition: TransitionSchema.optional().describe("transition from the previous clip into this one (default: hard cut)"),
  motion: z.enum(MOTIONS).optional().describe("images: slow camera move over the still (Ken Burns)"),
}).strict();

export const OverlaySchema = z.object({
  id: itemId.optional().describe("stable id of this overlay; also the id of its canvas (scene). Assigned when omitted"),
  title: z.string().max(80).optional().describe("short name shown on the timeline, e.g. \"Product close-up\""),
  node: z.string().optional().describe("id of the graph node whose output (video or image) is laid over the main video. Omit for an empty slot"),
  start: z.number().min(0).describe("seconds from the start of the piece where it appears"),
  in: z.number().min(0).optional().describe("videos: start offset into the clip in seconds (default 0)"),
  out: z.number().positive().optional().describe("videos: end offset into the clip in seconds (default: clip end)"),
  duration: z.number().positive().max(60).optional().describe("images and empty slots: seconds to show it (default 3)"),
  speed: z.number().min(0.25).max(4).optional().describe("videos: playback speed (default 1)"),
  volume: z.number().min(0).max(2).optional().describe("volume of the overlay's own sound (default 0: silent, the main video's sound keeps playing)"),
  motion: z.enum(MOTIONS).optional().describe("images: slow camera move over the still"),
}).strict();

export const TextSchema = z.object({
  text: z.string().min(1).describe("text to burn in; use \\n for line breaks, emoji are supported"),
  start: z.number().min(0).describe("seconds from the start of the reel"),
  end: z.number().positive().describe("seconds from the start of the reel"),
  position: z.enum(["top", "center", "bottom"]).optional()
    .describe("vertical placement inside reel-safe areas (default top: clear of the app UI)"),
  y: z.number().min(0).max(1).optional().describe("vertical center of the text block as a fraction of height; overrides position"),
  size: z.number().positive().max(400).optional().describe("font size in px relative to a 1080px-wide frame (default 76)"),
  font: z.string().optional().describe('font family (default "Avenir Next"); system fonts and assets/fonts/* are available'),
  weight: z.number().int().min(100).max(900).optional().describe("font weight (default 800)"),
  color: z.string().optional().describe("fill color (default #ffffff)"),
  stroke: z.string().optional().describe('outline color (default #000000, "none" to disable)'),
  strokeWidth: z.number().min(0).optional().describe("outline width in px at 1080 width (default size*0.14)"),
  box: z.string().optional().describe("background box color with alpha, e.g. #000000b3 (default none)"),
  align: z.enum(["left", "center", "right"]).optional(),
  maxWidth: z.number().min(0.2).max(1).optional().describe("wrap width as a fraction of frame width (default 0.86)"),
  fade: z.number().min(0).max(2).optional().describe("fade in/out seconds (default 0.15)"),
}).strict();

export const AudioClipSchema = z.object({
  id: itemId.optional().describe("stable id of this sound; also the id of its canvas (scene). Assigned when omitted"),
  node: z.string().describe("id of a node that gives audio (text to speech, a loaded recording, music) or a video whose sound to use"),
  start: z.number().min(0).describe("seconds from the start of the piece where this sound begins"),
  in: z.number().min(0).optional().describe("start offset into the sound in seconds (default 0)"),
  out: z.number().positive().optional().describe("end offset into the sound in seconds (default: its end)"),
  volume: z.number().min(0).max(2).optional().describe("default 1"),
}).strict();

export const MusicSchema = z.object({
  path: z.string().optional().describe("audio file path relative to the project root, usually assets/<file>. Give this or node"),
  node: z.string().optional().describe("id of a node that gives audio, e.g. generated music. Give this or path"),
  duck: z.boolean().optional().describe("lower the music while something is heard over it: a clip's own sound or the sound track (default true)"),
  offset: z.number().min(0).optional().describe("start this many seconds into the song (default 0)"),
  volume: z.number().min(0).max(2).optional().describe("default 0.8"),
  fadeIn: z.number().min(0).optional().describe("seconds (default 0.3)"),
  fadeOut: z.number().min(0).optional().describe("seconds (default 1.0)"),
}).strict().refine((m) => !!m.path !== !!m.node, "music needs either path or node, not both");

export type Clip = Omit<z.infer<typeof ClipSchema>, "id"> & { id: string };
export type AudioClip = Omit<z.infer<typeof AudioClipSchema>, "id"> & { id: string };
export type Overlay = Omit<z.infer<typeof OverlaySchema>, "id"> & { id: string };
export type TimelineText = z.infer<typeof TextSchema>;
export type Music = z.infer<typeof MusicSchema>;

export interface Timeline {
  clips: Clip[];
  /** Pictures laid over the main video at a time (cutaways, b-roll). The main video's sound keeps playing under them. */
  overlays?: Overlay[];
  texts: TimelineText[];
  audio?: AudioClip[];
  music?: Music | null;
  clipVolume?: number;
  /** Colors and film texture for the whole picture, applied when rendering, under the texts. */
  look?: Look;
}

/** The scene id that belongs to the music lane (there is only one music item). */
export const MUSIC_SCENE = "music";

/** Gives every clip and sound an id (older projects and the AI may leave them out). */
function withIds<T extends { id?: string }>(items: T[], prefix: string, taken: Set<string>): (T & { id: string })[] {
  for (const it of items) if (it.id) taken.add(it.id);
  let n = 1;
  return items.map((it) => {
    if (it.id) return it as T & { id: string };
    while (taken.has(`${prefix}${n}`)) n++;
    const id = `${prefix}${n}`;
    taken.add(id);
    return { ...it, id };
  });
}

export const TimelineSchema = z.object({
  clips: z.array(ClipSchema).describe("the main video: clips in playback order, each with its own sound"),
  overlays: z.array(OverlaySchema).optional().describe("pictures laid over the main video at a time (b-roll over a talking head); the main video's sound keeps playing under them"),
  texts: z.array(TextSchema).describe("text overlays; may overlap clips and each other"),
  audio: z.array(AudioClipSchema).optional().describe("sound track: voiceover and other sounds placed at a time; they may overlap"),
  music: MusicSchema.nullable().optional().describe("one background track, looped/trimmed to the reel length"),
  clipVolume: z.number().min(0).max(2).optional().describe("volume of the clips' own audio (default 1)"),
  look: LookSchema.nullable().optional()
    .describe("the look of the whole video: colors (adjust) and film texture (film), applied to the whole picture after clips, transitions and overlays and before texts; null removes it"),
}).transform(({ look: rawLook, ...t }): Timeline => {
  const taken = new Set<string>([MUSIC_SCENE]);
  const clips = withIds(t.clips, "clip", taken);
  const overlays = t.overlays ? withIds(t.overlays, "over", taken) : undefined;
  const audio = t.audio ? withIds(t.audio, "sound", taken) : undefined;
  const look = normalizeLook(rawLook);
  return { ...t, clips, ...(overlays ? { overlays } : {}), ...(audio ? { audio } : {}), ...(look ? { look } : {}) } as Timeline;
});

export const GraphNodeSchema = z.object({
  type: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  scene: z.string().optional(),
});

export const PositionSchema = z.object({ x: z.number(), y: z.number() });

export const ProjectSchema = z.object({
  name: z.string(),
  /** Display name; the folder name is `name`. */
  title: z.string().max(120).optional(),
  format: FormatSchema,
  graph: z.object({ nodes: z.record(z.string(), GraphNodeSchema) }),
  timeline: TimelineSchema,
  /** The plan and the user's verdicts on it (see storyboard.ts). */
  storyboard: StoryboardSchema.optional(),
  /** Most this project may spend in all (USD, from the spending ledger); runs that would go over it are refused. */
  cap_usd: z.number().min(0).optional(),
  /** Editor-only state; the engine ignores it. Nodes without a position get auto-laid-out. */
  ui: z.object({
    positions: z.record(z.string(), PositionSchema).optional(),
    /** Where a node sits on a canvas that isn't its own (a shared photo placed next to each clip's nodes): canvas id → node id → position. */
    scenePositions: z.record(z.string(), z.record(z.string(), PositionSchema)).optional(),
  }).optional(),
});

export type Project = z.infer<typeof ProjectSchema>;

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const NODE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** A folder-safe project name from whatever the user typed. */
export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "project";
}

export function projectDir(root: string, name: string): string {
  if (!NAME.test(name)) throw new Error(`invalid project name "${name}" (use lowercase letters, digits, - and _)`);
  return join(root, "projects", name);
}

const projectFile = (root: string, name: string) => join(projectDir(root, name), "project.json");

export async function projectExists(root: string, name: string): Promise<boolean> {
  return Bun.file(projectFile(root, name)).exists();
}

export async function loadProject(root: string, name: string): Promise<Project> {
  const f = Bun.file(projectFile(root, name));
  if (!(await f.exists())) throw new Error(`project "${name}" not found`);
  return ProjectSchema.parse(await f.json());
}

// ------------------------------------------------------------ history (undo / redo)

const HISTORY_MAX = 80;
const historyDir = (root: string, name: string) => join(root, ".cache", "history", name);

async function sorted(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
}

let stampSeq = 0;
/** Sortable, unique within a process even for saves in the same millisecond. */
const stamp = () => `${Date.now().toString().padStart(14, "0")}-${process.pid}-${(stampSeq++).toString().padStart(6, "0")}`;

async function writeProjectFile(root: string, project: Project): Promise<void> {
  const dir = projectDir(root, project.name);
  await mkdir(dir, { recursive: true });
  // unique per save: two saves at once in one process must not write the same temp file
  const tmp = join(dir, `.project.json.${stamp()}.tmp`);
  await Bun.write(tmp, JSON.stringify(ProjectSchema.parse(project), null, 2) + "\n");
  await rename(tmp, join(dir, "project.json")); // atomic: the UI/CLI never sees a half-written file
}

/**
 * Saves the project. The version it replaces is kept for undo (whoever made the change: the
 * editor, the CLI or an AI over MCP), and any redo steps are dropped.
 */
export async function saveProject(root: string, project: Project): Promise<void> {
  const current = Bun.file(projectFile(root, project.name));
  if (await current.exists()) {
    const before = await current.text();
    if (before === JSON.stringify(ProjectSchema.parse(project), null, 2) + "\n") return;
    const dir = historyDir(root, project.name);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, `${stamp()}.json`), before);
    await rm(join(dir, "redo"), { recursive: true, force: true });
    const files = await sorted(dir);
    await Promise.all(files.slice(0, Math.max(0, files.length - HISTORY_MAX)).map((f) => rm(join(dir, f), { force: true })));
  }
  await writeProjectFile(root, project);
}

async function step(root: string, name: string, from: string, to: string, nothing: string): Promise<Project> {
  const files = await sorted(from);
  const last = files.at(-1);
  if (!last) throw new Error(nothing);
  const restored = ProjectSchema.parse(await Bun.file(join(from, last)).json());
  await mkdir(to, { recursive: true });
  await Bun.write(join(to, `${stamp()}.json`), await Bun.file(projectFile(root, name)).text());
  await writeProjectFile(root, restored);
  await rm(join(from, last), { force: true });
  return restored;
}

export function undoProject(root: string, name: string): Promise<Project> {
  const dir = historyDir(root, name);
  return step(root, name, dir, join(dir, "redo"), "Nothing to undo");
}

export function redoProject(root: string, name: string): Promise<Project> {
  const dir = historyDir(root, name);
  return step(root, name, join(dir, "redo"), dir, "Nothing to redo");
}

export async function historyDepth(root: string, name: string): Promise<{ undo: number; redo: number }> {
  const dir = historyDir(root, name);
  const [u, r] = await Promise.all([sorted(dir), sorted(join(dir, "redo"))]);
  return { undo: u.length, redo: r.length };
}

export async function listProjects(root: string): Promise<string[]> {
  const entries = await readdir(join(root, "projects"), { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const e of entries) {
    if (e.isDirectory() && (await Bun.file(join(root, "projects", e.name, "project.json")).exists())) names.push(e.name);
  }
  return names.sort();
}
