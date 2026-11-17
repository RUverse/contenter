// Typed client for the local server (src/server.ts). Shapes mirror src/app.ts.

export type Kind = "image" | "video" | "audio";
/** A media kind, or free text typed into a node (prompt, script). */
export type DataKind = Kind | "text";
/** What a node takes or gives; a nested list means "one of these". */
export type Sig = (DataKind | DataKind[])[];
export type Category = "source" | "filter" | "generate";

export interface OutputInfo {
  file: string;
  kind: Kind;
  width: number;
  height: number;
  duration?: number;
  audio?: boolean;
  stats?: { cost?: number; seconds?: number };
}

export interface ProjectNode {
  id: string;
  type: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  status: "source" | "ready" | "running" | "not run";
  /** Kind of media this node gives, known before it runs (null until its input is connected). */
  kind: Kind | null;
  takes: Sig;
  gives: Sig;
  output?: OutputInfo;
}

export interface Clip { node: string; in?: number; out?: number; duration?: number }
export interface TextItem {
  text: string; start: number; end: number;
  position?: "top" | "center" | "bottom"; y?: number; size?: number; font?: string; weight?: number;
  color?: string; stroke?: string; strokeWidth?: number; box?: string; align?: "left" | "center" | "right";
  maxWidth?: number; fade?: number;
}
export interface Sound { node: string; start: number; in?: number; out?: number; volume?: number }
export interface Music { path?: string; node?: string; duck?: boolean; offset?: number; volume?: number; fadeIn?: number; fadeOut?: number }
export interface Timeline { clips: Clip[]; texts: TextItem[]; audio?: Sound[]; music?: Music | null; clipVolume?: number }

export type Stage = "plan" | "stills" | "motion" | "edit" | "done";
/** todo: nothing to look at yet; waiting: ready for the user; approved / changes: the user's verdict on what is there now. */
export type ReviewState = "todo" | "waiting" | "approved" | "changes";
export interface ItemView { state: ReviewState; note?: string; lastNote?: string; by?: "editor" | "agent" }
export interface StepView extends ItemView { node?: string; file?: string; kind?: Kind }
export interface ShotView {
  id: string; seen: string; said?: string; onScreen?: string; seconds?: number; stillOnly?: boolean;
  still: StepView; clip?: StepView;
}
export interface Storyboard {
  kind: "video" | "still";
  brief: string;
  script?: string;
  stage: Stage;
  plan: ItemView;
  shots: ShotView[];
  final?: ItemView & { file?: string };
  next: string[];
  turn: "user" | "agent" | "nobody";
}
export type Verdict = "approved" | "changes" | "clear";

export interface Budget { daily_budget_usd: number; spent_today_usd: number; in_flight_usd: number; remaining_usd: number }

export interface Project {
  name: string;
  format: { width: number; height: number; fps: number };
  storyboard: Storyboard | null;
  nodes: ProjectNode[];
  timeline: Timeline;
  ui: { positions?: Record<string, { x: number; y: number }> };
  timeline_seconds: number | string;
  last_render: string | null;
  budget: Budget;
}

export interface JsonSchema {
  type?: string;
  description?: string;
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
}

export interface NodeType {
  type: string;
  title: string;
  category: Category;
  paid: boolean;
  description: string;
  takes: Sig;
  gives: Sig | "same";
  inputs: Record<string, { kind: Kind | Kind[]; optional: boolean; description?: string }>;
  params: JsonSchema;
}

export interface Asset { path: string; kind: Kind; width?: number; height?: number; duration?: number }

export interface Estimate {
  targets: string[];
  will_run: string[];
  cached: string[];
  estimated_cost_usd: number;
  unknown_cost_nodes?: string[];
  budget: Budget;
}

export interface RunSummary {
  run_id: string;
  project: string;
  status: "running" | "done" | "failed";
  elapsed_s: number;
  estimated_cost_usd: number;
  spent_usd: number;
  outputs: Record<string, OutputInfo>;
  reel?: { file: string; duration: number; cached: boolean };
  errors?: Record<string, string>;
  log_tail: string[];
}

