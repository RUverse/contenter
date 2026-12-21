// Typed client for the local server (src/server.ts). Shapes mirror src/app.ts.

/** What a node makes. "text" is words (a description of a picture) that other nodes add to their prompt. */
export type Kind = "image" | "video" | "audio" | "model" | "text";
/** Something a node made, or free text typed into a node (prompt, script). */
export type DataKind = Kind;
/** What a node takes or gives; a nested list means "one of these". */
export type Sig = (DataKind | DataKind[])[];
export type Category = "source" | "filter" | "generate";
export type Group = "media" | "image" | "video" | "3d" | "sound" | "tools";

export interface OutputInfo {
  file: string;
  kind: Kind;
  width: number;
  height: number;
  duration?: number;
  audio?: boolean;
  /** Text results: the words. */
  text?: string;
  stats?: { cost?: number; seconds?: number };
}

export interface ProjectNode {
  id: string;
  type: string;
  /** Name as wired now: "Text → Image", "Image → Video". */
  title: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  status: "source" | "empty" | "ready" | "running" | "not run";
  /** Timeline item whose canvas this node is on; none = shared. */
  scene?: string;
  /** Kind of media this node gives, known before it runs (null until its input is connected). */
  kind: Kind | null;
  takes: Sig;
  gives: Sig;
  output?: OutputInfo;
  /** Its last result, when that no longer matches its settings: still shown, marked out of date. */
  previous?: {
    output: OutputInfo;
    /** What changed since: its own settings, its connections, something before it, or a library entry it uses. */
    why: "settings" | "inputs" | "upstream" | "library";
    /** Whether going back to the settings that made it would make it current again. */
    restorable: boolean;
  };
  /** Why its last run failed: the provider's words. */
  error?: string;
  /** The same, explained, with the fixes that fit (while it is still as it was when it failed). */
  failure?: Failure;
  /** What generating it costs, when it is paid and not generated yet (null = unknown). */
  cost?: number | null;
  /** Paid nodes: how long one run usually takes here, in seconds. */
  typical_seconds?: number;
  /** Paid nodes: how many versions (takes) it has made. */
  take_count?: number;
}

export const TRANSITIONS = ["crossfade", "fade-black", "fade-white", "slide-left", "slide-up", "wipe-left", "zoom", "blur"] as const;
export const MOTIONS = ["zoom-in", "zoom-out", "pan-left", "pan-right", "pan-up", "pan-down"] as const;
export type TransitionType = (typeof TRANSITIONS)[number];
export type Motion = (typeof MOTIONS)[number];

export interface Clip {
  id: string; title?: string; node?: string; in?: number; out?: number; duration?: number;
  speed?: number; volume?: number; transition?: { type: TransitionType; duration?: number }; motion?: Motion;
}
/** A picture laid over the main video from `start`. The main video's sound keeps playing under it. */
export interface Overlay {
  id: string; title?: string; node?: string; start: number; in?: number; out?: number; duration?: number;
  speed?: number; volume?: number; motion?: Motion;
}
export interface TextItem {
  text: string; start: number; end: number;
  position?: "top" | "center" | "bottom"; y?: number; size?: number; font?: string; weight?: number;
  color?: string; stroke?: string; strokeWidth?: number; box?: string; align?: "left" | "center" | "right";
  maxWidth?: number; fade?: number;
}
export interface Sound { id: string; node: string; start: number; in?: number; out?: number; volume?: number }
export interface Music { path?: string; node?: string; duck?: boolean; offset?: number; volume?: number; fadeIn?: number; fadeOut?: number }
/** The look of the whole video: Adjust colors and Film & VHS settings, applied to the picture under the texts. */
export interface Look { adjust?: Record<string, unknown>; film?: Record<string, unknown> }
export interface Timeline { clips: Clip[]; overlays?: Overlay[]; texts: TextItem[]; audio?: Sound[]; music?: Music | null; clipVolume?: number; look?: Look }
/** What can be sent when saving: new clips and sounds may leave their id out. */
export interface TimelinePatch {
  clips?: (Omit<Clip, "id"> & { id?: string })[];
  overlays?: (Omit<Overlay, "id"> & { id?: string })[];
  texts?: TextItem[];
  audio?: (Omit<Sound, "id"> & { id?: string })[];
  music?: Music | null;
  clipVolume?: number;
  look?: Look | null;
}

