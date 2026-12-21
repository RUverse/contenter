import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getSecret } from "../core/secrets.ts";
import type { Balance } from "./index.ts";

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
  /** Set for models reached through a provider's own API instead of OpenRouter (e.g. "kling"). */
  provider?: string;
  /** The model always makes sound; there is no silent option. */
  always_audio?: boolean;
  /** The model only animates an image: a start image is required. */
  needs_first_frame?: boolean;
  /** How many reference images it takes besides the start image. */
  max_references?: number;
  /** What the model makes when no resolution or length is asked for. */
  default_resolution?: string;
  default_duration?: number;
}

/** What every video provider does: start a job, report on it, fetch the result. */
export interface VideoDriver {
  /** Starts the paid job. Called once; the id is saved before anything else happens. */
  submit(): Promise<{ id: string }>;
  get(id: string): Promise<{ status: VideoJob["status"]; error?: string; cost?: number }>;
  download(id: string, dest: string): Promise<void>;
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
  const key = getSecret("OPENROUTER_API_KEY");
  if (!key) throw new Error("OpenRouter isn't connected yet. Add your key in Settings (or as OPENROUTER_API_KEY in .env).");
  return key;
}

const stalled = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/**
 * Authenticated request; the caller reads the body (JSON, raw audio bytes or an event stream).
 * Every call has a deadline, so one stalled connection can't hang a run. Reads are retried;
 * a request that may have started paid work is not (it could be billed twice).
 */
async function request(path: string, init: RequestInit = {}, timeoutMs = 300_000): Promise<Response> {
  const read = (init.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json", ...init.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (read && attempt < 4) {
        await Bun.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (stalled(e)) throw new Error(`OpenRouter did not answer within ${Math.round(timeoutMs / 1000)}s. Nothing was changed; try again.`);
      throw e;
    }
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
    return res;
  }
}

async function api<T>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
  return (await (await request(path, init, timeoutMs)).json()) as T;
}

let modelsMemo: Promise<VideoModel[]> | undefined;

/** Video model capabilities, cached on disk for a few hours (the list is public and rarely changes). */
export function videoModels(cacheRoot = ".cache"): Promise<VideoModel[]> {
  modelsMemo ??= (async () => {
    const file = join(cacheRoot, "meta", "video-models.json");
    const f = Bun.file(file);
    if ((await f.exists()) && Date.now() - f.lastModified < MODELS_TTL_MS) return (await f.json()) as VideoModel[];
    const res = await fetch(`${BASE}/videos/models`, { signal: AbortSignal.timeout(30_000) });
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
  return api<VideoJob>(`/videos/${encodeURIComponent(id)}`, {}, 30_000);
}

export async function downloadVideo(id: string, dest: string, index = 0): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${BASE}/videos/${encodeURIComponent(id)}/content?index=${index}`, {
        headers: { Authorization: `Bearer ${apiKey()}` },
        signal: AbortSignal.timeout(300_000),
      });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} ${await res.text()}`);
      await Bun.write(dest, await res.arrayBuffer());
      return;
    } catch (e) {
      // the finished video stays at the provider, so fetching it again is free
      if (attempt >= 3) throw stalled(e) ? new Error("The finished video could not be downloaded in time. Run the node again to fetch it; it is not billed twice.") : e;
      await Bun.sleep(1500 * 2 ** attempt);
    }
  }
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
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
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

// ---------------------------------------------------------------- speech and music

/** A model from the general models list (speech and music models are listed there, not on their own endpoint). */
export interface AudioModel {
  id: string;
  name: string;
  description?: string;
  supported_voices?: string[];
  pricing: { prompt: string; completion: string };
}

const audioMemo = new Map<string, Promise<AudioModel[]>>();

