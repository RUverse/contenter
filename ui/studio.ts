import { createContext, useContext, useSyncExternalStore } from "react";
import { clipTiming, layoutClips } from "../src/core/timing";
import type {
  Asset, Clip, Draft, EditStep, Estimate, Overlay, Sound, Format, ImageModel, Kind, MusicModel, NodeType, Project, ProjectNode, RunSummary, SpeechModel,
  VideoModel,
} from "./api";
import { api, money } from "./api";

export type Selection =
  | { kind: "node"; id: string }
  | { kind: "clip"; id: string }
  | { kind: "overlay"; id: string }
  | { kind: "text"; index: number }
  | { kind: "sound"; id: string }
  | { kind: "music" }
  | { kind: "look" }
  | null;

export type PreviewMode = "timeline" | "selected" | "export";

export interface StudioCtx {
  project: Project;
  types: Record<string, NodeType>;
  videoModels: VideoModel[];
  imageModels: ImageModel[];
  speechModels: SpeechModel[];
  musicModels: MusicModel[];
  assets: Asset[];
  selection: Selection;
  /** Selecting a clip or sound also opens its canvas. */
  select(s: Selection): void;
  /** The canvas on screen: a timeline item's id, or null for the whole project. */
  scene: string | null;
  setScene(scene: string | null): void;
  runs: RunSummary[];
  draft: Draft | null;
  draftBusy: boolean;
  previewMode: PreviewMode;
  setPreviewMode(m: PreviewMode): void;
  reelVersion: number;
  refresh(): void;
  refreshAssets(): void;
  notify(message: string, tone?: "info" | "error"): void;
  /** Runs an API call; errors become toasts. Resolves undefined on failure. */
  act<T>(fn: () => Promise<T>): Promise<T | undefined>;
  /** Spend-aware run: callers confirm the estimate first. */
  run(opts: { nodes?: string[]; render?: boolean; estimate: Estimate }): Promise<void>;
}

export const Ctx = createContext<StudioCtx | null>(null);
export function useStudio(): StudioCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useStudio outside provider");
  return c;
}

// ------------------------------------------------------------ playhead

type Listener = () => void;

/**
 * Where the timeline player is. Kept outside React state so 30 updates a second only re-render
 * the playhead line and the clock, not the whole editor.
 */
class Playhead {
  time = 0;
  playing = false;
  private listeners = new Set<Listener>();
  private seekers = new Set<(t: number) => void>();
  private togglers = new Set<Listener>();
  subscribe = (fn: Listener) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  /** Called by the player as it plays. */
  report(time: number, playing: boolean) {
    if (time === this.time && playing === this.playing) return;
    this.time = time;
    this.playing = playing;
    for (const fn of this.listeners) fn();
  }
  /** Ask the player to jump. */
  seek(t: number) {
    this.report(Math.max(0, t), this.playing);
    for (const fn of this.seekers) fn(this.time);
  }
  toggle() { for (const fn of this.togglers) fn(); }
  onSeek(fn: (t: number) => void) { this.seekers.add(fn); return () => { this.seekers.delete(fn); }; }
  onToggle(fn: Listener) { this.togglers.add(fn); return () => { this.togglers.delete(fn); }; }
}
export const playhead = new Playhead();
export const usePlayheadTime = () => useSyncExternalStore(playhead.subscribe, () => playhead.time);
export const usePlaying = () => useSyncExternalStore(playhead.subscribe, () => playhead.playing);

// ------------------------------------------------------------ formats

export const FORMATS: { id: string; label: string; where: string; width: number; height: number }[] = [
  { id: "9:16", label: "Vertical", where: "Reels, TikTok, Shorts", width: 1080, height: 1920 },
  { id: "4:5", label: "Portrait", where: "Instagram feed", width: 1080, height: 1350 },
  { id: "1:1", label: "Square", where: "Feed posts, ads", width: 1080, height: 1080 },
  { id: "16:9", label: "Wide", where: "YouTube, web", width: 1920, height: 1080 },
];

