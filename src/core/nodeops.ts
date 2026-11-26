import { NODE_ID, type Project } from "./project.ts";

/** Node housekeeping on a loaded project: renaming a node everywhere it is named, and copying one. */

export function checkNewId(p: Project, id: string): void {
  if (!NODE_ID.test(id)) throw new Error(`invalid node id "${id}" (letters, digits, _ and -, starting with a letter)`);
  if (id === "reel") throw new Error(`"reel" is reserved`);
  if (p.graph.nodes[id]) throw new Error(`node "${id}" already exists`);
}

/** A free id like "shot1_img_2" for a copy of `id` (a copy of "shot1_img_2" becomes "shot1_img_3"). */
export function freeNodeId(p: Project, id: string): string {
  const base = id.replace(/_\d+$/, "");
  let n = 2;
  while (p.graph.nodes[`${base}_${n}`] || `${base}_${n}`.length > 64) n++;
  return `${base}_${n}`;
}

/**
 * Renames node `from` to `to` in the project: the node itself (keeping its place in the list),
 * other nodes' inputs, the timeline (clips, overlays, sounds, music), the storyboard's still and
 * clip links, and where it sits on the canvases. Returns what was updated, in words.
 */
export function renameNodeIn(p: Project, from: string, to: string): string[] {
  if (!p.graph.nodes[from]) throw new Error(`node "${from}" not found`);
  if (from === to) throw new Error("That is already its id.");
  checkNewId(p, to);
  const updated: string[] = [];
  p.graph.nodes = Object.fromEntries(Object.entries(p.graph.nodes).map(([k, n]) => [k === from ? to : k, n]));
  for (const [id, n] of Object.entries(p.graph.nodes)) {
    for (const [input, src] of Object.entries(n.inputs ?? {})) {
      if (src !== from) continue;
      n.inputs![input] = to;
      updated.push(`node ${id} (${input})`);
    }
  }
  const tl = p.timeline;
  for (const c of tl.clips) if (c.node === from) { c.node = to; updated.push(`clip ${c.id}`); }
  for (const o of tl.overlays ?? []) if (o.node === from) { o.node = to; updated.push(`overlay ${o.id}`); }
  for (const a of tl.audio ?? []) if (a.node === from) { a.node = to; updated.push(`sound ${a.id}`); }
  if (tl.music?.node === from) { tl.music.node = to; updated.push("music"); }
  for (const s of p.storyboard?.shots ?? []) {
    if (s.still === from) { s.still = to; updated.push(`shot ${s.id} still`); }
    if (s.clip === from) { s.clip = to; updated.push(`shot ${s.id} clip`); }
  }
  const move = <T>(rec: Record<string, T> | undefined) => {
    if (!rec || !(from in rec)) return;
    rec[to] = rec[from]!;
    delete rec[from];
  };
  move(p.ui?.positions);
  for (const placed of Object.values(p.ui?.scenePositions ?? {})) move(placed);
  return updated;
}

/**
 * Adds a copy of node `id` as `newId`: same type, settings and inputs (so it is fed by the same
 * nodes), with `params` merged over the settings (null removes one). scene: the canvas it goes on;
 * by default the original's. Nothing is connected to the copy and nothing runs.
 */
export function duplicateNodeIn(
  p: Project, id: string, newId: string, opts: { params?: Record<string, unknown>; scene?: string | null } = {},
) {
  const node = p.graph.nodes[id];
  if (!node) throw new Error(`node "${id}" not found`);
  checkNewId(p, newId);
  const params: Record<string, unknown> = structuredClone(node.params ?? {});
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    if (v === null) delete params[k];
    else params[k] = v;
  }
  const scene = opts.scene === undefined ? node.scene : opts.scene ?? undefined;
  p.graph.nodes[newId] = { type: node.type, params, inputs: { ...(node.inputs ?? {}) }, ...(scene ? { scene } : {}) };
  // next to the original, a little lower, so both can be seen
  const at = p.ui?.positions?.[id];
  if (at) p.ui = { ...p.ui, positions: { ...p.ui?.positions, [newId]: { x: at.x + 40, y: at.y + 160 } } };
  return p.graph.nodes[newId]!;
}
