import { createContext, useContext } from "react";
import type {
  Asset, Estimate, ImageModel, Kind, NodeType, Project, ProjectNode, RunSummary, VideoModel,
} from "./api";
import { api } from "./api";

export type Selection =
  | { kind: "node"; id: string }
  | { kind: "clip"; index: number }
  | { kind: "text"; index: number }
  | { kind: "music" }
  | null;

export interface StudioCtx {
  project: Project;
  types: Record<string, NodeType>;
  videoModels: VideoModel[];
  imageModels: ImageModel[];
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

export function defaultParams(type: string): Record<string, unknown> {
  switch (type) {
    case "media.fit": return { width: 720, height: 1280, mode: "cover" };
    case "media.adjust": return {};
    case "image.generate": return { model: DEFAULT_IMAGE_MODEL, prompt: "", aspect_ratio: "9:16" };
    case "video.generate":
      return { model: DEFAULT_VIDEO_MODEL, prompt: "", duration: 4, resolution: "720p", aspect_ratio: "9:16", generate_audio: false };
    default: return {};
  }
}

const BASE: Record<string, string> = {
  "media.fit": "frame", "media.adjust": "adjust", "image.generate": "image", "video.generate": "video",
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

/** Output kind of a node, known or inferred from its type and upstream. */
export function outputKind(project: Project, id: string, seen = new Set<string>()): Kind | null {
  const n = project.nodes.find((x) => x.id === id);
  if (!n) return null;
  if (n.output) return n.output.kind;
  if (n.type === "media.load") return /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(String(n.params.path ?? "")) ? "image" : "video";
  if (n.type === "image.generate") return "image";
  if (n.type === "video.generate") return "video";
  const src = n.inputs.media;
  if (!src || seen.has(src)) return null;
  seen.add(src);
  return outputKind(project, src, seen);
}

const PORTS: Record<string, number> = { "media.fit": 1, "media.adjust": 1, "image.generate": 4, "video.generate": 2 };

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
    colY.set(col, y + 300 + Math.max(Object.keys(n.inputs).length, PORTS[n.type] ?? 0) * 23 + 40);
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
    case "video.generate": {
      const model = String(p.model ?? "").split("/").pop();
      const prompt = String(p.prompt ?? "").trim();
      return `${model}${prompt ? `: ${prompt.slice(0, 80)}${prompt.length > 80 ? "…" : ""}` : ""}`;
    }
    default: return "";
  }
}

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