const RATIOS = ["9:16", "3:4", "4:5", "1:1", "5:4", "4:3", "16:9", "21:9"];
const ratioValue = (r: string) => { const [a, b] = r.split(":").map(Number); return a! / b!; };
/** The aspect ratio name closest to a size, from a list a model supports. */
export function nearestRatio(f: { width: number; height: number }, allowed: string[] = RATIOS): string {
  const want = f.width / f.height;
  const list = allowed.filter((r) => /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(r));
  return (list.length ? list : RATIOS).reduce((a, b) => (Math.abs(Math.log(ratioValue(b) / want)) < Math.abs(Math.log(ratioValue(a) / want)) ? b : a));
}

// ------------------------------------------------------------ nodes

export const DEFAULT_VIDEO_MODEL = "google/veo-3.1-lite";
export const DEFAULT_IMAGE_MODEL = "bytedance-seed/seedream-5-0-flash";
export const DEFAULT_SPEECH_MODEL = "elevenlabs/eleven-v4-turbo";
export const DEFAULT_MUSIC_MODEL = "google/lyria-3-clip-preview";
export const DEFAULT_AVATAR_MODEL = "heygen/avatar-iv";

export function defaultParams(type: string, format: Format): Record<string, unknown> {
  const ratio = nearestRatio(format);
  switch (type) {
    case "media.fit": return { width: format.width, height: format.height, mode: "cover" };
    case "media.adjust": return {};
    case "media.film": return { preset: "35mm" };
    case "media.match": return {};
    case "media.text": return { text: "", position: "top" };
    case "video.frame": return { at: "last" };
    case "video.avatar":
      return { model: DEFAULT_AVATAR_MODEL, script: "", voice: "Cassidy (English, female)", resolution: "720p", aspect_ratio: nearestRatio(format, ["9:16", "16:9", "1:1"]) };
    case "video.recast": return { resolution: "1080P", enhance_realism: true, prompt: "" };
    case "model.generate": return { model: "meshy-7.5" };
    case "model.view": return { view: "back" };
    case "audio.speech": return { model: DEFAULT_SPEECH_MODEL, text: "" };
    case "audio.music": return { model: DEFAULT_MUSIC_MODEL, prompt: "" };
    case "image.generate": return { model: DEFAULT_IMAGE_MODEL, prompt: "", aspect_ratio: ratio };
    case "image.describe": return { what: "style" };
    case "video.generate":
      return { model: DEFAULT_VIDEO_MODEL, prompt: "", duration: 4, resolution: "720p", aspect_ratio: nearestRatio(format, ["9:16", "16:9"]), generate_audio: false };
    default: return {};
  }
}

const BASE: Record<string, string> = {
  "media.fit": "crop", "media.adjust": "adjust", "media.film": "film", "media.match": "match", "media.text": "text", "image.generate": "image", "image.describe": "describe", "video.frame": "frame",
  "video.generate": "video", "video.avatar": "talk", "video.recast": "recast", "model.generate": "model3d", "model.view": "view", "audio.speech": "voice", "audio.music": "music",
};

export function newNodeId(project: Project, base: string, also: string[] = []): string {
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "n$1") || "node";
  const taken = new Set([...project.nodes.map((n) => n.id), ...also]);
  for (let i = 1; ; i++) {
    const id = `${stem}_${i}`;
    if (!taken.has(id)) return id;
  }
}

export function idBaseFor(type: string, assetPath?: string): string {
  if (assetPath) return assetPath.split("/").pop()!.replace(/\.[^.]+$/, "").slice(0, 24);
  return BASE[type] ?? type.split(".").pop()!;
}

