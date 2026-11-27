import { secretHint } from "../core/secrets.ts";
import { testFal } from "./fal.ts";
import { KLING_MODELS, klingConnected, testKling } from "./kling.ts";
import { testOpenRouter, videoModel as openrouterVideoModel, videoModels as openrouterVideoModels, type VideoModel } from "./openrouter.ts";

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
  keyUrl: string;
  pricingUrl?: string;
  /** Checks the saved key and says, in a sentence, what state the account is in. Free. */
  test(): Promise<string>;
}

export const PROVIDERS: Provider[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    secret: "OPENROUTER_API_KEY",
    about: "One key for everything the app makes: images, video, voices, music and the prompt helper, from many model makers.",
    billing: "Pay as you go from credit you top up. No subscription, and the credit doesn't expire with a pack.",
    keyUrl: "https://openrouter.ai/settings/keys",
    pricingUrl: "https://openrouter.ai/models",
    test: testOpenRouter,
  },
  {
    id: "kling",
    name: "Kling (direct)",
    secret: "KLING_API_KEY",
    about: "Kling's video models, which OpenRouter doesn't offer: Kling 4.0 Flash (up to 20 s, always with sound, up to 9 reference images) and Kling 2.5 Turbo (animates a start image).",
    billing: "Prepaid packs of units that expire: trial packs from $9 (30 days), standard packs from $500 (180 days). Costs are shown at Kling's list price.",
    keyUrl: "https://kling.ai/dev/api-key",
    pricingUrl: "https://kling.ai/dev/pricing",
    test: testKling,
  },
  {
    id: "fal",
    name: "fal.ai",
    secret: "FAL_KEY",
    about: "Models OpenRouter doesn't offer: Blockout → Video (a rough 3D render made into the finished shot) and MiniMax H3 Max Recast, which swaps the people in a video for the people in your photos (the Recast node), keeping the moves, camera and sound.",
    billing: "Pay as you go from credit you top up. Recast: $0.17/s of video at 1080p ($0.085 at 768p), plus about $0.15 per second of source video.",
    keyUrl: "https://fal.ai/dashboard/keys",
    pricingUrl: "https://fal.ai/pricing",
    test: testFal,
  },
];

export function providerStatus() {
  return PROVIDERS.map(({ test: _, ...p }) => ({ ...p, connected: !!secretHint(p.secret), key_hint: secretHint(p.secret) }));
}

/** Every video model there is to pick from: OpenRouter's, plus those of the direct providers that are connected. */
export async function videoModels(): Promise<VideoModel[]> {
  return [...(await openrouterVideoModels()), ...(klingConnected() ? KLING_MODELS : [])];
}

/** Finds a model whether or not its provider is connected, so a project that uses it can still say what it needs. */
export async function videoModel(id: string): Promise<VideoModel> {
  return KLING_MODELS.find((m) => m.id === id) ?? openrouterVideoModel(id);
}

/** Models that make sound whether asked to or not. */
export const alwaysHasSound = (id: string) => KLING_MODELS.some((m) => m.id === id && m.always_audio);
