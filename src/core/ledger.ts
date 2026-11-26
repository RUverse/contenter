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
