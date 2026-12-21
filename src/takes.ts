/**
 * Takes: several versions of one node side by side. Every result a paid node makes is recorded
 * (src/core/takes.ts); variants (more tries, another model, other settings) run on a copy of the
 * graph, so the node's saved settings and what it shows don't change until a take is picked.
 * Picking puts the node on that take's settings, and since the result is cached it is free.
 */
import { constants, copyFile, mkdir, rm, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { canonical, type Plan } from "./core/engine.ts";
import { loadProject, type Project } from "./core/project.ts";
import { readTakes, recordTake, type TakeRecord } from "./core/takes.ts";
import { splitEdits, takeOf, withModel, withTake } from "./core/edits.ts";
import type { Graph, GraphNode, Media } from "./core/types.ts";
import { registry } from "./nodes/index.ts";
import type { RunState, SpendGuard, Studio } from "./app.ts";

/** One version to try: the node's saved settings with some of them changed. Nothing is saved to the node. */
export interface TakeVariant {
  /** The node's "take" setting: same settings, another try. */
  take?: number;
  model?: string;
  /** Any other settings; null removes one. */
  params?: Record<string, unknown>;
}

export interface TakesRequest {
  /** Settings to try. Default: one, the node's saved settings. */
  variants?: TakeVariant[];
  /** New tries of each variant; the take number is chosen so each one is a new result. */
  count?: number;
}

/** What the Studio lends this module: its spending rules and its list of runs. */
export interface TakesHooks {
  /** Price cap, daily budget and the project's spending cap. */
  enforce(plan: Plan, guard: SpendGuard, p: Project): Promise<void>;
  checkStoryboard(p: Project, plan: Plan): Promise<void>;
  /** Registers a run so get_run, the editor and the daily budget see it. */
  track(run: RunState): void;
  emit(run: RunState): void;
}

/** Most takes one request may make, so a typo can't start forty paid generations. */
export const MAX_TAKES = 8;

/** Why a take can't be picked: made from other inputs than the node has now, or by an older version of the node. */
export type TakeMismatch = "inputs" | "version";

interface Row extends TakeRecord {
  /** 1 = the first take this node made. */
  n: number;
  current: boolean;
  fits: boolean;
  why?: TakeMismatch;
}

interface Making { key: string; model?: string; take?: number; started: number }

const usd = (n: number) => `$${n.toFixed(3)}`;
const short = (key: string) => key.slice(0, 12);

/** The graph with one node's settings replaced (a shallow copy: nothing else is touched). */
const withParams = (g: Graph, id: string, params: Record<string, unknown>): Graph =>
  ({ nodes: { ...g.nodes, [id]: { ...g.nodes[id]!, params } } });

/**
 * The node's saved settings with a variant's changes on top. take 0 is the same as no take. On an
 * edited picture, the take and the model are the last edit's: another try of the edit, not of the
 * picture under it.
 */
function merge(base: Record<string, unknown>, v: TakeVariant): Record<string, unknown> {
  let out: Record<string, unknown> = { ...base };
  for (const [k, val] of Object.entries(v.params ?? {})) {
    if (val === null) delete out[k];
    else out[k] = val;
  }
  if (v.model !== undefined) out = withModel(out, v.model);
  if (v.take !== undefined) out = withTake(out, v.take);
  return out;
}

/** Settings that differ between two param sets (ignoring "take", which is what makes a retake a retake). */
function differs(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => k !== "take" && canonical(a[k] ?? null) !== canonical(b[k] ?? null)).sort();
}

const outputInfo = (root: string, m: Media) => ({
  file: relative(root, m.path), kind: m.kind, width: m.width, height: m.height,
  ...(m.duration ? { duration: Number(m.duration.toFixed(2)) } : {}),
  ...(m.hasAudio ? { audio: true } : {}),
  ...(m.text !== undefined ? { text: m.text } : {}),
  ...(m.stats ? { stats: m.stats } : {}),
});

async function inputKeys(node: GraphNode, keyOf: (id: string) => Promise<string>): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all(Object.entries(node.inputs ?? {}).map(async ([name, src]) => [name, await keyOf(src)] as const)));
}

export class Takes {
  /** Takes being made right now, per "project/node", so the editor can show them coming (also after a reload). */
  private making = new Map<string, Making[]>();
  /** Results from before takes were recorded that have been added to the record already (this process). */
  private noted = new Set<string>();

  constructor(private readonly studio: Studio, private readonly hooks: TakesHooks) {}

  private get engine() {
    return this.studio.engine;
  }

  private get root() {
    return this.studio.root;
  }

