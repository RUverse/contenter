import { getSecret } from "../core/secrets.ts";
import type { VideoDriver, VideoJob } from "./openrouter.ts";

/**
 * fal.ai's queue API (https://fal.ai/docs/documentation/model-apis/inference/queue), used for
 * models OpenRouter doesn't offer, such as MiniMax H3 Max Recast (people in a video replaced by
 * the people in photos). Pay as you go from prepaid credit; fal doesn't say what a request cost,
 * so costs are booked from its published price.
 */

const QUEUE = "https://queue.fal.run";

export const falConnected = () => !!getSecret("FAL_KEY");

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

/**
 * A local file uploaded to fal's storage, as the https link it is served at. Some models only take a
 * public link (H3 Max 3D to Video), and a video is far smaller sent as a file than as base64 in the body.
 */
export async function falUpload(path: string): Promise<string> {
  const f = Bun.file(path);
  const type = f.type.split(";")[0] || "application/octet-stream";
  const name = path.split("/").at(-1) ?? "file";
  const r = await call<{ upload_url: string; file_url: string }>("https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", {
    method: "POST", body: JSON.stringify({ content_type: type, file_name: name }),
  });
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(r.upload_url, { method: "PUT", headers: { "Content-Type": type }, body: f, signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return r.file_url;
    } catch (e) {
      if (attempt >= 2) throw new Error(`Uploading ${name} to fal.ai failed: ${e instanceof Error ? e.message : e}. Nothing was charged; try again.`);
      await Bun.sleep(1500 * 2 ** attempt);
    }
  }
}

interface QueueStatus {
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";
  request_id: string;
  error?: string;
}

/**
 * One fal job as a driver: submit to the endpoint's queue, poll its status, then fetch the result
 * and download the video it names. `cost` is what the job is booked at once it has finished.
 */
export function falVideo(endpoint: string, buildInput: () => Promise<Record<string, unknown>>, cost: () => number | null): VideoDriver {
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
      try {
        await call(at(id));
      } catch (e) {
        return { status: "failed", error: e instanceof Error ? e.message : String(e) };
      }
      const c = cost();
      return { status, ...(c != null ? { cost: Number(c.toFixed(4)) } : {}) };
    },
    async download(id, dest) {
      const r = await call<{ video?: { url?: string } }>(at(id));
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

/** Checks the saved key with fal. Free: asks for the status of a request that doesn't exist. */
export async function testFal(): Promise<string> {
  const res = await fetch(`${QUEUE}/minimax/h3-max/recast/requests/00000000-0000-0000-0000-000000000000/status`, {
    headers: { Authorization: `Key ${key()}` }, signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("fal.ai didn't accept the API key. Check it and paste it again.");
  return "Connected. fal.ai doesn't report the balance here; see fal.ai/dashboard/billing.";
}
