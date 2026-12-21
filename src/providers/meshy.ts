import { getSecret } from "../core/secrets.ts";
import type { Balance } from "./index.ts";

/**
 * Meshy's API (https://docs.meshy.ai/en/api), for 3D models: one picture of an object or a
 * person, or up to four from different sides, in; a textured 3D model (GLB) out, with pictures of
 * it from the front, right, back and left. Billed in credits from a Meshy plan (the API needs Pro
 * or higher) or from credit packs; a finished task says how many it used.
 */

const BASE = "https://api.meshy.ai/openapi/v1";

/** What a credit costs on the Pro plan, monthly ($20 for 1,000 credits); yearly plans and packs are cheaper. */
export const USD_PER_CREDIT = 0.02;

export const meshyConnected = () => !!getSecret("MESHY_API_KEY");

function key(): string {
  const k = getSecret("MESHY_API_KEY");
  if (!k) throw new Error("Meshy isn't connected. Add its API key in Settings.");
  return k;
}

/** Meshy's errors come as { message }; say them in one line, with what to do. */
function explain(status: number, body: string): string {
  let msg = body.trim().slice(0, 400);
  try {
    const j = JSON.parse(body) as { message?: string };
    if (j.message) msg = j.message;
  } catch {}
  if (status === 401) return "Meshy didn't accept the API key. Check it in Settings.";
  if (status === 402) {
    return /plan|upgrade|free/i.test(msg)
      ? "Meshy's API needs a Pro plan or higher. Upgrade at meshy.ai/settings/subscription."
      : `Meshy: not enough credits for this. Top up at meshy.ai/settings/subscription. (${msg})`;
  }
  if (status === 403) return `Meshy's moderation refused a picture or the words: ${msg}`;
  if (status === 429) return "Meshy says too many requests at once. Wait a minute and try again.";
  return `Meshy ${status}: ${msg}`;
}

export async function meshyCall<T>(path: string, init: RequestInit = {}): Promise<T> {
  const read = (init.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json", ...init.headers },
        signal: AbortSignal.timeout(read ? 30_000 : 120_000),
      });
    } catch (e) {
      // reads are safe to repeat; a create may already have started a paid task
      if (read && attempt < 4) {
        await Bun.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`Meshy did not answer${e instanceof Error ? `: ${e.message}` : ""}. Nothing was changed; try again.`);
    }
    if (read && (res.status === 429 || res.status >= 500) && attempt < 4) {
      await Bun.sleep(1000 * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(explain(res.status, text));
    return (text ? JSON.parse(text) : {}) as T;
  }
}

/** A Meshy task as its Get endpoint returns it (the fields used here). */
export interface MeshyTask {
  id: string;
  status: "PENDING" | "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "CANCELED";
  progress?: number;
  model_urls?: Record<string, string | undefined>;
  thumbnail_url?: string;
  thumbnail_urls?: Partial<Record<"front" | "right" | "back" | "left", string>>;
  task_error?: { message?: string } | null;
  consumed_credits?: number;
}

/** Starts a task on one of Meshy's endpoints (e.g. "image-to-3d") and gives its id. Paid. */
export async function meshyCreate(endpoint: string, body: Record<string, unknown>): Promise<string> {
  const r = await meshyCall<{ result: string }>(`/${endpoint}`, { method: "POST", body: JSON.stringify(body) });
  if (!r.result) throw new Error("Meshy accepted the request but gave no task id");
  return r.result;
}

export const meshyTask = (endpoint: string, id: string) => meshyCall<MeshyTask>(`/${endpoint}/${encodeURIComponent(id)}`);

/** Downloads one of a finished task's files (they stay on Meshy's storage for a while, so trying again is free). */
export async function meshyDownload(url: string, dest: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      await Bun.write(dest, await res.arrayBuffer());
      return;
    } catch (e) {
      if (attempt >= 3) throw e;
      await Bun.sleep(1500 * 2 ** attempt);
    }
  }
}

/** A local picture as a data URI, which Meshy takes wherever it takes an image URL. */
export async function meshyImage(path: string): Promise<string> {
  const f = Bun.file(path);
  return `data:${f.type || "image/png"};base64,${Buffer.from(await f.arrayBuffer()).toString("base64")}`;
}

interface MeshyCredits {
  balance: number;
  monthly_credits?: number;
  permanent_credits?: number;
  monthly_resets_at?: number | null;
}

/** The account's credits, and how many of them lapse at the next monthly refresh. Free. */
export async function meshyBalance(): Promise<Balance> {
  const b = await meshyCall<MeshyCredits>("/balance");
  const resets = b.monthly_resets_at ? new Date(b.monthly_resets_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : null;
  return {
    amount: b.balance, unit: "credits", usd: Number((b.balance * USD_PER_CREDIT).toFixed(2)),
    ...(b.monthly_resets_at ? { expires_at: b.monthly_resets_at } : {}),
    ...(b.monthly_credits && resets ? { note: `${b.monthly_credits.toLocaleString("en-US")} of them are this month's and lapse on ${resets}.` } : {}),
  };
}

/** Checks the saved key with Meshy and says what is left. Free. */
export async function testMeshy(): Promise<string> {
  const b = await meshyBalance();
  return `Connected. ${b.amount.toLocaleString("en-US")} credits left (about $${b.usd!.toFixed(2)} at the Pro plan's rate).`;
}
