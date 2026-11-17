import { constants, copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { Engine, canonical, sha, type NodeStatus, type Plan } from "./core/engine.ts";
import { describe, kindFromPath, probe } from "./core/ffmpeg.ts";
import { spentToday } from "./core/ledger.ts";
import { contactSheet } from "./core/preview.ts";
import {
  FormatSchema, NODE_ID, TimelineSchema, listProjects, loadProject, projectDir, saveProject,
  type Project, type Timeline,
} from "./core/project.ts";
import { renderTimeline, resolveClips, resolveSounds } from "./core/render.ts";
import {
  ShotSchema, StoryboardSchema, planKey, viewStoryboard, type NodeFacts, type Review, type Storyboard, type StoryboardView,
} from "./core/storyboard.ts";
import { fontExists } from "./core/text.ts";
import type { DataKind, Media, MediaKind } from "./core/types.ts";
import { registry } from "./nodes/index.ts";
import {
  imageModels, imagePrice, musicModels, musicPrice, pricePerSecond, speechModels, speechPrice, videoModels,
} from "./providers/openrouter.ts";

const ConfigSchema = z.object({ dailyBudgetUsd: z.number().min(0).default(5) });

export interface OutputInfo {
  file: string;
  kind: string;
  width: number;
  height: number;
  duration?: number;
  audio?: boolean;
  stats?: { cost?: number; seconds?: number };
}

/** What a node takes and gives right now; a nested list means "one of these" (nothing connected yet). */
export interface Signature {
  takes: (DataKind | DataKind[])[];
  gives: (DataKind | DataKind[])[];
}

const KIND_ORDER: DataKind[] = ["image", "video", "audio", "text"];

export interface RunState {
  id: string;
  project: string;
  kind: "nodes" | "reel";
  targets: string[];
  status: "running" | "done" | "failed";
  startedAt: number;
  finishedAt?: number;
  estimate: number;
  spent: number;
  outputs: Record<string, OutputInfo>;
  reel?: { file: string; duration: number; cached: boolean };
  errors: Record<string, string>;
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
const info = (m: Media, file = m.path): OutputInfo => ({
  file, kind: m.kind, width: m.width, height: m.height,
  ...(m.duration ? { duration: Number(m.duration.toFixed(2)) } : {}),
  ...(m.hasAudio ? { audio: true } : {}),
  ...(m.stats ? { stats: m.stats } : {}),
});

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
  private runs = new Map<string, RunState>();
  private runListeners = new Set<(run: ReturnType<Studio["summarizeRun"]>) => void>();

  constructor(readonly root: string) {
    this.engine = new Engine(root, registry);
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

  async budget() {
    const [{ dailyBudgetUsd }, spent] = await Promise.all([this.config(), spentToday(this.root)]);
    const reserved = [...this.runs.values()]
      .filter((r) => r.status === "running")
      .reduce((s, r) => s + Math.max(0, r.estimate - r.spent), 0);
    return {
      daily_budget_usd: dailyBudgetUsd,
      spent_today_usd: Number(spent.toFixed(3)),
      in_flight_usd: Number(reserved.toFixed(3)),
      remaining_usd: Number(Math.max(0, dailyBudgetUsd - spent - reserved).toFixed(3)),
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
        paid: !!d.paid,
        description: d.description,
        takes: d.io.takes,
        gives: d.io.gives,
        inputs: Object.fromEntries(Object.entries(d.inputs).map(([k, s]) =>
          [k, { kind: s.kind, optional: !!s.optional, ...(s.description ? { description: s.description } : {}) }])),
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
            takes: ["text", ...(m.supported_frame_images?.length ? ["image"] : [])],
            gives: ["video", ...(m.generate_audio ? ["audio"] : [])],
            aspect_ratios: m.supported_aspect_ratios,
            durations: m.supported_durations?.slice().sort((a, b) => a - b),
            resolutions: m.supported_resolutions,
            frame_images: m.supported_frame_images,
            audio: !!m.generate_audio,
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
    const files = (await readdir(dir, { recursive: true }).catch(() => [] as string[]))
      .filter((f) => !f.startsWith("fonts/") && !basename(f).startsWith(".") && extname(f));
    const rows = await mapLimit(files, 8, async (f) => {
      const d = await describe(join(dir, f)).catch(() => null);
      return d ? { path: `assets/${f}`, ...d, ...(d.duration ? { duration: Number(d.duration.toFixed(2)) } : {}) } : null;
    });
    return rows.filter(Boolean);
  }

  async importAsset(source: string, name?: string) {
    const src = resolve(source);
    if (!(await Bun.file(src).exists())) throw new Error(`file not found: ${source}`);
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

  async createProject(name: string, format: Partial<z.infer<typeof FormatSchema>> = {}) {
    if (await Bun.file(join(projectDir(this.root, name), "project.json")).exists()) {
      throw new Error(`project "${name}" already exists`);
    }
    const project: Project = {
      name,
      format: FormatSchema.parse({ width: 1080, height: 1920, fps: 30, ...format }),
      graph: { nodes: {} },
      timeline: { clips: [], texts: [] },
    };
    await saveProject(this.root, project);
    return project;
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
      if (n.type === "media.load" && typeof n.params?.path === "string") s.media = (await this.sourceMedia(n.params.path)) ?? undefined;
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

  async getProject(name: string) {
    const p = await loadProject(this.root, name);
    const ids = Object.keys(p.graph.nodes);
    const statuses = await this.statuses(p, ids);
    const { shape, signature } = this.shapes(p, statuses);
    const nodes = statuses.map((s) => {
      const n = p.graph.nodes[s.id]!;
      const status = registry[n.type]?.cache === false ? "source" : s.cached ? "ready" : s.running ? "running" : "not run";
      return {
        id: s.id, type: n.type, params: n.params ?? {}, inputs: n.inputs ?? {}, status,
        kind: shape(s.id).kind, ...signature(s.id),
        ...(s.media ? { output: info(s.media) } : {}),
      };
    });
    let timelineSeconds: number | null = 0;
    for (const c of p.timeline.clips) {
      const m = statuses.find((s) => s.id === c.node)?.media;
      if (!m) { timelineSeconds = null; break; }
      timelineSeconds! += m.kind === "image" ? c.duration ?? 3 : Math.min(c.out ?? m.duration ?? 0, m.duration ?? 0) - (c.in ?? 0);
    }
    const reel = join(this.root, "output", name, "reel.mp4");
    return {
      name: p.name,
      format: p.format,
      storyboard: await this.storyboardView(p, statuses),
      nodes,
      timeline: p.timeline,
      ui: p.ui ?? {},
      timeline_seconds: timelineSeconds === null ? "unknown until all clips are generated" : Number(timelineSeconds.toFixed(2)),
      last_render: (await Bun.file(reel).exists()) ? reel : null,
      budget: await this.budget(),
    };
  }

  private async mutate<T>(name: string, fn: (p: Project) => T | Promise<T>): Promise<T> {
    const p = await loadProject(this.root, name);
    const result = await fn(p);
    await saveProject(this.root, p);
    return result;
  }

  async addNode(
    project: string, id: string, type: string, params: Record<string, unknown> = {}, inputs: Record<string, string> = {},
    position?: { x: number; y: number },
  ) {
    if (!NODE_ID.test(id)) throw new Error(`invalid node id "${id}" (letters, digits, _ and -, starting with a letter)`);
    if (id === "reel") throw new Error(`"reel" is reserved`);
    if (!registry[type]) throw new Error(`unknown node type "${type}". Types: ${Object.keys(registry).join(", ")}`);
    return this.mutate(project, async (p) => {
      if (p.graph.nodes[id]) throw new Error(`node "${id}" already exists; use update_node`);
      p.graph.nodes[id] = { type, params, inputs };
      this.engine.check(p.graph, [id]);
      await registry[type]!.validate?.(params as never, inputs, false);
      if (position) p.ui = { ...p.ui, positions: { ...p.ui?.positions, [id]: position } };
      return { id, ...p.graph.nodes[id] };
    });
  }

  /** params/inputs are merged; a null value removes that key. */
  async updateNode(project: string, id: string, patch: {
    params?: Record<string, unknown>; inputs?: Record<string, string | null>; replaceParams?: boolean;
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
      this.engine.check(p.graph, Object.keys(p.graph.nodes));
      await registry[node.type]!.validate?.((node.params ?? {}) as never, node.inputs ?? {}, false);
      return { id, ...node };
    });
  }

  /** cascade (editor delete): also disconnects consumers and drops its timeline clips. */
  async removeNode(project: string, id: string, opts: { cascade?: boolean } = {}) {
    return this.mutate(project, (p) => {
      if (!p.graph.nodes[id]) throw new Error(`node "${id}" not found`);
      const users = Object.entries(p.graph.nodes)
        .filter(([, n]) => Object.values(n.inputs ?? {}).includes(id)).map(([k]) => k);
      const onTimeline = p.timeline.clips.some((c) => c.node === id)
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
      p.timeline.clips = p.timeline.clips.filter((c) => c.node !== id);
      if (p.timeline.audio) p.timeline.audio = p.timeline.audio.filter((a) => a.node !== id);
      if (p.timeline.music?.node === id) p.timeline.music = null;
      delete p.graph.nodes[id];
      if (p.ui?.positions) delete p.ui.positions[id];
      return { removed: id, disconnected: users, removedClips: onTimeline };
    });
  }

  async setPositions(project: string, positions: Record<string, { x: number; y: number }>) {
    return this.mutate(project, (p) => {
      const known = Object.fromEntries(Object.entries(positions).filter(([id]) => p.graph.nodes[id]));
      p.ui = { ...p.ui, positions: { ...p.ui?.positions, ...known } };
      return p.ui;
    });
  }

  async setTimeline(project: string, patch: Partial<Timeline>) {
    return this.mutate(project, async (p) => {
      const parsed = TimelineSchema.safeParse({
        ...p.timeline,
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      });
      if (!parsed.success) throw new Error(`invalid timeline:\n${z.prettifyError(parsed.error)}`);
      const next = parsed.data;
      for (const [i, c] of next.clips.entries()) {
        const node = p.graph.nodes[c.node];
        if (!node) throw new Error(`clip ${i + 1}: node "${c.node}" not found`);
        if (c.in !== undefined && c.out !== undefined && c.out <= c.in) throw new Error(`clip ${i + 1}: out must be after in`);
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
      for (const [i, c] of next.clips.entries()) {
        if (shape(c.node).kind === "audio") throw new Error(`clip ${i + 1}: "${c.node}" is audio; put it in audio (the sound track) or music instead`);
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

  private async storyboardView(p: Project, statuses?: NodeStatus[]): Promise<StoryboardView | null> {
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
    return viewStoryboard(sb, (id) => facts.get(id) ?? { exists: false, key: null }, await this.reelFacts(p.name));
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
   * by "agent" = the agent passes on what the user said in chat.
   */
  async review(project: string, target: ReviewTarget, verdict: "approved" | "changes" | "clear", note: string | undefined, by: Review["by"]) {
    await this.mutate(project, async (p) => {
      const sb = p.storyboard;
      if (!sb) throw new Error("this project has no storyboard yet");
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
      ...p.timeline.clips.map((c) => c.node),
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
    return { targets, ...this.planInfo(plan), budget: await this.budget() };
  }

  private planInfo(plan: Plan) {
    return {
      will_run: plan.toRun,
      cached: plan.cached,
      estimated_cost_usd: Number(plan.estimate.toFixed(3)),
      ...(plan.unknownCost.length ? { unknown_cost_nodes: plan.unknownCost } : {}),
    };
  }

  private async enforce(plan: Plan, guard: SpendGuard) {
    if (guard === "unlimited") return;
    if (plan.unknownCost.length && !guard.allowUnknownCost) {
      throw new Error(`cannot estimate the cost of ${plan.unknownCost.join(", ")} (token-priced model). ` +
        "Nothing was run. Pass allow_unknown_cost=true to run anyway; the real cost still counts toward the daily budget.");
    }
    if (plan.estimate > guard.maxCostUsd + 1e-9) {
      throw new Error(`estimated cost ${usd(plan.estimate)} exceeds max_cost_usd ${usd(guard.maxCostUsd)}. Nothing was run.`);
    }
    const b = await this.budget();
    if (plan.estimate > b.remaining_usd + 1e-9) {
      throw new Error(`daily budget: ${usd(b.spent_today_usd)} spent today (+${usd(b.in_flight_usd)} in flight) of ` +
        `${usd(b.daily_budget_usd)}; this run (~${usd(plan.estimate)}) would exceed it. Nothing was run. ` +
        "The user can raise dailyBudgetUsd in config.json.");
    }
  }

  /** Validates, checks budgets, then runs in the background. Await `run.promise` or use waitRun. */
  async startRun(project: string, opts: { nodes?: string[]; render?: boolean; guard: SpendGuard; log?: (m: string) => void }): Promise<RunState> {
    const p = await loadProject(this.root, project);
    if (opts.render && !p.timeline.clips.length) throw new Error("timeline has no clips; use set_timeline first");
    const targets = opts.render ? this.timelineNodes(p) : opts.nodes ?? [];
    if (!targets.length) throw new Error("no nodes to run");
    if (opts.render) {
      for (const t of p.timeline.texts) if (t.font && !fontExists(this.root, t.font)) throw new Error(`font "${t.font}" not found`);
    }
    const plan = await this.engine.plan(p.graph, targets);
    await this.enforce(plan, opts.guard);
    if (opts.guard !== "unlimited" && opts.guard.storyboard) await this.checkStoryboard(p, plan);

    const run: RunState = {
      id: `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      project, kind: opts.render ? "reel" : "nodes", targets, status: "running",
      startedAt: Date.now(), estimate: plan.estimate, spent: 0, outputs: {}, errors: {}, log: [],
      promise: Promise.resolve(),
    };
    const log = (m: string) => {
      run.log.push(m);
      opts.log?.(m);
      this.emitRun(run);
    };
    log(`plan: ${plan.toRun.length} to run, ${plan.cached.length} cached, est. ${usd(plan.estimate)}`);

    run.promise = (async () => {
      try {
        const res = await this.engine.run(p.graph, targets, { project, log });
        run.spent = res.spent;
        Object.assign(run.errors, res.errors);
        const outDir = join(this.root, "output", project);
        await mkdir(outDir, { recursive: true });
        for (const [id, m] of Object.entries(res.media)) {
          if (p.graph.nodes[id]?.type === "media.load") {
            run.outputs[id] = info(m);
            continue;
          }
          const dest = join(outDir, `${id}${extname(m.path)}`);
          await rm(dest, { force: true });
          await copyFile(m.path, dest, constants.COPYFILE_FICLONE); // APFS clone: instant, no extra disk
          run.outputs[id] = info(m, dest);
        }
        if (opts.render && !Object.keys(res.errors).length) {
          const keyOf = this.engine.keys(p.graph);
          const keys = Object.fromEntries(await Promise.all(targets.map(async (t) => [t, await keyOf(t)] as const)));
          const clips = resolveClips(p, res.media, keys);
          const total = clips.reduce((s, c) => s + c.duration, 0);
          let music: { path: string; key: string } | null = null;
          const m = p.timeline.music;
          if (m?.node) music = { path: res.media[m.node]!.path, key: keys[m.node]! };
          else if (m?.path) {
            const path = resolve(this.root, m.path);
            if (!(await Bun.file(path).exists())) throw new Error(`music file not found: ${m.path}`);
            music = { path, key: sha(await Bun.file(path).arrayBuffer()) };
          }
          const r = await renderTimeline(this.root, p, { clips, sounds: resolveSounds(p, res.media, keys, total, log), music }, log);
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
    return {
      run_id: run.id,
      project: run.project,
      status: run.status,
      elapsed_s: Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000),
      estimated_cost_usd: Number(run.estimate.toFixed(3)),
      spent_usd: Number(run.spent.toFixed(3)),
      outputs: run.outputs,
      ...(run.reel ? { reel: run.reel } : {}),
      ...(Object.keys(run.errors).length ? { errors: run.errors } : {}),
      log_tail: run.log.slice(-12),
      ...(run.status === "running" ? { hint: "still running; call get_run again (nothing is lost if you wait)" } : {}),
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
      if (node.type === "media.load") {
        const src = await this.sourceMedia(String(node.params?.path));
        if (!src) throw new Error(`file not found: ${node.params?.path}`);
        media = src;
      } else {
        const [s] = await this.engine.status(p.graph, [target]);
        if (!s?.media) throw new Error(`"${target}" has not been generated yet; run it first`);
        media = s.media;
      }
    }
    const sheet = await contactSheet(media, frames, width);
    return { ...sheet, media: info(media, relative(this.root, media.path)) };
  }
}