/** A fresh id for a clip or sound. */
export function newItemId(project: Project, prefix: "clip" | "sound" | "over"): string {
  const tl = project.timeline;
  const taken = new Set([...tl.clips.map((c) => c.id), ...(tl.overlays ?? []).map((o) => o.id), ...(tl.audio ?? []).map((a) => a.id)]);
  for (let i = 1; ; i++) if (!taken.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

/** Kind of media a node gives; the server works it out from the graph, before anything runs. */
export function outputKind(project: Project, id: string): Kind | null {
  return project.nodes.find((x) => x.id === id)?.kind ?? null;
}

/** Whether a node's result can be heard: audio, or a video with sound. */
export function hasSound(n: ProjectNode): boolean {
  return n.kind === "audio" || (n.kind === "video" && n.gives.includes("audio"));
}

/** The picture that stands for a node: its output, or the file it loads. */
export function nodePicture(n: ProjectNode | undefined): string | null {
  if (!n) return null;
  return n.output?.file ?? (n.type === "media.load" && n.params.path ? String(n.params.path) : null);
}

/** A picture's edit steps (marked areas and notes, applied in order after the node makes it). */
export function editsOf(params: Record<string, unknown>): EditStep[] {
  return Array.isArray(params.edits) ? (params.edits as EditStep[]) : [];
}

/** The change "Try again" makes: another try of the last edit on an edited picture, else of the node itself. */
export function retryPatch(params: Record<string, unknown>): Record<string, unknown> {
  const edits = editsOf(params);
  const last = edits.at(-1);
  if (last) return { edits: [...edits.slice(0, -1), { ...last, take: (last.take ?? 0) + 1 }] };
  return { take: Number(params.take ?? 0) + 1 };
}

/** Whether a node shows a picture that can be edited: one it made (even out of date) or a photo of yours. */
export function canEditPicture(n: ProjectNode): boolean {
  if (n.kind !== "image") return false;
  if (n.output?.kind === "image" || n.previous?.output.kind === "image") return true;
  return n.type === "media.load" && !!n.params.path;
}

/** "google/veo-3.1-lite" → "Veo 3.1 Lite" */
export function modelName(id: string): string {
  const rest = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  return rest.replace(/:free$/, " (free)").replace(/[-_]+/g, " ").replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/(\d) (\d)\b/g, "$1.$2");
}

export function videoPricePerSecond(m: VideoModel, resolution?: string): number | null {
  const p = m.usd_per_second_no_audio;
  if (typeof p === "string") return null;
  const v = (resolution && p[resolution]) ?? Math.min(...Object.values(p));
  return Number.isFinite(v) ? (v as number) : null;
}

/** Meshy's models for Image → 3D (src/nodes/model3d.ts), best first. */
const MESHY_MODELS = [
  { id: "meshy-7.5", label: "Meshy 7.5", lite: false },
  { id: "meshy-7.1", label: "Meshy 7.1", lite: false },
  { id: "meshy-6-lite", label: "Meshy 6 Lite (fast, less detail)", lite: true },
];

/** One option in a model menu: its price, and why it can't be used with the node as it is wired. */
export interface ModelOption { id: string; label: string; price: string; blocked?: string }

export function modelOptions(s: StudioCtx, node: ProjectNode, params: Record<string, unknown>): ModelOption[] {
  const refs = Object.keys(node.inputs).filter((k) => k.startsWith("ref")).length;
  let list: ModelOption[] = [];
  if (node.type === "video.generate") {
    list = s.videoModels.filter((m) => m.durations?.length).map((m) => {
      const per = videoPricePerSecond(m, params.resolution as string | undefined);
      const blocked = m.needs_first_frame && !node.inputs.firstFrame ? "needs a start image"
        : m.max_references !== undefined && refs > m.max_references ? (m.max_references ? `takes only ${m.max_references} references` : "can't use reference images")
        : node.inputs.firstFrame && !m.frame_images?.includes("first_frame") ? "can't start from an image"
        : node.inputs.lastFrame && !m.frame_images?.includes("last_frame") ? "can't end on an image"
        : params.aspect_ratio && m.aspect_ratios && !m.aspect_ratios.includes(String(params.aspect_ratio)) ? `no ${params.aspect_ratio}`
        : undefined;
      const sound = m.always_audio ? ", always with sound" : m.audio ? ", can make sound" : ", silent";
      return { id: m.id, label: m.name ?? modelName(m.id), price: `${per ? `${money(per)}/s` : "priced by use"}${sound}${m.provider === "fal" ? ", through fal.ai" : m.provider ? ", direct" : ""}`, blocked };
    });
  } else if (node.type === "video.avatar") {
    list = s.videoModels.filter((m) => m.id.includes("avatar")).map((m) => {
      const per = videoPricePerSecond(m, params.resolution as string | undefined);
      return { id: m.id, label: modelName(m.id), price: per ? `${money(per)}/s` : "priced by use" };
    });
  } else if (node.type === "image.generate") {
    list = s.imageModels.map((m) => ({
      id: m.id, label: modelName(m.id),
      price: typeof m.usd_per_image === "number" ? (m.usd_per_image ? `${money(m.usd_per_image)}` : "free") : "priced by use",
      blocked: refs > m.max_references ? (m.max_references ? `takes only ${m.max_references} reference${m.max_references === 1 ? "" : "s"}` : "can't use reference images")
        : params.aspect_ratio && m.aspect_ratios && !m.aspect_ratios.includes(String(params.aspect_ratio)) ? `no ${params.aspect_ratio}` : undefined,
    }));
  } else if (node.type === "model.generate") {
    // Meshy's 3D models, in credits (2¢ each on the Pro plan), for a textured model
    const textured = params.texture !== false;
    const ultra = params.detail && params.detail !== "standard" ? 5 : 0;
    list = MESHY_MODELS.map((m) => {
      const credits = m.lite ? (textured ? 15 : 5) : (textured ? 30 : 20) + ultra;
      return {
        id: m.id, label: m.label, price: `${credits} credits, about ${money(credits * 0.02)}`,
        blocked: m.lite && ultra ? "no Ultra detail" : undefined,
      };
    });
  } else if (node.type === "audio.speech") {
    list = s.speechModels.map((m) => ({ id: m.id, label: modelName(m.id), price: m.usd_per_1000_characters ? `${money(m.usd_per_1000_characters)} per 1,000 letters` : "free" }));
  } else if (node.type === "audio.music") {
    list = s.musicModels.map((m) => ({ id: m.id, label: modelName(m.id), price: typeof m.usd_per_track === "number" ? `${money(m.usd_per_track)} a track` : "see OpenRouter" }));
  }
  const current = String(params.model ?? "");
  if (current && !list.some((m) => m.id === current)) list.unshift({ id: current, label: modelName(current), price: "" });
  return list;
}

const closest = (list: number[], v: number) => list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));