  /**
   * Everything a node has made, oldest first, numbered. Results from before takes were recorded
   * (the one it shows now, the last one it made) are added to the record the first time they
   * are seen, so their number stays the same afterwards. Takes whose file is gone are left out.
   */
  private async records(p: Project, id: string, keyOf: (id: string) => Promise<string>, current?: Media): Promise<(TakeRecord & { n: number })[]> {
    const node = p.graph.nodes[id]!;
    const list = (await readTakes(this.root, p.name, id)).filter((r) => r.type === node.type);
    const known = new Set(list.map((r) => r.key));
    const extra: Omit<TakeRecord, "at">[] = [];
    const model = (params: Record<string, unknown>) => (typeof params.model === "string" ? { model: params.model } : {});
    if (current) {
      const key = await keyOf(id).catch(() => null);
      if (key && !known.has(key)) {
        extra.push({
          key, type: node.type, params: node.params ?? {}, inputs: node.inputs ?? {}, input_keys: await inputKeys(node, keyOf).catch(() => undefined),
          media: current, ...model(node.params ?? {}), ...(current.stats?.cost ? { cost: current.stats.cost } : {}),
        });
      }
    }
    const last = await this.engine.readLast(p.name, id);
    if (last && !known.has(last.key) && !extra.some((e) => e.key === last.key) && last.params && typeof last.params === "object") {
      extra.push({
        key: last.key, type: node.type, params: last.params, inputs: last.inputs ?? {}, media: last.media,
        ...model(last.params), ...(last.media.stats?.cost ? { cost: last.media.stats.cost } : {}),
      });
    }
    for (const e of extra) {
      const at = await stat(e.media.path).then((s) => new Date(s.mtimeMs).toISOString(), () => new Date().toISOString());
      const rec: TakeRecord = { ...e, at };
      list.push(rec);
      const tag = `${p.name}/${id}/${e.key}`;
      if (!this.noted.has(tag)) {
        this.noted.add(tag);
        await recordTake(this.root, p.name, id, rec).catch(() => {});
      }
    }
    // one entry per result (a result can be recorded twice, e.g. by two processes); first one wins
    const seen = new Set<string>();
    const unique = list.filter((r) => !seen.has(r.key) && !!seen.add(r.key))
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((r, i) => ({ ...r, n: i + 1 }));
    const exists = await Promise.all(unique.map((r) => Bun.file(r.media.path).exists()));
    return unique.filter((_, i) => exists[i]);
  }

  /** Each take with whether it is the one shown now, and whether it can be picked with what feeds the node now. */
  private async rows(p: Project, id: string): Promise<Row[]> {
    const node = p.graph.nodes[id]!;
    const keyOf = this.engine.keys(p.graph);
    const [status] = await this.engine.status(p.graph, [id]);
    const records = await this.records(p, id, keyOf, status?.media);
    const nowKey = await keyOf(id).catch(() => null);
    const nowInputs = await inputKeys(node, keyOf).catch(() => null);
    return Promise.all(records.map(async (r) => {
      // the key this take's settings give with what is connected now: the same key means picking it shows exactly this result
      const key = await this.engine.keys(withParams(p.graph, id, r.params))(id).catch(() => null);
      const fits = key === r.key;
      const why: TakeMismatch | undefined = fits ? undefined
        : !r.input_keys || !nowInputs || canonical(r.input_keys) !== canonical(nowInputs) ? "inputs" : "version";
      return { ...r, current: r.key === nowKey, fits, ...(why ? { why } : {}) };
    }));
  }

  private async load(project: string, id: string) {
    const p = await loadProject(this.root, project);
    const node = p.graph.nodes[id];
    if (!node) throw new Error(`node "${id}" not found`);
    if (!registry[node.type]?.paid) throw new Error(`"${id}" is a ${node.type} node, which is free; takes are for nodes that generate (paid).`);
    return { p, node };
  }

  /** How many takes a node has, for its card. 0 for free nodes. */
  async count(p: Project, id: string, current?: Media): Promise<number> {
    const node = p.graph.nodes[id];
    if (!node || !registry[node.type]?.paid) return 0;
    return (await this.records(p, id, this.engine.keys(p.graph), current).catch(() => [])).length;
  }

  /** Every take of a node, newest first, and the ones being made right now. */
  async list(project: string, id: string) {
    const { p, node } = await this.load(project, id);
    const rows = await this.rows(p, id);
    const now = node.params ?? {};
    const making = (this.making.get(`${project}/${id}`) ?? []).map((m) => ({
      key: short(m.key), ...(m.model ? { model: m.model } : {}), ...(m.take ? { take: m.take } : {}),
      since_s: Math.round((Date.now() - m.started) / 1000),
    }));
    return {
      node: id,
      type: node.type,
      current_take: rows.find((r) => r.current)?.n ?? null,
      takes: rows.slice().reverse().map((r) => ({
        n: r.n,
        key: short(r.key),
        current: r.current,
        can_pick: r.fits && !r.current,
        ...(r.why ? { why_not: r.why } : {}),
        ...(r.model ? { model: r.model } : {}),
        ...(typeof r.params.take === "number" ? { take: r.params.take } : {}),
        ...(r.cost ? { cost_usd: Number(r.cost.toFixed(4)) } : {}),
        made_at: r.at,
        differs_from_current: differs(r.params, now),
        params: r.params,
        output: outputInfo(this.root, r.media),
      })),
      making,
    };
  }

