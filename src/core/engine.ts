import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { recordDuration } from "./durations.ts";
import { EditsSchema, keepEdits, splitEdits } from "./edits.ts";
import { probe } from "./ffmpeg.ts";
import { recordSpend } from "./ledger.ts";
import { recordTake } from "./takes.ts";
import type { Graph, GraphNode, Media, NodeContext, NodeDef } from "./types.ts";

/** Stable JSON: object keys sorted, so param order never changes a cache key. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export const sha = (s: string | ArrayBuffer) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 32);

export interface Plan {
  /** All nodes needed for the targets, upstream first. */
  needed: string[];
  toRun: string[];
  cached: string[];
  /** Sum of known estimates for nodes that will run (USD). */
  estimate: number;
  /** Paid nodes that will run but have no price estimate. */
  unknownCost: string[];
}

export interface NodeStatus {
  id: string;
  type: string;
  cached: boolean;
  /** Currently executing in this process. */
  running?: boolean;
  media?: Media;
}

/** The last thing a node made, kept so it can still be shown (and gone back to) after its settings change. */
export interface LastResult {
  key: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  media: Media;
  /** The params as they ran, with library text filled in ({{style:…}} and the like); only when that differs from params. */
  expanded?: Record<string, unknown>;
}

/** Why a node's last run failed, kept next to its last result until it runs fine or its settings change (`key`). */
export interface LastError {
  key: string;
  message: string;
  /** ISO time it failed. */
  at: string;
}

export interface RunOptions {
  project: string;
  log?: (msg: string) => void;
  /** Called as soon as a node has its result, while the rest of the run goes on. */
  onNodeDone?: (id: string, media: Media) => void;
  /** Called as soon as a node fails (once, on the node where it went wrong, not on those after it). */
  onNodeError?: (id: string, message: string) => void;
  /**
   * Nodes run with settings other than their saved ones (takes, on a copy of the graph): their
   * results are recorded as takes but not noted as the node's last result.
   */
  variants?: string[];
}

export interface RunResult {
  media: Record<string, Media>;
  spent: number;
  errors: Record<string, string>;
}

/** The words of a text result. */
export const textOf = async (m: Media): Promise<string> => m.text ?? (await Bun.file(m.path).text());

/**
 * A node's params as it runs: the words arriving on its text inputs are added to the params those
 * inputs name (InputSpec.into), after what is typed there.
 */
export async function withConnectedText(def: NodeDef, params: Record<string, unknown>, inputs: Record<string, Media>): Promise<Record<string, unknown>> {
  let out = params;
  for (const [name, spec] of Object.entries(def.inputs)) {
    const m = inputs[name];
    if (!spec.into || m?.kind !== "text") continue;
    const typed = typeof out[spec.into] === "string" ? (out[spec.into] as string).trim() : "";
    const added = (await textOf(m)).trim();
    out = { ...out, [spec.into]: [typed, added].filter(Boolean).join("\n\n") };
  }
  return out;
}

/** Identical work requested concurrently (two runs sharing a node) executes once. */
const inflight = new Map<string, Promise<Media>>();

/**
 * Evaluates node graphs. Each node's output is cached under a key derived from its type,
 * version, params and its inputs' keys, so a node only reruns when something upstream changed
 * and a paid generation is never repeated by accident. Independent branches run in parallel.
 */
export class Engine {
  readonly cacheDir: string;

  /**
   * expand: fills in what params refer to (library tokens) before keys are computed and nodes run.
   * editor: runs the steps of a node's params.edits (src/nodes/image-edit.ts); without it nodes can't have edits.
   */
  constructor(
    readonly root: string, readonly registry: Record<string, NodeDef>,
    private readonly expand?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    readonly editor?: NodeDef,
  ) {
    this.cacheDir = join(root, ".cache", "nodes");
  }

  /** A node's params as it runs: with library tokens replaced by their text. Throws on an unknown token. */
  async paramsOf(node: GraphNode): Promise<Record<string, unknown>> {
    const raw = node.params ?? {};
    return this.expand ? this.expand(raw) : raw;
  }