export interface LayoutClip {
  id: string;
  /** The canvas this clip opens. */
  scene: string;
  at: number;
  len: number;
  overlap: number;
  kind: Kind | null;
  ready: boolean;
  /** Not ready, but it has a result from before its settings changed, which is still shown. */
  stale?: boolean;
  /** Videos: length of the source (planned length before it is generated). */
  full?: number;
}

export type Stage = "plan" | "stills" | "motion" | "edit" | "done";
/** todo: nothing to look at yet; waiting: ready for the user; approved / changes: the user's verdict on what is there now. */
export type ReviewState = "todo" | "waiting" | "approved" | "changes";
/** by: "editor" you, "agent" your words passed on by your agent, "autopilot" your agent on its own. */
export interface ItemView { state: ReviewState; note?: string; lastNote?: string; by?: "editor" | "agent" | "autopilot" }
export interface StepView extends ItemView {
  node?: string; file?: string; kind?: Kind;
  /** It isn't there because it, or a node it is made from (`failure.node`), didn't work. */
  failure?: Failure & { node: string };
}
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
  /** The go-ahead you gave your agent; null = it asks you at every step. */
  autopilot?: Autopilot | null;
  spending?: ProjectSpending;
}
export type Verdict = "approved" | "changes" | "clear";

export interface Budget {
  /** false: the daily limit is switched off. */
  limit_enabled: boolean;
  daily_budget_usd: number;
  spent_today_usd: number;
  in_flight_usd: number;
  /** null when there is no limit. */
  remaining_usd: number | null;
}
export interface Format { width: number; height: number; fps: number }

export interface Project {
  name: string;
  title: string;
  format: Format;
  storyboard: Storyboard | null;
  nodes: ProjectNode[];
  timeline: Timeline;
  layout: { total: number; clips: LayoutClip[]; overlays: LayoutClip[] };
  ui: {
    positions?: Record<string, { x: number; y: number }>;
    /** Where a node sits on a canvas that isn't its own: canvas id → node id → position. */
    scenePositions?: Record<string, Record<string, { x: number; y: number }>>;
  };
  timeline_seconds: number;
  timeline_ready: boolean;
  last_render: string | null;
  history: { undo: number; redo: number };
  budget: Budget;
  /** What this project has spent, against its cap. */
  spending: ProjectSpending;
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

export interface InputSpec {
  kind: Kind | Kind[]; optional: boolean; label: string; more: boolean; description?: string;
  /** Text inputs: the setting the connected words are added to. */
  into?: string;
}

export interface NodeType {
  type: string;
  title: string;
  category: Category;
  group: Group;
  hint: string;
  paid: boolean;
  description: string;
  takes: Sig;
  gives: Sig | "same";
  inputs: Record<string, InputSpec>;
  params: JsonSchema;
}

export interface Asset { path: string; kind: Kind; width?: number; height?: number; duration?: number }

export interface Estimate {
  targets: string[];
  will_run: string[];
  cached: string[];
  estimated_cost_usd: number;
  unknown_cost_nodes?: string[];
  /** What the models will probably refuse. Never blocks. */
  warnings?: RunWarning[];
  budget: Budget;
  /** How long it usually takes, in seconds. */
  expected_seconds?: number;
  project_budget?: ProjectSpending;
}

/** Where a note applies, in fractions of the picture (0..1 from the top left). */
export type EditMark =
  | { type: "box"; x: number; y: number; w: number; h: number }
  | { type: "brush"; points: [number, number][]; size: number };
/** One thing to change in a picture: what, where (no marks: the whole picture) and a picture to take it from. */
export interface EditNote { text: string; marks?: EditMark[]; ref?: string }
export interface EditStep { model: string; notes: EditNote[]; keep_rest?: boolean; resolution?: string; take?: number }
/** One version of a picture: 0 is what the node makes, then each edit's result. */
export interface EditVersion { n: number; key: string; output?: OutputInfo; step?: EditStep }
export interface EditHistory {
  node: string;
  type: string;
  versions: EditVersion[];
  running: boolean;
  /** Models that can edit, the ones that edit best first. usd: per picture (null = unknown). */
  models: { id: string; note?: string; usd: number | null }[];
  default_model: string | null;
}
export interface EditEstimate {
  will_run: string[];
  cached: string[];
  estimated_cost_usd: number;
  unknown_cost_nodes?: string[];
  expected_seconds?: number;
  budget: Budget;
}

export type FixId = "remake_start_image" | "switch_video_model" | "sound_effects_only" | "turn_off_sound" | "try_again";
/** A one-click change offered on a node that didn't work. `model`: where switch_video_model moves to. */
export interface Fix { id: FixId; label: string; note?: string; /** A side effect, always shown. */ caution?: string; model?: string }
/** Why a node didn't work, in plain words, and what may fix it. */
export interface Failure {
  code: string;
  title: string;
  hint?: string;
  /** The provider's own words. */
  detail: string;
  fixes: Fix[];
  /** Turned down before any work was done, so nothing was charged. */
  free?: boolean;
}
export interface RunWarning { node: string; rule: string; text: string }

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
  /** Each failed node's error explained, as soon as it fails. */
  failures?: Record<string, Failure>;
  warnings?: RunWarning[];
  log_tail: string[];
  /** How long it usually takes, in seconds. */
  expected_seconds?: number;
}

