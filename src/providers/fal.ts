import { getSecret } from "../core/secrets.ts";
import type { Balance } from "./index.ts";
import type { VideoDriver, VideoJob, VideoModel } from "./openrouter.ts";

/**
 * fal.ai's queue API (https://fal.ai/docs/documentation/model-apis/inference/queue), used for
 * models OpenRouter doesn't offer, such as MiniMax H3 Max Recast (people in a video replaced by
 * the people in photos), and for HappyWan while fal sells it for less. Pay as you go from prepaid credit; fal doesn't say what a request cost,
 * so costs are booked from its published price.
 */

const QUEUE = "https://queue.fal.run";

export const falConnected = () => !!getSecret("FAL_KEY");

/** HappyWan's list price on fal in USD per second of video; audio and input frames cost nothing extra. */
const HAPPYWAN_PRICE: Record<string, number> = { "480p": 0.05, "720p": 0.1, "1080p": 0.2 };
/** fal's launch offer: HappyWan at half price until 14 January 2027, 00:00 UTC. */
export const HAPPYWAN_OFFER_ENDS = Date.UTC(2027, 0, 14);

/** Video models offered through fal, in the same shape as OpenRouter's so Text → Video can use them. */
export const FAL_VIDEO_MODELS: VideoModel[] = [
  {
    id: "fal/happy-wan",
    name: "HappyWan · fal.ai",
    provider: "fal",
    supported_resolutions: ["480p", "720p", "1080p"],
    default_resolution: "720p",
    supported_aspect_ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    supported_sizes: null,
    supported_durations: Array.from({ length: 44 }, (_, i) => i + 2),
    default_duration: 5,
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: true,
    max_references: 0,
    seed: false,
    // read when asked, so the price goes back up by itself when the offer ends
    get pricing_skus() {
      const share = Date.now() < HAPPYWAN_OFFER_ENDS ? 0.5 : 1;
      return Object.fromEntries(Object.entries(HAPPYWAN_PRICE).map(([res, usd]) => [`duration_seconds_${res}`, String(usd * share)]));
    },
    allowed_passthrough_parameters: null,
  },
];

/** fal's endpoint for a model: one for a clip from words, one for a clip from a start and/or end image. */
const FAL_ENDPOINTS: Record<string, { text: string; image: string }> = {
  "fal/happy-wan": { text: "alibaba/happy-wan/text-to-video", image: "alibaba/happy-wan/image-to-video" },
};

export function falVideoEndpoint(modelId: string, fromImage: boolean): string {
  const e = FAL_ENDPOINTS[modelId];
  if (!e) throw new Error(`${modelId} is not a fal model this app knows`);
  return fromImage ? e.image : e.text;
}

function key(): string {
  const k = getSecret("FAL_KEY");
  if (!k) throw new Error("fal.ai isn't connected. Add its API key in Settings.");
  return k;
}

/** fal's errors come as { detail: string | [{ msg, loc }] }; say them in one line. */
function explain(status: number, body: string): string {
  let msg = body;
  try {
    const j = JSON.parse(body) as { detail?: string | { msg?: string; loc?: string[] }[] };
    if (typeof j.detail === "string") msg = j.detail;
    else if (Array.isArray(j.detail)) msg = j.detail.map((d) => [d.loc?.slice(1).join("."), d.msg].filter(Boolean).join(": ")).join("; ");
  } catch {}
  if (status === 401 || status === 403) return "fal.ai didn't accept the API key. Check it in Settings.";
  if (status === 402 || /balance|credit|locked/i.test(msg)) return `fal.ai: your balance is used up. Top it up at fal.ai/dashboard/billing. (${msg})`;
  return `fal.ai ${status}: ${msg}`;
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const read = (init.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: { Authorization: `Key ${key()}`, "Content-Type": "application/json", ...init.headers },
        signal: AbortSignal.timeout(read ? 30_000 : 300_000),
      });
    } catch (e) {
      // reads are safe to repeat; a submit may already have started a paid job
      if (read && attempt < 4) {
        await Bun.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`fal.ai did not answer${e instanceof Error ? `: ${e.message}` : ""}. Nothing was changed; try again.`);
    }
    if (read && (res.status === 429 || res.status >= 500) && attempt < 4) {
      await Bun.sleep(1000 * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(explain(res.status, text));
    return JSON.parse(text) as T;
  }
}