  /** paramsOf, once per node of one graph snapshot, so a run's cache key and what it runs with always agree. */
  private paramsMemo(graph: Graph): (id: string) => Promise<Record<string, unknown>> {
    const memo = new Map<string, Promise<Record<string, unknown>>>();
    return (id) => {
      let p = memo.get(id);
      if (!p) memo.set(id, (p = this.paramsOf(graph.nodes[id]!)));
      return p;
    };
  }

  def(type: string): NodeDef {
    const d = this.registry[type];
    if (!d) throw new Error(`unknown node type "${type}"`);
    return d;
  }

  /**
   * Throws on unknown types, bad wiring, bad params or cycles. Returns targets' closure, upstream first.
   * `running` is false while the graph is only being edited: a node can then be added before
   * anything is connected to it, and a wire can be pulled out. An input that must be connected is
   * asked for when the node is about to run.
   */
  check(graph: Graph, targets: string[], running = true): string[] {
    const order: string[] = [];
    const done = new Set<string>();
    const visiting = new Set<string>();
    const visit = (id: string, from?: string) => {
      if (done.has(id)) return;
      const node = graph.nodes[id];
      if (!node) throw new Error(from ? `[${from}] input references unknown node "${id}"` : `unknown node "${id}"`);
      if (visiting.has(id)) throw new Error(`cycle through node "${id}"`);
      visiting.add(id);
      const def = this.registry[node.type];
      if (!def) throw new Error(`[${id}] unknown node type "${node.type}"`);
      for (const [name, spec] of Object.entries(def.inputs)) {
        if (running && !node.inputs?.[name] && !spec.optional) {
          throw new Error(`[${id}] nothing is connected to "${spec.label ?? name}" yet (input "${name}"). Connect it first.`);
        }
      }
      for (const name of Object.keys(node.inputs ?? {})) {
        if (!def.inputs[name]) throw new Error(`[${id}] ${node.type} has no input "${name}" (has: ${Object.keys(def.inputs).join(", ") || "none"})`);
      }
      const { base, edits } = splitEdits(node.params);
      const parsed = def.params.safeParse(base);
      if (!parsed.success) throw new Error(`[${id}] invalid params for ${node.type}:\n${z.prettifyError(parsed.error)}`);
      if (node.params && "edits" in node.params) {
        const e = EditsSchema.safeParse(node.params.edits);
        if (!e.success) throw new Error(`[${id}] invalid edits:\n${z.prettifyError(e.error)}`);
        if (edits.length && !this.editor) throw new Error(`[${id}] pictures can't be edited here`);
        if (edits.length && def.io.gives !== "same" && !def.io.gives.includes("image")) {
          throw new Error(`[${id}] only pictures can be edited, and ${node.type} makes ${def.io.gives.join(" or ")}`);
        }
      }
      for (const src of Object.values(node.inputs ?? {})) visit(src, id);
      visiting.delete(id);
      done.add(id);
      order.push(id);
    };
    targets.forEach((t) => visit(t));
    return order;
  }

  /** Cache-key resolver for one graph snapshot (computed without running anything): a node's result, after its edits. */
  keys(graph: Graph, paramsOf = this.paramsMemo(graph)): (id: string) => Promise<string> {
    const chainOf = this.chains(graph, paramsOf);
    return async (id) => (await chainOf(id)).at(-1)!;
  }