function modelsByOutput(modality: "speech" | "audio", cacheRoot: string): Promise<AudioModel[]> {
  let p = audioMemo.get(modality);
  if (!p) {
    p = cachedPublicJson<{ data: AudioModel[] }>(
      `${BASE}/models?output_modalities=${modality}`, join(cacheRoot, "meta", `${modality}-models.json`),
    ).then((b) => b.data);
    audioMemo.set(modality, p);
  }
  return p;
}

export const speechModels = (cacheRoot = ".cache") => modelsByOutput("speech", cacheRoot);

export async function speechModel(id: string): Promise<AudioModel> {
  const m = (await speechModels()).find((x) => x.id === id);
  if (!m) throw new Error(`Unknown speech model "${id}". Use list_models with kind=speech.`);
  return m;
}

/**
 * Speech is billed per input character; some models (Gemini) also bill the audio they return,
 * at about 25 audio tokens per second of speech (~15 characters).
 */
export function speechPrice(m: AudioModel, chars: number): number {
  const perChar = Number(m.pricing.prompt) || 0;
  const perAudioToken = Number(m.pricing.completion) || 0;
  return chars * perChar + (chars / 15) * 25 * perAudioToken;
}

export async function createSpeech(body: Record<string, unknown>): Promise<{ bytes: Uint8Array; contentType: string }> {
  const res = await request("/audio/speech", { method: "POST", body: JSON.stringify(body) });
  return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "" };
}

/** Music models answer through chat completions with audio output; the price is only stated in their description. */
export async function musicModels(cacheRoot = ".cache"): Promise<AudioModel[]> {
  return (await modelsByOutput("audio", cacheRoot)).filter((m) => /music|song/i.test(`${m.name} ${m.description ?? ""}`));
}

export async function musicModel(id: string): Promise<AudioModel> {
  const m = (await musicModels()).find((x) => x.id === id);
  if (!m) throw new Error(`Unknown music model "${id}". Use list_models with kind=music.`);
  return m;
}

export function musicPrice(m: AudioModel): number | null {
  const found = /\$([0-9.]+) per (?:clip|song|track|request)/i.exec(m.description ?? "");
  return found ? Number(found[1]) : null;
}

/** Chat completion with audio output. Audio only arrives as a stream of base64 chunks. */
export async function generateAudio(body: Record<string, unknown>): Promise<{ bytes: Uint8Array; cost?: number; text: string }> {
  const res = await request("/chat/completions", {
    method: "POST",
    body: JSON.stringify({ ...body, modalities: ["text", "audio"], stream: true }),
  });
  const chunks: string[] = [];
  let cost: number | undefined;
  let text = "";
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    let j: { error?: { message?: string }; usage?: { cost?: number }; choices?: { delta?: { content?: string; audio?: { data?: string } } }[] };
    try { j = JSON.parse(data); } catch { continue; }
    if (j.error) throw new Error(`OpenRouter: ${j.error.message ?? "audio generation failed"}`);
    if (typeof j.usage?.cost === "number") cost = j.usage.cost;
    const delta = j.choices?.[0]?.delta;
    if (delta?.audio?.data) chunks.push(delta.audio.data);
    if (typeof delta?.content === "string") text += delta.content;
  }
  if (!chunks.length) throw new Error(`model returned no audio${text ? `: ${text.slice(0, 200)}` : ""}`);
  // one base64 string cut into pieces is joined first; pieces that are each padded are decoded one by one
  const padded = chunks.slice(0, -1).some((c) => c.endsWith("="));
  const bytes = padded ? Buffer.concat(chunks.map((c) => Buffer.from(c, "base64"))) : Buffer.from(chunks.join(""), "base64");
  return { bytes: new Uint8Array(bytes), cost, text };
}

export async function fileToDataUrl(path: string): Promise<string> {
  const f = Bun.file(path);
  const b64 = Buffer.from(await f.arrayBuffer()).toString("base64");
  return `data:${f.type || "image/png"};base64,${b64}`;
}

// ---------------------------------------------------------------- text

