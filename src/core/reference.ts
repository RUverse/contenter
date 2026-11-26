import { basename, resolve } from "node:path";
import { z } from "zod";
import { chatPrice, fileToDataUrl, imagePart, type TextModel } from "../providers/openrouter.ts";
import type { Analysis } from "./analyze.ts";
import type { Shot } from "./storyboard.ts";

/**
 * Drafting a storyboard from a video you want to copy: the frames of each continuous take and
 * the measured timings go to a vision model, which writes the brief, one shared style for every
 * still, and one shot per take (its still, the motion in that one take, its sound). The reply is
 * checked before anything is written; the plan then waits for the user's approval as usual.
 */

/** Drafting works on videos up to this many takes; more would be a long, costly request. */
export const MAX_TAKES = 40;

const SYSTEM = `You turn a reference video into a production plan for remaking it with AI models. You get frames from each continuous take of the video and measurements made from it.

How the remake is made: every take becomes one shot, made in two steps. First a still image (the take's opening frame, from an image model). Then one continuous video generation that starts from that still and performs everything that happens in the take: the action and every camera move. So:
- One shot per take, in order. Never split a take into several shots and never merge takes.
- Fast changes inside a take (snap-zooms, crash-zooms, whip-pans, push-ins, pull-backs, fast action) are camera moves performed within that one generation. Put them in the shot's motion, in order, with rough times inside the shot ("in the first second", "at about 3 s").
- The still prompt describes only the opening frame, as one picture: subject, setting, framing and lens, light, colour. No motion and nothing that happens later. When the camera later moves in to something, the opening frame must already contain it.
- The style is one phrase added to the end of every still prompt so all shots match: medium and era (e.g. 35mm film, 1980s practical effects), texture (grain, diffusion, halation), light and colour palette. Don't repeat it inside the still prompts.
- A shot's sound is only the effects and ambience heard in that take, tied to the actions (creaks, footsteps, a wet snap). Never music in a shot's sound; describe any music once, in "music".
- Words someone says go in "said", word for word when you can tell what they are; otherwise leave "said" out. Text shown on screen goes in "on_screen", exactly as written.
- Describe people by how they look (age, hair, clothing), never by name. Be concrete and visual; words like "cinematic" or "epic" alone say nothing.

Reply with JSON only (no prose, no code fence) in exactly this shape:
{"title": "2 to 5 words", "brief": "2 to 4 sentences: what the piece is, genre and tone, format and length, how many takes and how they are joined, what we hear", "style": "the shared style phrase", "music": "the music, or an empty string if there is none", "shots": [{"id": "a short lowercase name from the content, like pond or caterpillar", "still": "...", "motion": "...", "sound": "...", "said": "...", "on_screen": "..."}]}`;

const text = (missing: string) => z.string({ error: missing }).trim().min(1, missing);
const ReplySchema = z.object({
  title: z.string().nullish(),
  brief: text("no brief"),
  style: text("no shared style"),
  music: z.string().nullish(),
  shots: z.array(z.object({
    id: z.string().nullish(),
    still: text("has no still prompt"),
    motion: text("has no motion"),
    sound: z.string().nullish(),
    said: z.string().nullish(),
    on_screen: z.string().nullish(),
  }), { error: "no shots" }).min(1, "no shots"),
});
export type DraftReply = z.infer<typeof ReplySchema>;

const t = (s: number) => `${s.toFixed(2)} s`;

/** Width and height of the keyframes analyze.ts saves (longest side 512). */
function keyframeSize(a: Analysis) {
  return a.width >= a.height
    ? { width: 512, height: Math.max(2, Math.round((512 * a.height) / a.width / 2) * 2) }
    : { width: Math.max(2, Math.round((512 * a.width) / a.height / 2) * 2), height: 512 };
}

