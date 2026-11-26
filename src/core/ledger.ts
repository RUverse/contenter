import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface SpendEntry {
  ts: string;
  project: string;
  node: string;
  type: string;
  model?: string;
  cost: number;
}

const file = (root: string) => join(root, ".cache", "ledger.jsonl");

/** Append-only record of every paid generation. */
export async function recordSpend(root: string, entry: Omit<SpendEntry, "ts">): Promise<void> {
  await mkdir(dirname(file(root)), { recursive: true });
  await appendFile(file(root), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

/** USD spent since local midnight. */
export async function spentToday(root: string): Promise<number> {
  const f = Bun.file(file(root));
  if (!(await f.exists())) return 0;
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  let total = 0;
  for (const line of (await f.text()).split("\n")) {
    if (!line) continue;
    const e = JSON.parse(line) as SpendEntry;
    if (new Date(e.ts) >= midnight) total += e.cost;
  }
  return total;
}

/** USD spent on one project, ever (what its spending cap is measured against). */
export async function spentOnProject(root: string, project: string): Promise<number> {
  const f = Bun.file(file(root));
  if (!(await f.exists())) return 0;
  let total = 0;
  for (const line of (await f.text()).split("\n")) {
    if (!line) continue;
    const e = JSON.parse(line) as SpendEntry;
    if (e.project === project) total += e.cost;
  }
  return total;
}

/** How many recent runs of a model its typical cost is taken from. */
const RECENT_COSTS = 10;
let costCache: { root: string; stamp: string; byModel: Map<string, number[]> } | null = null;

/**
 * What one run of a model usually costs here: the median of its recent runs in the ledger, or null
 * when it hasn't run yet. For models billed by the token, whose price can't be known up front.
 */
export async function typicalCost(root: string, model: string): Promise<number | null> {
  const f = Bun.file(file(root));
  if (!(await f.exists())) return null;
  const stamp = `${f.size}|${f.lastModified}`;
  if (costCache?.root !== root || costCache.stamp !== stamp) {
    const byModel = new Map<string, number[]>();
    for (const line of (await f.text()).split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as SpendEntry;
        if (e.model && e.cost > 0) byModel.set(e.model, [...(byModel.get(e.model) ?? []), e.cost]);
      } catch {}
    }
    costCache = { root, stamp, byModel };
  }
  const recent = costCache.byModel.get(model)?.slice(-RECENT_COSTS);
  if (!recent?.length) return null;
  const s = [...recent].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
