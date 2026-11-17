import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { StoryboardSchema } from "./storyboard.ts";

const even = (label: string) => z.number().int().positive().refine((n) => n % 2 === 0, `${label} must be even`);

export const FormatSchema = z.object({
  width: even("width").describe("output width in px, e.g. 1080"),
  height: even("height").describe("output height in px, e.g. 1920"),
  fps: z.number().positive().max(60).describe("output frame rate, e.g. 30"),
});

export const ClipSchema = z.object({
  node: z.string().describe("id of the graph node whose output (video or image) is placed on the timeline"),
  in: z.number().min(0).optional().describe("videos: start offset into the clip in seconds (default 0)"),
  out: z.number().positive().optional().describe("videos: end offset into the clip in seconds (default: clip end)"),
  duration: z.number().positive().max(60).optional().describe("images: seconds to show the still (default 3)"),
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
  node: z.string().describe("id of a node that gives audio (text to speech, a loaded recording, music) or a video whose sound to use"),
  start: z.number().min(0).describe("seconds from the start of the piece where this sound begins"),
  in: z.number().min(0).optional().describe("start offset into the sound in seconds (default 0)"),
  out: z.number().positive().optional().describe("end offset into the sound in seconds (default: its end)"),
  volume: z.number().min(0).max(2).optional().describe("default 1"),
}).strict();

export const MusicSchema = z.object({
  path: z.string().optional().describe("audio file path relative to the project root, usually assets/<file>. Give this or node"),
  node: z.string().optional().describe("id of a node that gives audio, e.g. generated music. Give this or path"),
  duck: z.boolean().optional().describe("lower the music while sound-track clips (voiceover) play (default true)"),
  offset: z.number().min(0).optional().describe("start this many seconds into the song (default 0)"),
  volume: z.number().min(0).max(2).optional().describe("default 0.8"),
  fadeIn: z.number().min(0).optional().describe("seconds (default 0.3)"),
  fadeOut: z.number().min(0).optional().describe("seconds (default 1.0)"),
}).strict().refine((m) => !!m.path !== !!m.node, "music needs either path or node, not both");

export const TimelineSchema = z.object({
  clips: z.array(ClipSchema).describe("clips in playback order; hard cuts between them"),
  texts: z.array(TextSchema).describe("text overlays; may overlap clips and each other"),
  audio: z.array(AudioClipSchema).optional().describe("sound track: voiceover and other sounds placed at a time; they may overlap"),
  music: MusicSchema.nullable().optional().describe("one background track, looped/trimmed to the reel length"),
  clipVolume: z.number().min(0).max(2).optional().describe("volume of the clips' own audio (default 1)"),
});

export const GraphNodeSchema = z.object({
  type: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
});

export const PositionSchema = z.object({ x: z.number(), y: z.number() });

export const ProjectSchema = z.object({
  name: z.string(),
  format: FormatSchema,
  graph: z.object({ nodes: z.record(z.string(), GraphNodeSchema) }),
  timeline: TimelineSchema,
  /** The plan and the user's verdicts on it (see storyboard.ts). */
  storyboard: StoryboardSchema.optional(),
  /** Editor-only state; the engine ignores it. Nodes without a position get auto-laid-out. */
  ui: z.object({ positions: z.record(z.string(), PositionSchema).optional() }).optional(),
});

export type Project = z.infer<typeof ProjectSchema>;
export type Timeline = z.infer<typeof TimelineSchema>;
export type TimelineText = z.infer<typeof TextSchema>;

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const NODE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function projectDir(root: string, name: string): string {
  if (!NAME.test(name)) throw new Error(`invalid project name "${name}" (use lowercase letters, digits, - and _)`);
  return join(root, "projects", name);
}

export async function loadProject(root: string, name: string): Promise<Project> {
  const f = Bun.file(join(projectDir(root, name), "project.json"));
  if (!(await f.exists())) throw new Error(`project "${name}" not found`);
  return ProjectSchema.parse(await f.json());
}

export async function saveProject(root: string, project: Project): Promise<void> {
  const dir = projectDir(root, project.name);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.project.json.${process.pid}.tmp`);
  await Bun.write(tmp, JSON.stringify(ProjectSchema.parse(project), null, 2) + "\n");
  await rename(tmp, join(dir, "project.json")); // atomic: the UI/CLI never sees a half-written file
}

export async function listProjects(root: string): Promise<string[]> {
  const entries = await readdir(join(root, "projects"), { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const e of entries) {
    if (e.isDirectory() && (await Bun.file(join(root, "projects", e.name, "project.json")).exists())) names.push(e.name);
  }
  return names.sort();
}
