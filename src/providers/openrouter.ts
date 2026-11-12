import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const BASE = "https://openrouter.ai/api/v1";
const MODELS_TTL_MS = 6 * 60 * 60 * 1000;

export interface VideoModel {
  id: string;
  name: string;
  supported_resolutions: string[] | null;
  supported_aspect_ratios: string[] | null;
  supported_sizes: string[] | null;
  supported_durations: number[] | null;
  supported_frame_images: string[] | null;
  generate_audio: boolean | null;
  seed: boolean | null;
  pricing_skus: Record<string, string> | null;
  allowed_passthrough_parameters: string[] | null;
}

export interface VideoJob {
  id: string;
  status: "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "expired";
  polling_url?: string;
  unsigned_urls?: string[];
  error?: string;
  usage?: { cost?: number };
}

function apiKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set (put it in .env)");
  return key;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json", ...init.headers },
    });
    // 429 and gateway hiccups are retried; everything else surfaces the API's own message
    if ((res.status === 429 || res.status >= 502) && attempt < 4) {
      await Bun.sleep(1000 * 2 ** attempt);
      continue;
    }
    if (!res.ok) {
      const body = await res.text();
      let msg = body;
      try { msg = JSON.parse(body).error?.message ?? body; } catch {}
      throw new Error(`OpenRouter ${res.status}: ${msg}`);
    }
    return (await res.json()) as T;
  }
}

let modelsMemo: Promise<VideoModel[]> | undefined;

/** Video model capabilities, cached on disk for a few hours (the list is public and rarely changes). */
export function videoModels(cacheRoot = ".cache"): Promise<VideoModel[]> {
  modelsMemo ??= (async () => {
    const file = join(cacheRoot, "meta", "video-models.json");
    const f = Bun.file(file);
    if ((await f.exists()) && Date.now() - f.lastModified < MODELS_TTL_MS) return (await f.json()) as VideoModel[];
    const res = await fetch(`${BASE}/videos/models`);
    if (!res.ok) throw new Error(`Could not list video models: HTTP ${res.status}`);
    const body = (await res.json()) as { data: VideoModel[] };
    await mkdir(dirname(file), { recursive: true });
    await Bun.write(file, JSON.stringify(body.data));
    return body.data;
  })();
  return modelsMemo;
}

export async function videoModel(id: string): Promise<VideoModel> {
  const m = (await videoModels()).find((x) => x.id === id);
  if (!m) throw new Error(`Unknown video model "${id}". Run \`bun run models\` to list them.`);
  return m;
}

/** Output pixels per resolution tier (pixel count is ~constant across aspect ratios within a tier). */
const TIER_PIXELS: Record<string, number> = {
  "480p": 854 * 480, "720p": 1280 * 720, "1080p": 1920 * 1080, "2k": 2560 * 1440, "4k": 3840 * 2160,
};

/**
 * Token-priced models (Seedance) bill video tokens = width * height * fps * seconds / 1024.
 * Assumes 24 fps; this matches OpenRouter's own "from $X/second" figure for Seedance.
 */
function tokenPricePerSecond(m: VideoModel, resolution: string | undefined, audio: boolean | undefined): number | null {
  const skus = m.pricing_skus ?? {};
  const res = (resolution ?? m.supported_resolutions?.[0])?.toLowerCase();
  const pixels = res ? TIER_PIXELS[res] : undefined;
  if (!pixels) return null;
  const perToken = Number(skus[`video_tokens_${res}`] ?? (audio ? undefined : skus.video_tokens_without_audio) ?? skus.video_tokens);
  if (!perToken) return null;
  return (pixels * 24 / 1024) * perToken;
}

/**
 * Best-effort per-second price from the model's SKU table. SKU names differ per provider
 * (cents_per_video_output_second_720p, duration_seconds_without_audio_720p, video_tokens, ...);
 * returns null when nothing matches.
 */
