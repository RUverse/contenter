import { getSecret } from "../core/secrets.ts";
import type { Balance } from "./index.ts";
import type { VideoDriver, VideoJob, VideoModel } from "./openrouter.ts";

/**
 * Kling's own API (https://kling.ai/document-api), used directly instead of through OpenRouter,
 * which doesn't list Kling's models. Billing is prepaid in "units" bought as resource packs that
 * expire, so costs are booked at Kling's list price per second.
 */

const BASE = "https://api-singapore.klingai.com";
const PREFIX = "kling-direct/";

/** Models offered here, with what Kling documents for each. Prices are list prices in USD per second. */
export const KLING_MODELS: VideoModel[] = [
  {
    id: `${PREFIX}kling-4.0-flash`,
    name: "Kling 4.0 Flash",
    provider: "kling",
    supported_resolutions: ["720p"],
    supported_aspect_ratios: ["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"],
    supported_sizes: null,
    supported_durations: Array.from({ length: 18 }, (_, i) => i + 3),
    supported_frame_images: ["first_frame"],
    generate_audio: true,
    always_audio: true,
    max_references: 9,
    seed: false,
    pricing_skus: { duration_seconds_720p: "0.094" },
    allowed_passthrough_parameters: null,
  },
  {
    id: `${PREFIX}kling-2.5-turbo`,
    name: "Kling 2.5 Turbo",
    provider: "kling",
    supported_resolutions: ["720p", "1080p"],
    supported_aspect_ratios: null, // follows the start image
    supported_sizes: null,
    supported_durations: [5, 10],
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: false,
    needs_first_frame: true,
    max_references: 0,
    seed: false,
    pricing_skus: { duration_seconds_720p: "0.042", duration_seconds_1080p: "0.07" },
    allowed_passthrough_parameters: null,
  },
];

const PATHS: Record<string, string> = {
  [`${PREFIX}kling-4.0-flash`]: "/omni-video/kling-4.0-flash",
  [`${PREFIX}kling-2.5-turbo`]: "/image-to-video/kling-2.5-turbo",
};

export const klingConnected = () => !!getSecret("KLING_API_KEY");

/** What Kling's service codes mean for the person waiting. */
function explain(code: number, message: string): string {
  if (code >= 1000 && code <= 1004) return "Kling didn't accept the API key. Check it in Settings.";
  if (code === 1102) return "Your Kling resource pack is used up or has expired. Buy one at kling.ai/dev/pricing.";
  if (code === 1103) return "Your Kling account can't use this model. Packs are sold per model family; check which one you have.";
  if (code === 1301) return `Kling's content filter refused this: ${message}`;
  if (code === 1302 || code === 1303) return "Kling is at your account's limit of jobs at once. Try again when the others have finished.";
  return `Kling: ${message} (code ${code})`;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = getSecret("KLING_API_KEY");
  if (!key) throw new Error("Kling isn't connected. Add its API key in Settings.");
  const read = (init.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...init.headers },
        signal: AbortSignal.timeout(read ? 30_000 : 120_000),
      });
    } catch (e) {
      // reads are safe to repeat; a create request may already have started a paid job
      if (read && attempt < 4) {
        await Bun.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`Kling did not answer${e instanceof Error ? `: ${e.message}` : ""}. Nothing was changed; try again.`);
    }
    const body = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: T } | null;
    if (read && res.status >= 500 && attempt < 4) {
      await Bun.sleep(1000 * 2 ** attempt);
      continue;
    }
    if (!body || body.code !== 0) throw new Error(explain(body?.code ?? res.status, body?.message ?? res.statusText));
    return body.data as T;
  }
}

async function base64(path: string): Promise<string> {
  return Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64");
}

export interface KlingRequest {
  prompt?: string;
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
  /** Local image files. */
  firstFrame?: string;
  lastFrame?: string;
  references: string[];
}

interface Task {
  id: string;
  status: "submitted" | "processing" | "succeeded" | "failed";
  message?: string;
  outputs?: { type: string; url?: string; duration?: string }[];
  usage?: { output_duration?: number | string };
}

const STATUS: Record<Task["status"], VideoJob["status"]> = {
  submitted: "pending", processing: "in_progress", succeeded: "completed", failed: "failed",
};

/**
 * A Kling video job: create the task, poll /tasks, download the result from its (30-day) link.
 * `request` is only called when a new job is submitted, not when one is resumed.
 */