/** When the model changes, move dependent settings onto values the new model supports. */
export function coerceForModel(s: StudioCtx, type: string, params: Record<string, unknown>, modelId: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const fix = (key: string, allowed: (string | number)[] | null | undefined, prefer?: string | number) => {
    if (!allowed?.length || params[key] === undefined) return;
    if (allowed.map(String).includes(String(params[key]))) return;
    patch[key] = typeof params[key] === "number" && typeof allowed[0] === "number"
      ? closest(allowed as number[], params[key] as number)
      : prefer !== undefined && allowed.map(String).includes(String(prefer)) ? prefer : allowed[0];
  };
  const ratio = nearestRatio(s.project.format);
  if (type === "video.generate" || type === "video.avatar") {
    const vm = s.videoModels.find((m) => m.id === modelId);
    if (vm) {
      fix("duration", vm.durations?.filter((d) => d > 0));
      fix("resolution", vm.resolutions, "720p");
      fix("aspect_ratio", vm.aspect_ratios, vm.aspect_ratios ? nearestRatio(s.project.format, vm.aspect_ratios) : ratio);
      if (!vm.audio && params.generate_audio !== undefined) patch.generate_audio = null;
      if (params.size !== undefined) patch.size = null;
    }
  }
  if (type === "model.generate" && modelId === "meshy-6-lite" && params.detail && params.detail !== "standard") patch.detail = null;
  if (type === "audio.speech") {
    const sm = s.speechModels.find((m) => m.id === modelId);
    // voices are per model: keep the name if the new model has it, otherwise take its first voice
    if (sm && (sm.voices.length ? !sm.voices.includes(String(params.voice)) : params.voice !== undefined)) patch.voice = sm.voices[0] ?? null;
  }
  if (type === "image.generate") {
    const im = s.imageModels.find((m) => m.id === modelId);
    if (im) {
      fix("aspect_ratio", im.aspect_ratios, im.aspect_ratios ? nearestRatio(s.project.format, im.aspect_ratios) : ratio);
      fix("resolution", im.resolutions, "1K");
      if (!im.seed && params.seed !== undefined) patch.seed = null;
    }
  }
  return patch;
}