/** One chat completion (used to polish prompts). Returns the reply and what it cost. */
export async function chat(body: Record<string, unknown>): Promise<{ text: string; cost: number }> {
  const res = await api<{ choices?: { message?: { content?: string } }[]; usage?: { cost?: number } }>(
    "/chat/completions", { method: "POST", body: JSON.stringify({ ...body, usage: { include: true } }) },
  );
  const text = res.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("the model returned nothing");
  return { text, cost: res.usage?.cost ?? 0 };
}

/** The chat model that looks at pictures unless config.json names another (visionModel). */
export const DEFAULT_VISION_MODEL = "anthropic/claude-sonnet-5.5";

/** A picture in a chat message, for models that see images: content: [{ type: "text", ... }, imagePart(url)]. */
export const imagePart = (dataUrl: string) => ({ type: "image_url", image_url: { url: dataUrl } }) as const;

/** A chat model from OpenRouter's public list: what it takes (text, image, ...) and its prices in USD per token. */
export interface TextModel {
  id: string;
  name: string;
  architecture: { input_modalities: string[]; output_modalities: string[] };
  pricing: { prompt: string; completion: string; image?: string; request?: string };
  supported_parameters?: string[];
}

let textModelsMemo: Promise<TextModel[]> | undefined;

export function textModels(cacheRoot = ".cache"): Promise<TextModel[]> {
  textModelsMemo ??= cachedPublicJson<{ data: TextModel[] }>(`${BASE}/models`, join(cacheRoot, "meta", "text-models.json"))
    .then((b) => b.data)
    .catch((e) => { textModelsMemo = undefined; throw e; });
  return textModelsMemo;
}

export async function textModel(id: string): Promise<TextModel> {
  const m = (await textModels()).find((x) => x.id === id);
  if (!m) throw new Error(`Unknown chat model "${id}" on OpenRouter.`);
  return m;
}

/**
 * What one chat call should cost. Images are counted on the high side: the most a typical
 * provider bills for an image of that size, or the model's own per-image price if that is more.
 */
export function chatPrice(m: TextModel, call: { promptTokens: number; completionTokens: number; images: { width: number; height: number }[] }): number {
  const prompt = Number(m.pricing.prompt) || 0;
  const perImage = (w: number, h: number) => Math.max(
    258, Math.ceil((w * h) / 750), 85 + 170 * Math.ceil(w / 512) * Math.ceil(h / 512),
  ) * prompt;
  const images = call.images.reduce((s, i) => s + Math.max(perImage(i.width, i.height), Number(m.pricing.image) || 0), 0);
  return call.promptTokens * prompt + images + call.completionTokens * (Number(m.pricing.completion) || 0) + (Number(m.pricing.request) || 0);
}

// ---------------------------------------------------------------- account

/** Checks the saved key with OpenRouter and says how much credit is left. Free. */
/** Credit left on the account, in dollars. Free. */
export async function openrouterBalance(): Promise<Balance> {
  const credits = await api<{ data: { total_credits: number; total_usage: number } }>("/credits", {}, 20_000);
  const left = credits.data.total_credits - credits.data.total_usage;
  return { amount: Number(left.toFixed(2)), unit: "usd", usd: Number(left.toFixed(2)) };
}

export async function testOpenRouter(): Promise<string> {
  return `Connected. $${(await openrouterBalance()).amount.toFixed(2)} of credit left.`;
}

/** OpenRouter's video API as a driver. The request body is built only when the job is really submitted. */
export function openrouterVideo(buildBody: () => Promise<Record<string, unknown>>): VideoDriver {
  return {
    submit: async () => ({ id: (await submitVideo(await buildBody())).id }),
    get: async (id) => {
      const j = await getVideoJob(id);
      return { status: j.status, ...(j.error ? { error: j.error } : {}), ...(typeof j.usage?.cost === "number" ? { cost: j.usage.cost } : {}) };
    },
    download: (id, dest) => downloadVideo(id, dest),
  };
}
