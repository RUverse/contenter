import { modelFamily } from "../providers/notes.ts";

/**
 * Turns a provider's error text into something a person can act on: what went wrong in one plain
 * sentence, what to do about it, and which one-click fixes may help (core/fixes.ts offers those
 * that fit the graph). New wording from a provider is one line in RULES.
 */

export const FIX_IDS = ["remake_start_image", "switch_video_model", "sound_effects_only", "turn_off_sound", "try_again"] as const;
export type FixId = (typeof FIX_IDS)[number];

export const FAILURE_CODES = [
  "face_refused", "audio_copyright", "content_policy", "no_credit", "no_key", "rate_limited", "provider_down", "timeout", "unknown",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export interface Failure {
  code: FailureCode;
  /** What went wrong, in one plain sentence. */
  title: string;
  /** What to do about it, in one plain sentence. */
  hint?: string;
  /** The provider's own words. */
  detail: string;
  /** Fixes that may help, best first. Only those that fit the node are offered. */
  fixes: FixId[];
  /** Turned down before any work was done, so nothing was charged. */
  free?: boolean;
}

/** Wording → code. The first that matches wins, so specific refusals come before generic ones. */
const RULES: [FailureCode, RegExp][] = [
  ["face_refused", /may contain (a )?real person/i],
  ["face_refused", /\b(real|realistic) (person|people|human|face)s?\b.*\b(input|image|frame)|\b(input|image|frame)\b.*\b(real|realistic) (person|people|human|face)/i],
  ["audio_copyright", /audio[^.]*copyright|copyright[^.]*audio/i],
  ["content_policy", /content (policy|filter|moderation)|safety (system|filter|check|policy)|moderation|flagged|nsfw|sensitive content|inappropriate|violat|copyright/i],
  ["no_credit", /\b(OpenRouter|HTTP|status) 402\b|insufficient (credit|fund|balance)|more credits|out of credits?|credits? (have|has) run out|pack is used up|payment required/i],
  ["no_key", /\b(OpenRouter|HTTP|status) 401\b|isn't connected|didn't accept the API key|invalid api key|no auth credentials/i],
  ["rate_limited", /\b(OpenRouter|HTTP|status) 429\b|rate.?limit|too many requests|limit of jobs at once/i],
  ["provider_down", /\b(OpenRouter|HTTP|status) 5\d\d\b|unavailable|overloaded|bad gateway|no (available )?(endpoints?|providers?)|internal (server )?error|temporarily/i],
  ["timeout", /did not answer|timed? ?out|after \d+ min|could not be downloaded in time/i],
];

/** What each code means for the person. {model} and {provider} are filled in. */
const ABOUT: Record<FailureCode, Omit<Failure, "code" | "detail">> = {
  face_refused: {
    title: "{model} won't animate a realistic face it didn't make.",
    hint: "Remake the start image from words alone, or use another video model.",
    fixes: ["remake_start_image", "switch_video_model"], free: true,
  },
  audio_copyright: {
    title: "The clip's sound tripped {model}'s copyright filter, so it was thrown away.",
    hint: "Ask for sound effects only (no music), or make it silent and add music on the timeline.",
    fixes: ["sound_effects_only", "turn_off_sound", "try_again"], free: true,
  },
  content_policy: {
    title: "{model}'s safety filter turned this down.",
    hint: "Change the words or the picture it starts from, then try again.",
    fixes: ["try_again", "switch_video_model"],
  },
  no_credit: {
    title: "Your {provider} credit has run out.",
    hint: "Top it up on the provider's site, then generate again.",
    fixes: [], free: true,
  },
  no_key: {
    title: "{provider} isn't connected, or didn't accept your key.",
    hint: "Check the key in Settings.",
    fixes: [], free: true,
  },
  rate_limited: {
    title: "{provider} is getting too many requests right now.",
    hint: "Wait a minute, then try again.",
    fixes: ["try_again"], free: true,
  },
  provider_down: {
    title: "{provider} or the model's host is having trouble right now.",
    hint: "Try again in a few minutes, or use another model.",
    fixes: ["try_again", "switch_video_model"],
  },
  timeout: {
    title: "It took too long to get an answer.",
    // a new take would start a new job; the same settings pick up the one already started
    hint: "Generate it again: a video that was already started is picked up, not paid for twice.",
    fixes: [],
  },
  unknown: {
    title: "It didn't work, for a reason the app doesn't recognise.",
    hint: "The provider's own words are under Details.",
    fixes: ["try_again"],
  },
};

/** Who answered: named in the message, or known from the model. */
function providerOf(message: string, model?: string): string {
  if (/^Kling\b|Kling's/.test(message) || /^kling/.test(model ?? "")) return "Kling";
  if (/OpenRouter/.test(message) || model) return "OpenRouter";
  return "The provider";
}

export function codeOf(message: string): FailureCode {
  return RULES.find(([, re]) => re.test(message))?.[0] ?? "unknown";
}

/** A failed node's error, explained. `model` is the model the node uses, when it has one. */
export function classify(message: string, ctx: { type?: string; model?: string } = {}): Failure {
  const detail = message.replace(/^\[[^\]]+\]\s*/, "").trim();
  const code = codeOf(detail);
  const about = ABOUT[code];
  const model = ctx.model ? modelFamily(ctx.model) : "the model";
  const fill = (s: string) => {
    const out = s.replaceAll("{model}", model).replaceAll("{provider}", providerOf(detail, ctx.model));
    return out.charAt(0).toUpperCase() + out.slice(1);
  };
  return { code, ...about, title: fill(about.title), ...(about.hint ? { hint: fill(about.hint) } : {}), detail, fixes: [...about.fixes] };
}