export function pricePerSecond(m: VideoModel, resolution: string | undefined, audio: boolean | undefined, i2v: boolean): number | null {
  const skus = Object.entries(m.pricing_skus ?? {}).filter(([k]) =>
    /second/.test(k) && !/(reference|long|continuation|megapixel|minimum)/.test(k));
  if (!skus.length) return tokenPricePerSecond(m, resolution, audio);
  const resOf = (k: string) => k.match(/(\d+p|2k|4k)$/i)?.[1]?.toLowerCase();
  const score = ([k]: [string, string]) => {
    let s = 0;
    const r = resOf(k);
    if (r) s += r === resolution?.toLowerCase() ? 4 : -100;
    if (/without_audio/.test(k)) s += audio ? -100 : 2;
    else if (/with_audio/.test(k)) s += audio ? 2 : -100;
    if (/^text_to_video/.test(k)) s += i2v ? -100 : 1;
    if (/^image_to_video/.test(k)) s += i2v ? 1 : -100;
    return s;
  };
  const [best] = skus.sort((a, b) => score(b) - score(a));
  if (!best || score(best) < 0) return null;
  const value = Number(best[1]);
  return best[0].startsWith("cents_") ? value / 100 : value;
}

export async function submitVideo(body: Record<string, unknown>): Promise<VideoJob> {
  return api<VideoJob>("/videos", { method: "POST", body: JSON.stringify(body) });
}

export async function getVideoJob(id: string): Promise<VideoJob> {
  return api<VideoJob>(`/videos/${encodeURIComponent(id)}`);
}

export async function downloadVideo(id: string, dest: string, index = 0): Promise<void> {
  const res = await fetch(`${BASE}/videos/${encodeURIComponent(id)}/content?index=${index}`, {
    headers: { Authorization: `Bearer ${apiKey()}` },
  });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} ${await res.text()}`);
  await Bun.write(dest, res);
}

// ---------------------------------------------------------------- images

export type ParamSpec =
  | { type: "enum"; values: string[] }
  | { type: "range"; min: number; max: number }
  | { type: "boolean" };

export interface ImageModel {
  id: string;
  name: string;
  architecture: { input_modalities: string[]; output_modalities: string[] };
  supported_parameters: Record<string, ParamSpec>;
}

interface ImageEndpoint {
  provider_name: string;
  pricing: { billable: string; unit: string; cost_usd: number }[];
}

async function cachedPublicJson<T>(url: string, file: string): Promise<T> {
  const f = Bun.file(file);
  if ((await f.exists()) && Date.now() - f.lastModified < MODELS_TTL_MS) return (await f.json()) as T;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const body = (await res.json()) as T;
  await mkdir(dirname(file), { recursive: true });
  await Bun.write(file, JSON.stringify(body));
  return body;
}

let imageModelsMemo: Promise<ImageModel[]> | undefined;

export function imageModels(cacheRoot = ".cache"): Promise<ImageModel[]> {
  imageModelsMemo ??= cachedPublicJson<{ data: ImageModel[] }>(`${BASE}/images/models`, join(cacheRoot, "meta", "image-models.json"))
    .then((b) => b.data);
  return imageModelsMemo;
}

export async function imageModel(id: string): Promise<ImageModel> {
  const m = (await imageModels()).find((x) => x.id === id);
  if (!m) throw new Error(`Unknown image model "${id}". Use list_models with kind=image.`);
  return m;
}

/** Cheapest per-image output price across providers; null when billed per token. */
export async function imagePrice(id: string, cacheRoot = ".cache"): Promise<number | null> {
  const body = await cachedPublicJson<{ endpoints: ImageEndpoint[] }>(
    `${BASE}/images/models/${id}/endpoints`,
    join(cacheRoot, "meta", "image-endpoints", `${id.replace(/\//g, "__")}.json`),
  );
  const prices = body.endpoints.flatMap((e) =>
    e.pricing.filter((p) => p.billable === "output_image" && p.unit === "image").map((p) => p.cost_usd));
  return prices.length ? Math.min(...prices) : null;
}

export interface ImageResult {
  data: { b64_json?: string; url?: string }[];
  usage?: { cost?: number };
}

export async function generateImage(body: Record<string, unknown>): Promise<ImageResult> {
  return api<ImageResult>("/images", { method: "POST", body: JSON.stringify(body) });
}

export async function fileToDataUrl(path: string): Promise<string> {
  const f = Bun.file(path);
  const b64 = Buffer.from(await f.arrayBuffer()).toString("base64");
  return `data:${f.type || "image/png"};base64,${b64}`;
}