/** The choices a setting has with the node's current model, or null when it is free-form. */
export function capabilityOptions(s: StudioCtx, node: ProjectNode, params: Record<string, unknown>, key: string): (string | number)[] | null {
  if (node.type === "video.generate" || node.type === "video.avatar") {
    const vm = s.videoModels.find((m) => m.id === params.model);
    if (vm) {
      if (key === "duration") return vm.durations?.filter((d) => d > 0).sort((a, b) => a - b) ?? null;
      if (key === "resolution") return vm.resolutions;
      if (key === "aspect_ratio") return vm.aspect_ratios;
    }
  }
  if (node.type === "audio.speech" && key === "voice") {
    const sm = s.speechModels.find((m) => m.id === params.model);
    if (sm?.voices.length) return sm.voices;
  }
  if (node.type === "image.generate") {
    const im = s.imageModels.find((m) => m.id === params.model);
    if (im) {
      if (key === "aspect_ratio") return im.aspect_ratios ?? null;
      if (key === "resolution") return im.resolutions ?? null;
    }
  }
  return null;
}

/** The param that holds a node's free text, and how to ask for it. */
export const TEXT_FIELD: Record<string, { key: string; label: string; placeholder: string; improve?: boolean }> = {
  "image.generate": { key: "prompt", label: "Describe the image", placeholder: "What's in the picture: who, where, light, style…", improve: true },
  "video.generate": { key: "prompt", label: "Describe what happens", placeholder: "The action, how the camera moves, the mood…", improve: true },
  "audio.music": { key: "prompt", label: "Describe the music", placeholder: "Genre, mood, tempo, instruments…", improve: true },
  "audio.speech": { key: "text", label: "What to say", placeholder: "The exact words to speak." },
  "video.avatar": { key: "script", label: "What they say", placeholder: "The exact words the person says." },
  "video.recast": { key: "prompt", label: "Who becomes whom (optional)", placeholder: "e.g. Only the woman on the left becomes the person in photo 1; everyone else stays as they are." },
  "media.text": { key: "text", label: "Text", placeholder: "Your headline. Enter for a new line." },
  "image.describe": { key: "instructions", label: "What to look at (optional)", placeholder: "e.g. only the light and the colours, or the outfit in detail" },
};

/** What Describe image can write down, by the name a person would use. */
export const DESCRIBE_WHAT: Record<string, string> = {
  style: "Its style", subject: "What's in it", everything: "Everything (a full prompt)",
};

/** The words a node made (a description), current or from before its settings changed. */
export const nodeWords = (n: ProjectNode): string | undefined => n.output?.text ?? n.previous?.output.text;

// ------------------------------------------------------------ canvases (scenes)

/** What a canvas is called, for its header. */
export function sceneTitle(project: Project, scene: string | null): string {
  if (!scene) return "Whole project";
  if (scene === "music") return "Music";
  const i = project.timeline.clips.findIndex((c) => c.id === scene);
  if (i >= 0) return project.timeline.clips[i]!.title || `Clip ${i + 1}`;
  const k = (project.timeline.overlays ?? []).findIndex((o) => o.id === scene);
  if (k >= 0) return project.timeline.overlays![k]!.title || `Overlay ${k + 1}`;
  const j = (project.timeline.audio ?? []).findIndex((a) => a.id === scene);
  if (j >= 0) return soundLabel(project, project.timeline.audio![j]!);
  return scene;
}

/** Nodes a canvas shows: the ones that live on it, plus (as visitors) everything they are made from. */
export function sceneNodes(project: Project, scene: string | null): { ids: Set<string>; visiting: Set<string> } {
  const all = new Set(project.nodes.map((n) => n.id));
  if (!scene) return { ids: all, visiting: new Set() };
  const byId = new Map(project.nodes.map((n) => [n.id, n]));
  const home = new Set(project.nodes.filter((n) => n.scene === scene).map((n) => n.id));
  const roots = new Set(home);
  for (const c of project.layout.clips) {
    const node = project.timeline.clips.find((x) => x.id === c.id)?.node;
    if (c.scene === scene && node) roots.add(node);
  }
  for (const o of project.layout.overlays) {
    const node = project.timeline.overlays?.find((x) => x.id === o.id)?.node;
    if (o.scene === scene && node) roots.add(node);
  }
  for (const a of project.timeline.audio ?? []) if (a.id === scene) roots.add(a.node);
  if (scene === "music" && project.timeline.music?.node) roots.add(project.timeline.music.node);
  const ids = new Set<string>();
  const visit = (id: string) => {
    if (ids.has(id) || !byId.has(id)) return;
    ids.add(id);
    Object.values(byId.get(id)!.inputs).forEach(visit);
  };
  roots.forEach(visit);
  // shared nodes (a product photo, a character sheet) are at hand on every canvas, connected or not,
  // so rewiring one never makes it vanish
  if (isPictureScene(project, scene)) for (const n of project.nodes) if (!n.scene) visit(n.id);
  return { ids, visiting: new Set([...ids].filter((id) => !home.has(id))) };
}

