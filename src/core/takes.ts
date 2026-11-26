import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Media } from "./types.ts";

/**
 * One result a paid node made, whatever its settings were at the time: a normal run, a retake
 * ("take" bumped) or a variant run on a copy of the graph (another model, other settings).
 * Kept so a result that was paid for can be compared with others and used again.
 */
export interface TakeRecord {
  /** Cache key of the result. Putting the node back on these settings shows exactly this result. */
  key: string;
  type: string;
  params: Record<string, unknown>;
  /** Input name → id of the node connected there. */
  inputs: Record<string, string>;
  /** Input name → cache key of what came in. Absent for results made before takes were recorded. */
  input_keys?: Record<string, string>;
  media: Media;
  model?: string;
  /** USD spent on it. */
  cost?: number;
  /** When it was made (ISO). */
  at: string;
}

/** .cache/takes/<project>/<node>.jsonl: one line per result, oldest first. (.cache/history is undo.) */
const takesFile = (root: string, project: string, node: string) => join(root, ".cache", "takes", project, `${node}.jsonl`);

export async function recordTake(root: string, project: string, node: string, take: TakeRecord): Promise<void> {
  const path = takesFile(root, project, node);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(take) + "\n");
}

/** Everything recorded for a node, in the order it was written. Unreadable lines are skipped. */
export async function readTakes(root: string, project: string, node: string): Promise<TakeRecord[]> {
  const f = Bun.file(takesFile(root, project, node));
  if (!(await f.exists())) return [];
  const out: TakeRecord[] = [];
  for (const line of (await f.text()).split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TakeRecord);
    } catch {}
  }
  return out;
}