  /**
   * Works out the settings of each take to make, and what making them would run and cost. A
   * variant that was made before is not made again (it costs nothing and is already a take).
   */
  private async prepare(project: string, id: string, req: TakesRequest) {
    const { p, node } = await this.load(project, id);
    const asked = req.variants?.length ? req.variants : [{}];
    const count = req.count;
    if (count !== undefined && (!Number.isInteger(count) || count < 1)) throw new Error("count must be a whole number, 1 or more");
    const total = asked.length * (count ?? 1);
    if (total > MAX_TAKES) throw new Error(`At most ${MAX_TAKES} takes at a time (this asks for ${total}).`);
    const keyFor = (params: Record<string, unknown>) => this.engine.keys(withParams(p.graph, id, params))(id);

    const variants: { params: Record<string, unknown>; key: string }[] = [];
    const seen = new Set<string>();
    for (const v of asked) {
      const base = merge(node.params ?? {}, v);
      if (count === undefined) {
        const key = await keyFor(base);
        if (!seen.has(key)) {
          seen.add(key);
          variants.push({ params: base, key });
        }
        continue;
      }
      // new tries: the next take numbers that haven't been made yet
      let take = takeOf(base);
      for (let made = 0, guard = 0; made < count && guard < 1000; guard++) {
        const params = withTake(base, ++take);
        const key = await keyFor(params);
        if (seen.has(key) || (await this.engine.readCached(key))) continue;
        seen.add(key);
        variants.push({ params, key });
        made++;
      }
    }

    // plan them together, so what they share upstream is counted (and made) once
    const combined: Graph = { nodes: { ...p.graph.nodes } };
    const ids = variants.map((v, i) => {
      const vid = `${id}~${i + 1}`;
      combined.nodes[vid] = { ...node, params: v.params };
      return vid;
    });
    let raw: Plan;
    try {
      raw = await this.engine.plan(combined, ids);
    } catch (e) {
      throw new Error(String(e instanceof Error ? e.message : e).replace(new RegExp(`\\[${id}~(\\d+)\\]`, "g"), (_, i) => `[${id}, take to try ${i}]`));
    }
    const real = (x: string) => (ids.includes(x) ? id : x);
    const plan: Plan = {
      needed: [...new Set(raw.needed.map(real))],
      toRun: [...new Set(raw.toRun.map(real))],
      cached: [...new Set(raw.cached.filter((x) => !ids.includes(x)))],
      estimate: raw.estimate,
      unknownCost: [...new Set(raw.unknownCost.map(real))],
    };
    const def = registry[node.type]!;
    const now = node.params ?? {};
    const rows = await Promise.all(variants.map(async (v, i) => {
      const made = raw.cached.includes(ids[i]!);
      // an edited picture's take is a new try of its last edit
      const last = splitEdits(v.params).edits.at(-1);
      const cost = made ? 0 : last
        ? await Promise.resolve(this.engine.editor?.estimateCost?.(last) ?? null).catch(() => null)
        : await Promise.resolve(def.estimateCost?.(v.params) ?? null).catch(() => null);
      return {
        ...v, made, cost,
        summary: {
          key: short(v.key), ...(typeof (last?.model ?? v.params.model) === "string" ? { model: (last?.model ?? v.params.model) as string } : {}),
          ...(takeOf(v.params) ? { take: takeOf(v.params) } : {}),
          differs_from_current: differs(v.params, now), already_made: made, cost_usd: cost,
        },
      };
    }));
    return { p, node, plan, variants: rows };
  }

  /** What making these takes would run and cost. Spends nothing. */
  async estimate(project: string, id: string, req: TakesRequest) {
    const { plan, variants } = await this.prepare(project, id, req);
    return {
      node: id,
      variants: variants.map((v) => v.summary),
      will_run: plan.toRun,
      cached: plan.cached,
      estimated_cost_usd: Number(plan.estimate.toFixed(3)),
      ...(plan.unknownCost.length ? { unknown_cost_nodes: plan.unknownCost } : {}),
      budget: await this.studio.budget(),
    };
  }