/** The measurements, written out for the model. */
export function describeReference(a: Analysis, format?: { width: number; height: number }, notes?: string): string {
  const lines = [
    `Reference video: ${basename(a.file)}, ${a.width}x${a.height}, ${a.duration.toFixed(2)} s, ${Math.round(a.fps)} fps.`,
    `Measured: ${a.summary}`,
    "",
    "Takes:",
  ];
  a.takes.forEach((take, k) => {
    const moves = a.boundaries.filter((b) => b.kind === "fast_move" && b.time > take.start && b.time < take.end);
    const next = a.boundaries.find((b) => b.kind !== "fast_move" && Math.abs(b.time - take.end) < 0.01);
    lines.push(
      `- Take ${k + 1}: ${t(take.start)} to ${t(take.end)} (${take.seconds.toFixed(1)} s).` +
      (moves.length ? ` Fast camera moves or fast action inside it at ${moves.map((m) => `${(m.time - take.start).toFixed(1)} s`).join(", ")} into the take.` : " No fast moves.") +
      (next ? ` Then a ${next.kind === "dissolve" ? "crossfade" : "hard cut"} to the next take.` : ""),
    );
  });
  const au = a.audio;
  if (au) {
    lines.push("", `Sound (measured, a rough guess at its kind): mostly ${au.kind === "music" ? "music or another tonal sound (a score, a drone)" : au.kind === "effects" ? "sound effects or noise" : au.kind}` +
      `${au.loudnessLufs !== null ? `, ${Math.round(au.loudnessLufs)} LUFS` : ""}.` +
      (au.hits.length ? ` Sudden sounds at ${au.hits.map((h) => t(h.time)).join(", ")} (whole-video times).` : "") +
      (au.silence.length ? ` Silent from ${au.silence.map((s) => `${t(s.start)} to ${t(s.end)}`).join(", ")}.` : ""));
  } else {
    lines.push("", "The video has no sound.");
  }
  if (format) {
    const ratio = format.width / format.height;
    const theirs = a.width / a.height;
    lines.push("", `The remake is ${format.width}x${format.height}${Math.abs(ratio - theirs) > 0.05 ? `, a different shape from the reference: compose every still for ${format.width}x${format.height}` : ""}.`);
  }
  if (notes?.trim()) lines.push("", `The user wants this changed, keeping the structure, timing and style otherwise: ${notes.trim()}`);
  lines.push("", `Write exactly ${a.takes.length} ${a.takes.length === 1 ? "shot" : "shots"}. The frames follow, take by take; the first frame of each take is how it opens.`);
  return lines.join("\n");
}

export interface DraftRequest {
  body: Record<string, unknown>;
  images: { width: number; height: number }[];
  promptTokens: number;
  /** Tokens a reply of this size usually takes (the estimate); max_tokens allows more. */
  replyTokens: number;
}

/** The chat request that drafts the plan: the measurements, then each take's frames. */
export async function buildDraftRequest(
  root: string, a: Analysis, model: TextModel, opts: { format?: { width: number; height: number }; notes?: string } = {},
): Promise<DraftRequest> {
  if (a.takes.length > MAX_TAKES) {
    throw new Error(`This video has ${a.takes.length} separate takes; drafting works for up to ${MAX_TAKES}. Trim it to the part you want to copy first.`);
  }
  if (!model.architecture.input_modalities.includes("image")) {
    throw new Error(`${model.id} can't look at pictures. Pick a model that takes images (visionModel in config.json).`);
  }
  const intro = describeReference(a, opts.format, opts.notes);
  const content: unknown[] = [{ type: "text", text: intro }];
  let chars = SYSTEM.length + intro.length;
  for (const [k, take] of a.takes.entries()) {
    const label = `Take ${k + 1} (${t(take.start)} to ${t(take.end)}), frames at ${take.keyframes.map((f) => t(f.time)).join(", ")}:`;
    chars += label.length;
    content.push({ type: "text", text: label });
    for (const f of take.keyframes) content.push(imagePart(await fileToDataUrl(resolve(root, f.file))));
  }
  const size = keyframeSize(a);
  const images = a.takes.flatMap((take) => take.keyframes.map(() => size));
  const replyTokens = 350 + 350 * a.takes.length;
  return {
    body: {
      model: model.id,
      max_tokens: Math.min(16000, 1200 + 700 * a.takes.length),
      temperature: 0.4,
      ...(model.supported_parameters?.includes("response_format") ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content }],
    },
    images,
    // about 3.5 characters a token, rounded up
    promptTokens: Math.ceil(chars / 3.5),
    replyTokens,
  };
}