const CARD_W = 340;
const CARD_H = 620;

/** Left-to-right layered layout for nodes that have no saved position (e.g. added by the AI). */
export function autoLayout(project: Project): Record<string, { x: number; y: number }> {
  const depth = new Map<string, number>();
  const byId = new Map(project.nodes.map((n) => [n.id, n]));
  const d = (id: string, stack = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (stack.has(id)) return 0;
    stack.add(id);
    const n = byId.get(id);
    const v = n ? Math.max(-1, ...Object.values(n.inputs).map((s) => d(s, stack))) + 1 : 0;
    depth.set(id, v);
    return v;
  };
  // one band per canvas, so each clip's nodes sit together
  const bands = [...new Set(project.nodes.map((n) => n.scene ?? ""))];
  const colY = new Map<string, number>();
  const out: Record<string, { x: number; y: number }> = {};
  let top = 0;
  for (const band of bands) {
    let bottom = top;
    for (const n of project.nodes.filter((x) => (x.scene ?? "") === band)) {
      const col = d(n.id);
      const key = `${band}|${col}`;
      const y = colY.get(key) ?? top;
      out[n.id] = { x: col * CARD_W, y };
      colY.set(key, y + CARD_H);
      bottom = Math.max(bottom, y + CARD_H);
    }
    top = bottom;
  }
  return out;
}

export const placed = (project: Project) => ({ ...autoLayout(project), ...project.ui.positions });

/** Where a node added to a canvas goes: right of what is there, or a fresh row for an empty canvas. */
export function nextPosition(project: Project, scene: string | null): { x: number; y: number } {
  if (!project.nodes.length) return { x: 0, y: 0 };
  const pos = placed(project);
  const { ids, visiting } = sceneNodes(project, scene);
  const mine = [...ids].filter((id) => !visiting.has(id)).map((id) => pos[id]!).filter(Boolean);
  if (mine.length) return { x: Math.max(...mine.map((p) => p.x)) + CARD_W, y: Math.min(...mine.map((p) => p.y)) };
  const all = project.nodes.map((n) => pos[n.id]!).filter(Boolean);
  return { x: CARD_W, y: Math.max(...all.map((p) => p.y)) + CARD_H };
}

/** The node a canvas ends on: what its clip shows. */
export function sceneResult(project: Project, scene: string | null): string | undefined {
  if (!scene) return undefined;
  const lc = project.layout.clips.find((c) => c.scene === scene);
  if (lc) return project.timeline.clips.find((c) => c.id === lc.id)?.node;
  const lo = project.layout.overlays.find((o) => o.scene === scene);
  return lo ? project.timeline.overlays?.find((o) => o.id === lo.id)?.node : undefined;
}

/** Whether a canvas belongs to something that shows a picture (a clip or an overlay). */
export const isPictureScene = (project: Project, scene: string | null) =>
  !!scene && [...project.layout.clips, ...project.layout.overlays].some((c) => c.scene === scene || c.id === scene);

/** What a node is called in a sentence: its title, or the name of the file or slot for your own media. */
export function nodeName(n: ProjectNode): string {
  if (n.type !== "media.load") return n.title;
  return String(n.params.label ?? "") || String(n.params.path ?? "").split("/").pop() || n.title;
}

/** The nodes that take `id` as an input, with the name of that input. */
export function consumersOf(project: Project, id: string): { node: ProjectNode; input: string }[] {
  return project.nodes.flatMap((n) => Object.entries(n.inputs).filter(([, src]) => src === id).map(([input]) => ({ node: n, input })));
}