export interface VideoModel {
  id: string;
  aspect_ratios: string[] | null;
  durations: number[] | null;
  resolutions: string[] | null;
  frame_images: string[] | null;
  audio: boolean;
  /** It always makes sound; there is no silent option. */
  always_audio?: boolean;
  needs_first_frame?: boolean;
  max_references?: number;
  /** Set when the model is reached through a provider's own API, not OpenRouter. */
  provider?: string;
  name?: string;
  usd_per_second_no_audio: Record<string, number> | string;
  /** What is known to make it refuse a request. */
  notes?: string[];
}

export interface ImageModel {
  id: string;
  aspect_ratios?: string[];
  resolutions?: string[];
  max_references: number;
  seed: boolean;
  usd_per_image: number | string;
  notes?: string[];
}

export interface SpeechModel { id: string; voices: string[]; usd_per_1000_characters: number }
export interface MusicModel { id: string; usd_per_track: number | string }

export interface ProjectCard { name: string; title: string; format: Format; clips: number; nodes: number; thumb: string | null; updated: number }
export interface WorkflowCard {
  id: string; title: string; description: string; cost?: string; format: Format; clips: number; nodes: number;
  inputs: { id: string; label: string; kind: Kind; hint?: string }[];
  fields: { id: string; label: string; default: string; hint?: string; multiline?: boolean }[];
}
export interface Home { projects: ProjectCard[]; workflows: WorkflowCard[]; budget: Budget; /** OpenRouter has a key. */ connected: boolean }