/** What the request should cost, in USD. */
export const draftPrice = (model: TextModel, r: DraftRequest) =>
  chatPrice(model, { promptTokens: r.promptTokens, completionTokens: r.replyTokens, images: r.images });

/** The model's answer as JSON; tolerates a code fence or a sentence around it. */
export function parseDraftReply(text: string): DraftReply {
  const body = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  const from = body.indexOf("{"), to = body.lastIndexOf("}");
  if (from < 0 || to <= from) throw new Error("The model didn't answer with a plan.");
  let json: unknown;
  try {
    json = JSON.parse(body.slice(from, to + 1));
  } catch {
    throw new Error("The model's answer was cut off or isn't valid JSON.");
  }
  const parsed = ReplySchema.safeParse(json);
  if (!parsed.success) {
    const said = parsed.error.issues.map((i) => (i.path[0] === "shots" && typeof i.path[1] === "number" ? `shot ${i.path[1] + 1} ${i.message}` : i.message));
    throw new Error(`The model's plan is incomplete: ${[...new Set(said)].join("; ")}.`);
  }
  return parsed.data;
}

export interface DraftedPlan {
  kind: "video";
  brief: string;
  script: string | null;
  shots: Pick<Shot, "id" | "seen" | "seconds" | "said" | "onScreen">[];
}

/** Turns the model's answer into storyboard fields: one shot per take, at the take's measured length. */
export function draftToStoryboard(reply: DraftReply, a: Analysis): DraftedPlan {
  if (reply.shots.length !== a.takes.length) {
    throw new Error(`The model wrote ${reply.shots.length} ${reply.shots.length === 1 ? "shot" : "shots"} for ${a.takes.length} ${a.takes.length === 1 ? "take" : "takes"}.`);
  }
  const used = new Set<string>();
  const shots = reply.shots.map((s, k) => {
    // a readable id from the model if it gave one, else take1, take2, ...
    let id = (s.id ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 24);
    if (!id || used.has(id)) id = `take${k + 1}`;
    while (used.has(id)) id = `${id}-${k + 1}`;
    used.add(id);
    const sound = s.sound?.trim();
    const said = s.said?.trim();
    const onScreen = s.on_screen?.trim();
    return {
      id,
      seen: [`STILL: ${s.still.trim()}`, `MOTION (one take): ${s.motion.trim()}`, ...(sound ? [`SOUND: ${sound}`] : [])].join("\n"),
      seconds: Math.min(60, Math.max(0.1, Number(a.takes[k]!.seconds.toFixed(1)))),
      ...(said ? { said } : {}),
      ...(onScreen ? { onScreen } : {}),
    };
  });
  const joins = a.boundaries.filter((b) => b.kind !== "fast_move");
  const measured = a.takes.length === 1
    ? `one continuous take of ${a.takes[0]!.seconds.toFixed(1)} s`
    : `${a.takes.length} takes (${a.takes.map((x) => `${x.seconds.toFixed(1)} s`).join(", ")}) joined at ${joins.map((b) => `${b.time.toFixed(2)} s${b.kind === "dissolve" ? " (crossfade)" : ""}`).join(", ")}`;
  const music = reply.music?.trim();
  const brief = [
    reply.brief.trim(),
    `Shared style suffix for every still: "${reply.style.trim()}"`,
    ...(music ? [`Music: ${music}`] : []),
    `Copied from ${basename(a.file)}: ${measured}${a.loudnessLufs !== null ? `; sound about ${Math.round(a.loudnessLufs)} LUFS` : ""}.`,
  ].join("\n\n");
  const lines = shots.filter((s) => s.said).map((s) => s.said!);
  return { kind: "video", brief, script: lines.length ? lines.join("\n") : null, shots };
}
