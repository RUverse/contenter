import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * How long paid generations take on this machine, per model, so waits can be told honestly
 * ("usually about 4 min") instead of guessed. Every finished paid node adds one line to
 * .cache/durations.jsonl; a model's typical time is the median of its recent runs.
 */

export interface DurationEntry {
  ts: string;
  project: string;
  node: string;
  type: string;
  model?: string;
  seconds: number;
}

const file = (root: string) => join(root, ".cache", "durations.jsonl");

/** A starting guess per kind of node, used until a model has run here. */
const GUESS: Record<string, number> = {
  "image.generate": 25,
  "image.edit": 30,
  "image.describe": 10,
  "video.generate": 180,
  "video.avatar": 180,
  "audio.speech": 15,
  "audio.music": 60,
};
/** Paid nodes of a kind not listed above. */
const GUESS_PAID = 60;
/** Free local work (ffmpeg): a few seconds. */
const GUESS_FREE = 3;
/** How many recent runs of a model count. */
const RECENT = 15;

export async function recordDuration(root: string, entry: Omit<DurationEntry, "ts">): Promise<void> {
  await mkdir(dirname(file(root)), { recursive: true });
  await appendFile(file(root), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

const keyOf = (type: string, model?: string) => `${type}|${model ?? ""}`;

let cache: { root: string; stamp: string; runs: Map<string, number[]> } | null = null;

/** Recent run times per type and model, oldest first. Re-read only when the file changes. */
async function history(root: string): Promise<Map<string, number[]>> {
  const f = Bun.file(file(root));
  if (!(await f.exists())) return new Map();
  const stamp = `${f.size}|${f.lastModified}`;
  if (cache?.root === root && cache.stamp === stamp) return cache.runs;
  const runs = new Map<string, number[]>();
  for (const line of (await f.text()).split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as DurationEntry;
      if (!(e.seconds > 0)) continue;
      const k = keyOf(e.type, e.model);
      runs.set(k, [...(runs.get(k) ?? []), e.seconds]);
    } catch {}
  }
  cache = { root, stamp, runs };
  return runs;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Typical seconds for one run of a node: the median of the model's recent runs here, or a guess
 * for its kind. `runs` says how many runs it is based on (0 = a guess).
 */
export async function typicalSeconds(
  root: string, node: { type: string; params?: Record<string, unknown> }, paid: boolean,
): Promise<{ seconds: number; runs: number }> {
  if (!paid) return { seconds: GUESS_FREE, runs: 0 };
  const model = typeof node.params?.model === "string" ? node.params.model : undefined;
  const recent = (await history(root)).get(keyOf(node.type, model))?.slice(-RECENT) ?? [];
  if (recent.length) return { seconds: Math.round(median(recent)), runs: recent.length };
  return { seconds: GUESS[node.type] ?? GUESS_PAID, runs: 0 };
}

/** "about 20 s", "about 4 min". */
export function aboutTime(seconds: number): string {
  if (seconds < 50) return `about ${Math.max(5, Math.round(seconds / 5) * 5)} s`;
  if (seconds < 90) return "about 1 min";
  return `about ${Math.round(seconds / 60)} min`;
}