/** A local file as a data URI, which fal accepts wherever it takes a file URL. */
export async function falFile(path: string): Promise<string> {
  const f = Bun.file(path);
  return `data:${f.type || "application/octet-stream"};base64,${Buffer.from(await f.arrayBuffer()).toString("base64")}`;
}

export interface FalVideoResult {
  video?: { url?: string; duration?: number | null };
  duration?: number | null;
}

interface QueueStatus {
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";
  request_id: string;
  error?: string;
}

/**
 * One fal job as a driver: submit to the endpoint's queue, poll its status, then fetch the result
 * and download the video it names. `cost` is what the job is booked at once it has finished, given
 * the result (which says how long the clip came out).
 */
export function falVideo(
  endpoint: string, buildInput: () => Promise<Record<string, unknown>>, cost: (result: FalVideoResult) => number | null,
): VideoDriver {
  // the job is saved as the result address fal answers the submit with (where status and result live)
  const at = (id: string) => (id.startsWith("https://") ? id : `${QUEUE}/${endpoint}/requests/${encodeURIComponent(id)}`);
  return {
    async submit() {
      const r = await call<{ request_id: string; response_url?: string }>(`${QUEUE}/${endpoint}`, {
        method: "POST", body: JSON.stringify(await buildInput()),
      });
      return { id: r.response_url ?? r.request_id };
    },
    async get(id) {
      let s: QueueStatus;
      try {
        s = await call<QueueStatus>(`${at(id)}/status`);
      } catch (e) {
        return { status: "failed", error: e instanceof Error ? e.message : String(e) };
      }
      const status: VideoJob["status"] = s.status === "COMPLETED" ? "completed" : s.status === "IN_PROGRESS" ? "in_progress" : "pending";
      if (status !== "completed") return { status };
      // COMPLETED also covers a request that failed: the result says which
      let result: FalVideoResult;
      try {
        result = await call<FalVideoResult>(at(id));
      } catch (e) {
        return { status: "failed", error: e instanceof Error ? e.message : String(e) };
      }
      const c = cost(result);
      return { status, ...(c != null ? { cost: Number(c.toFixed(4)) } : {}) };
    },
    async download(id, dest) {
      const r = await call<FalVideoResult>(at(id));
      const url = r.video?.url;
      if (!url) throw new Error("fal.ai finished the job but gave no video link");
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
          if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
          await Bun.write(dest, await res.arrayBuffer());
          return;
        } catch (e) {
          // the result stays on fal's storage, so fetching it again is free
          if (attempt >= 3) throw e;
          await Bun.sleep(1500 * 2 ** attempt);
        }
      }
    },
  };
}

/** Thrown when a provider has a balance but this key may not read it. */
export class BalanceHidden extends Error {}

/**
 * Credit left on the account (fal's Platform API). Free. Only keys made with the Billing, Read-only
 * or Full preset may read it; an ordinary API key gets 403.
 */
export async function falBalance(): Promise<Balance> {
  const res = await fetch("https://api.fal.ai/v1/account/billing?expand=credits", {
    headers: { Authorization: `Key ${key()}` }, signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401) throw new Error("fal.ai didn't accept the API key. Check it in Settings.");
  if (res.status === 403) {
    throw new BalanceHidden("This key can't read the balance. fal shows it only to keys made with the Billing, Read-only or Full preset; see fal.ai/dashboard/billing.");
  }
  if (!res.ok) throw new Error(`fal.ai ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as { credits?: { current_balance?: number; currency?: string } };
  const left = j.credits?.current_balance;
  if (typeof left !== "number") throw new Error("fal.ai didn't say the balance");
  const usd = (j.credits?.currency ?? "USD") === "USD";
  return { amount: Number(left.toFixed(2)), unit: usd ? "usd" : "credits", ...(usd ? { usd: Number(left.toFixed(2)) } : { note: `in ${j.credits?.currency}` }) };
}

/** Checks the saved key with fal. Free: asks for the status of a request that doesn't exist, then for the balance if the key may read it. */
export async function testFal(): Promise<string> {
  const res = await fetch(`${QUEUE}/minimax/h3-max/recast/requests/00000000-0000-0000-0000-000000000000/status`, {
    headers: { Authorization: `Key ${key()}` }, signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("fal.ai didn't accept the API key. Check it and paste it again.");
  const balance = await falBalance().catch(() => null);
  return balance
    ? `Connected. $${balance.amount.toFixed(2)} of credit left.`
    : "Connected. This key can't read the balance (fal shows it only to Billing, Read-only or Full keys); see fal.ai/dashboard/billing.";
}
