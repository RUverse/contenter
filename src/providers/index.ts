import { secretHint } from "../core/secrets.ts";
import { BalanceHidden, FAL_VIDEO_MODELS, falBalance, falConnected, testFal } from "./fal.ts";
import { KLING_MODELS, klingBalance, klingConnected, testKling } from "./kling.ts";
import { meshyBalance, testMeshy } from "./meshy.ts";
import {
  openrouterBalance, testOpenRouter, videoModel as openrouterVideoModel, videoModels as openrouterVideoModels, type VideoModel,
} from "./openrouter.ts";

/** What is left to spend with a provider, in its own unit. */
export interface Balance {
  amount: number;
  /** Dollars of credit, a provider's own credits (Meshy), or prepaid units (Kling's packs). */
  unit: "usd" | "credits" | "units";
  /** Roughly in dollars, when that is known. */
  usd?: number;
  /** When the soonest part of it lapses (Unix ms): a pack that expires, a month's credits. */
  expires_at?: number;
  /** One more line, e.g. what expires when. */
  note?: string;
}

/** A service the app can generate with, and the key that connects it. */
export interface Provider {
  id: string;
  name: string;
  /** Name of the key in .env. */
  secret: string;
  /** What connecting it gives you. */
  about: string;
  /** How it charges. */
  billing: string;
  /** What it powers here, in a few words each (shown as tags). */
  powers: string[];
  keyUrl: string;
  pricingUrl?: string;
  /** Where to top up. */
  billingUrl?: string;
  /** Checks the saved key and says, in a sentence, what state the account is in. Free. */
  test(): Promise<string>;
  /** What is left to spend. Free. Throws BalanceHidden when the key may not read it. */
  balance?(): Promise<Balance>;
}

export const PROVIDERS: Provider[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    secret: "OPENROUTER_API_KEY",
    about: "One key for everything the app makes: images, video, voices, music and the prompt helper, from many model makers.",
    billing: "Pay as you go from credit you top up. No subscription, and the credit doesn't expire with a pack.",
    powers: ["Images", "Video", "Voices", "Music", "Prompt help"],
    keyUrl: "https://openrouter.ai/settings/keys",
    pricingUrl: "https://openrouter.ai/models",
    billingUrl: "https://openrouter.ai/settings/credits",
    test: testOpenRouter,
    balance: openrouterBalance,
  },
  {
    id: "kling",
    name: "Kling (direct)",
    secret: "KLING_API_KEY",
    about: "Kling's video models, which OpenRouter doesn't offer: Kling 4.0 Flash (up to 20 s, always with sound, up to 9 reference images) and Kling 2.5 Turbo (animates a start image).",
    billing: "Prepaid packs of units that expire: trial packs from $9 (30 days), standard packs from $500 (180 days). Costs are shown at Kling's list price.",
    powers: ["Video"],
    keyUrl: "https://kling.ai/dev/api-key",
    pricingUrl: "https://kling.ai/dev/pricing",
    billingUrl: "https://kling.ai/dev/pricing",
    test: testKling,
    balance: klingBalance,
  },
  {
    id: "fal",
    name: "fal.ai",
    secret: "FAL_KEY",
    about: "Models OpenRouter doesn't offer, or sells for more: MiniMax H3 Max Recast, which swaps the people in a video for the people in your photos (the Recast node), keeping the moves, camera and sound; and Alibaba's HappyWan video model (\"HappyWan · fal.ai\" in Text → Video), from words or a start and end image, with sound.",
    billing: "Pay as you go from credit you top up. HappyWan: $0.05/s at 480p, $0.10 at 720p, $0.20 at 1080p, sound included, and half that until 14 January 2027. Recast: $0.17/s of video at 1080p ($0.085 at 768p), plus about $0.15 per second of source video.",
    powers: ["HappyWan video", "Recast"],
    keyUrl: "https://fal.ai/dashboard/keys",
    pricingUrl: "https://fal.ai/pricing",
    billingUrl: "https://fal.ai/dashboard/billing",
    test: testFal,
    balance: falBalance,
  },
  {
    id: "meshy",
    name: "Meshy",
    secret: "MESHY_API_KEY",
    about: "3D models from pictures: the Image → 3D node turns a photo of a product or a character (or up to four of its sides) into a textured 3D model, with pictures of it from every side.",
    billing: "Credits from a Meshy plan; the API needs Pro or higher ($20 a month for 1,000 credits, less when paid yearly), and extra credit packs don't expire. A textured model is 30 credits (about $0.60), 15 with Meshy 6 Lite.",
    powers: ["3D models"],
    keyUrl: "https://www.meshy.ai/developers/keys",
    pricingUrl: "https://docs.meshy.ai/en/api/pricing",
    billingUrl: "https://www.meshy.ai/settings/subscription",
    test: testMeshy,
    balance: meshyBalance,
  },
];

export interface BalanceReport {
  id: string;
  name: string;
  /** Not connected: nothing to read. */
  connected: boolean;
  balance?: Balance;
  /** Why there is no balance: the provider doesn't report one, this key may not read it, or the check failed. */
  missing?: { why: "unsupported" | "hidden" | "error"; message: string };
  billing_url?: string;
}

let balancesMemo: { at: number; reports: Promise<BalanceReport[]> } | null = null;

/** What is left with every connected provider, read in parallel (each free). Kept for a minute unless `fresh`. */
export function balances(fresh = false): Promise<BalanceReport[]> {
  if (!fresh && balancesMemo && Date.now() - balancesMemo.at < 60_000) return balancesMemo.reports;
  const reports = Promise.all(PROVIDERS.map(async (p): Promise<BalanceReport> => {
    const base = { id: p.id, name: p.name, connected: !!secretHint(p.secret), ...(p.billingUrl ? { billing_url: p.billingUrl } : {}) };
    if (!base.connected) return base;
    if (!p.balance) return { ...base, missing: { why: "unsupported", message: `${p.name} doesn't report a balance to apps.` } };
    try {
      return { ...base, balance: await p.balance() };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ...base, missing: { why: e instanceof BalanceHidden ? "hidden" : "error", message } };
    }
  }));
  balancesMemo = { at: Date.now(), reports };
  return reports;
}

/** Forget the balances read, e.g. after a key changed or money was spent. */
export const forgetBalances = () => { balancesMemo = null; };

export function providerStatus() {
  return PROVIDERS.map(({ test: _, balance, ...p }) => ({ ...p, has_balance: !!balance, connected: !!secretHint(p.secret), key_hint: secretHint(p.secret) }));
}

/** Video models reached through a provider's own API rather than OpenRouter. */
export const DIRECT_VIDEO_MODELS: VideoModel[] = [...KLING_MODELS, ...FAL_VIDEO_MODELS];

/** Every video model there is to pick from: OpenRouter's, plus those of the direct providers that are connected. */
export async function videoModels(): Promise<VideoModel[]> {
  return [...(await openrouterVideoModels()), ...(klingConnected() ? KLING_MODELS : []), ...(falConnected() ? FAL_VIDEO_MODELS : [])];
}

/** Finds a model whether or not its provider is connected, so a project that uses it can still say what it needs. */
export async function videoModel(id: string): Promise<VideoModel> {
  return DIRECT_VIDEO_MODELS.find((m) => m.id === id) ?? openrouterVideoModel(id);
}

/** Models that make sound whether asked to or not. */
export const alwaysHasSound = (id: string) => DIRECT_VIDEO_MODELS.some((m) => m.id === id && m.always_audio);