  /**
   * Every key along a node: what the node itself makes, then the result of each of its edit steps
   * (one key for a node without edits). Each step's key comes from the one before it, so a step is
   * only made again when it or something before it changed.
   */
  chains(graph: Graph, paramsOf = this.paramsMemo(graph)): (id: string) => Promise<string[]> {
    const memo = new Map<string, Promise<string[]>>();
    const chainOf = (id: string): Promise<string[]> => {
      let p = memo.get(id);
      if (!p) {
        p = (async () => {
          const node = graph.nodes[id]!;
          const def = this.def(node.type);
          const inputKeys: Record<string, string> = {};
          for (const [name, src] of Object.entries(node.inputs ?? {})) inputKeys[name] = (await chainOf(src)).at(-1)!;
          const { base, edits } = splitEdits(await paramsOf(id));
          const identity = def.identity ? await def.identity(base) : "";
          // the same key as before edits existed, so nodes without edits keep their results
          const keys = [sha(canonical({ t: node.type, v: def.version, p: base, i: inputKeys, id: identity }))];
          for (const step of edits) {
            const ed = this.editor!;
            const stepIdentity = ed.identity ? await ed.identity(step) : "";
            keys.push(sha(canonical({ t: ed.type, v: ed.version, p: step, prev: keys.at(-1), id: stepIdentity })));
          }
          return keys;
        })();
        memo.set(id, p);
      }
      return p;
    };
    return chainOf;
  }

  /**
   * What running one node would cost, not counting what feeds it: the parts of it that aren't
   * made yet (the picture itself and each edit step after the last one that is). Validates them.
   */
  private async costOf(
    graph: Graph, id: string, paramsOf: (id: string) => Promise<Record<string, unknown>>, chainOf: (id: string) => Promise<string[]>,
  ): Promise<{ usd: number; unknown: boolean; made: boolean }> {
    const node = graph.nodes[id]!;
    const def = this.def(node.type);
    const { base, edits } = splitEdits(await paramsOf(id));
    const keys = await chainOf(id);
    // the last result along the node that exists (a node that is never cached counts as made: it is free)
    let made = -1;
    for (let i = keys.length - 1; i >= 0; i--) {
      if ((i === 0 && def.cache === false) || (await this.readCached(keys[i]!))) {
        made = i;
        break;
      }
    }
    if (made === keys.length - 1) return { usd: 0, unknown: false, made: true };
    let usd = 0;
    let unknown = false;
    const add = async (d: NodeDef, params: Record<string, unknown>) => {
      if (!d.paid) return;
      const c = d.estimateCost ? await d.estimateCost(params, d === def ? await this.madeInputs(graph, id, chainOf) : undefined) : null;
      if (c == null) unknown = true;
      else usd += c;
    };
    if (made < 0) {
      await def.validate?.(base, node.inputs ?? {}, true);
      await add(def, base);
    }
    for (let i = Math.max(made, 0); i < edits.length; i++) {
      await this.editor!.validate?.(edits[i]!, { image: id }, true);
      await add(this.editor!, edits[i]!);
    }
    return { usd, unknown, made: false };
  }

  /**
   * The outputs already made for a node's inputs (a loaded file counts: reading it is free), so a
   * price that follows an input, such as a source video's length, can be estimated before running.
   */
  private async madeInputs(graph: Graph, id: string, chainOf: (id: string) => Promise<string[]>): Promise<Record<string, Media>> {
    const out: Record<string, Media> = {};
    for (const [name, up] of Object.entries(graph.nodes[id]?.inputs ?? {})) {
      try {
        const node = graph.nodes[up]!;
        const d = this.def(node.type);
        const media = d.cache === false && !Object.keys(node.inputs ?? {}).length && node.type === "media.load"
          ? await probe(resolve(String(node.params?.path ?? "")))
          : await this.readCached((await chainOf(up)).at(-1)!);
        if (media) out[name] = media;
      } catch {
        // not made yet, or missing: the estimate goes without it
      }
    }
    return out;
  }

  /** What generating one node costs now (its own parts not made yet, not what feeds it). null = can't tell. */
  async ownCost(graph: Graph, id: string): Promise<number | null> {
    const paramsOf = this.paramsMemo(graph);
    const c = await this.costOf(graph, id, paramsOf, this.chains(graph, paramsOf));
    return c.unknown ? null : c.usd;
  }

  private lastPath(project: string, id: string) {
    return join(this.root, ".cache", "last", project, `${id}.json`);
  }

  /** What `id` made most recently, whatever its settings are now. null when it never ran or the file is gone. */
  async readLast(project: string, id: string): Promise<LastResult | null> {
    const f = Bun.file(this.lastPath(project, id));
    if (!(await f.exists())) return null;
    try {
      const last = (await f.json()) as LastResult;
      return (await Bun.file(last.media.path).exists()) ? last : null;
    } catch {
      return null;
    }
  }