export interface ProviderStatus {
  id: string; name: string; about: string; billing: string; keyUrl: string; pricingUrl?: string;
  /** Where to top up. */
  billingUrl?: string;
  /** What it powers here: "Video", "3D models"… */
  powers: string[];
  /** It can say what is left on the account. */
  has_balance: boolean;
  connected: boolean;
  /** The end of the saved key, to recognise it by. The key itself never reaches the page. */
  key_hint: string | null;
}
export interface Settings {
  providers: ProviderStatus[];
  video_prices: { name: string; via: string; usd_per_second: number; sound: boolean }[];
  /** What an MCP client runs to start this project's server. */
  agent: { command: string; script: string; folder: string };
  daily_budget_usd: number;
  budget: Budget;
}
/** What is left to spend with a provider, in its own unit. */
export interface Balance {
  amount: number;
  unit: "usd" | "credits" | "units";
  /** Roughly in dollars, when known. */
  usd?: number;
  /** When the soonest part of it lapses (Unix ms). */
  expires_at?: number;
  note?: string;
}
export interface BalanceReport {
  id: string; name: string; connected: boolean; balance?: Balance;
  missing?: { why: "unsupported" | "hidden" | "error"; message: string };
  billing_url?: string;
}
export interface Draft { file: string | null; duration: number; pending: string[]; /** Clips playing an earlier, out-of-date result. */ stale: string[] }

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
  home: () => call<Home>("GET", "/api/home"),
  settings: () => call<Settings>("GET", "/api/settings"),
  setSpending: (patch: { daily_budget_usd?: number; limit_enabled?: boolean }) => call<Budget>("PUT", "/api/settings", patch),
  saveProviderKey: (id: string, key: string) => call<{ connected: boolean; message: string }>("PUT", `/api/settings/providers/${id}`, { key }),
  removeProviderKey: (id: string) => call<{ connected: boolean; message: string }>("DELETE", `/api/settings/providers/${id}`),
  testProvider: (id: string) => call<{ connected: boolean; message: string }>("POST", `/api/settings/providers/${id}/test`),
  balances: (fresh = false) => call<{ providers: BalanceReport[]; checked_at: string }>("GET", `/api/settings/balances${fresh ? "?fresh=1" : ""}`),
  createProject: (body: { title: string; format?: Partial<Format>; workflow?: string; inputs?: Record<string, string>; fields?: Record<string, string> }) =>
    call<{ name: string; title: string }>("POST", "/api/projects", body),
  project: (name: string) => call<Project>("GET", P(name)),
  renameProject: (name: string, title: string) => call<unknown>("PATCH", P(name), { title }),
  deleteProject: (name: string) => call<unknown>("DELETE", P(name)),
  duplicateProject: (name: string) => call<{ name: string; title: string }>("POST", `${P(name)}/duplicate`, {}),
  saveWorkflow: (name: string, body: { title: string; description?: string; fields?: WorkflowFieldSpec[] }) =>
    call<{ id: string; title: string; file: string; fields: { id: string; label: string; places: number }[] }>("POST", `${P(name)}/workflow`, body),
  undo: (name: string) => call<unknown>("POST", `${P(name)}/undo`),
  redo: (name: string) => call<unknown>("POST", `${P(name)}/redo`),
  draft: (name: string) => call<Draft>("POST", `${P(name)}/draft`),
  addNode: (project: string, node: {
    id: string; type: string; params?: Record<string, unknown>; inputs?: Record<string, string>;
    position?: { x: number; y: number }; scene?: string;
  }) => call<unknown>("POST", `${P(project)}/nodes`, node),
  updateNode: (project: string, id: string, patch: { params?: Record<string, unknown>; inputs?: Record<string, string | null> }) =>
    call<unknown>("PATCH", `${P(project)}/nodes/${encodeURIComponent(id)}`, patch),
  removeNode: (project: string, id: string) => call<unknown>("DELETE", `${P(project)}/nodes/${encodeURIComponent(id)}`),
  /** Put a node's settings and connections back to the ones that made its last result. */
  /** Make everything that takes node `from` take node `to` instead, in every clip. */
  replaceEverywhere: (project: string, from: string, to: string) =>
    call<{ rewired: { node: string; input: string }[]; shown: string[] }>("POST", `${P(project)}/nodes/${encodeURIComponent(from)}/replace`, { to }),
  restoreNode: (project: string, id: string) => call<unknown>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/restore`),
  improvePrompt: (project: string, id: string, text: string) =>
    call<{ text: string; cost_usd: number }>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/improve`, { text }),
  setPositions: (project: string, positions: Record<string, { x: number; y: number }>, scene?: string | null) =>
    call<unknown>("PUT", `${P(project)}/positions`, { positions, ...(scene ? { scene } : {}) }),
  setTimeline: (project: string, patch: TimelinePatch) => call<Timeline>("PUT", `${P(project)}/timeline`, patch),
  removeTimelineItem: (project: string, id: string) =>
    call<{ removed: string; removed_nodes: string[] }>("DELETE", `${P(project)}/timeline/${encodeURIComponent(id)}`),
  linkShot: (project: string, shot: string, patch: { still?: string | null; clip?: string | null }) =>
    call<Storyboard>("PUT", `${P(project)}/storyboard`, { shotUpdates: [{ id: shot, ...patch }] }),
  review: (project: string, target: string, verdict: Verdict, note?: string) =>
    call<Storyboard>("POST", `${P(project)}/review`, { target, verdict, note }),
  estimate: (project: string, nodes?: string[]) => call<Estimate>("POST", `${P(project)}/estimate`, { nodes }),
  run: (project: string, body: { nodes?: string[]; render?: boolean; maxCostUsd: number; allowUnknownCost?: boolean }) =>
    call<RunSummary>("POST", `${P(project)}/run`, body),
  /** Applies a fix offered on a node that didn't work. Only edits; generating again is a separate, priced step. */
  applyFix: (project: string, id: string, fix: FixId, model?: string) =>
    call<{ fix: FixId; changed: string[]; message: string; estimate?: { will_run: string[]; estimated_cost_usd: number; warnings?: RunWarning[] } }>(
      "POST", `${P(project)}/nodes/${encodeURIComponent(id)}/fix`, { fix, ...(model ? { model } : {}) }),
  /** Turn autopilot on for these stages (with the project's cap), or off with []. */
  setAutopilot: (project: string, body: { approve: AutopilotStage[]; cap_usd?: number }) =>
    call<{ autopilot: Autopilot | null; spending: ProjectSpending }>("PUT", `${P(project)}/autopilot`, body),
  /** The most this project may spend in all; null removes the cap. */
  setProjectCap: (project: string, cap_usd: number | null) => call<ProjectSpending>("PUT", `${P(project)}/cap`, { cap_usd }),
  nodeTypes: () => call<NodeType[]>("GET", "/api/node-types"),
  takes: (project: string, id: string) => call<TakesList>("GET", `${P(project)}/nodes/${encodeURIComponent(id)}/takes`),
  /** What making these takes would cost. Spends nothing. */
  estimateTakes: (project: string, id: string, req: TakesRequest) =>
    call<TakesEstimate>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/takes/estimate`, req),
  /** Makes other versions of a node without changing it. */
  runTakes: (project: string, id: string, body: TakesRequest & { maxCostUsd: number; allowUnknownCost?: boolean }) =>
    call<RunSummary>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/takes`, body),
  /** The node gets that take's settings; free, its result is already made. */
  pickTake: (project: string, id: string, take: number | string) =>
    call<{ picked: number; changed: boolean }>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/takes/pick`, { take }),
  videoModels: () => call<VideoModel[]>("GET", "/api/models?kind=video"),
  imageModels: () => call<ImageModel[]>("GET", "/api/models?kind=image"),
  speechModels: () => call<SpeechModel[]>("GET", "/api/models?kind=speech"),
  musicModels: () => call<MusicModel[]>("GET", "/api/models?kind=music"),
  assets: () => call<Asset[]>("GET", "/api/assets"),
  library: () => call<LibraryItem[]>("GET", "/api/library"),
  saveLibrary: (body: LibrarySave) => call<LibraryItem>("POST", "/api/library", body),
  updateLibrary: (kind: LibraryKind, id: string, patch: { title?: string; text?: string; notes?: string | null }) =>
    call<LibraryItem>("PATCH", `/api/library/${kind}/${encodeURIComponent(id)}`, patch),
  deleteLibrary: (kind: LibraryKind, id: string) =>
    call<{ removed: string; builtin_back: boolean; still_used_in?: { project: string; nodes: string[] }[] }>("DELETE", `/api/library/${kind}/${encodeURIComponent(id)}`),
  /** A character's sheet: a project with their views, linked to the entry. Nothing is generated. */
  makeSheet: (id: string, body: { backdrop?: string } = {}) =>
    call<{ project: string; title: string; next: string }>("POST", `/api/library/character/${encodeURIComponent(id)}/sheet`, body),
  /** Copies each view's current picture from the character's sheet into the entry. */
  updateFromSheet: (id: string) =>
    call<{ project: string; changed: CharacterView[]; unchanged: CharacterView[]; not_made_yet?: CharacterView[] }>("POST", `/api/library/character/${encodeURIComponent(id)}/update`),
  /** Text with its library tokens filled in, as a node would run with it. */
  expandText: (text: string) => call<{ text: string }>("POST", "/api/library/expand", { text }),
  useCharacter: (project: string, id: string) =>
    call<{ token: string; nodes: { id: string; path: string; added: boolean }[] }>("POST", `${P(project)}/character`, { id }),
  applyLook: (project: string, clip: string, id: string) =>
    call<{ clip: string; nodes: string[]; shows: string }>("POST", `${P(project)}/look`, { clip, id }),
  /** Copy a video you like: its takes, cuts, camera moves, frames and sound (free, cached), and what drafting a plan from it costs. */
  analyze: (path: string, project?: string, notes?: string) => call<Analysis>("POST", "/api/analyze", { path, project, notes }),
  draftEstimate: (path: string, project: string, notes?: string) =>
    call<DraftEstimate>("POST", "/api/analyze/estimate", { path, project, notes }),
  /** Paid (cents): a vision model writes the project's plan from the video, one shot per take. */
  draftFromReference: (project: string, body: { path: string; maxCostUsd: number; notes?: string }) =>
    call<{ storyboard: Storyboard; model: string; cost_usd: number; estimated_cost_usd: number }>("POST", `${P(project)}/draft-from-reference`, body),
  /** Every version of a picture and the models that can edit it. */
  edits: (project: string, id: string) => call<EditHistory>("GET", `${P(project)}/nodes/${encodeURIComponent(id)}/edits`),
  /** What an edit would cost. Spends nothing. from: the version it edits (default the latest). */
  estimateEdit: (project: string, id: string, body: { step: EditStep; from?: number }) =>
    call<EditEstimate>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/edits/estimate`, body),
  /** Puts the edit on the node and makes it. */
  startEdit: (project: string, id: string, body: { step: EditStep; from?: number; maxCostUsd: number; allowUnknownCost?: boolean }) =>
    call<RunSummary>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/edits`, body),
  /** Goes back to version n (0: before any edit). Free. */
  keepEdits: (project: string, id: string, version: number) =>
    call<{ version: number; dropped: number }>("POST", `${P(project)}/nodes/${encodeURIComponent(id)}/edits/keep`, { version }),
  upload: (files: File[]) => {
    const form = new FormData();
    for (const f of files) form.append("file", f);
    return call<Asset[]>("POST", "/api/assets", form);
  },
  luts: () => call<Lut[]>("GET", "/api/luts"),
  uploadLut: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return call<{ path: string }>("POST", "/api/luts", form);
  },
};

/** A color look file for Adjust colors: built in (luts/) or the user's own (assets/). */
export interface Lut { path: string; name: string; builtIn: boolean }

export type LibraryKind = "style" | "prompt" | "character";
export type CharacterView = "face" | "front" | "three-quarter" | "side" | "back";
export const VIEW_LABELS: Record<CharacterView, string> = {
  face: "Face", front: "Front", "three-quarter": "Three-quarter", side: "Side", back: "Back",
};
/** A reusable style, prompt snippet or character (library/). Its token goes in any prompt. */
export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  title: string;
  text: string;
  notes?: string;
  /** {{kind:id}} */
  token: string;
  builtin: boolean;
  /** Yours, in place of a built-in one with the same id. */
  replaces_builtin?: boolean;
  file: string;
  /** Styles: models it works well with. */
  models?: { image?: string; video?: string };
  /** Styles: params for Adjust colors and Film & VHS look. */
  look?: { adjust?: Record<string, unknown>; film?: Record<string, unknown> };
  /** Characters: their pictures (file names, and paths from the project root). */
  images?: string[];
  /** Characters: which view each picture shows (file name → view). */
  views?: Record<string, CharacterView>;
  /** Characters: the project their views are made in (their sheet), and the node of each view. */
  source?: { project: string; nodes: Partial<Record<CharacterView, string>> };
  paths?: string[];
  voice?: string;
}
export interface LibrarySave {
  kind: LibraryKind; title: string; text?: string; id?: string; notes?: string;
  from_node?: { project: string; node: string }; overwrite?: boolean;
}
/** Another version of a node to make: its saved settings with some changed. */
export interface TakeVariant { take?: number; model?: string; params?: Record<string, unknown> }
/** variants: settings to try (default: the node's own); count: new tries of each. */
export interface TakesRequest { variants?: TakeVariant[]; count?: number }

/** One version a paid node made. n = 1 is the first. */
export interface Take {
  n: number;
  key: string;
  /** The one the node shows now. */
  current: boolean;
  can_pick: boolean;
  /** Why it can't be picked: made from an earlier version of what feeds the node, or by an older version of the node. */
  why_not?: "inputs" | "version";
  model?: string;
  take?: number;
  cost_usd?: number;
  /** ISO time. */
  made_at: string;
  differs_from_current: string[];
  params: Record<string, unknown>;
  output: OutputInfo;
}
export interface TakesList {
  node: string;
  type: string;
  current_take: number | null;
  /** Newest first. */
  takes: Take[];
  /** Being made right now. */
  making: { key: string; model?: string; take?: number; since_s: number }[];
}
export interface TakesEstimate {
  node: string;
  variants: { key: string; model?: string; take?: number; differs_from_current: string[]; already_made: boolean; cost_usd: number | null }[];
  will_run: string[];
  cached: string[];
  estimated_cost_usd: number;
  unknown_cost_nodes?: string[];
  budget: Budget;
}
/** A video taken apart to copy it (src/core/analyze.ts). Times in seconds; files relative to the Contenter folder. */
export interface Analysis {
  file: string;
  duration: number; fps: number; width: number; height: number;
  hasAudio: boolean;
  loudnessLufs: number | null;
  /** cut and dissolve start a new take; a fast move (snap-zoom, whip-pan, push-in) happens inside one. */
  boundaries: { time: number; kind: "cut" | "dissolve" | "fast_move"; score: number; start?: number; end?: number }[];
  /** Continuous takes: one generated clip each. */
  takes: { start: number; end: number; seconds: number; moves: number; keyframes: { time: number; file: string }[] }[];
  contactSheet: string;
  spectrogram: string | null;
  audio: {
    loudnessLufs: number | null; loudnessRange: number | null; truePeakDb: number | null;
    silence: { start: number; end: number }[];
    hits: { time: number; strength: number }[];
    shares: { speech: number; music: number; effects: number; silence: number };
    kind: "speech" | "music" | "effects" | "silent";
  } | null;
  summary: string;
  /** What drafting a plan from it costs, or why it can't be priced. */
  draft: DraftEstimate | { error: string };
}
export interface DraftEstimate { model: string; takes: number; frames: number; estimated_cost_usd: number }

export const mediaUrl = (path: string, version?: string | number) =>
  `/media?p=${encodeURIComponent(path)}${version ? `&v=${version}` : ""}`;
export const thumbUrl = (path: string, width = 240) => `/thumb?p=${encodeURIComponent(path)}&w=${width}`;
/** The sound of a file drawn as a waveform (also for videos). */
export const waveUrl = (path: string, width = 480) => `${thumbUrl(path, width)}&wave`;
export const stripUrl = (path: string, frames: number, height: number) =>
  `/strip?p=${encodeURIComponent(path)}&n=${frames}&h=${height}`;

export const money = (usd: number) => (usd < 0.1 ? `$${usd.toFixed(3).replace(/0$/, "")}` : `$${usd.toFixed(2)}`);
export const secs = (s: number) => `${s.toFixed(s < 10 ? 1 : 0)}s`;
/** 0:07.4 */
export const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

// ------------------------------------------------------------ autopilot, spending cap, workflows, run times

export type AutopilotStage = "plan" | "stills" | "clips";
/** Your go-ahead for your agent to approve some stages itself. The final cut always comes to you. */
export interface Autopilot {
  approve: AutopilotStage[];
  /** Your words, when your agent turned it on from the chat. */
  user_said?: string;
  set_at: string;
  set_in: "editor" | "chat";
}
export interface ProjectSpending { cap_usd: number | null; spent_usd: number; in_flight_usd: number; remaining_usd: number | null }
/** A fill-in field for a saved workflow: this exact text becomes fillable. */
export interface WorkflowFieldSpec { label: string; text: string; multiline?: boolean }

/** "usually ~4 min", "usually ~20 s". */
export const usually = (seconds: number) =>
  `usually ~${seconds < 50 ? `${Math.max(5, Math.round(seconds / 5) * 5)} s` : `${Math.max(1, Math.round(seconds / 60))} min`}`;