export function klingVideo(
  model: VideoModel, asked: { resolution?: string; duration?: number }, request: () => Promise<KlingRequest>,
): VideoDriver {
  const path = PATHS[model.id];
  if (!path) throw new Error(`${model.id} is not a Kling model this app knows`);
  const perSecond = (res: string) => Number(model.pricing_skus?.[`duration_seconds_${res}`] ?? 0);
  const resolution = asked.resolution ?? model.supported_resolutions![0]!;
  let url: string | undefined;

  const body = async (r: KlingRequest, image: (p: string) => Promise<string>) => {
    const contents: Record<string, unknown>[] = [];
    if (r.prompt?.trim()) contents.push({ type: "prompt", text: r.prompt.trim() });
    const omni = path.startsWith("/omni-video");
    if (r.firstFrame) contents.push({ type: "first_frame", url: await image(r.firstFrame), ...(omni ? { id: "start" } : {}) });
    if (r.lastFrame && !omni) contents.push({ type: "last_frame", url: await image(r.lastFrame) });
    // the prompt can point at a reference by its id: @image_1, @image_2…
    for (const [i, ref] of (omni ? r.references : []).entries()) contents.push({ type: "refer_image", url: await image(ref), id: `image_${i + 1}` });
    const settings: Record<string, unknown> = { resolution };
    if (r.duration) settings.duration = r.duration;
    if (omni && r.aspect_ratio) settings.aspect_ratio = r.aspect_ratio;
    return { contents, settings };
  };

  return {
    async submit() {
      const r = await request();
      const create = async (image: (p: string) => Promise<string>) =>
        call<Task>(path, { method: "POST", body: JSON.stringify(await body(r, image)) });
      try {
        return { id: (await create(base64)).id };
      } catch (e) {
        // the docs say "URL or Base64" without saying which form of Base64; a refused request
        // costs nothing, so a parameter error gets one more try with the other form
        const refused = e instanceof Error && /code 120[01]\)/.test(e.message);
        if (!refused || (!r.firstFrame && !r.references.length)) throw e;
        const dataUrl = async (p: string) => `data:${Bun.file(p).type || "image/png"};base64,${await base64(p)}`;
        return { id: (await create(dataUrl)).id };
      }
    },
    async get(id) {
      const [task] = await call<Task[]>(`/tasks?task_ids=${encodeURIComponent(id)}`);
      if (!task) throw new Error(`Kling no longer knows task ${id}`);
      const video = task.outputs?.find((o) => o.type === "video");
      url = video?.url;
      const status = STATUS[task.status] ?? "in_progress";
      if (status !== "completed") return { status, ...(task.message ? { error: task.message } : {}) };
      // billed on the target length Kling reports; fall back to the clip's real length, then to what was asked for
      const seconds = Number(task.usage?.output_duration) || Number(video?.duration) || asked.duration || 0;
      return { status, cost: Number((perSecond(resolution) * seconds).toFixed(4)) };
    },
    async download(id, dest) {
      if (!url) await this.get(id);
      if (!url) throw new Error("Kling finished the job but gave no video link");
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
          if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
          await Bun.write(dest, await res.arrayBuffer());
          return;
        } catch (e) {
          // the finished video stays at Kling for 30 days, so fetching it again is free
          if (attempt >= 3) throw e;
          await Bun.sleep(1500 * 2 ** attempt);
        }
      }
    },
  };
}

interface Pack {
  resource_pack_name: string;
  remaining_quantity: number;
  invalid_time: number;
  status: string;
}

/** Units left in the resource packs that are still live, and when the first of them expires. Free. */
export async function klingBalance(): Promise<Balance> {
  const now = Date.now();
  const data = await call<{ resource_pack_subscribe_infos?: Pack[] }>(
    `/account/costs?start_time=${now - 365 * 864e5}&end_time=${now + 864e5}`,
  );
  const live = (data.resource_pack_subscribe_infos ?? []).filter((p) => p.status === "online" && p.remaining_quantity > 0);
  if (!live.length) return { amount: 0, unit: "units", note: "No active resource pack. Buy one before generating." };
  const units = live.reduce((s, p) => s + p.remaining_quantity, 0);
  const soonest = Math.min(...live.map((p) => p.invalid_time));
  return {
    amount: Math.round(units), unit: "units", expires_at: soonest,
    note: `${live.length} pack${live.length === 1 ? "" : "s"}; the first expires ${new Date(soonest).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.`,
  };
}

/** Checks the saved key with Kling and says what is left to spend. Free. */
export async function testKling(): Promise<string> {
  const b = await klingBalance();
  if (!b.amount) return "Connected, but there is no active resource pack. Buy one at kling.ai/dev/pricing before generating.";
  return `Connected. About ${b.amount} units left; ${b.note?.replace(/^\d+ packs?; /, "")}`;
}
