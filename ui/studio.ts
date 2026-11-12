import { createContext, useContext } from "react";
import type {
  Asset, Estimate, ImageModel, Kind, MusicModel, NodeType, Project, ProjectNode, RunSummary, SpeechModel, VideoModel,
} from "./api";
import { api } from "./api";

export type Selection =
  | { kind: "node"; id: string }
  | { kind: "clip"; index: number }
  | { kind: "text"; index: number }
  | { kind: "sound"; index: number }
  | { kind: "music" }
  | null;

export interface StudioCtx {
  project: Project;
  types: Record<string, NodeType>;
  videoModels: VideoModel[];
  imageModels: ImageModel[];
  speechModels: SpeechModel[];
  musicModels: MusicModel[];
  assets: Asset[];
  selection: Selection;
  select(s: Selection): void;
  runs: RunSummary[];
  previewMode: "selection" | "reel";
  setPreviewMode(m: "selection" | "reel"): void;
  reelVersion: number;
  refresh(): void;
  refreshAssets(): void;
  notify(message: string, tone?: "info" | "error"): void;
  /** Runs an API call; errors become toasts. Resolves undefined on failure. */
  act<T>(fn: () => Promise<T>): Promise<T | undefined>;
  /** Spend-aware run: callers confirm the estimate first. */
  run(opts: { nodes?: string[]; render?: boolean; estimate: Estimate }): Promise<void>;
  /** Where to put a node added by clicking (not dragging). */
  nextPosition(): { x: number; y: number };
}

export const Ctx = createContext<StudioCtx | null>(null);
export function useStudio(): StudioCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useStudio outside provider");
  return c;
}

// ------------------------------------------------------------ nodes

export const DEFAULT_VIDEO_MODEL = "google/veo-3.1-lite";
export const DEFAULT_IMAGE_MODEL = "bytedance-seed/seedream-5-0-flash";
export const DEFAULT_SPEECH_MODEL = "elevenlabs/eleven-v4-turbo";
export const DEFAULT_MUSIC_MODEL = "google/lyria-3-clip-preview";
export const DEFAULT_AVATAR_MODEL = "heygen/avatar-iv";

export function defaultParams(type: string): Record<string, unknown> {
  switch (type) {
    case "media.fit": return { width: 720, height: 1280, mode: "cover" };
    case "media.adjust": return {};
    case "media.text": return { text: "", position: "top" };
    case "video.avatar":
      return { model: DEFAULT_AVATAR_MODEL, script: "", voice: "Andrew (English, male)", resolution: "720p", aspect_ratio: "9:16" };
    case "audio.speech": return { model: DEFAULT_SPEECH_MODEL, text: "", voice: "george" };
    case "audio.music": return { model: DEFAULT_MUSIC_MODEL, prompt: "" };
    case "image.generate": return { model: DEFAULT_IMAGE_MODEL, prompt: "", aspect_ratio: "9:16" };
    case "video.generate":
      return { model: DEFAULT_VIDEO_MODEL, prompt: "", duration: 4, resolution: "720p", aspect_ratio: "9:16", generate_audio: false };
    default: return {};
  }
}

const BASE: Record<string, string> = {
  "media.fit": "frame", "media.adjust": "adjust", "media.text": "text", "image.generate": "image",
  "video.generate": "video", "video.avatar": "talk", "audio.speech": "voice", "audio.music": "music",
};

export function newNodeId(project: Project, base: string): string {
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "n$1") || "node";
  const taken = new Set(project.nodes.map((n) => n.id));
  for (let i = 1; ; i++) {
    const id = `${stem}_${i}`;
    if (!taken.has(id)) return id;
  }
}

export function idBaseFor(type: string, assetPath?: string): string {
  if (assetPath) return assetPath.split("/").pop()!.replace(/\.[^.]+$/, "").slice(0, 24);
  return BASE[type] ?? type.split(".").pop()!;
}

/** Kind of media a node gives; the server works it out from the graph, before anything runs. */
export function outputKind(project: Project, id: string): Kind | null {
  return project.nodes.find((x) => x.id === id)?.kind ?? null;
}

/** Whether a node's result can be heard: audio, or a video with sound. */
export function hasSound(n: ProjectNode): boolean {
  return n.kind === "audio" || (n.kind === "video" && n.gives.includes("audio"));
}

const PORTS: Record<string, number> = {
  "media.fit": 1, "media.adjust": 1, "media.text": 1, "image.generate": 4, "video.generate": 5, "video.avatar": 1, "audio.speech": 1,
};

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
  // stack by estimated card height (media + summary + one row per input port) so cards never overlap
  const colY = new Map<number, number>();
  const out: Record<string, { x: number; y: number }> = {};
  for (const n of project.nodes) {
    const col = d(n.id);
    const y = colY.get(col) ?? 40;
    out[n.id] = { x: 40 + col * 300, y };
    const media = n.kind === "audio" ? 80 : 180;
    colY.set(col, y + 150 + media + Math.max(Object.keys(n.inputs).length, PORTS[n.type] ?? 0) * 23 + 40);
  }
  return out;
}