/** `id` and everything it is made from. */
export function upstreamOf(project: Project, id: string): Set<string> {
  const byId = new Map(project.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const walk = (x: string) => {
    if (seen.has(x)) return;
    seen.add(x);
    Object.values(byId.get(x)?.inputs ?? {}).forEach(walk);
  };
  walk(id);
  return seen;
}

/** What "use `to` instead of `from` everywhere" would change: every other node that takes `from`. */
export function replaceTargets(project: Project, from: string, to: string): ProjectNode[] {
  const skip = upstreamOf(project, to);
  return [...new Set(consumersOf(project, from).map((c) => c.node))].filter((n) => !skip.has(n.id));
}

/** The canvases a node's takers live on, by name, for "used in Hook, In use". */
export function usedIn(project: Project, id: string): string[] {
  const scenes = new Set(consumersOf(project, id).map((c) => c.node.scene ?? ""));
  return [...scenes].map((sc) => (sc ? sceneTitle(project, sc) : "shared nodes"));
}

/** What a sound on the Sound lane is, in a few words. */
export function soundLabel(project: Project, a: Sound): string {
  const n = project.nodes.find((x) => x.id === a.node);
  if (!n) return a.node;
  if (n.type === "audio.speech") {
    const said = String(n.params.text ?? "").trim();
    return said ? `Voiceover: “${said.slice(0, 40)}${said.length > 40 ? "…" : ""}”` : "Voiceover";
  }
  if (n.type === "audio.music") return "Music";
  if (n.type === "media.load") return String(n.params.path ?? "").split("/").pop() || "Your sound";
  if (n.kind === "video") {
    const clip = project.timeline.clips.find((c) => c.node === n.id);
    return `Sound of ${clip?.title ?? n.title}`;
  }
  return n.title;
}

/** How long an overlay plays and where its source starts, with edits that aren't saved yet. */
export function overlayTiming(project: Project, o: Overlay) {
  const l = project.layout.overlays.find((x) => x.id === o.id);
  const n = o.node ? project.nodes.find((x) => x.id === o.node) : undefined;
  const kind = l?.kind ?? n?.kind ?? null;
  return clipTiming(o, kind ? { kind, duration: l?.full ?? n?.output?.duration } : null);
}

/**
 * Adds a node to the open canvas. When the canvas already ends on something the new node can
 * take (an image for Image → Video), it is wired up, so the common chains need no dragging.
 */
export async function addNode(
  s: StudioCtx, type: string,
  opts: { params?: Record<string, unknown>; position?: { x: number; y: number }; wire?: boolean; scene?: string | null } = {},
): Promise<string | undefined> {
  const { project } = s;
  const scene = opts.scene === undefined ? s.scene : opts.scene;
  const assetPath = type === "media.load" ? String(opts.params?.path ?? "") : undefined;
  const id = newNodeId(project, idBaseFor(type, assetPath || undefined));
  const ok = await s.act(() => api.addNode(project.name, {
    id, type, params: opts.params ?? defaultParams(type, project.format), position: opts.position ?? nextPosition(project, scene),
    ...(scene ? { scene } : {}),
  }));
  if (ok === undefined) return undefined;
  const last = sceneResult(project, scene);
  const kind = last ? outputKind(project, last) : null;
  if ((opts.wire ?? true) && last && kind) {
    const input = Object.entries(s.types[type]?.inputs ?? {}).find(([, spec]) => !spec.more && [spec.kind].flat().includes(kind))?.[0];
    if (input) await s.act(() => api.updateNode(project.name, id, { inputs: { [input]: last } }));
  }
  s.refresh();
  s.select({ kind: "node", id });
  return id;
}

// ------------------------------------------------------------ timeline arithmetic

/** Where each clip sits, re-timed with edits that aren't saved yet (while dragging a trim handle). */
export function liveLayout(project: Project, clips: Clip[] = project.timeline.clips) {
  const info = new Map(project.layout.clips.map((c) => [c.id, c]));
  const nodes = new Map(project.nodes.map((n) => [n.id, n]));
  const timings = clips.map((c) => {
    const l = info.get(c.id);
    const kind = l?.kind ?? (c.node ? nodes.get(c.node)?.kind ?? null : null);
    return clipTiming(c, kind ? { kind, duration: l?.full ?? nodes.get(c.node!)?.output?.duration } : null);
  });
  const lay = layoutClips(timings.map((t, i) => ({ len: t.len, transition: clips[i]!.transition })));
  return { ...lay, timings };
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
