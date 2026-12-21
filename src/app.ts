import { AsyncLocalStorage } from "node:async_hooks";
import { constants, copyFile, cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { Engine, canonical, sha, type NodeStatus, type Plan } from "./core/engine.ts";
import { describe, kindFromPath, modelViewPath, probe } from "./core/ffmpeg.ts";
import { recordSpend, spentOnProject, spentToday, typicalCost } from "./core/ledger.ts";
import { contactSheet } from "./core/preview.ts";
import {
  FormatSchema, MUSIC_SCENE, NODE_ID, TimelineSchema, historyDepth, listProjects, loadProject, projectDir, projectExists,
  redoProject, saveProject, slugify, undoProject,
  type Clip, type Overlay, type Project,
} from "./core/project.ts";
import { renderTimeline, resolveClips, resolveOverlays, resolveSounds, totalLength } from "./core/render.ts";
import { instantiate, listWorkflows, loadWorkflow, saveWorkflow } from "./core/workflows.ts";
import {
  ShotSchema, StoryboardSchema, planKey, viewStoryboard, type NodeFacts, type Review, type Storyboard, type StoryboardView,
} from "./core/storyboard.ts";
import { checkLook } from "./core/grade.ts";
import { checkLut, isLutPath } from "./core/looks.ts";
import { applyFix, describeFailure, preflight, type FailureView, type Warning } from "./core/fixes.ts";
import type { FixId } from "./core/refusals.ts";
import { noteTexts } from "./providers/notes.ts";
import { fontExists } from "./core/text.ts";
import type { DataKind, GraphNode, Media, MediaKind, ModelView } from "./core/types.ts";
import { registry } from "./nodes/index.ts";
import { imageEdit } from "./nodes/image-edit.ts";
import { EDIT_MODELS, EDIT_TYPE, EditStepSchema, hasEdits, splitEdits, type EditStep } from "./core/edits.ts";
import { DIRECT_VIDEO_MODELS, PROVIDERS, balances, forgetBalances, providerStatus, videoModels } from "./providers/index.ts";
import {
  DEFAULT_VISION_MODEL, chat, imageModels, imagePrice, musicModels, musicPrice, pricePerSecond, speechModels, speechPrice,
} from "./providers/openrouter.ts";
import { getSecret, setSecret } from "./core/secrets.ts";
import { libraryTokens } from "./core/library.ts";
import { StudioLibrary } from "./library.ts";
import { checkAutopilotReview, orderStages, type Autopilot, type AutopilotStage, type ProjectSpending } from "./core/autopilot.ts";
import { aboutTime, typicalSeconds } from "./core/durations.ts";
import { duplicateNodeIn, freeNodeId, renameNodeIn } from "./core/nodeops.ts";
import type { FieldSpec } from "./core/workflow-fields.ts";
import { Takes } from "./takes.ts";
import { analyzeVideo } from "./core/analyze.ts";
import { compareFrames } from "./core/compare.ts";
import { buildDraftRequest, draftPrice, draftToStoryboard, parseDraftReply } from "./core/reference.ts";
import { textModel } from "./providers/openrouter.ts";

const ConfigSchema = z.object({
  dailyBudgetUsd: z.number().min(0).default(5),
  /** false = no daily limit at all (every paid step still asks for confirmation). */
  dailyBudgetEnabled: z.boolean().default(true),
  /** Text model that polishes prompts ("Improve prompt" in the editor). */
  promptModel: z.string().default("anthropic/claude-haiku-5.5"),
  /** Model that looks at pictures: it drafts the plan from a reference video ("Copy a video you like") and is the Describe image node's default. Must take images. */
  visionModel: z.string().default(DEFAULT_VISION_MODEL),
});

/** What a good prompt looks like for each kind of node, for the prompt helper. */
const PROMPT_GUIDE: Record<string, string> = {
  "image.generate": "an image model. Describe one frame: subject, what they are doing, setting, framing and lens, light, colour, style. If reference images are connected, say how to use them (\"the product from the reference image\").",
  "video.generate": "a video model. Describe what happens over a few seconds: the action, how the subject moves, how the camera moves, the mood. When a start image is connected, do not re-describe what is in it; describe only the motion. Words to be spoken go in quotes.",
  "audio.music": "a music model. Give genre, mood, tempo, instruments and how it develops. Say \"instrumental, no vocals\" unless singing was asked for.",
};


export interface OutputInfo {
  file: string;
  kind: string;
  width: number;
  height: number;
  duration?: number;
  audio?: boolean;
  /** Text results: the words. */
  text?: string;
  stats?: { cost?: number; seconds?: number };
}

/** What a node takes and gives right now; a nested list means "one of these" (nothing connected yet). */
export interface Signature {
  takes: (DataKind | DataKind[])[];
  gives: (DataKind | DataKind[])[];
}

const KIND_ORDER: DataKind[] = ["image", "video", "audio", "model", "text"];

/** A timeline as it is sent in: ids on clips and sounds are optional and get assigned. */
export type TimelinePatch = Partial<z.input<typeof TimelineSchema>>;

/** The canvas a clip opens: the one its node lives on, or the clip's own (still empty) one. */
function sceneOfClip(p: Project, c: Clip | Overlay): string {
  return (c.node && p.graph.nodes[c.node]?.scene) || c.id;
}

/** Everything on the timeline that shows a picture and has a canvas: the main clips and the overlays. */
const pictures = (p: Project): (Clip | Overlay)[] => [...p.timeline.clips, ...(p.timeline.overlays ?? [])];

/** How long a clip will be before it exists, from the node's settings. */
function plannedSeconds(n: GraphNode | undefined): number {
  if (!n) return 3;
  if (typeof n.params?.duration === "number" && n.params.duration > 0) return n.params.duration;
  if (n.type === "video.avatar") return Math.max(2, String(n.params?.script ?? "").trim().split(/\s+/).filter(Boolean).length / 2.5);
  return 4;
}

export interface RunState {
  id: string;
  project: string;
  kind: "nodes" | "reel";
  targets: string[];
  status: "running" | "done" | "failed";
  startedAt: number;
  finishedAt?: number;
  estimate: number;
  /** How long it usually takes, from earlier runs of the same models (see durations.ts). */
  expectedSeconds: number;
  spent: number;
  outputs: Record<string, OutputInfo>;
  reel?: { file: string; duration: number; cached: boolean };
  errors: Record<string, string>;
  /** Each failed node's error explained, with fixes, as soon as it fails. */
  failures: Record<string, FailureView>;
  /** What will probably be refused, said before spending. */
  warnings: Warning[];
  log: string[];
  promise: Promise<void>;
}

/**
 * Spending rules for a run. "unlimited" is for the user's own CLI; the AI always passes a cap.
 * storyboard: refuse paid work the user hasn't cleared on the storyboard yet (set for the agent;
 * the user's own clicks in the editor are their approval).
 */
export type SpendGuard = "unlimited" | { maxCostUsd: number; allowUnknownCost?: boolean; storyboard?: boolean };

/** What a review applies to: the plan, the final cut, or one shot's still or clip ("shot1.still"). */
export type ReviewTarget = "plan" | "final" | `${string}.still` | `${string}.clip`;

/** A shot as the agent or editor sends it: verdicts are only ever recorded through review(). */
export const ShotInputSchema = ShotSchema.omit({ reviews: true });
export type ShotInput = z.infer<typeof ShotInputSchema>;
export interface StoryboardPatch {
  kind?: Storyboard["kind"];
  brief?: string;
  script?: string | null;
  /** The full shot list, in order (replaces the old one; verdicts stay with shots whose id is kept). */
  shots?: ShotInput[];
  /** Changes to existing shots by id, e.g. linking a node: { id: "shot1", still: "shot1_img" }. null removes a field. */
  shotUpdates?: ({ id: string } & { [K in keyof Omit<ShotInput, "id">]?: ShotInput[K] | null })[];
}

const usd = (n: number) => `$${n.toFixed(3)}`;
const dollars = (n: number) => `$${n.toFixed(2)}`;
const info = (m: Media, file = m.path): OutputInfo => ({
  file, kind: m.kind, width: m.width, height: m.height,
  ...(m.duration ? { duration: Number(m.duration.toFixed(2)) } : {}),
  ...(m.hasAudio ? { audio: true } : {}),
  ...(m.text !== undefined ? { text: m.text } : {}),
  ...(m.stats ? { stats: m.stats } : {}),
});

/** Whether a node of this kind can be what a clip or overlay shows (null: not known yet). */
const showable = (kind: MediaKind | null) => kind !== "audio" && kind !== "text" && kind !== "model";

/** The inputs of a node that must be connected before it can run and aren't yet. */
function unconnected(node: GraphNode): string[] {
  return Object.entries(registry[node.type]?.inputs ?? {}).filter(([name, spec]) => !spec.optional && !node.inputs?.[name]).map(([name]) => name);
}
/** Said to whoever added or rewired a node that can't run yet. */
const stillToConnect = (node: GraphNode) => {
  const missing = unconnected(node);
  return missing.length ? { connect_first: missing } : {};
};

/** What an edited picture's next run is, for how long it usually takes: one edit with its model. */
function editAs(node: GraphNode): GraphNode {
  const last = splitEdits(node.params).edits.at(-1);
  return { type: EDIT_TYPE, params: last ? { model: last.model } : {} };
}

/** Every verdict in a storyboard, as one comparable string. */
function canonicalReviews(sb: Storyboard | undefined): string {
  return canonical([sb?.reviews ?? null, ...(sb?.shots ?? []).map((s) => [s.id, s.reviews ?? null])]);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

/** Everything the CLI, the MCP server and (later) the UI can do. One place for rules and budgets. */
export class Studio {
  readonly engine: Engine;
  /** Reusable styles, prompt snippets and characters (library/); their {{tokens}} are filled in by the engine. */
  readonly library: StudioLibrary;
  private runs = new Map<string, RunState>();
  private runListeners = new Set<(run: ReturnType<Studio["summarizeRun"]>) => void>();

  constructor(readonly root: string) {
    this.library = new StudioLibrary(this);
    this.engine = new Engine(root, registry, (params) => this.library.store.expand(params), imageEdit);
  }

  /** Live run progress (for the UI's event stream). Returns an unsubscribe function. */
  onRunUpdate(fn: (run: ReturnType<Studio["summarizeRun"]>) => void): () => void {
    this.runListeners.add(fn);
    return () => this.runListeners.delete(fn);
  }

  private emitRun(run: RunState) {
    const summary = this.summarizeRun(run);
    for (const fn of this.runListeners) fn(summary);
  }

  async config() {
    const f = Bun.file(join(this.root, "config.json"));
    return ConfigSchema.parse((await f.exists()) ? await f.json() : {});
  }

  // ------------------------------------------------------------ settings

  /** What the settings page shows: providers and whether they are connected, how to connect an agent, the daily limit. */
  async settings() {
    const cfg = await this.config();
    // what a second of 720p video costs, cheapest first, so a direct provider can be judged against OpenRouter
    const viaOpenRouter = (await videoModels().catch(() => []))
      .filter((m) => !m.provider && m.supported_durations?.length)
      .map((m) => ({ name: m.name || m.id, via: "OpenRouter", usd_per_second: pricePerSecond(m, "720p", false, true), sound: !!m.generate_audio }))
      .filter((r): r is typeof r & { usd_per_second: number } => r.usd_per_second != null)
      .sort((a, b) => a.usd_per_second - b.usd_per_second)
      .slice(0, 4);
    const direct = DIRECT_VIDEO_MODELS.map((m) => ({
      name: m.name.replace(/ · fal\.ai$/, ""), via: m.provider === "fal" ? "fal.ai" : "Kling direct",
      usd_per_second: pricePerSecond(m, "720p", false, true) ?? 0, sound: !!m.generate_audio,
    }));
    return {
      providers: providerStatus(),
      video_prices: [...viaOpenRouter, ...direct].sort((a, b) => a.usd_per_second - b.usd_per_second),
      // the exact command an MCP client needs to start this project's server
      // the bun on the PATH rather than the running binary, whose path changes with every upgrade
      agent: { command: Bun.which("bun") ?? process.execPath, script: join(this.root, "src", "mcp.ts"), folder: this.root },
      daily_budget_usd: cfg.dailyBudgetUsd,
      budget: await this.budget(),
    };
  }

  /** Changes the daily limit, or switches it off and on. The amount is kept while it is off. */
  async setSpending(patch: { daily_budget_usd?: number; limit_enabled?: boolean }) {
    const usd = patch.daily_budget_usd;
    if (usd !== undefined && (!Number.isFinite(usd) || usd < 0)) throw new Error("The daily limit must be zero or more.");
    const f = Bun.file(join(this.root, "config.json"));
    const current = (await f.exists()) ? ((await f.json()) as Record<string, unknown>) : {};
    await Bun.write(f, JSON.stringify({
      ...current,
      ...(usd !== undefined ? { dailyBudgetUsd: usd } : {}),
      ...(patch.limit_enabled !== undefined ? { dailyBudgetEnabled: patch.limit_enabled } : {}),
    }, null, 2) + "\n");
    return this.budget();
  }

  /** Saves a provider's key after checking it works; a key that doesn't is not kept, and the old one stays. null removes the key. */
  async setProviderKey(id: string, key: string | null) {
    const provider = PROVIDERS.find((p) => p.id === id);
    if (!provider) throw new Error(`unknown provider "${id}"`);
    forgetBalances();
    if (key === null) {
      setSecret(provider.secret, null);
      return { connected: false, message: `${provider.name} is disconnected. The key was removed from .env.` };
    }
    const next = key.trim();
    if (next.length < 8 || /\s/.test(next)) throw new Error("That doesn't look like a key. Paste it exactly as the provider shows it.");
    const before = getSecret(provider.secret) ?? null;
    setSecret(provider.secret, next);
    try {
      return { connected: true, message: await provider.test() };
    } catch (e) {
      setSecret(provider.secret, before);
      const why = e instanceof Error ? e.message : String(e);
      // say whose fault it was: a refused key, or a provider that couldn't be reached
      throw new Error(`The key wasn't saved. ${/401|didn't accept/i.test(why) ? `${provider.name} didn't accept it.` : why}`);
    }
  }

  async testProvider(id: string) {
    const provider = PROVIDERS.find((p) => p.id === id);
    if (!provider) throw new Error(`unknown provider "${id}"`);
    if (!getSecret(provider.secret)) throw new Error(`${provider.name} has no key yet.`);
    forgetBalances();
    return { connected: true, message: await provider.test() };
  }

  /**
   * What is left to spend with each connected provider, in its own unit (dollars, credits or
   * units), read from the providers themselves. Free; kept for a minute unless `fresh`.
   */
  async balances(fresh = false) {
    return { providers: await balances(fresh), checked_at: new Date().toISOString() };
  }

  async budget() {
    const [{ dailyBudgetUsd, dailyBudgetEnabled }, spent] = await Promise.all([this.config(), spentToday(this.root)]);
    const reserved = [...this.runs.values()]
      .filter((r) => r.status === "running")
      .reduce((s, r) => s + Math.max(0, r.estimate - r.spent), 0);
    return {
      /** false: the daily limit is switched off and nothing is refused on its account. */
      limit_enabled: dailyBudgetEnabled,
      daily_budget_usd: dailyBudgetUsd,
      spent_today_usd: Number(spent.toFixed(3)),
      in_flight_usd: Number(reserved.toFixed(3)),
      remaining_usd: dailyBudgetEnabled ? Number(Math.max(0, dailyBudgetUsd - spent - reserved).toFixed(3)) : null,
    };
  }

  /** What one project has spent, against its cap when it has one. Runs still in progress count. */
  async projectSpending(name: string, cap?: number): Promise<ProjectSpending> {
    const spent = await spentOnProject(this.root, name);
    const reserved = [...this.runs.values()]
      .filter((r) => r.status === "running" && r.project === name)
      .reduce((s, r) => s + Math.max(0, r.estimate - r.spent), 0);
    return {
      cap_usd: cap ?? null,
      spent_usd: Number(spent.toFixed(3)),
      in_flight_usd: Number(reserved.toFixed(3)),
      remaining_usd: cap === undefined ? null : Number(Math.max(0, cap - spent - reserved).toFixed(3)),
    };
  }

  // ------------------------------------------------------------ catalog

  nodeTypes() {
    return Object.values(registry).map((d) => {
      const { $schema: _, ...params } = z.toJSONSchema(d.params) as Record<string, unknown>;
      return {
        type: d.type,
        title: d.title,
        category: d.category,
        group: d.group,
        hint: d.hint,
        paid: !!d.paid,
        description: d.description,
        takes: d.io.takes,
        gives: d.io.gives,
        inputs: Object.fromEntries(Object.entries(d.inputs).map(([k, s]) =>
          [k, {
            kind: s.kind, optional: !!s.optional, label: s.label ?? k, more: !!s.more,
            ...(s.description ? { description: s.description } : {}),
            // a text input: the param the connected words are added to
            ...(s.into ? { into: s.into } : {}),
          }])),
        params,
      };
    });
  }

  async models(kind: "video" | "image" | "speech" | "music", opts: { aspectRatio?: string; imageInput?: boolean; limit?: number } = {}) {
    const limit = opts.limit ?? 15;
    if (kind === "speech") {
      return (await speechModels())
        .map((m) => ({
          id: m.id,
          takes: ["text"], gives: ["audio"],
          voices: m.supported_voices ?? [],
          usd_per_1000_characters: Number(speechPrice(m, 1000).toFixed(4)),
        }))
        .sort((a, b) => a.usd_per_1000_characters - b.usd_per_1000_characters)
        .slice(0, limit);
    }
    if (kind === "music") {
      return (await musicModels())
        .map((m) => ({ id: m.id, takes: ["text"], gives: ["audio"], usd_per_track: musicPrice(m) ?? "see openrouter.ai" }))
        .slice(0, limit);
    }
    if (kind === "video") {
      const rows = (await videoModels())
        .filter((m) => !opts.aspectRatio || m.supported_aspect_ratios?.includes(opts.aspectRatio))
        .filter((m) => !opts.imageInput || m.supported_frame_images?.includes("first_frame"))
        .map((m) => {
          const prices = Object.fromEntries((m.supported_resolutions ?? [])
            .map((r) => [r, pricePerSecond(m, r, false, true)] as const)
            .filter(([, v]) => v != null));
          return {
            id: m.id,
            ...noteTexts(m.id),
            takes: ["text", ...(m.supported_frame_images?.length ? ["image"] : [])],
            gives: ["video", ...(m.generate_audio ? ["audio"] : [])],
            aspect_ratios: m.supported_aspect_ratios,
            durations: m.supported_durations?.slice().sort((a, b) => a - b),
            resolutions: m.supported_resolutions,
            frame_images: m.supported_frame_images,
            audio: !!m.generate_audio,
            ...(m.always_audio ? { always_audio: true } : {}),
            ...(m.needs_first_frame ? { needs_first_frame: true } : {}),
            ...(m.max_references !== undefined ? { max_references: m.max_references } : {}),
            // "kling" etc. for a provider's own API; absent = through OpenRouter
            ...(m.provider ? { provider: m.provider, name: m.name } : {}),
            usd_per_second_no_audio: Object.keys(prices).length ? prices : "token-priced (see openrouter.ai)",
            _min: Math.min(...(Object.values(prices) as number[]), Infinity),
          };
        })
        .sort((a, b) => a._min - b._min);
      return rows.slice(0, limit).map(({ _min, ...r }) => r);
    }
    const list = (await imageModels()).filter((m) => {
      const ar = m.supported_parameters.aspect_ratio;
      const refs = m.supported_parameters.input_references;
      return (!opts.aspectRatio || (ar?.type === "enum" && ar.values.includes(opts.aspectRatio)))
        && (!opts.imageInput || (refs?.type === "range" && refs.max > 0));
    });
    const prices = await mapLimit(list, 8, (m) => imagePrice(m.id).catch(() => null));
    return list
      .map((m, i) => {
        const sp = m.supported_parameters;
        return {
          id: m.id,
          ...noteTexts(m.id),
          takes: ["text", ...(sp.input_references?.type === "range" && sp.input_references.max > 0 ? ["image"] : [])],
          gives: ["image"],
          aspect_ratios: sp.aspect_ratio?.type === "enum" ? sp.aspect_ratio.values : undefined,
          resolutions: sp.resolution?.type === "enum" ? sp.resolution.values : undefined,
          max_references: sp.input_references?.type === "range" ? sp.input_references.max : 0,
          seed: !!sp.seed,
          usd_per_image: prices[i] ?? ("token-priced (see openrouter.ai)" as number | string),
        };
      })
      .sort((a, b) => (typeof a.usd_per_image === "number" ? a.usd_per_image : 99) - (typeof b.usd_per_image === "number" ? b.usd_per_image : 99))
      .slice(0, limit);
  }

  // ------------------------------------------------------------ assets

  async listAssets() {
    const dir = join(this.root, "assets");
    const all = (await readdir(dir, { recursive: true }).catch(() => [] as string[]))
      .filter((f) => !f.startsWith("fonts/") && !basename(f).startsWith(".") && extname(f));
    // a 3D model's pictures of itself (chair.view-front.png next to chair.glb) belong to the model
    const models = new Set(all.filter((f) => kindFromPath(f) === "model").map((f) => f.replace(/\.[^./]+$/, "")));
    const ofModel = (f: string) => models.has(/^(.*)\.view-(?:front|right|back|left)\.png$/.exec(f)?.[1] ?? "");
    const files = all.filter((f) => !ofModel(f));
    const rows = await mapLimit(files, 8, async (f) => {
      const d = await describe(join(dir, f)).catch(() => null);
      return d ? { path: `assets/${f}`, ...d, ...(d.duration ? { duration: Number(d.duration.toFixed(2)) } : {}) } : null;
    });
    return rows.filter(Boolean);
  }

  /** Color look files (LUTs) for Adjust colors: the built-in ones in luts/, then yours anywhere in assets/. */
  async listLuts(): Promise<{ path: string; name: string; builtIn: boolean }[]> {
    const scan = async (dir: string, recursive: boolean) =>
      (await readdir(join(this.root, dir), { recursive }).catch(() => [] as string[]))
        .filter((f) => isLutPath(f) && !basename(f).startsWith("."))
        .sort()
        .map((f) => ({ path: `${dir}/${f}`, name: basename(f).replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "), builtIn: dir === "luts" }));
    return [...(await scan("luts", false)), ...(await scan("assets", true))];
  }

  /** Save an uploaded LUT into assets/luts/, picking a free name. */
  async saveLut(fileName: string, bytes: ArrayBuffer) {
    const clean = basename(fileName).replace(/[^\w.\- ]+/g, "_").trim();
    if (!isLutPath(clean)) throw new Error("A LUT is a .cube or .3dl file.");
    checkLut(clean, new TextDecoder().decode(bytes));
    const dir = join(this.root, "assets", "luts");
    await mkdir(dir, { recursive: true });
    const ext = extname(clean), stem = clean.slice(0, -ext.length);
    let name = clean;
    for (let i = 2; await Bun.file(join(dir, name)).exists(); i++) name = `${stem}-${i}${ext}`;
    await Bun.write(join(dir, name), bytes);
    return { path: `assets/luts/${name}`, kind: "lut" as const };
  }

  async importAsset(source: string, name?: string) {
    const src = resolve(source);
    if (!(await Bun.file(src).exists())) throw new Error(`file not found: ${source}`);
    if (isLutPath(name ?? src)) {
      const { path } = await this.saveLut(basename(name ?? src), await Bun.file(src).arrayBuffer());
      return { path, kind: "lut" };
    }
    const fileName = basename(name ?? src);
    if (!extname(fileName)) throw new Error("name needs a file extension");
    const dest = join(this.root, "assets", fileName);
    if (await Bun.file(dest).exists()) throw new Error(`assets/${fileName} already exists; pick another name`);
    await mkdir(join(this.root, "assets"), { recursive: true });
    await copyFile(src, dest, constants.COPYFILE_FICLONE);
    return { path: `assets/${fileName}`, ...(await describe(dest)) };
  }

  /** Save uploaded bytes into assets/, picking a free name. */
  async saveAsset(fileName: string, bytes: ArrayBuffer) {
    if (isLutPath(fileName)) throw new Error("That's a color look (LUT): add it in Adjust colors, under Look file.");
    const clean = basename(fileName).replace(/[^\w.\- ]+/g, "_").trim() || "upload";
    const ext = extname(clean);
    if (!ext) throw new Error("file needs an extension");
    const stem = clean.slice(0, -ext.length);
    await mkdir(join(this.root, "assets"), { recursive: true });
    let name = clean;
    for (let i = 2; await Bun.file(join(this.root, "assets", name)).exists(); i++) name = `${stem}-${i}${ext}`;
    await Bun.write(join(this.root, "assets", name), bytes);
    return { path: `assets/${name}`, ...(await describe(join(this.root, "assets", name))) };
  }

  // ------------------------------------------------------------ projects

  listProjects() {
    return listProjects(this.root);
  }

  /** A free folder name for a new project called `title`. */
  private async freeName(title: string): Promise<string> {
    const base = slugify(title);
    let name = base;
    for (let i = 2; await projectExists(this.root, name); i++) name = `${base}-${i}`;
    return name;
  }

  async createProject(name: string, format: Partial<z.infer<typeof FormatSchema>> = {}, title?: string) {
    if (await projectExists(this.root, name)) throw new Error(`project "${name}" already exists`);
    const project: Project = {
      name,
      ...(title?.trim() ? { title: title.trim() } : {}),
      format: FormatSchema.parse({ width: 1080, height: 1920, fps: 30, ...format }),
      graph: { nodes: {} },
      timeline: { clips: [], texts: [] },
    };
    await saveProject(this.root, project);
    return project;
  }

  /** New project from what the user typed: the folder name is worked out from the title. */
  async createProjectTitled(title: string, opts: {
    format?: Partial<z.infer<typeof FormatSchema>>; workflow?: string;
    inputs?: Record<string, string>; fields?: Record<string, string>;
  } = {}) {
    if (!title.trim()) throw new Error("Give the project a name.");
    const name = await this.freeName(title);
    if (!opts.workflow) return this.createProject(name, opts.format, title);
    return this.createFromWorkflow(name, opts.workflow, { title, inputs: opts.inputs, fields: opts.fields });
  }

  // ------------------------------------------------------------ workflows

  async workflows() {
    return (await listWorkflows(this.root)).map((w) => ({
      id: w.id, title: w.title, description: w.description, ...(w.cost ? { cost: w.cost } : {}),
      format: w.project.format, clips: w.project.timeline.clips.length, nodes: Object.keys(w.project.graph.nodes).length,
      inputs: w.inputs.map(({ id, label, kind, hint }) => ({ id, label, kind, ...(hint ? { hint } : {}) })),
      fields: w.fields,
    }));
  }

  /** inputs: slot id → file path (assets/...); fields: field id → words. Anything left out keeps its default or stays empty. */
  async createFromWorkflow(name: string, workflow: string, given: {
    title?: string; inputs?: Record<string, string>; fields?: Record<string, string>;
  } = {}) {
    if (await projectExists(this.root, name)) throw new Error(`project "${name}" already exists`);
    const w = await loadWorkflow(this.root, workflow);
    for (const [slot, path] of Object.entries(given.inputs ?? {})) {
      if (!w.inputs.some((i) => i.id === slot)) throw new Error(`workflow "${w.id}" has no input "${slot}" (has: ${w.inputs.map((i) => i.id).join(", ") || "none"})`);
      if (path && !(await Bun.file(resolve(this.root, path)).exists())) throw new Error(`file not found: ${path}`);
    }
    const project = instantiate(w, name, given.title ?? w.title, given);
    this.engine.check(project.graph, Object.keys(project.graph.nodes), false);
    await saveProject(this.root, project);
    return project;
  }

  /** fields: exact pieces of the project's text that become fill-in fields (see workflow-fields.ts). */
  async saveAsWorkflow(project: string, meta: { title: string; description?: string; fields?: FieldSpec[] }) {
    const p = await loadProject(this.root, project);
    if (!meta.title.trim()) throw new Error("Give the workflow a name.");
    const w = await saveWorkflow(this.root, p, {
      id: slugify(meta.title), title: meta.title.trim(), description: meta.description?.trim() || `Saved from ${p.title ?? p.name}.`,
      fields: meta.fields,
    });
    return {
      id: w.id, title: w.title, file: `workflows/${w.id}.json`,
      fields: w.fields.map((f) => ({ id: f.id, label: f.label, places: w.places[f.id] ?? 0 })),
      inputs: w.inputs.map((i) => ({ id: i.id, label: i.label, kind: i.kind })),
    };
  }

  // ------------------------------------------------------------ managing projects

  /** Every project with what the home screen shows: name, shape, length and a picture. */
  async projectsOverview() {
    const names = await listProjects(this.root);
    const rows = await mapLimit(names, 6, async (name) => {
      try {
        const p = await loadProject(this.root, name);
        const file = join(projectDir(this.root, name), "project.json");
        const reel = join(this.root, "output", name, "reel.mp4");
        let thumb: string | null = (await Bun.file(reel).exists()) ? reel : null;
        if (!thumb) {
          const ids = p.timeline.clips.map((c) => c.node).filter((x): x is string => !!x && !!p.graph.nodes[x]);
          const all = ids.length ? ids : Object.keys(p.graph.nodes);
          thumb = (await this.statuses(p, all)).find((s) => s.media && (s.media.kind === "image" || s.media.kind === "video"))?.media?.path ?? null;
        }
        return {
          name, title: p.title ?? name, format: p.format, clips: p.timeline.clips.length,
          nodes: Object.keys(p.graph.nodes).length, thumb: thumb && relative(this.root, thumb), updated: (await stat(file)).mtimeMs,
        };
      } catch {
        return null;
      }
    });
    return rows.filter((r): r is NonNullable<typeof r> => !!r).sort((a, b) => b.updated - a.updated);
  }

  /** Moves the project to .cache/trash (generated media stays cached, so nothing paid is lost). */
  async deleteProject(name: string) {
    const dir = projectDir(this.root, name);
    if (!(await projectExists(this.root, name))) throw new Error(`project "${name}" not found`);
    const trash = join(this.root, ".cache", "trash");
    await mkdir(trash, { recursive: true });
    const dest = join(trash, `${name}-${Date.now()}`);
    await rename(dir, dest);
    return { deleted: name, kept_at: relative(this.root, dest) };
  }

  async duplicateProject(name: string, title?: string) {
    const p = await loadProject(this.root, name);
    const newTitle = title?.trim() || `${p.title ?? p.name} copy`;
    const copy: Project = { ...structuredClone(p), name: await this.freeName(newTitle), title: newTitle };
    // autopilot was the user's go-ahead for the original project only (its cap stays)
    if (copy.storyboard) delete copy.storyboard.autopilot;
    await saveProject(this.root, copy);
    const out = join(this.root, "output", name);
    if (await stat(out).then((s) => s.isDirectory(), () => false)) await cp(out, join(this.root, "output", copy.name), { recursive: true });
    return { name: copy.name, title: newTitle };
  }

  async renameProject(name: string, title: string) {
    if (!title.trim()) throw new Error("Give the project a name.");
    return this.mutate(name, (p) => { p.title = title.trim(); return { name, title: p.title }; });
  }

  async undo(name: string) {
    await undoProject(this.root, name);
    return historyDepth(this.root, name);
  }

  async redo(name: string) {
    await redoProject(this.root, name);
    return historyDepth(this.root, name);
  }

  /** Probe results for source files, so listing a project doesn't run ffprobe on every refresh. */
  private probes = new Map<string, Promise<Media | null>>();

  private async sourceMedia(path: string): Promise<Media | null> {
    const abs = resolve(this.root, path);
    const f = Bun.file(abs);
    if (!(await f.exists())) return null;
    const key = `${abs}|${f.size}|${f.lastModified}`;
    let p = this.probes.get(key);
    if (!p) {
      p = probe(abs).catch(() => null);
      this.probes.set(key, p);
    }
    return p;
  }

  /** Node statuses with source files (media.load) filled in, so every node that has media reports it. */
  private async statuses(p: Project, ids: string[]): Promise<NodeStatus[]> {
    const list = await this.engine.status(p.graph, ids);
    await Promise.all(list.map(async (s) => {
      const n = p.graph.nodes[s.id]!;
      // a file of your own is its own result, unless it has edits: then the result is the last edit's
      if (n.type === "media.load" && !hasEdits(n.params) && typeof n.params?.path === "string" && n.params.path) {
        s.media = (await this.sourceMedia(n.params.path)) ?? undefined;
      }
    }));
    return list;
  }

  /**
   * Kind and signature of every node: from finished outputs where they exist, otherwise worked
   * out from the node definitions and what is connected (so it is known before anything runs).
   */
  private shapes(p: Project, statuses: NodeStatus[]) {
    const media = new Map(statuses.map((s) => [s.id, s.media]));
    const memo = new Map<string, { kind: MediaKind | null; sound: boolean }>();
    const visiting = new Set<string>();
    const shape = (id: string): { kind: MediaKind | null; sound: boolean } => {
      const hit = memo.get(id);
      if (hit) return hit;
      const node = p.graph.nodes[id];
      const def = node && registry[node.type];
      let out: { kind: MediaKind | null; sound: boolean } = { kind: null, sound: false };
      if (node && def && !visiting.has(id)) {
        visiting.add(id);
        const m = media.get(id);
        if (m) out = { kind: m.kind, sound: m.kind === "audio" || !!m.hasAudio };
        else {
          const ins = Object.fromEntries(Object.entries(node.inputs ?? {}).map(([k, src]) => [k, shape(src)]));
          const kinds = Object.fromEntries(Object.entries(ins).flatMap(([k, v]) => (v.kind ? [[k, v.kind]] : [])));
          let kind: MediaKind | null = null;
          try { kind = def.output(node.params ?? {}, kinds); } catch {}
          const sound = kind === "audio" || (kind === "video" && (def.sound ? def.sound(node.params ?? {}) : !!ins.media?.sound));
          out = { kind, sound };
        }
        visiting.delete(id);
        memo.set(id, out);
      }
      return out;
    };

    const signature = (id: string): Signature => {
      const node = p.graph.nodes[id]!;
      const def = registry[node.type];
      if (!def) return { takes: [], gives: [] };
      const connected = Object.values(node.inputs ?? {}).flatMap((src) => shape(src).kind ?? []) as DataKind[];
      const textParams = typeof def.textParams === "function" ? def.textParams(node.inputs ?? {}) : def.textParams ?? [];
      const hasText = textParams.some((k) => typeof node.params?.[k] === "string" && (node.params[k] as string).trim());
      const takes: DataKind[] = [...connected, ...(hasText ? ["text" as const] : [])]
        .sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b));
      const { kind, sound } = shape(id);
      const general = def.io.gives === "same" ? def.io.takes.filter((t) => t !== "text") : def.io.gives;
      return {
        // nothing connected or typed yet: show what the node type can take
        takes: takes.length ? takes : def.io.takes,
        gives: kind ? [kind, ...(kind === "video" && sound ? ["audio" as const] : [])] : general,
      };
    };
    return { shape, signature };
  }

  /**
   * Nodes whose last run failed and that are still as they were then (same settings, same inputs),
   * with the error explained and the fixes that fit. Read from disk, so they survive a restart and
   * show runs made by the agent or the CLI.
   */
  private async failures(p: Project): Promise<Map<string, FailureView>> {
    const errors = await this.engine.readErrors(p.name);
    const ids = Object.keys(errors).filter((id) => p.graph.nodes[id]);
    const out = new Map<string, FailureView>();
    if (!ids.length) return out;
    const keyOf = this.engine.keys(p.graph);
    await Promise.all((await this.engine.status(p.graph, ids)).map(async (s) => {
      // it has a result now (made here, or found in the cache): the error is done with
      if (s.cached) return void this.engine.clearError(p.name, s.id).catch(() => {});
      // a changed node keeps its error file: undoing the change brings the same request, and the error, back
      if (s.running || (await keyOf(s.id).catch(() => null)) !== errors[s.id]!.key) return;
      out.set(s.id, await describeFailure(p.graph, s.id, errors[s.id]!.message));
    }));
    return out;
  }

  /** Where every clip sits on the timeline, using planned lengths for clips that don't exist yet. */
  /**
   * For timeline nodes whose result no longer matches their settings: the result they made before.
   * The timeline and its preview keep showing it (marked out of date) rather than going blank.
   */
  private async earlierResults(p: Project, statuses: NodeStatus[]): Promise<Record<string, { media: Media; key: string }>> {
    const have = new Set(statuses.filter((s) => s.media).map((s) => s.id));
    const out: Record<string, { media: Media; key: string }> = {};
    await Promise.all(this.timelineNodes(p).filter((id) => !have.has(id) && p.graph.nodes[id]).map(async (id) => {
      const last = await this.engine.readLast(p.name, id);
      if (last) out[id] = { media: last.media, key: last.key };
    }));
    return out;
  }

  private layout(
    p: Project, statuses: NodeStatus[], shape: (id: string) => { kind: MediaKind | null },
    earlier: Record<string, { media: Media }> = {},
  ) {
    const current = Object.fromEntries(statuses.filter((s) => s.media).map((s) => [s.id, s.media!]));
    const media = { ...Object.fromEntries(Object.entries(earlier).map(([id, e]) => [id, e.media])), ...current };
    const stale = (node: string | undefined) => !!node && !current[node] && !!earlier[node];
    const expected = (c: Clip | Overlay) => {
      const kind = c.node ? shape(c.node).kind : null;
      return kind ? { kind, duration: plannedSeconds(p.graph.nodes[c.node!]) } : null;
    };
    const clips = resolveClips(p, media, {}, { allowMissing: true, expected });
    const describe = (o: Overlay) => {
      const m = o.node ? media[o.node] : undefined;
      const kind = m?.kind ?? (o.node ? shape(o.node).kind : null);
      const full = kind === "video" ? m?.duration ?? plannedSeconds(p.graph.nodes[o.node!]) : undefined;
      return { kind, full, ready: !!(o.node && current[o.node]), stale: stale(o.node) };
    };
    const overlays = resolveOverlays(p, media, {}, Infinity, { allowMissing: true, expected }).map((o) => {
      const item = (p.timeline.overlays ?? []).find((x) => x.id === o.id)!;
      const d = describe(item);
      return {
        id: o.id, scene: sceneOfClip(p, item), at: Number(o.start.toFixed(3)), len: Number(o.len.toFixed(3)), overlap: 0,
        kind: d.kind, ready: d.ready, ...(d.stale ? { stale: true } : {}), ...(d.full !== undefined ? { full: Number(d.full.toFixed(3)) } : {}),
      };
    });
    return {
      total: Number(totalLength(clips).toFixed(3)),
      overlays,
      clips: clips.map((c, i) => {
        const clip = p.timeline.clips[i]!;
        const kind = c.media?.kind ?? (clip.node ? shape(clip.node).kind : null);
        return {
          id: c.id, scene: sceneOfClip(p, clip), at: Number(c.at.toFixed(3)), len: Number(c.len.toFixed(3)),
          overlap: Number(c.overlap.toFixed(3)), kind, ready: !!(clip.node && current[clip.node]),
          // its result is from before a change: still shown, but it has to be generated again
          ...(stale(clip.node) ? { stale: true } : {}),
          // length of the source: the real one, or the planned one before it is generated
          ...(kind === "video" ? { full: Number((c.media?.duration ?? plannedSeconds(p.graph.nodes[clip.node!])).toFixed(3)) } : {}),
        };
      }),
    };
  }

  /**
   * For a node whose result no longer matches its settings: the result it made before, and what
   * changed since. A paid result is never simply dropped from view.
   */
  private async previousResult(p: Project, id: string, status: string) {
    if (status !== "not run" && status !== "running") return {};
    const last = await this.engine.readLast(p.name, id);
    const n = p.graph.nodes[id]!;
    if (!last) return {};
    const why = canonical(last.params) !== canonical(n.params ?? {}) ? "settings"
      : canonical(last.inputs) !== canonical(n.inputs ?? {}) ? "inputs"
      // a library entry it uses ({{style:…}}) was changed
      : last.expanded && canonical(last.expanded) !== canonical(await this.engine.paramsOf(n).catch(() => null)) ? "library" : "upstream";
    return {
      previous: {
        output: info(last.media, relative(this.root, last.media.path)), why,
        // going back only brings the result back when it was this node that changed, not something before it
        restorable: why !== "upstream" && why !== "library" && Object.values(last.inputs).every((src) => !!p.graph.nodes[src]),
      },
    };
  }

  /**
   * Makes everything that takes `from` take `to` instead: every node input, and every clip or
   * overlay that shows it. Used after deriving a new version of a shared reference (a product
   * photo with a new label) to put it in every clip at once. `to` itself and what it is made
   * from are left alone, so it can still be derived from `from`.
   */
  async replaceEverywhere(project: string, from: string, to: string) {
    return this.mutate(project, async (p) => {
      if (!p.graph.nodes[from]) throw new Error(`node "${from}" not found`);
      if (!p.graph.nodes[to]) throw new Error(`node "${to}" not found`);
      if (from === to) throw new Error("Pick a different node.");
      const { shape } = this.shapes(p, await this.statuses(p, Object.keys(p.graph.nodes)));
      const [a, b] = [shape(from).kind, shape(to).kind];
      if (a && b && a !== b) throw new Error(`"${to}" gives ${b}, but "${from}" gives ${a}; they can't stand in for each other.`);
      const upstream = new Set<string>();
      const walk = (id: string) => {
        if (upstream.has(id)) return;
        upstream.add(id);
        Object.values(p.graph.nodes[id]?.inputs ?? {}).forEach(walk);
      };
      walk(to);
      const rewired: { node: string; input: string }[] = [];
      for (const [id, n] of Object.entries(p.graph.nodes)) {
        if (upstream.has(id)) continue;
        for (const [input, src] of Object.entries(n.inputs ?? {})) {
          if (src !== from) continue;
          n.inputs![input] = to;
          rewired.push({ node: id, input });
        }
      }
      const shown: string[] = [];
      for (const c of pictures(p)) {
        if (c.node !== from) continue;
        c.node = to;
        delete c.in;
        delete c.out;
        shown.push(c.id);
      }
      if (!rewired.length && !shown.length) throw new Error(`Nothing else uses "${from}".`);
      this.engine.check(p.graph, Object.keys(p.graph.nodes), false);
      return { rewired, shown };
    });
  }

  private remembered = new Set<string>();

  /** Notes what a finished node made (also for results from before this was recorded), so it survives a later change of settings. */
  private async rememberResult(p: Project, id: string, media: Media, keyOf: (id: string) => Promise<string>) {
    const tag = `${p.name}/${id}/${media.path}`;
    if (this.remembered.has(tag)) return;
    this.remembered.add(tag);
    try {
      const key = await keyOf(id);
      const n = p.graph.nodes[id]!;
      if ((await this.engine.readLast(p.name, id))?.key !== key) {
        const params = await this.engine.paramsOf(n);
        const expanded = canonical(params) !== canonical(n.params ?? {}) ? { expanded: params } : {};
        await this.engine.writeLast(p.name, id, { key, params: n.params ?? {}, inputs: n.inputs ?? {}, media, ...expanded });
      }
    } catch {}
  }

  /** Puts a node's settings and connections back to the ones that made its last result, so that result is current again. Free. */
  async restorePrevious(project: string, id: string) {
    return this.mutate(project, async (p) => {
      const node = p.graph.nodes[id];
      if (!node) throw new Error(`node "${id}" not found`);
      const last = await this.engine.readLast(project, id);
      if (!last) throw new Error("There is no earlier result to go back to.");
      const gone = Object.values(last.inputs).filter((src) => !p.graph.nodes[src]);
      if (gone.length) throw new Error(`Can't go back: ${gone.join(", ")} no longer exists.`);
      node.params = last.params;
      node.inputs = last.inputs;
      this.engine.check(p.graph, Object.keys(p.graph.nodes), false);
      return { id, ...node };
    });
  }

  /**
   * Applies a fix offered on a node that didn't work (see failures): remake its start image, switch
   * its model, ask for sound effects only, turn its sound off, or try again. Only edits the graph,
   * like any other edit (undo takes it back); generating again is a separate, priced step.
   */
  async applyFix(project: string, id: string, fix: FixId, opts: { model?: string } = {}) {
    const done = await this.mutate(project, async (p) => {
      const r = await applyFix(p.graph, id, fix, opts);
      this.engine.check(p.graph, Object.keys(p.graph.nodes), false);
      for (const c of r.changed) {
        const n = p.graph.nodes[c]!;
        await registry[n.type]!.validate?.((n.params ?? {}) as never, n.inputs ?? {}, false);
      }
      return r;
    });
    const est = await this.estimate(project, [id]).catch(() => null);
    return {
      fix, ...done,
      ...(est ? { estimate: { will_run: est.will_run, estimated_cost_usd: est.estimated_cost_usd, ...(est.warnings ? { warnings: est.warnings } : {}) } } : {}),
    };
  }

  async getProject(name: string) {
    const p = await loadProject(this.root, name);
    const ids = Object.keys(p.graph.nodes);
    const statuses = await this.statuses(p, ids);
    const { shape, signature } = this.shapes(p, statuses);
    const keyOf = this.engine.keys(p.graph);
    const failures = await this.failures(p);
    const nodes = await Promise.all(statuses.map(async (s) => {
      const n = p.graph.nodes[s.id]!;
      const def = registry[n.type];
      if (s.cached && s.media && def && def.cache !== false) void this.rememberResult(p, s.id, s.media, keyOf);
      const edited = hasEdits(n.params);
      const status = n.type === "media.load" && !n.params?.path ? "empty"
        : edited ? (s.cached ? "ready" : s.running ? "running" : "not run")
        : n.type === "media.load" ? (s.media ? "source" : "empty")
        : def?.cache === false ? "source" : s.cached ? "ready" : s.running ? "running" : "not run";
      // edit steps are paid, whatever the node under them is
      const paid = !!def?.paid || edited;
      const failure = failures.get(s.id);
      // library tokens filled in; an unknown one is this node's error until it is fixed
      const filled = await this.engine.paramsOf(n).then((params) => ({ params }), (e: Error) => ({ params: n.params ?? {}, error: e.message }));
      return {
        id: s.id, type: n.type, title: def?.titleFor?.(n.inputs ?? {}) ?? def?.title ?? n.type,
        params: n.params ?? {}, inputs: n.inputs ?? {}, status,
        ...(n.scene ? { scene: n.scene } : {}),
        kind: shape(s.id).kind, ...signature(s.id),
        ...(s.media ? { output: info(s.media, relative(this.root, s.media.path)) } : {}),
        ...(failure && status === "not run" ? { error: failure.detail, failure } : "error" in filled ? { error: filled.error } : {}),
        ...(await this.previousResult(p, s.id, status)),
        // what generating this one node costs (not counting what feeds it); null = can't tell yet
        ...(paid && status === "not run" ? { cost: await this.engine.ownCost(p.graph, s.id).catch(() => null) } : {}),
        // how long one run of it usually takes here (for an edited picture: one edit)
        ...(paid ? { typical_seconds: (await typicalSeconds(this.root, edited ? editAs(n) : n, true)).seconds } : {}),
        // how many versions it has made (src/takes.ts), for the "3 takes" badge
        ...(def?.paid ? { take_count: await this.takes.count(p, s.id, s.cached ? s.media : undefined) } : {}),
      };
    }));
    const layout = this.layout(p, statuses, shape, await this.earlierResults(p, statuses));
    const reel = join(this.root, "output", name, "reel.mp4");
    const spending = await this.projectSpending(name, p.cap_usd);
    return {
      name: p.name,
      title: p.title ?? p.name,
      format: p.format,
      storyboard: await this.storyboardView(p, statuses, failures, spending),
      spending,
      nodes,
      timeline: p.timeline,
      layout,
      ui: p.ui ?? {},
      timeline_seconds: layout.total,
      timeline_ready: layout.clips.length > 0 && [...layout.clips, ...layout.overlays].every((c) => c.ready),
      last_render: (await Bun.file(reel).exists()) ? relative(this.root, reel) : null,
      history: await historyDepth(this.root, name),
      budget: await this.budget(),
    };
  }

  /** The change being made to each project in this process, so the next one waits for it. */
  private changing = new Map<string, Promise<unknown>>();
  /** Projects whose change the current call is part of (a change that makes another change doesn't wait for itself). */
  private holding = new AsyncLocalStorage<Set<string>>();

  /**
   * Loads a project, changes it, saves it. Changes to one project are made one after another:
   * two at once would each start from the same file, and one would be lost.
   */
  private async mutate<T>(name: string, fn: (p: Project) => T | Promise<T>): Promise<T> {
    const held = this.holding.getStore();
    const change = async () => {
      const p = await loadProject(this.root, name);
      const result = await fn(p);
      await saveProject(this.root, p);
      return result;
    };
    if (held?.has(name)) return change();
    const before = this.changing.get(name) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(() => this.holding.run(new Set([...(held ?? []), name]), change));
    const settled = mine.catch(() => {});
    this.changing.set(name, settled);
    void settled.then(() => { if (this.changing.get(name) === settled) this.changing.delete(name); });
    return mine;
  }

  /**
   * scene: the timeline item (clip or sound) whose canvas the node goes on. attach (the editor):
   * an empty clip takes the node as what it shows.
   */
  async addNode(
    project: string, id: string, type: string, params: Record<string, unknown> = {}, inputs: Record<string, string> = {},
    opts: { position?: { x: number; y: number }; scene?: string; attach?: boolean } = {},
  ) {
    if (!NODE_ID.test(id)) throw new Error(`invalid node id "${id}" (letters, digits, _ and -, starting with a letter)`);
    if (id === "reel") throw new Error(`"reel" is reserved`);
    if (!registry[type]) throw new Error(`unknown node type "${type}". Types: ${Object.keys(registry).join(", ")}`);
    return this.mutate(project, async (p) => {
      if (p.graph.nodes[id]) throw new Error(`node "${id}" already exists; use update_node`);
      const { scene } = opts;
      // the editor may add a sound's node just before the sound itself
      if (scene && !opts.attach && scene !== MUSIC_SCENE && !pictures(p).some((c) => c.id === scene || sceneOfClip(p, c) === scene)
        && !(p.timeline.audio ?? []).some((a) => a.id === scene)) {
        throw new Error(`no clip, overlay or sound "${scene}" on the timeline (has: ${pictures(p).map((c) => c.id).join(", ") || "none"})`);
      }
      p.graph.nodes[id] = { type, params, inputs, ...(scene ? { scene } : {}) };
      this.engine.check(p.graph, [id], false);
      await registry[type]!.validate?.(params as never, inputs, false);
      if (opts.position) p.ui = { ...p.ui, positions: { ...p.ui?.positions, [id]: opts.position } };
      if (opts.attach && scene) {
        const clip = pictures(p).find((c) => c.id === scene);
        const kind = registry[type]!.io.gives === "same" ? null : this.shapes(p, []).shape(id).kind;
        // a node still waiting for its picture is not what the clip shows yet
        if (clip && !clip.node && showable(kind) && !unconnected(p.graph.nodes[id]!).length) clip.node = id;
      }
      return { id, ...p.graph.nodes[id], ...stillToConnect(p.graph.nodes[id]!) };
    });
  }

  /** params/inputs are merged; a null value removes that key. */
  async updateNode(project: string, id: string, patch: {
    params?: Record<string, unknown>; inputs?: Record<string, string | null>; replaceParams?: boolean;
    /** The editor: when this node is wired after the node a clip shows, the clip shows this node instead. */
    follow?: boolean;
  }) {
    return this.mutate(project, async (p) => {
      const node = p.graph.nodes[id];
      if (!node) throw new Error(`node "${id}" not found`);
      if (patch.params) {
        const merged: Record<string, unknown> = patch.replaceParams ? {} : { ...(node.params ?? {}) };
        for (const [k, v] of Object.entries(patch.params)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        node.params = merged;
      }
      if (patch.inputs) {
        const merged: Record<string, string> = { ...(node.inputs ?? {}) };
        for (const [k, v] of Object.entries(patch.inputs)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        node.inputs = merged;
      }
      this.engine.check(p.graph, Object.keys(p.graph.nodes), false);
      await registry[node.type]!.validate?.((node.params ?? {}) as never, node.inputs ?? {}, false);
      if (patch.follow && patch.inputs) {
        const kind = this.shapes(p, await this.statuses(p, Object.keys(p.graph.nodes))).shape(id).kind;
        const sources = new Set(Object.values(patch.inputs).filter((v): v is string => !!v));
        if (showable(kind)) {
          for (const c of pictures(p)) {
            if (c.node && sources.has(c.node) && node.scene && sceneOfClip(p, c) === node.scene) {
              c.node = id;
              delete c.in;
              delete c.out;
            }
          }
        }
      }
      return { id, ...node, ...stillToConnect(node) };
    });
  }

  /** cascade (editor delete): also disconnects consumers; a clip showing it falls back to what fed it, or becomes empty. */
  async removeNode(project: string, id: string, opts: { cascade?: boolean } = {}) {
    return this.mutate(project, async (p) => {
      const node = p.graph.nodes[id];
      if (!node) throw new Error(`node "${id}" not found`);
      const users = Object.entries(p.graph.nodes)
        .filter(([, n]) => Object.values(n.inputs ?? {}).includes(id)).map(([k]) => k);
      const onTimeline = pictures(p).some((c) => c.node === id)
        || (p.timeline.audio ?? []).some((a) => a.node === id) || p.timeline.music?.node === id;
      const shots = (p.storyboard?.shots ?? []).filter((s) => s.still === id || s.clip === id);
      if (!opts.cascade) {
        if (users.length) throw new Error(`"${id}" feeds ${users.join(", ")}; rewire or remove those first`);
        if (onTimeline) throw new Error(`"${id}" is on the timeline; remove it from the timeline first`);
        if (shots.length) throw new Error(`"${id}" is linked to storyboard shot ${shots.map((s) => s.id).join(", ")}; link another node first`);
      }
      for (const s of shots) {
        if (s.still === id) delete s.still;
        if (s.clip === id) delete s.clip;
      }
      for (const u of users) {
        const n = p.graph.nodes[u]!;
        n.inputs = Object.fromEntries(Object.entries(n.inputs ?? {}).filter(([, src]) => src !== id));
      }
      if (pictures(p).some((c) => c.node === id)) {
        const { shape } = this.shapes(p, await this.statuses(p, Object.keys(p.graph.nodes)));
        const before = Object.values(node.inputs ?? {}).find((src) => {
          const k = shape(src).kind;
          return (k === "image" || k === "video") && p.graph.nodes[src]?.scene === node.scene;
        });
        for (const c of pictures(p)) {
          if (c.node !== id) continue;
          delete c.in;
          delete c.out;
          if (before) c.node = before;
          else delete c.node;
        }
      }
      if (p.timeline.audio) p.timeline.audio = p.timeline.audio.filter((a) => a.node !== id);
      if (p.timeline.music?.node === id) p.timeline.music = null;
      delete p.graph.nodes[id];
      if (p.ui?.positions) delete p.ui.positions[id];
      for (const placed of Object.values(p.ui?.scenePositions ?? {})) delete placed[id];
      return { removed: id, disconnected: users };
    });
  }

  /**
   * Gives a node a new id, everywhere it is named: other nodes' inputs, the timeline, the
   * storyboard, canvas positions, and its last result and exported file. Its result stays cached.
   */
  async renameNode(project: string, id: string, newId: string) {
    const updated = await this.mutate(project, (p) => renameNodeIn(p, id, newId));
    await this.engine.moveLast(project, id, newId).catch(() => {});
    // the copy in output/<project>/ follows the new name
    const out = join(this.root, "output", project);
    for (const f of await readdir(out).catch(() => [] as string[])) {
      if (f.startsWith(`${id}.`) && !(await Bun.file(join(out, `${newId}${f.slice(id.length)}`)).exists())) {
        await rename(join(out, f), join(out, `${newId}${f.slice(id.length)}`)).catch(() => {});
      }
    }
    return { renamed: id, to: newId, updated };
  }

  /**
   * A copy of a node with the same inputs, to try a variation: params are merged over its settings
   * (null removes one). scene: the canvas the copy goes on (default: the original's; null = shared).
   */
  async duplicateNode(project: string, id: string, opts: { newId?: string; params?: Record<string, unknown>; scene?: string | null } = {}) {
    return this.mutate(project, async (p) => {
      const newId = opts.newId ?? freeNodeId(p, id);
      if (opts.scene && opts.scene !== MUSIC_SCENE && !pictures(p).some((c) => c.id === opts.scene || sceneOfClip(p, c) === opts.scene)
        && !(p.timeline.audio ?? []).some((a) => a.id === opts.scene)) {
        throw new Error(`no clip, overlay or sound "${opts.scene}" on the timeline (has: ${pictures(p).map((c) => c.id).join(", ") || "none"})`);
      }
      const node = duplicateNodeIn(p, id, newId, { params: opts.params, scene: opts.scene });
      this.engine.check(p.graph, [newId], false);
      await registry[node.type]!.validate?.((node.params ?? {}) as never, node.inputs ?? {}, false);
      return { id: newId, copied_from: id, ...node };
    });
  }

  /**
   * Takes a clip or sound off the timeline together with its canvas: the nodes that live on it,
   * unless something else (another clip, another canvas, the storyboard) still uses them.
   */
  async removeTimelineItem(project: string, id: string) {
    return this.mutate(project, (p) => {
      const tl = p.timeline;
      const clip = pictures(p).find((c) => c.id === id);
      const sound = (tl.audio ?? []).find((a) => a.id === id);
      if (!clip && !sound && !(id === MUSIC_SCENE && tl.music)) throw new Error(`nothing called "${id}" on the timeline`);
      const scene = clip ? sceneOfClip(p, clip) : id;
      if (clip) {
        tl.clips = tl.clips.filter((c) => c !== clip);
        if (tl.overlays) tl.overlays = tl.overlays.filter((c) => c !== clip);
      } else if (sound) tl.audio = tl.audio!.filter((a) => a !== sound);
      else tl.music = null;

      const sceneStillOpen = pictures(p).some((c) => sceneOfClip(p, c) === scene) || (tl.audio ?? []).some((a) => a.id === scene);
      const removed: string[] = [];
      if (!sceneStillOpen) {
        const mine = new Set(Object.entries(p.graph.nodes).filter(([, n]) => n.scene === scene).map(([k]) => k));
        const pinned = new Set<string>([
          ...pictures(p).map((c) => c.node), ...(tl.audio ?? []).map((a) => a.node), tl.music?.node,
          ...(p.storyboard?.shots ?? []).flatMap((s) => [s.still, s.clip]),
        ].filter((x): x is string => !!x));
        // keep anything a node on another canvas depends on (and what that needs in turn)
        let grew = true;
        while (grew) {
          grew = false;
          for (const [k, n] of Object.entries(p.graph.nodes)) {
            if (mine.has(k) && !pinned.has(k)) continue;
            for (const src of Object.values(n.inputs ?? {})) {
              if (mine.has(src) && !pinned.has(src)) { pinned.add(src); grew = true; }
            }
          }
        }
        for (const k of mine) {
          if (pinned.has(k)) continue;
          delete p.graph.nodes[k];
          if (p.ui?.positions) delete p.ui.positions[k];
          removed.push(k);
        }
        if (p.ui?.scenePositions) delete p.ui.scenePositions[scene];
      }
      return { removed: id, removed_nodes: removed };
    });
  }

  /**
   * Remembers where nodes were dragged to. scene: the canvas they were dragged on; a node moved
   * on a canvas that isn't its own (a shared photo) keeps a separate position there, so arranging
   * one clip's canvas never rearranges another.
   */
  async setPositions(project: string, positions: Record<string, { x: number; y: number }>, scene?: string) {
    return this.mutate(project, (p) => {
      const home: Record<string, { x: number; y: number }> = {};
      const away: Record<string, { x: number; y: number }> = {};
      for (const [id, pos] of Object.entries(positions)) {
        const n = p.graph.nodes[id];
        if (!n) continue;
        if (scene && n.scene !== scene) away[id] = pos;
        else home[id] = pos;
      }
      p.ui = { ...p.ui, positions: { ...p.ui?.positions, ...home } };
      if (scene && Object.keys(away).length) {
        p.ui.scenePositions = { ...p.ui.scenePositions, [scene]: { ...p.ui.scenePositions?.[scene], ...away } };
      }
      return p.ui;
    });
  }

  async setTimeline(project: string, patch: TimelinePatch) {
    return this.mutate(project, async (p) => {
      const parsed = TimelineSchema.safeParse({
        ...p.timeline,
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      });
      if (!parsed.success) throw new Error(`invalid timeline:\n${z.prettifyError(parsed.error)}`);
      const next = parsed.data;
      const ids = new Set<string>();
      for (const it of [...next.clips, ...(next.overlays ?? []), ...(next.audio ?? [])]) {
        if (ids.has(it.id)) throw new Error(`two timeline items are called "${it.id}"`);
        ids.add(it.id);
      }
      for (const [i, c] of next.clips.entries()) {
        if (c.node && !p.graph.nodes[c.node]) throw new Error(`clip ${i + 1}: node "${c.node}" not found`);
        if (c.in !== undefined && c.out !== undefined && c.out <= c.in) throw new Error(`clip ${i + 1}: out must be after in`);
      }
      for (const [i, o] of (next.overlays ?? []).entries()) {
        if (o.node && !p.graph.nodes[o.node]) throw new Error(`overlay ${i + 1}: node "${o.node}" not found`);
        if (o.in !== undefined && o.out !== undefined && o.out <= o.in) throw new Error(`overlay ${i + 1}: out must be after in`);
      }
      for (const [i, t] of next.texts.entries()) {
        if (t.end <= t.start) throw new Error(`text ${i + 1}: end must be after start`);
        if (t.font && !fontExists(this.root, t.font)) throw new Error(`text ${i + 1}: font "${t.font}" not found`);
      }
      const { shape } = this.shapes(p, await this.statuses(p, Object.keys(p.graph.nodes)));
      const hasSound = (id: string) => {
        const s = shape(id);
        return s.kind === null || s.kind === "audio" || (s.kind === "video" && s.sound);
      };
      for (const [i, o] of (next.overlays ?? []).entries()) {
        if (o.node && shape(o.node).kind === "audio") throw new Error(`overlay ${i + 1}: "${o.node}" is audio; put it in audio (the sound track) instead`);
        if (o.node && shape(o.node).kind === "model") throw new Error(`overlay ${i + 1}: "${o.node}" is a 3D model; add a model.view node after it and use that`);
        if (o.node && shape(o.node).kind === "text") throw new Error(`overlay ${i + 1}: "${o.node}" gives text, not a picture; connect it to a node's text input instead`);
      }
      for (const [i, c] of next.clips.entries()) {
        if (c.node && shape(c.node).kind === "audio") throw new Error(`clip ${i + 1}: "${c.node}" is audio; put it in audio (the sound track) or music instead`);
        if (c.node && shape(c.node).kind === "model") throw new Error(`clip ${i + 1}: "${c.node}" is a 3D model; add a model.view node after it and use that`);
        if (c.node && shape(c.node).kind === "text") throw new Error(`clip ${i + 1}: "${c.node}" gives text, not a picture; connect it to a node's text input instead`);
      }
      for (const [i, a] of (next.audio ?? []).entries()) {
        if (!p.graph.nodes[a.node]) throw new Error(`sound ${i + 1}: node "${a.node}" not found`);
        if (!hasSound(a.node)) throw new Error(`sound ${i + 1}: "${a.node}" gives no audio`);
        if (a.in !== undefined && a.out !== undefined && a.out <= a.in) throw new Error(`sound ${i + 1}: out must be after in`);
      }
      if (next.music?.path) {
        const path = resolve(this.root, next.music.path);
        if (!(await Bun.file(path).exists())) throw new Error(`music file not found: ${next.music.path}`);
        if (kindFromPath(path) === "image") throw new Error("music must be an audio file");
      }
      if (next.music?.node) {
        if (!p.graph.nodes[next.music.node]) throw new Error(`music: node "${next.music.node}" not found`);
        if (!hasSound(next.music.node)) throw new Error(`music: "${next.music.node}" gives no audio`);
      }
      await checkLook(this.root, next.look);
      p.timeline = next;
      return next;
    });
  }

  // ------------------------------------------------------------ storyboard

  /** Content fingerprints of rendered reels, so re-copying an unchanged render keeps its approval. */
  private reelHashes = new Map<string, Promise<string>>();

  private async reelFacts(name: string): Promise<{ key: string; file: string } | null> {
    const file = join(this.root, "output", name, "reel.mp4");
    const f = Bun.file(file);
    if (!(await f.exists())) return null;
    const stamp = `${file}|${f.size}|${f.lastModified}`;
    let h = this.reelHashes.get(stamp);
    if (!h) {
      h = f.arrayBuffer().then((b) => sha(b));
      this.reelHashes.set(stamp, h);
    }
    return { key: await h, file };
  }

  private async storyboardView(
    p: Project, statuses?: NodeStatus[], failures?: Map<string, FailureView>, spending?: ProjectSpending,
  ): Promise<(StoryboardView & { autopilot: Autopilot | null; spending: ProjectSpending }) | null> {
    const sb = p.storyboard;
    if (!sb) return null;
    const linked = [...new Set(sb.shots.flatMap((s) => [s.still, s.clip]).filter((x): x is string => !!x && !!p.graph.nodes[x]))];
    const list = statuses ?? (await this.statuses(p, linked));
    const keyOf = this.engine.keys(p.graph);
    const facts = new Map<string, NodeFacts>();
    await Promise.all(linked.map(async (id) => {
      const m = list.find((s) => s.id === id)?.media;
      const key = m ? await keyOf(id).catch(() => null) : null;
      facts.set(id, { exists: true, key, ...(m ? { file: m.path, kind: m.kind } : {}) });
    }));
    const view = viewStoryboard(sb, (id) => facts.get(id) ?? { exists: false, key: null }, await this.reelFacts(p.name));
    return {
      ...this.withFailures(p, view, failures ?? await this.failures(p)),
      // the go-ahead the user gave (null: every stage waits for them), and what the project may still spend
      autopilot: sb.autopilot ?? null,
      spending: spending ?? (await this.projectSpending(p.name, p.cap_usd)),
    };
  }

  /** A shot's still or clip that isn't there because it, or a node it is made from, didn't work: says so, with the fixes. */
  private withFailures(p: Project, view: StoryboardView, failures: Map<string, FailureView>): StoryboardView {
    if (!failures.size) return view;
    const nearest = (id: string) => {
      const seen = new Set<string>();
      const queue = [id];
      while (queue.length) {
        const at = queue.shift()!;
        if (seen.has(at)) continue;
        seen.add(at);
        const f = failures.get(at);
        if (f) return { node: at, ...f };
        queue.push(...Object.values(p.graph.nodes[at]?.inputs ?? {}));
      }
      return null;
    };
    for (const shot of view.shots) {
      for (const [which, step] of [["still", shot.still], ["clip", shot.clip]] as const) {
        if (!step?.node || step.file) continue;
        const f = nearest(step.node);
        if (!f) continue;
        (step as typeof step & { failure?: unknown }).failure = f;
        view.next.push(`${shot.id} ${which}: "${f.node}" didn't work: ${f.title}` +
          (f.fixes.length ? ` Fixes (apply_fix): ${f.fixes.map((x) => x.model ? `${x.id} (model ${x.model})` : x.id).join(", ")}.` : ` ${f.hint ?? ""}`));
      }
    }
    return view;
  }

  async getStoryboard(project: string) {
    return this.storyboardView(await loadProject(this.root, project));
  }

  /** Write or revise the plan. Verdicts are kept per shot id; the plan's own approval lapses when its text changes. */
  async setStoryboard(project: string, patch: StoryboardPatch | null) {
    await this.mutate(project, async (p) => {
      if (patch === null) {
        delete p.storyboard;
        return;
      }
      const prev = p.storyboard;
      if (!prev && !patch.brief?.trim()) throw new Error("a new storyboard needs a brief");
      const keep = (s: ShotInput) => {
        const old = prev?.shots.find((o) => o.id === s.id);
        const { reviews: _, ...clean } = s as ShotInput & { reviews?: unknown };
        return { ...clean, ...(old?.reviews ? { reviews: old.reviews } : {}) };
      };
      let shots = patch.shots ? patch.shots.map(keep) : (prev?.shots ?? []).map((s) => ({ ...s }));
      for (const u of patch.shotUpdates ?? []) {
        const shot = shots.find((s) => s.id === u.id);
        if (!shot) throw new Error(`no shot "${u.id}" (shots: ${shots.map((s) => s.id).join(", ") || "none"})`);
        for (const [k, v] of Object.entries(u)) {
          if (k === "id" || k === "reviews") continue;
          if (v === null) delete (shot as Record<string, unknown>)[k];
          else (shot as Record<string, unknown>)[k] = v;
        }
      }
      const parsed = StoryboardSchema.safeParse({
        kind: patch.kind ?? prev?.kind ?? "video",
        brief: patch.brief ?? prev?.brief ?? "",
        ...((patch.script === undefined ? prev?.script : patch.script) ? { script: patch.script ?? prev?.script } : {}),
        shots,
        ...(prev?.reviews ? { reviews: prev.reviews } : {}),
        ...(prev?.autopilot ? { autopilot: prev.autopilot } : {}),
      });
      if (!parsed.success) throw new Error(`invalid storyboard:\n${z.prettifyError(parsed.error)}`);
      const next = parsed.data;
      const ids = new Set<string>();
      const { shape } = this.shapes(p, await this.statuses(p, Object.keys(p.graph.nodes)));
      for (const s of next.shots) {
        if (ids.has(s.id)) throw new Error(`two shots are called "${s.id}"`);
        ids.add(s.id);
        for (const [field, want] of [["still", "image"], ["clip", "video"]] as const) {
          const id = s[field];
          if (!id) continue;
          if (!p.graph.nodes[id]) throw new Error(`${s.id}: node "${id}" not found (add it first, then link it)`);
          const kind = shape(id).kind;
          if (kind && kind !== want) throw new Error(`${s.id}: ${field} must be a node that gives ${want}; "${id}" gives ${kind}`);
        }
        if (next.kind === "still" && s.clip) throw new Error(`${s.id}: a still storyboard has no clips`);
        if (s.stillOnly && s.clip) throw new Error(`${s.id}: a stillOnly shot has no clip; unlink the clip or drop stillOnly`);
      }
      p.storyboard = next;
    });
    return this.getStoryboard(project);
  }

  /**
   * Record the user's verdict on what is there right now. by "editor" = the user clicked it;
   * by "agent" = the agent passes on what the user said in chat; by "autopilot" = the agent
   * approves it itself, which only the stages the user put on autopilot allow.
   */
  async review(project: string, target: ReviewTarget, verdict: "approved" | "changes" | "clear", note: string | undefined, by: Review["by"]) {
    await this.mutate(project, async (p) => {
      const sb = p.storyboard;
      if (!sb) throw new Error("this project has no storyboard yet");
      if (by === "autopilot") checkAutopilotReview(sb.autopilot, target, verdict);
      if (verdict === "changes" && !note?.trim()) throw new Error("say what should change (note)");
      let key: string | null;
      let put: (r: Review | undefined) => void;
      if (target === "plan") {
        key = planKey(sb);
        put = (r) => { sb.reviews = { ...sb.reviews, plan: r }; };
      } else if (target === "final") {
        if (sb.kind !== "video") throw new Error("a still storyboard has no final cut; approve the images");
        key = (await this.reelFacts(p.name))?.key ?? null;
        if (!key) throw new Error("no reel rendered yet");
        put = (r) => { sb.reviews = { ...sb.reviews, final: r }; };
      } else {
        const m = /^(.+)\.(still|clip)$/.exec(target);
        const shot = m && sb.shots.find((s) => s.id === m[1]);
        if (!m || !shot) throw new Error(`unknown review target "${target}" (use plan, final, or <shot id>.still / .clip)`);
        const step = m[2] as "still" | "clip";
        const id = shot[step];
        if (!id || !p.graph.nodes[id]) throw new Error(`${shot.id} has no ${step} node linked yet`);
        const [st] = await this.statuses(p, [id]);
        key = st?.media ? await this.engine.keys(p.graph)(id) : null;
        if (!key) throw new Error(`"${id}" hasn't been generated yet; there is nothing to review`);
        put = (r) => { shot.reviews = { ...shot.reviews, [step]: r }; };
      }
      if (verdict === "clear") put(undefined);
      else put({ status: verdict, ...(note?.trim() ? { note: note.trim() } : {}), key, by, at: new Date().toISOString() });
    });
    return this.getStoryboard(project);
  }

  /**
   * Turns autopilot on (the stages the agent may approve itself) or off (approve: []). cap_usd sets
   * the project's spending cap; autopilot is only on with a cap. From the chat (set_in "chat"),
   * user_said is the user's instruction word for word, and the editor shows it.
   */
  async setAutopilot(project: string, opts: { approve: AutopilotStage[]; cap_usd?: number; user_said?: string; set_in: Autopilot["set_in"] }) {
    await this.mutate(project, (p) => {
      if (opts.cap_usd !== undefined && (!Number.isFinite(opts.cap_usd) || opts.cap_usd < 0)) throw new Error("The cap must be zero or more dollars.");
      const said = opts.user_said?.trim();
      if (opts.set_in === "chat" && (!said || said.length < 4)) {
        throw new Error("Quote the user's instruction word for word in user_said. Only set autopilot or a cap when the user asked for it in their own words.");
      }
      if (opts.cap_usd !== undefined) p.cap_usd = opts.cap_usd;
      if (!opts.approve.length) {
        if (p.storyboard) delete p.storyboard.autopilot;
        return;
      }
      if (!p.storyboard) throw new Error("This project has no storyboard yet. Write the plan first (set_storyboard), then turn autopilot on.");
      if (!p.cap_usd) throw new Error("Autopilot needs a spending cap for this project. Ask the user how much it may spend in all, and pass it as cap_usd.");
      p.storyboard.autopilot = {
        approve: orderStages(opts.approve),
        ...(said ? { user_said: said } : {}),
        set_at: new Date().toISOString(),
        set_in: opts.set_in,
      };
    });
    const p = await loadProject(this.root, project);
    return (await this.storyboardView(p)) ?? { autopilot: null, spending: await this.projectSpending(project, p.cap_usd) };
  }

  /** Sets the most this project may spend in all, or removes the cap (null). Autopilot can't run without one. */
  async setProjectCap(project: string, cap: number | null) {
    const p = await this.mutate(project, (p) => {
      if (cap === null) {
        if (p.storyboard?.autopilot) throw new Error("Autopilot needs a cap. Turn autopilot off first, or change the cap.");
        delete p.cap_usd;
      } else {
        if (!Number.isFinite(cap) || cap < 0) throw new Error("The cap must be zero or more dollars.");
        if (p.storyboard?.autopilot && cap === 0) throw new Error("Autopilot needs a cap above $0. Turn autopilot off first.");
        p.cap_usd = cap;
      }
      return p;
    });
    return this.projectSpending(project, p.cap_usd);
  }

  /** Waits until the user records a verdict (in the editor) or the time is up. */
  async waitForReview(project: string, seconds: number) {
    const verdicts = (sb: Storyboard | undefined) => canonicalReviews(sb);
    const before = verdicts((await loadProject(this.root, project)).storyboard);
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      await Bun.sleep(1000);
      const p = await loadProject(this.root, project).catch(() => null);
      if (p && verdicts(p.storyboard) !== before) return { changed: true, storyboard: await this.storyboardView(p) };
    }
    return { changed: false, storyboard: await this.getStoryboard(project) };
  }

  /** Paid work the user hasn't cleared on the storyboard: refused for the agent. */
  private async checkStoryboard(p: Project, plan: Plan) {
    const sb = await this.storyboardView(p);
    if (!sb) return;
    const paid = plan.toRun.filter((id) => registry[p.graph.nodes[id]!.type]?.paid);
    if (!paid.length) return;
    if (sb.plan.state !== "approved") {
      throw new Error("the user hasn't approved the storyboard plan yet. Nothing was run. Show them the plan and wait " +
        "(wait_for_review), or record their approval with review if they gave it in chat.");
    }
    for (const s of sb.shots) {
      if (s.clip?.node && paid.includes(s.clip.node) && s.still.node && s.still.state !== "approved") {
        throw new Error(`${s.id}: the user hasn't approved its still yet, so its clip can't be generated. Nothing was run.`);
      }
    }
  }

  // ------------------------------------------------------------ running

  /** Every node the finished piece needs: clips, sound-track clips and generated music. */
  private timelineNodes(p: Project): string[] {
    return [...new Set([
      ...pictures(p).flatMap((c) => (c.node ? [c.node] : [])),
      ...(p.timeline.audio ?? []).map((a) => a.node),
      ...(p.timeline.music?.node ? [p.timeline.music.node] : []),
    ])];
  }

  private defaultTargets(p: Project): string[] {
    const clipNodes = this.timelineNodes(p);
    if (clipNodes.length) return clipNodes;
    // otherwise: every node nothing else consumes (graph leaves)
    const used = new Set(Object.values(p.graph.nodes).flatMap((n) => Object.values(n.inputs ?? {})));
    return Object.keys(p.graph.nodes).filter((id) => !used.has(id));
  }

  async estimate(project: string, nodes?: string[]) {
    const p = await loadProject(this.root, project);
    const targets = nodes?.length ? nodes : this.defaultTargets(p);
    const plan = await this.engine.plan(p.graph, targets);
    const warnings = preflight(p.graph, plan.toRun);
    const expected = await this.expectedSeconds(p, plan);
    return {
      targets, ...this.planInfo(plan), ...(warnings.length ? { warnings } : {}),
      // how long it usually takes, from earlier runs of these models here (0: nothing to run)
      expected_seconds: expected,
      ...(expected ? { usually_takes: aboutTime(expected) } : {}),
      budget: await this.budget(), project_budget: await this.projectSpending(p.name, p.cap_usd),
    };
  }

  /**
   * How long a plan usually takes: each node's typical time (see durations.ts), along the longest
   * chain of nodes that wait for each other. Independent branches run side by side.
   */
  private async expectedSeconds(p: Project, plan: Plan): Promise<number> {
    const finish = new Map<string, number>();
    for (const id of plan.needed) {
      const node = p.graph.nodes[id]!;
      const def = registry[node.type];
      const start = Math.max(0, ...Object.values(node.inputs ?? {}).map((src) => finish.get(src) ?? 0));
      const edited = hasEdits(node.params);
      const own = !plan.toRun.includes(id) || (def?.cache === false && !edited) ? 0
        : (await typicalSeconds(this.root, edited ? editAs(node) : node, !!def?.paid || edited)).seconds;
      finish.set(id, start + own);
    }
    return Math.round(Math.max(0, ...finish.values()));
  }

  private planInfo(plan: Plan) {
    return {
      will_run: plan.toRun,
      cached: plan.cached,
      estimated_cost_usd: Number(plan.estimate.toFixed(3)),
      ...(plan.unknownCost.length ? { unknown_cost_nodes: plan.unknownCost } : {}),
    };
  }

  private async enforce(plan: Plan, guard: SpendGuard, p: Project) {
    if (guard === "unlimited") return;
    if (plan.unknownCost.length && !guard.allowUnknownCost) {
      throw new Error(`cannot estimate the cost of ${plan.unknownCost.join(", ")} (token-priced model). ` +
        "Nothing was run. Pass allow_unknown_cost=true to run anyway; the real cost still counts toward the daily budget.");
    }
    if (plan.estimate > guard.maxCostUsd + 1e-9) {
      throw new Error(`estimated cost ${usd(plan.estimate)} exceeds max_cost_usd ${usd(guard.maxCostUsd)}. Nothing was run.`);
    }
    const b = await this.budget();
    if (b.remaining_usd !== null && plan.estimate > b.remaining_usd + 1e-9) {
      throw new Error(`daily budget: ${usd(b.spent_today_usd)} spent today (+${usd(b.in_flight_usd)} in flight) of ` +
        `${usd(b.daily_budget_usd)}; this run (~${usd(plan.estimate)}) would exceed it. Nothing was run. ` +
        "The user can raise the daily limit, or switch it off, in the editor's Settings.");
    }
    if (p.cap_usd !== undefined && (plan.estimate > 0 || plan.unknownCost.length)) {
      const s = await this.projectSpending(p.name, p.cap_usd);
      if (plan.estimate > s.remaining_usd! + 1e-9 || s.remaining_usd! <= 0) {
        throw new Error(`This project's spending cap is ${dollars(p.cap_usd)}. ${dollars(s.spent_usd)} is spent` +
          `${s.in_flight_usd ? ` and ${dollars(s.in_flight_usd)} is being generated` : ""}, so ${dollars(s.remaining_usd!)} is left, ` +
          `and this would cost about ${dollars(plan.estimate)}. Nothing was run. The cap can be raised in the editor's Storyboard tab.`);
      }
    }
  }

  /** Validates, checks budgets, then runs in the background. Await `run.promise` or use waitRun. */
  async startRun(project: string, opts: { nodes?: string[]; render?: boolean; guard: SpendGuard; log?: (m: string) => void }): Promise<RunState> {
    const p = await loadProject(this.root, project);
    if (opts.render && !p.timeline.clips.length) throw new Error("The timeline is empty: add a clip first.");
    if (opts.render) {
      const empty = p.timeline.clips.findIndex((c) => !c.node);
      if (empty >= 0) throw new Error(`Clip ${empty + 1}${p.timeline.clips[empty]!.title ? ` (${p.timeline.clips[empty]!.title})` : ""} is empty: add something to it or remove it.`);
      const blank = (p.timeline.overlays ?? []).find((o) => !o.node);
      if (blank) throw new Error(`An overlay${blank.title ? ` (${blank.title})` : ""} is empty: add something to it or remove it.`);
    }
    const targets = opts.render ? this.timelineNodes(p) : opts.nodes ?? [];
    if (!targets.length) throw new Error("no nodes to run");
    if (opts.render) {
      for (const t of p.timeline.texts) if (t.font && !fontExists(this.root, t.font)) throw new Error(`font "${t.font}" not found`);
    }
    const plan = await this.engine.plan(p.graph, targets);
    await this.enforce(plan, opts.guard, p);
    if (opts.guard !== "unlimited" && opts.guard.storyboard) await this.checkStoryboard(p, plan);

    const run: RunState = {
      id: `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      project, kind: opts.render ? "reel" : "nodes", targets, status: "running",
      startedAt: Date.now(), estimate: plan.estimate, expectedSeconds: await this.expectedSeconds(p, plan),
      spent: 0, outputs: {}, errors: {}, failures: {},
      warnings: preflight(p.graph, plan.toRun), log: [], promise: Promise.resolve(),
    };
    const log = (m: string) => {
      run.log.push(m);
      opts.log?.(m);
      this.emitRun(run);
    };
    log(`plan: ${plan.toRun.length} to run, ${plan.cached.length} cached, est. ${usd(plan.estimate)}`);
    for (const w of run.warnings) log(`warning [${w.node}]: ${w.text}`);

    run.promise = (async () => {
      try {
        // a node that fails says so at once (the engine has saved it for the editor), while the rest goes on
        const explaining: Promise<void>[] = [];
        const onNodeError = (id: string, message: string) => {
          run.errors[id] = message;
          this.emitRun(run);
          explaining.push(describeFailure(p.graph, id, message).then((f) => { run.failures[id] = f; this.emitRun(run); }, () => {}));
        };
        const res = await this.engine.run(p.graph, targets, { project, log, onNodeError });
        await Promise.all(explaining);
        run.spent = res.spent;
        if (res.spent > 0) forgetBalances(); // what is left with the provider changed
        // a target that failed because of a node before it: that node's error says it already
        const said = new Set(Object.values(run.errors));
        for (const [t, e] of Object.entries(res.errors)) if (!said.has(e)) run.errors[t] = e;
        const outDir = join(this.root, "output", project);
        await mkdir(outDir, { recursive: true });
        for (const [id, m] of Object.entries(res.media)) {
          if (p.graph.nodes[id]?.type === "media.load" && !hasEdits(p.graph.nodes[id]!.params)) {
            run.outputs[id] = info(m);
            continue;
          }
          const dest = join(outDir, `${id}${extname(m.path)}`);
          await rm(dest, { force: true });
          await copyFile(m.path, dest, constants.COPYFILE_FICLONE); // APFS clone: instant, no extra disk
          // a 3D model's pictures of itself go with it
          for (const [view, src] of Object.entries(m.views ?? {})) {
            await copyFile(src, modelViewPath(dest, view as ModelView), constants.COPYFILE_FICLONE).catch(() => {});
          }
          run.outputs[id] = info(m, dest);
        }
        if (opts.render && !Object.keys(res.errors).length) {
          const keyOf = this.engine.keys(p.graph);
          const keys = Object.fromEntries(await Promise.all(targets.map(async (t) => [t, await keyOf(t)] as const)));
          const clips = resolveClips(p, res.media, keys);
          const total = totalLength(clips);
          let music: { path: string; key: string } | null = null;
          const m = p.timeline.music;
          if (m?.node) music = { path: res.media[m.node]!.path, key: keys[m.node]! };
          else if (m?.path) {
            const path = resolve(this.root, m.path);
            if (!(await Bun.file(path).exists())) throw new Error(`music file not found: ${m.path}`);
            music = { path, key: sha(await Bun.file(path).arrayBuffer()) };
          }
          const r = await renderTimeline(this.root, p, {
            clips, overlays: resolveOverlays(p, res.media, keys, total), sounds: resolveSounds(p, res.media, keys, total, log), music,
          }, log);
          const dest = join(outDir, "reel.mp4");
          await rm(dest, { force: true });
          await copyFile(r.path, dest, constants.COPYFILE_FICLONE);
          run.reel = { file: dest, duration: Number(r.duration.toFixed(2)), cached: r.cached };
        }
        run.status = Object.keys(run.errors).length ? "failed" : "done";
      } catch (e) {
        run.errors.run = e instanceof Error ? e.message : String(e);
        run.status = "failed";
      } finally {
        run.finishedAt = Date.now();
        log(`${run.status}; spent ${usd(run.spent)}`);
      }
      this.emitRun(run);
    })();
    this.runs.set(run.id, run);
    return run;
  }

  async waitRun(id: string, waitSeconds: number) {
    const run = this.runs.get(id);
    if (!run) throw new Error(`unknown run "${id}" (runs are kept in memory until the server restarts)`);
    if (run.status === "running") await Promise.race([run.promise, Bun.sleep(waitSeconds * 1000)]);
    return this.summarizeRun(run);
  }

  summarizeRun(run: RunState) {
    const elapsed = Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000);
    const usually = run.expectedSeconds ? aboutTime(run.expectedSeconds) : null;
    return {
      run_id: run.id,
      project: run.project,
      status: run.status,
      elapsed_s: elapsed,
      expected_seconds: run.expectedSeconds,
      estimated_cost_usd: Number(run.estimate.toFixed(3)),
      spent_usd: Number(run.spent.toFixed(3)),
      outputs: run.outputs,
      ...(run.reel ? { reel: run.reel } : {}),
      ...(Object.keys(run.errors).length ? { errors: run.errors } : {}),
      ...(Object.keys(run.failures).length ? { failures: run.failures } : {}),
      ...(run.warnings.length ? { warnings: run.warnings } : {}),
      log_tail: run.log.slice(-12),
      ...(run.status === "running" ? {
        hint: `still running (${elapsed} s so far)` +
          (!usually ? "" : elapsed <= run.expectedSeconds * 1.2 ? `; this usually takes ${usually} in all` : `; taking longer than usual (${usually})`) +
          "; call get_run again with wait_seconds (nothing is lost if you wait)",
      } : {}),
      ...(Object.keys(run.failures).length && run.status !== "running"
        ? { next: "failures explains what didn't work. apply_fix applies one of its fixes (free, undoable); then estimate and run again." }
        : {}),
    };
  }

  // ------------------------------------------------------------ takes (src/takes.ts)

  /** Several versions of one node side by side: list them, make more without changing the node, pick one. */
  readonly takes = new Takes(this, {
    enforce: (plan, guard, p) => this.enforce(plan, guard, p),
    checkStoryboard: (p, plan) => this.checkStoryboard(p, plan),
    track: (run) => { this.runs.set(run.id, run); },
    emit: (run) => this.emitRun(run),
  });

  // ------------------------------------------------------------ prompt helper

  /** Rewrites a rough idea into a prompt the node's model can work with. Costs a fraction of a cent. */
  // ------------------------------------------------------------ edits: mark parts of a picture and say what to change

  /** A node that makes a picture, with its edit steps. */
  private async editable(project: string, id: string) {
    const p = await loadProject(this.root, project);
    const node = p.graph.nodes[id];
    if (!node) throw new Error(`node "${id}" not found`);
    const def = registry[node.type];
    if (!def || (def.io.gives !== "same" && !def.io.gives.includes("image"))) {
      throw new Error(`"${id}" doesn't make a picture, so it can't be edited this way.`);
    }
    return { p, node, def, ...splitEdits(node.params) };
  }

  /** An edit step as asked for, checked, with plain words for what is wrong. */
  private parseStep(raw: unknown): EditStep {
    const r = EditStepSchema.safeParse(raw);
    if (!r.success) throw new Error(`This edit isn't complete:\n${z.prettifyError(r.error)}`);
    return r.data;
  }

  /**
   * Notes' pictures kept where they last: one from outside assets/ and library/ (a node's result
   * in the cache, a file elsewhere in the folder) is copied to assets/edit-refs/ first.
   */
  private async durableRefs(step: EditStep): Promise<EditStep> {
    const notes = await Promise.all(step.notes.map(async (n) => {
      if (!n.ref) return n;
      const abs = resolve(this.root, n.ref);
      const rel = relative(this.root, abs);
      if (rel.startsWith("..") || !(await Bun.file(abs).exists())) throw new Error(`The picture for note "${n.text.slice(0, 40)}" is missing: ${n.ref}`);
      if (/^(assets|library)\//.test(rel)) return { ...n, ref: rel };
      const dest = join("assets", "edit-refs", `${sha(await Bun.file(abs).arrayBuffer()).slice(0, 16)}${extname(abs).toLowerCase() || ".png"}`);
      await mkdir(join(this.root, "assets", "edit-refs"), { recursive: true });
      if (!(await Bun.file(join(this.root, dest)).exists())) await copyFile(abs, join(this.root, dest));
      return { ...n, ref: dest };
    }));
    return { ...step, notes };
  }

  /** Image models that can edit (they take at least two pictures), the ones that edit best first, with what they are good at. */
  async editModels(): Promise<{ id: string; note?: string; usd: number | null }[]> {
    const all = (await imageModels()).filter((m) => {
      const refs = m.supported_parameters.input_references;
      return refs?.type === "range" && refs.max >= 2;
    });
    const known = new Map(EDIT_MODELS.map((m, i) => [m.id, { ...m, i }]));
    const rows = await Promise.all(all.map(async (m) => ({
      id: m.id, ...(known.get(m.id) ? { note: known.get(m.id)!.note } : {}),
      usd: (await imagePrice(m.id).catch(() => null)) ?? (await typicalCost(this.root, m.id)),
      order: known.get(m.id)?.i ?? EDIT_MODELS.length,
    })));
    return rows.sort((a, b) => a.order - b.order || (a.usd ?? 1) - (b.usd ?? 1)).map(({ order: _, ...r }) => r);
  }

  /**
   * Every version of a picture: what the node itself makes (version 0), then the result of each
   * edit step, with what that step asked for. Versions not made yet have no output.
   */
  async editHistory(project: string, id: string) {
    const { p, node, def, edits } = await this.editable(project, id);
    const chain = await this.engine.chains(p.graph)(id);
    const versions = await Promise.all(chain.map(async (key, i) => {
      let media = await this.engine.readCached(key);
      if (!media && i === 0 && def.cache === false && typeof node.params?.path === "string" && node.params.path) {
        media = await this.sourceMedia(node.params.path);
      }
      return {
        n: i, key: key.slice(0, 12),
        ...(media ? { output: info(media, relative(this.root, media.path)) } : {}),
        ...(i ? { step: edits[i - 1]! } : {}),
      };
    }));
    const [status] = await this.engine.status(p.graph, [id]);
    const models = await this.editModels();
    return {
      node: id, type: node.type, versions, running: !!status?.running,
      models, default_model: edits.at(-1)?.model ?? models[0]?.id ?? null,
    };
  }

  /** The node's params with a new edit step after version `from` (default: after the last one). Later steps are dropped. */
  private withStep(node: GraphNode, edits: EditStep[], step: EditStep, from?: number): Record<string, unknown> {
    const at = from ?? edits.length;
    if (!Number.isInteger(at) || at < 0 || at > edits.length) throw new Error(`there is no version ${at} to edit (versions: 0 to ${edits.length})`);
    return { ...splitEdits(node.params).base, edits: [...edits.slice(0, at), step] };
  }

  /** What an edit would run and cost. Spends nothing. */
  async estimateEdit(project: string, id: string, req: { step: unknown; from?: number }) {
    const { p, node, edits } = await this.editable(project, id);
    const params = this.withStep(node, edits, this.parseStep(req.step), req.from);
    const graph = { nodes: { ...p.graph.nodes, [id]: { ...node, params } } };
    const plan = await this.engine.plan(graph, [id]);
    const expected = await this.expectedSeconds({ ...p, graph }, plan);
    return {
      ...this.planInfo(plan), expected_seconds: expected, ...(expected ? { usually_takes: aboutTime(expected) } : {}),
      budget: await this.budget(),
    };
  }

  /**
   * Edits a picture: the step goes on the node after version `from` (steps after it are dropped;
   * undo brings them back, and their results stay cached), then the node runs. Same spending rules
   * as any run; nothing changes when they refuse it.
   */
  async startEdit(project: string, id: string, req: { step: unknown; from?: number }, guard: SpendGuard, log?: (m: string) => void) {
    const { p, node, edits } = await this.editable(project, id);
    const step = await this.durableRefs(this.parseStep(req.step));
    const params = this.withStep(node, edits, step, req.from);
    const graph = { nodes: { ...p.graph.nodes, [id]: { ...node, params } } };
    const plan = await this.engine.plan(graph, [id]);
    await this.enforce(plan, guard, p);
    if (guard !== "unlimited" && guard.storyboard) await this.checkStoryboard(p, plan);
    await this.updateNode(project, id, { params: { edits: params.edits } });
    return this.startRun(project, { nodes: [id], guard, log });
  }

  /** Goes back to version n of a picture (0: before any edit). Free: every version is kept, and undo brings the later ones back. */
  async keepEdits(project: string, id: string, n: number) {
    const { edits } = await this.editable(project, id);
    if (!Number.isInteger(n) || n < 0 || n > edits.length) throw new Error(`there is no version ${n} (versions: 0 to ${edits.length})`);
    await this.updateNode(project, id, { params: { edits: n ? edits.slice(0, n) : null } });
    return { node: id, version: n, dropped: edits.length - n };
  }

  async improvePrompt(project: string, nodeId: string, text: string) {
    const p = await loadProject(this.root, project);
    const node = p.graph.nodes[nodeId];
    if (!node) throw new Error(`node "${nodeId}" not found`);
    const guide = PROMPT_GUIDE[node.type];
    if (!guide) throw new Error("This node's text is used word for word, so there is nothing to improve.");
    if (!text.trim()) throw new Error("Write a few words about what you want first.");
    const { promptModel } = await this.config();
    const b = await this.budget();
    if (b.remaining_usd !== null && b.remaining_usd <= 0) throw new Error("Today's spending limit is used up. Raise it or switch it off in Settings.");
    const cap = await this.projectSpending(project, p.cap_usd);
    if (cap.remaining_usd !== null && cap.remaining_usd <= 0) throw new Error("This project's spending cap is used up. Raise it in the Storyboard tab.");
    const wired = Object.keys(node.inputs ?? {});
    // library tokens ({{style:…}}) are filled in when the node runs: they must come back as written
    const tokens = [...new Set(libraryTokens(text).map((t) => t.token))];
    const { text: out, cost } = await chat({
      model: promptModel,
      max_tokens: 400,
      messages: [
        {
          role: "system",
          content: `You write prompts for ${guide} Rewrite the user's idea as one prompt of 40 to 90 words. Keep every concrete ` +
            "detail they gave and their intent; add only what a model needs to make it look good. Plain descriptive sentences, " +
            "no lists, no quality tags like \"8k, masterpiece\", no preamble. Reply with the prompt only." +
            (tokens.length ? ` Words in double curly braces, like ${tokens[0]}, stand for a saved description that is filled in later: copy each one exactly as written, once, where it fits.` : ""),
        },
        {
          role: "user",
          content: `${text.trim()}\n\n(Format: ${p.format.width}x${p.format.height}${wired.length ? `; connected inputs: ${wired.join(", ")}` : ""})`,
        },
      ],
    });
    if (cost > 0) await recordSpend(this.root, { project, node: nodeId, type: "prompt.improve", model: promptModel, cost });
    const polished = out.replace(/^["“]|["”]$/g, "");
    const missing = tokens.filter((t) => !polished.includes(t));
    return { text: missing.length ? `${polished} ${missing.join(" ")}` : polished, cost_usd: cost };
  }

  // ------------------------------------------------------------ editor preview

  /** Runs every free, local node that is out of date and has what it needs. Never spends. */
  private async runFree(p: Project): Promise<void> {
    const ids = Object.keys(p.graph.nodes).filter((id) => {
      const def = registry[p.graph.nodes[id]!.type];
      return def && !def.paid && def.cache !== false;
    });
    const due = (await Promise.all(ids.map(async (id) => {
      const plan = await this.engine.plan(p.graph, [id]).catch(() => null);
      return plan?.toRun.length && !plan.toRun.some((n) => registry[p.graph.nodes[n]!.type]?.paid) ? id : null;
    }))).filter((x): x is string => !!x);
    if (due.length) await this.engine.run(p.graph, due, { project: p.name, log: () => {} });
  }

  private drafts = new Map<string, Promise<unknown>>();

  /**
   * A quick half-size render of the timeline as it stands, for the editor's player. Clips that
   * aren't generated yet play as grey placeholders of their planned length. Costs nothing.
   */
  async draft(name: string) {
    const prev = this.drafts.get(name) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.draftNow(name));
    this.drafts.set(name, next);
    try {
      return await next;
    } finally {
      if (this.drafts.get(name) === next) this.drafts.delete(name);
    }
  }

  private async draftNow(name: string) {
    const p = await loadProject(this.root, name);
    await this.runFree(p).catch(() => {});
    if (!p.timeline.clips.length) return { file: null, duration: 0, pending: [] as string[], stale: [] as string[] };
    const ids = Object.keys(p.graph.nodes);
    const statuses = await this.statuses(p, ids);
    const { shape } = this.shapes(p, statuses);
    const current = Object.fromEntries(statuses.filter((s) => s.media).map((s) => [s.id, s.media!]));
    const earlier = await this.earlierResults(p, statuses);
    const media = { ...Object.fromEntries(Object.entries(earlier).map(([id, e]) => [id, e.media])), ...current };
    const keyOf = this.engine.keys(p.graph);
    const used = this.timelineNodes(p).filter((id) => current[id]);
    const keys: Record<string, string | undefined> = {
      ...Object.fromEntries(Object.entries(earlier).map(([id, e]) => [id, e.key])),
      ...Object.fromEntries(await Promise.all(used.map(async (id) => [id, await keyOf(id).catch(() => undefined)] as const))),
    };
    const expected = (c: Clip | Overlay) => {
      const kind = c.node ? shape(c.node).kind : null;
      return kind ? { kind, duration: plannedSeconds(p.graph.nodes[c.node!]) } : null;
    };
    const clips = resolveClips(p, media, keys, { allowMissing: true, expected });
    const total = totalLength(clips);
    const overlays = resolveOverlays(p, media, keys, total, { allowMissing: true, expected });
    let music: { path: string; key: string } | null = null;
    const m = p.timeline.music;
    if (m?.node && media[m.node]) music = { path: media[m.node]!.path, key: keys[m.node] ?? m.node };
    else if (m?.path) {
      const f = Bun.file(resolve(this.root, m.path));
      if (await f.exists()) music = { path: resolve(this.root, m.path), key: `${m.path}|${f.size}|${f.lastModified}` };
    }
    const r = await renderTimeline(
      this.root, p, { clips, overlays, sounds: resolveSounds(p, media, keys, total, () => {}, { allowMissing: true }), music }, () => {}, { draft: true },
    );
    return {
      file: relative(this.root, r.path), duration: Number(r.duration.toFixed(3)),
      pending: [...clips, ...overlays].filter((c) => !c.media).map((c) => c.id),
      // clips playing a result from before their settings changed
      stale: [...p.timeline.clips, ...(p.timeline.overlays ?? [])].filter((c) => c.node && !current[c.node] && earlier[c.node]).map((c) => c.id),
    };
  }

  // ------------------------------------------------------------ looking at results

  async preview(project: string, target: string, frames = 6, width = 200) {
    let media: Media;
    if (target === "reel") {
      const reel = join(this.root, "output", project, "reel.mp4");
      if (!(await Bun.file(reel).exists())) throw new Error("no reel rendered yet; call render_reel");
      media = await probe(reel);
    } else {
      const p = await loadProject(this.root, project);
      const node = p.graph.nodes[target];
      if (!node) throw new Error(`node "${target}" not found`);
      if (node.type === "media.load" && !hasEdits(node.params)) {
        const src = await this.sourceMedia(String(node.params?.path));
        if (!src) throw new Error(`file not found: ${node.params?.path}`);
        media = src;
      } else {
        const [s] = await this.engine.status(p.graph, [target]);
        if (!s?.media) throw new Error(`"${target}" has not been generated yet; run it first`);
        media = s.media;
      }
    }
    // words have nothing to look at: they are in media.text
    const sheet = media.kind === "text" ? { jpeg: null, times: [] } : await contactSheet(media, frames, width);
    return { ...sheet, media: info(media, relative(this.root, media.path)) };
  }

  // ------------------------------------------------------------ copying a video you like

  /** Takes, cuts and camera moves, frames, loudness and sound of a video (absolute, or relative to this folder). Free; cached per file. */
  async analyzeMedia(path: string) {
    return analyzeVideo(this.root, path);
  }

  /** What drafting a plan from this video costs, before anything is spent. Free. */
  async estimateReferenceDraft(path: string, opts: { project?: string; model?: string; notes?: string } = {}) {
    const analysis = await analyzeVideo(this.root, path);
    const model = await textModel(opts.model ?? (await this.config()).visionModel);
    const format = opts.project ? (await loadProject(this.root, opts.project)).format : undefined;
    const req = await buildDraftRequest(this.root, analysis, model, { format, notes: opts.notes });
    // rounded up, so passing it back as the cap always covers the call
    return { model: model.id, takes: analysis.takes.length, frames: req.images.length, estimated_cost_usd: Math.ceil(draftPrice(model, req) * 1e4) / 1e4 };
  }

  /**
   * Paid (cents): a vision model looks at each take's frames and the measured timings and writes
   * the storyboard, one shot per take. It replaces the plan, which waits for the user's approval
   * as usual (undo brings the old one back). `send` is the chat call; tests pass a stub.
   */
  async draftFromReference(project: string, path: string, opts: { maxCostUsd: number; model?: string; notes?: string; send?: typeof chat }) {
    const p = await loadProject(this.root, project);
    const analysis = await analyzeVideo(this.root, path);
    const model = await textModel(opts.model ?? (await this.config()).visionModel);
    const req = await buildDraftRequest(this.root, analysis, model, { format: p.format, notes: opts.notes });
    const estimate = draftPrice(model, req);
    if (estimate > opts.maxCostUsd + 1e-9) {
      throw new Error(`estimated cost ${usd(estimate)} exceeds max_cost_usd ${usd(opts.maxCostUsd)}. Nothing was run.`);
    }
    const b = await this.budget();
    if (b.remaining_usd !== null && estimate > b.remaining_usd + 1e-9) {
      throw new Error(`daily budget: ${usd(b.spent_today_usd)} spent today of ${usd(b.daily_budget_usd)}; drafting (~${usd(estimate)}) would exceed it. ` +
        "Nothing was run. The user can raise the daily limit, or switch it off, in the editor's Settings.");
    }
    const spending = await this.projectSpending(p.name, p.cap_usd);
    if (spending.remaining_usd !== null && estimate > spending.remaining_usd + 1e-9) {
      throw new Error(`This project's spending cap is ${usd(spending.cap_usd ?? 0)}. ${usd(spending.spent_usd)} is spent, so ` +
        `${usd(spending.remaining_usd)} is left, and drafting would cost about ${usd(estimate)}. Nothing was run.`);
    }
    const { text: reply, cost } = await (opts.send ?? chat)(req.body);
    if (cost > 0) await recordSpend(this.root, { project, node: "storyboard", type: "storyboard.draft", model: model.id, cost });
    let plan;
    try {
      plan = draftToStoryboard(parseDraftReply(reply), analysis);
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)} Nothing was changed${cost > 0 ? ` (the attempt cost ${usd(cost)})` : ""}. Try again, or pick another model.`);
    }
    const storyboard = await this.setStoryboard(project, plan);
    return { storyboard, model: model.id, cost_usd: Number(cost.toFixed(4)), estimated_cost_usd: Number(estimate.toFixed(4)) };
  }

  /**
   * One picture of frames side by side: node outputs ("reel" for the export) or files, each at a
   * time, e.g. the reference's frame next to a clip at the same moment. Free.
   */
  async compare(project: string, items: { node?: string; path?: string; time?: number; label?: string }[], width = 360) {
    if (!items.length || items.length > 8) throw new Error("compare 1 to 8 items");
    const p = await loadProject(this.root, project);
    const resolved = await Promise.all(items.map(async (it) => {
      if (!!it.node === !!it.path) throw new Error("each item needs either node or path");
      let file: string;
      if (it.path) {
        file = resolve(this.root, it.path);
        if (!(await Bun.file(file).exists())) throw new Error(`file not found: ${it.path}`);
      } else if (it.node === "reel") {
        file = join(this.root, "output", project, "reel.mp4");
        if (!(await Bun.file(file).exists())) throw new Error("no reel rendered yet");
      } else {
        const node = p.graph.nodes[it.node!];
        if (!node) throw new Error(`node "${it.node}" not found`);
        const media = node.type === "media.load" && !hasEdits(node.params)
          ? await this.sourceMedia(String(node.params?.path))
          : (await this.engine.status(p.graph, [it.node!]))[0]?.media;
        if (!media) throw new Error(`"${it.node}" has not been generated yet`);
        file = media.path;
      }
      return { path: file, label: it.label ?? it.node ?? basename(it.path!), ...(it.time !== undefined ? { time: it.time } : {}) };
    }));
    return compareFrames(resolved, width);
  }
}