export function nodeSummary(n: ProjectNode): string {
  const p = n.params;
  switch (n.type) {
    case "media.load": return String(p.path ?? "").split("/").pop() ?? "";
    case "media.fit": return `${p.width}×${p.height}, ${p.mode ?? "cover"}${p.crop ? ", cropped" : ""}`;
    case "media.adjust": {
      const parts = Object.entries(p).filter(([k]) => k !== "curves").map(([k, v]) => `${k} ${v}`);
      if (p.curves) parts.push(String(p.curves).replace(/_/g, " "));
      return parts.join(", ") || "no changes yet";
    }
    case "image.generate":
    case "video.generate":
    case "audio.music": {
      const model = String(p.model ?? "").split("/").pop();
      const prompt = String(p.prompt ?? "").trim();
      return `${model}${prompt ? `: ${short(prompt)}` : ""}`;
    }
    case "media.text": return String(p.text ?? "").trim() ? `“${short(String(p.text).replace(/\n/g, " "))}”` : "no text yet";
    case "audio.speech":
    case "video.avatar": {
      const voice = String(p.voice ?? "").split(" (")[0];
      const said = String(p.text ?? p.script ?? "").trim();
      return said ? `${voice ? `${voice}: ` : ""}“${short(said)}”` : "nothing to say yet";
    }
    default: return "";
  }
}

const short = (s: string) => `${s.slice(0, 80)}${s.length > 80 ? "…" : ""}`;

// ------------------------------------------------------------ templates

export interface NewNode { id: string; type: string; params: Record<string, unknown>; inputs: Record<string, string> }

export interface Template {
  id: string;
  title: string;
  description: string;
  needs: "image";
  build(project: Project, asset: string): NewNode[];
}

export const TEMPLATES: Template[] = [
  {
    id: "animate-photo",
    title: "Animate a photo",
    description: "Photo, cropped to 9:16, brought to life with a video model.",
    needs: "image",
    build(project, asset): NewNode[] {
      const load = newNodeId(project, idBaseFor("media.load", asset));
      const frame = newNodeId(project, "frame");
      const video = newNodeId(project, "video");
      return [
        { id: load, type: "media.load", params: { path: asset }, inputs: {} },
        { id: frame, type: "media.fit", params: defaultParams("media.fit"), inputs: { media: load } },
        { id: video, type: "video.generate", params: defaultParams("video.generate"), inputs: { firstFrame: frame } },
      ];
    },
  },
  {
    id: "new-scene",
    title: "Same character, new scene",
    description: "Generate a new 9:16 scene from a reference photo, then animate it.",
    needs: "image",
    build(project, asset): NewNode[] {
      const load = newNodeId(project, idBaseFor("media.load", asset));
      const image = newNodeId(project, "scene");
      const video = newNodeId(project, "video");
      return [
        { id: load, type: "media.load", params: { path: asset }, inputs: {} },
        {
          id: image, type: "image.generate", inputs: { ref1: load },
          params: { ...defaultParams("image.generate"), prompt: "The person from the reference image, " },
        },
        { id: video, type: "video.generate", params: defaultParams("video.generate"), inputs: { firstFrame: image } },
      ];
    },
  },
  {
    id: "talking-photo",
    title: "Make a photo talk",
    description: "Photo, cropped to 9:16, saying exactly your script with lip sync.",
    needs: "image",
    build(project, asset): NewNode[] {
      const load = newNodeId(project, idBaseFor("media.load", asset));
      const frame = newNodeId(project, "frame");
      const talk = newNodeId(project, "talk");
      return [
        { id: load, type: "media.load", params: { path: asset }, inputs: {} },
        { id: frame, type: "media.fit", params: defaultParams("media.fit"), inputs: { media: load } },
        { id: talk, type: "video.avatar", params: defaultParams("video.avatar"), inputs: { photo: frame } },
      ];
    },
  },
  {
    id: "still-ad",
    title: "Still ad with a headline",
    description: "Photo, cropped to a 4:5 feed post, with a headline on top. No AI cost.",
    needs: "image",
    build(project, asset): NewNode[] {
      const load = newNodeId(project, idBaseFor("media.load", asset));
      const frame = newNodeId(project, "post");
      const text = newNodeId(project, "headline");
      return [
        { id: load, type: "media.load", params: { path: asset }, inputs: {} },
        { id: frame, type: "media.fit", params: { width: 1080, height: 1350, mode: "cover" }, inputs: { media: load } },
        { id: text, type: "media.text", params: { text: "Your headline", position: "top" }, inputs: { media: frame } },
      ];
    },
  },
];

/** Adds nodes in order (upstream first) laid out left to right from `at`. */
export async function addChain(
  s: StudioCtx,
  nodes: NewNode[],
  at: { x: number; y: number },
): Promise<string | undefined> {
  let last: string | undefined;
  for (const [i, n] of nodes.entries()) {
    const ok = await s.act(() => api.addNode(s.project.name, { ...n, position: { x: at.x + i * 300, y: at.y } }));
    if (ok === undefined) break;
    last = n.id;
  }
  s.refresh();
  return last;
}