  async writeLast(project: string, id: string, last: LastResult): Promise<void> {
    const path = this.lastPath(project, id);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, JSON.stringify(last));
  }

  private errorPath(project: string, id: string) {
    return join(this.root, ".cache", "last", project, `${id}.error.json`);
  }

  /** Every node of a project whose last run failed. Compare `key` with the node's key now: a changed node's error no longer applies. */
  async readErrors(project: string): Promise<Record<string, LastError>> {
    const dir = dirname(this.errorPath(project, "x"));
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".error.json"));
    const out: Record<string, LastError> = {};
    await Promise.all(files.map(async (f) => {
      try { out[f.slice(0, -".error.json".length)] = (await Bun.file(join(dir, f)).json()) as LastError; } catch {}
    }));
    return out;
  }

  async writeError(project: string, id: string, err: LastError): Promise<void> {
    const path = this.errorPath(project, id);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, JSON.stringify(err));
  }

  async clearError(project: string, id: string): Promise<void> {
    await rm(this.errorPath(project, id), { force: true });
  }

  /** Keeps a renamed node's last result (and its last error) under its new id. */
  async moveLast(project: string, from: string, to: string): Promise<void> {
    for (const path of [(id: string) => this.lastPath(project, id), (id: string) => this.errorPath(project, id)]) {
      if (!(await Bun.file(path(from)).exists())) continue;
      await mkdir(dirname(path(to)), { recursive: true });
      await rename(path(from), path(to));
    }
  }

  private metaPath(key: string) {
    return join(this.cacheDir, `${key}.json`);
  }

  async readCached(key: string): Promise<Media | null> {
    const f = Bun.file(this.metaPath(key));
    if (!(await f.exists())) return null;
    const media = (await f.json()) as Media;
    return (await Bun.file(media.path).exists()) ? media : null;
  }

  async status(graph: Graph, ids: string[]): Promise<NodeStatus[]> {
    const chainOf = this.chains(graph);
    return Promise.all(ids.map(async (id) => {
      const node = graph.nodes[id]!;
      try {
        const def = this.def(node.type);
        const keys = await chainOf(id);
        if (def.cache === false && keys.length === 1) return { id, type: node.type, cached: true };
        const media = await this.readCached(keys.at(-1)!);
        return media
          ? { id, type: node.type, cached: true, media }
          : { id, type: node.type, cached: false, running: keys.some((k) => inflight.has(k)) };
      } catch {
        return { id, type: node.type, cached: false };
      }
    }));
  }

  /** What would run, and what it would cost. Validates everything; spends nothing. */
  async plan(graph: Graph, targets: string[]): Promise<Plan> {
    const needed = this.check(graph, targets);
    const paramsOf = this.paramsMemo(graph);
    const chainOf = this.chains(graph, paramsOf);
    const plan: Plan = { needed, toRun: [], cached: [], estimate: 0, unknownCost: [] };
    await Promise.all(needed.map(async (id) => {
      const def = this.def(graph.nodes[id]!.type);
      const own = await this.costOf(graph, id, paramsOf, chainOf);
      if (own.made && (def.cache !== false || (await chainOf(id)).length > 1)) {
        plan.cached.push(id);
        return;
      }
      plan.toRun.push(id);
      if (own.unknown) plan.unknownCost.push(id);
      plan.estimate += own.usd;
    }));
    const order = new Map(needed.map((id, i) => [id, i]));
    plan.toRun.sort((a, b) => order.get(a)! - order.get(b)!);
    plan.cached.sort((a, b) => order.get(a)! - order.get(b)!);
    return plan;
  }

  async run(graph: Graph, targets: string[], opts: RunOptions): Promise<RunResult> {
    const log = opts.log ?? console.log;
    await mkdir(this.cacheDir, { recursive: true });
    this.check(graph, targets);
    const paramsOf = this.paramsMemo(graph);
    const chainOf = this.chains(graph, paramsOf);
    const keyOf = async (id: string) => (await chainOf(id)).at(-1)!;
    let spent = 0;
    const results = new Map<string, Promise<Media>>();

    /**
     * One result along a node (what it makes, or one of its edit steps): from the cache, from a run
     * of the same work already going on, or made now and stored under its key.
     */
    const produce = async (id: string, key: string, job: {
      make(ctx: NodeContext): Promise<Media>;
      /** What the ledger and the run times record it under (the edit model for an edit step). */
      as: { type: string; params?: Record<string, unknown> };
      paid: boolean;
      /** The node's params that give exactly this result, for its takes. */
      takeParams: Record<string, unknown>;
      /** The node's final result, noted as its last result (with the params as they ran, when those differ). */
      last?: { expanded?: Record<string, unknown> };
    }): Promise<Media> => {
      const hit = await this.readCached(key);
      if (hit) return hit;
      const running = inflight.get(key);
      if (running) return running;
      const node = graph.nodes[id]!;
      const model = typeof job.as.params?.model === "string" ? job.as.params.model : undefined;

      const work = (async () => {
        await this.clearError(opts.project, id).catch(() => {});
        const tmpFiles: string[] = [];
        let nodeCost = 0;
        const ctx = this.ctx(id, key, job.as, opts, log, tmpFiles, (c) => { spent += c; nodeCost += c; });
        const started = performance.now();
        try {
          const media = await job.make(ctx);
          const finalPath = join(this.cacheDir, `${key}${extname(media.path)}`);
          await rename(media.path, finalPath);
          const seconds = Number(((performance.now() - started) / 1000).toFixed(1));
          const stored: Media = { ...media, path: finalPath, stats: { ...(nodeCost ? { cost: nodeCost } : {}), seconds } };
          // atomic, so the editor (another process) never reads a half-written record
          const metaTmp = `${this.metaPath(key)}.${process.pid}.tmp`;
          await Bun.write(metaTmp, JSON.stringify(stored));
          await rename(metaTmp, this.metaPath(key));
          if (job.last && !opts.variants?.includes(id)) {
            await this.writeLast(opts.project, id, { key, params: node.params ?? {}, inputs: node.inputs ?? {}, media: stored, ...job.last }).catch(() => {});
          }
          if (job.paid) {
            // every paid result, so it can be compared with other takes and picked again later
            const inputKeys = Object.fromEntries(await Promise.all(Object.entries(node.inputs ?? {}).map(async ([name, src]) => [name, await keyOf(src)] as const)));
            await recordTake(this.root, opts.project, id, {
              key, type: node.type, params: job.takeParams, inputs: node.inputs ?? {}, input_keys: inputKeys, media: stored,
              ...(model ? { model } : {}), ...(nodeCost ? { cost: nodeCost } : {}), at: new Date().toISOString(),
            }).catch((e) => log(`[${id}] could not record this take: ${e}`));
          }
          log(`[${id}] done in ${((performance.now() - started) / 1000).toFixed(1)}s`);
          if (job.paid) {
            // how long this model takes, for honest waits next time
            recordDuration(this.root, { project: opts.project, node: id, type: job.as.type, ...(model ? { model } : {}), seconds })
              .catch((e) => log(`[${id}] could not record how long it took: ${e}`));
          }
          return stored;
        } finally {
          await Promise.all(tmpFiles.map((f) => rm(f, { force: true })));
        }
      })();
      inflight.set(key, work);
      try {
        return await work;
      } finally {
        inflight.delete(key);
      }
    };

    // errors already reported, so a failure is reported on the node where it happened, not again on each node after it
    const reported = new WeakSet<Error>();
    const failed = new Set<string>();
    const evaluate = (id: string): Promise<Media> => {
      let p = results.get(id);
      if (p) return p;
      p = (async () => {
        const node = graph.nodes[id]!;
        const def = this.def(node.type);
        const keys = await chainOf(id);
        const full = await paramsOf(id);
        const { base, edits } = splitEdits(full);
        const entries = await Promise.all(
          Object.entries(node.inputs ?? {}).map(async ([name, src]) => [name, await evaluate(src)] as const),
        );
        for (const [name, media] of entries) {
          const want = def.inputs[name]!.kind;
          if (!(Array.isArray(want) ? want : [want]).includes(media.kind)) {
            throw new Error(`[${id}] input "${name}" must be ${want}, got ${media.kind} from "${node.inputs![name]}"`);
          }
        }
        const inputs = Object.fromEntries(entries);
        const runParams = await withConnectedText(def, base, inputs);
        const last = { ...(canonical(full) !== canonical(node.params ?? {}) ? { expanded: full } : {}) };

        // what the node itself makes
        let media: Media;
        if (def.cache === false) media = await def.run(runParams, inputs, this.ctx(id, keys[0]!, node, opts, log, [], (c) => (spent += c)));
        else {
          media = await produce(id, keys[0]!, {
            make: (ctx) => def.run(runParams, inputs, ctx), as: node, paid: !!def.paid,
            takeParams: keepEdits(node.params ?? {}, 0), ...(edits.length ? {} : { last }),
          });
        }
        // then its edits, each from the result before it
        for (let i = 0; i < edits.length; i++) {
          if (media.kind !== "image") throw new Error(`Only pictures can be edited, and this makes a ${media.kind}.`);
          const before = media;
          const step = edits[i]!;
          const editor = this.editor!;
          media = await produce(id, keys[i + 1]!, {
            make: (ctx) => editor.run(step, { image: before }, ctx), as: { type: editor.type, params: step }, paid: !!editor.paid,
            takeParams: keepEdits(node.params ?? {}, i + 1), ...(i === edits.length - 1 ? { last } : {}),
          });
        }
        return media;
      })().then((media) => {
        opts.onNodeDone?.(id, media);
        return media;
      }, async (e) => {
        const err = e instanceof Error ? e : new Error(String(e));
        if (!reported.has(err)) {
          reported.add(err);
          failed.add(id);
          log(`[${id}] failed: ${err.message}`);
          const key = await keyOf(id).catch(() => null);
          if (key) await this.writeError(opts.project, id, { key, message: err.message, at: new Date().toISOString() }).catch(() => {});
          opts.onNodeError?.(id, err.message);
        }
        throw err;
      });
      results.set(id, p);
      return p;
    };

    // allSettled: one failed branch must not hide (or waste) another branch's finished generation
    const settled = await Promise.allSettled(targets.map(async (id) => [id, await evaluate(id)] as const));
    const media: Record<string, Media> = {};
    const errors: Record<string, string> = {};
    settled.forEach((s, i) => {
      if (s.status === "fulfilled") media[s.value[0]] = s.value[1];
      else errors[targets[i]!] = s.reason instanceof Error ? s.reason.message : String(s.reason);
    });
    // a target that failed itself has said so already; one that failed because of a node before it says so here
    for (const [id, e] of Object.entries(errors)) if (!failed.has(id)) log(`error [${id}]: ${e}`);
    return { media, spent, errors };
  }

  /** as: what spending is recorded under (the node, or an edit step with its own model). */
  private ctx(
    id: string, key: string, node: { type: string; params?: Record<string, unknown> }, opts: RunOptions,
    log: (m: string) => void, tmpFiles: string[], onSpend: (usd: number) => void,
  ): NodeContext {
    return {
      tmpPath: (ext) => {
        const p = join(this.cacheDir, `${key}.tmp-${process.pid}-${tmpFiles.length}.${ext}`);
        tmpFiles.push(p);
        return p;
      },
      statePath: (name) => join(this.cacheDir, `${key}.${name}`),
      log: (msg) => log(`[${id}] ${msg}`),
      addCost: (usd) => {
        onSpend(usd);
        const model = typeof node.params?.model === "string" ? node.params.model : undefined;
        recordSpend(this.root, { project: opts.project, node: id, type: node.type, model, cost: usd })
          .catch((e) => log(`[${id}] could not write spend ledger: ${e}`));
      },
    };
  }
}