export interface VideoModel {
  id: string;
  aspect_ratios: string[] | null;
  durations: number[] | null;
  resolutions: string[] | null;
  frame_images: string[] | null;
  audio: boolean;
  usd_per_second_no_audio: Record<string, number> | string;
}

export interface ImageModel {
  id: string;
  aspect_ratios?: string[];
  resolutions?: string[];
  max_references: number;
  seed: boolean;
  usd_per_image: number | string;
}

export interface SpeechModel { id: string; voices: string[]; usd_per_1000_characters: number }
export interface MusicModel { id: string; usd_per_track: number | string }

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(url, {
    method,
    headers: body === undefined || isForm ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

const P = (name: string) => `/api/projects/${encodeURIComponent(name)}`;

export const api = {
  projects: () => call<string[]>("GET", "/api/projects"),
  createProject: (name: string) => call<unknown>("POST", "/api/projects", { name }),
  project: (name: string) => call<Project>("GET", P(name)),
  addNode: (project: string, node: { id: string; type: string; params?: Record<string, unknown>; inputs?: Record<string, string>; position?: { x: number; y: number } }) =>
    call<unknown>("POST", `${P(project)}/nodes`, node),
  updateNode: (project: string, id: string, patch: { params?: Record<string, unknown>; inputs?: Record<string, string | null> }) =>
    call<unknown>("PATCH", `${P(project)}/nodes/${encodeURIComponent(id)}`, patch),
  removeNode: (project: string, id: string) => call<unknown>("DELETE", `${P(project)}/nodes/${encodeURIComponent(id)}`),
  setPositions: (project: string, positions: Record<string, { x: number; y: number }>) =>
    call<unknown>("PUT", `${P(project)}/positions`, positions),
  setTimeline: (project: string, patch: Partial<Timeline>) => call<Timeline>("PUT", `${P(project)}/timeline`, patch),
  linkShot: (project: string, shot: string, patch: { still?: string | null; clip?: string | null }) =>
    call<Storyboard>("PUT", `${P(project)}/storyboard`, { shotUpdates: [{ id: shot, ...patch }] }),
  review: (project: string, target: string, verdict: Verdict, note?: string) =>
    call<Storyboard>("POST", `${P(project)}/review`, { target, verdict, note }),
  estimate: (project: string, nodes?: string[]) => call<Estimate>("POST", `${P(project)}/estimate`, { nodes }),
  run: (project: string, body: { nodes?: string[]; render?: boolean; maxCostUsd: number; allowUnknownCost?: boolean }) =>
    call<RunSummary>("POST", `${P(project)}/run`, body),
  nodeTypes: () => call<NodeType[]>("GET", "/api/node-types"),
  videoModels: () => call<VideoModel[]>("GET", "/api/models?kind=video"),
  imageModels: () => call<ImageModel[]>("GET", "/api/models?kind=image"),
  speechModels: () => call<SpeechModel[]>("GET", "/api/models?kind=speech"),
  musicModels: () => call<MusicModel[]>("GET", "/api/models?kind=music"),
  assets: () => call<Asset[]>("GET", "/api/assets"),
  upload: (files: File[]) => {
    const form = new FormData();
    for (const f of files) form.append("file", f);
    return call<Asset[]>("POST", "/api/assets", form);
  },
};

export const mediaUrl = (path: string, version?: string | number) =>
  `/media?p=${encodeURIComponent(path)}${version ? `&v=${version}` : ""}`;
export const thumbUrl = (path: string, width = 240) => `/thumb?p=${encodeURIComponent(path)}&w=${width}`;
export const stripUrl = (path: string, frames: number, height: number) =>
  `/strip?p=${encodeURIComponent(path)}&n=${frames}&h=${height}`;

export const money = (usd: number) => (usd < 0.1 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`);
export const secs = (s: number) => `${s.toFixed(s < 10 ? 1 : 0)}s`;