  /**
   * Makes the takes in parallel, each on its own copy of the graph, under the same rules as any
   * run (price cap, daily budget, and for the agent the storyboard). The node's saved settings
   * and what it shows stay as they are; the new takes appear in its list.
   */
  async start(project: string, id: string, req: TakesRequest, guard: SpendGuard, log?: (m: string) => void): Promise<RunState> {
    const { p, plan, variants } = await this.prepare(project, id, req);
    await this.hooks.enforce(plan, guard, p);
    if (guard !== "unlimited" && guard.storyboard) await this.hooks.checkStoryboard(p, plan);

    const run: RunState = {
      id: `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      project, kind: "nodes", targets: [id], status: "running", startedAt: Date.now(),
      estimate: plan.estimate, expectedSeconds: 0, spent: 0, outputs: {}, errors: {}, failures: {}, warnings: [],
      log: [], promise: Promise.resolve(),
    };
    const say = (m: string) => {
      run.log.push(m);
      log?.(m);
      this.hooks.emit(run);
    };
    const fresh = variants.filter((v) => !v.made);
    say(`takes of ${id}: ${fresh.length} to make, ${variants.length - fresh.length} made before, est. ${usd(plan.estimate)}`);
    const tag = `${project}/${id}`;
    const making = fresh.map((v) => {
      const model = splitEdits(v.params).edits.at(-1)?.model ?? v.params.model;
      const take = takeOf(v.params);
      return { key: v.key, started: Date.now(), ...(typeof model === "string" ? { model } : {}), ...(take ? { take } : {}) };
    });
    this.making.set(tag, [...(this.making.get(tag) ?? []), ...making]);

    run.promise = (async () => {
      try {
        await Promise.all(variants.map(async (v) => {
          const label = `${id}#${short(v.key)}`;
          try {
            const res = await this.engine.run(withParams(p.graph, id, v.params), [id], { project, log: say, variants: [id] });
            run.spent += res.spent;
            const m = res.media[id];
            if (m) run.outputs[label] = outputInfo(this.root, m);
            if (res.errors[id]) run.errors[label] = res.errors[id]!;
          } catch (e) {
            run.errors[label] = e instanceof Error ? e.message : String(e);
          } finally {
            const left = (this.making.get(tag) ?? []).filter((m) => m.key !== v.key);
            if (left.length) this.making.set(tag, left);
            else this.making.delete(tag);
          }
        }));
        run.status = Object.keys(run.errors).length ? "failed" : "done";
      } catch (e) {
        run.errors.run = e instanceof Error ? e.message : String(e);
        run.status = "failed";
      } finally {
        run.finishedAt = Date.now();
        say(`${run.status}; spent ${usd(run.spent)}`);
      }
      this.hooks.emit(run);
    })();
    this.hooks.track(run);
    return run;
  }

  /**
   * Uses a take: the node gets that take's settings. Its result is cached, so this is free and
   * immediate, and everything after the node follows as with any change (undo works as usual).
   * take: its number (n) or its key (the first 6+ characters are enough).
   */
  async pick(project: string, id: string, take: string | number) {
    const { p } = await this.load(project, id);
    const rows = await this.rows(p, id);
    const want = String(take).trim();
    let row: Row | undefined;
    if (/^\d+$/.test(want) && want.length < 6) row = rows.find((r) => r.n === Number(want));
    else {
      if (want.length < 6) throw new Error(`take "${want}": give its number or at least 6 characters of its key`);
      const hits = rows.filter((r) => r.key.startsWith(want));
      if (hits.length > 1) throw new Error(`take "${want}" matches ${hits.length} takes; give more of its key`);
      row = hits[0];
    }
    if (!row) throw new Error(`no take "${want}" for "${id}" (takes: ${rows.map((r) => r.n).join(", ") || "none"})`);
    if (row.current) return { node: id, picked: row.n, key: short(row.key), changed: false, message: `Take ${row.n} is already the one in use.` };
    if (!row.fits) {
      throw new Error(row.why === "version"
        ? `Take ${row.n} was made by an older version of this node, so it can't be used now. Make a new take instead.`
        : `Take ${row.n} was made from an earlier version of what feeds "${id}", so it can't be used now. Make a new take instead.`);
    }
    const [status] = await this.engine.status(p.graph, [id]);
    if (status?.running) throw new Error(`"${id}" is generating. Pick a take once it has finished.`);
    await this.studio.updateNode(project, id, { params: row.params, replaceParams: true });
    // the node's file in output/ follows, as it does after a run
    const dest = join(this.root, "output", project, `${id}${extname(row.media.path)}`);
    await mkdir(join(this.root, "output", project), { recursive: true });
    await rm(dest, { force: true });
    await copyFile(row.media.path, dest, constants.COPYFILE_FICLONE).catch(() => {});
    return { node: id, picked: row.n, key: short(row.key), changed: true, output: { ...outputInfo(this.root, row.media), file: relative(this.root, dest) } };
  }
}
