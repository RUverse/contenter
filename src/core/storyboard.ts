import { z } from "zod";
import { AutopilotSchema } from "./autopilot.ts";
import { canonical, sha } from "./engine.ts";

/**
 * The storyboard is the plan for a piece (idea, script, shots) plus the user's verdicts on it.
 * Every verdict is pinned to exactly what was looked at: the plan's text, a node's output, or the
 * rendered reel. When that changes (the agent edits the plan, re-generates a still, re-renders),
 * the old verdict no longer applies and the item waits for the user again. So an approval can
 * never silently carry over to something the user hasn't seen.
 */

export const ReviewSchema = z.object({
  status: z.enum(["approved", "changes"]),
  note: z.string().optional(),
  /** What was reviewed: plan hash, node cache key or reel fingerprint. */
  key: z.string(),
  /**
   * "editor": clicked by the user; "agent": recorded by the agent from what the user said in chat;
   * "autopilot": approved by the agent itself, under the go-ahead the user gave (see autopilot.ts).
   */
  by: z.enum(["editor", "agent", "autopilot"]),
  at: z.string(),
}).strict();

const SHOT_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

export const ShotSchema = z.object({
  id: z.string().regex(SHOT_ID, "shot id: letters, digits, _ and -, starting with a letter").describe("short id, e.g. shot1, hook, cta"),
  seen: z.string().describe("what we see: subject, action, setting, framing"),
  said: z.string().optional().describe("voiceover or dialogue in this shot, word for word"),
  onScreen: z.string().optional().describe("text on screen in this shot"),
  seconds: z.number().positive().max(60).optional().describe("planned length"),
  still: z.string().optional().describe("id of the node that makes this shot's image (or, for a still ad, the finished image)"),
  clip: z.string().optional().describe("id of the node that makes this shot's video"),
  stillOnly: z.boolean().optional().describe("video storyboards: this shot stays a still image on the timeline (an end card, a product shot); it gets no clip"),
  reviews: z.object({ still: ReviewSchema.optional(), clip: ReviewSchema.optional() }).strict().optional(),
}).strict();

export const StoryboardSchema = z.object({
  kind: z.enum(["video", "still"]).describe('"video" (reel, video ad) or "still" (ad image, post; each shot is one image)'),
  brief: z.string().describe("the idea in a few lines: product, audience, goal, format, tone"),
  script: z.string().optional().describe("the full script or voiceover, if there is one"),
  shots: z.array(ShotSchema),
  reviews: z.object({ plan: ReviewSchema.optional(), final: ReviewSchema.optional() }).strict().optional(),
  /** The user's go-ahead for the agent to approve some stages itself. */
  autopilot: AutopilotSchema.optional(),
}).strict();

export type Review = z.infer<typeof ReviewSchema>;
export type Shot = z.infer<typeof ShotSchema>;
export type Storyboard = z.infer<typeof StoryboardSchema>;

export type Stage = "plan" | "stills" | "motion" | "edit" | "done";
/**
 * todo: nothing to look at yet (no node linked, or not generated). waiting: ready for the user.
 * approved / changes: the user's verdict on exactly what is there now.
 */
export type ReviewState = "todo" | "waiting" | "approved" | "changes";

export interface ItemView {
  state: ReviewState;
  /** The user's note, when they asked for changes to what is there now. */
  note?: string;
  /** A note on an earlier version, kept so the agent and user can see what was asked. */
  lastNote?: string;
  by?: Review["by"];
}

export interface StepView extends ItemView {
  node?: string;
  /** The node's finished output, when there is one. */
  file?: string;
  kind?: string;
}

export interface ShotView {
  id: string;
  seen: string;
  said?: string;
  onScreen?: string;
  seconds?: number;
  stillOnly?: boolean;
  still: StepView;
  clip?: StepView;
}

export interface StoryboardView {
  kind: Storyboard["kind"];
  brief: string;
  script?: string;
  stage: Stage;
  plan: ItemView;
  shots: ShotView[];
  final?: ItemView & { file?: string };
  /** One line per open item, written for the agent. */
  next: string[];
  /** Whose move it is. */
  turn: "user" | "agent" | "nobody";
}

/** Fingerprint of everything the user approves when they approve the plan. Linking nodes doesn't change it. */
export function planKey(sb: Storyboard): string {
  return sha(canonical({
    k: sb.kind, b: sb.brief, s: sb.script ?? "",
    shots: sb.shots.map((s) => ({ id: s.id, seen: s.seen, said: s.said ?? "", on: s.onScreen ?? "", sec: s.seconds ?? 0, so: !!s.stillOnly })),
  }));
}

function judge(review: Review | undefined, key: string | null): ItemView {
  if (key === null) return { state: "todo", ...(review?.note ? { lastNote: review.note } : {}) };
  if (review && review.key === key) return { state: review.status, ...(review.note ? { note: review.note } : {}), by: review.by };
  return { state: "waiting", ...(review?.note ? { lastNote: review.note } : {}) };
}

export interface NodeFacts {
  exists: boolean;
  /** Cache key of its current output, or null when not generated yet. */
  key: string | null;
  file?: string;
  kind?: string;
}

/** Works out where the piece stands and what should happen next. */
export function viewStoryboard(
  sb: Storyboard,
  node: (id: string) => NodeFacts,
  reel: { key: string; file: string } | null,
): StoryboardView {
  const plan = judge(sb.reviews?.plan, planKey(sb));
  const step = (id: string | undefined, review: Review | undefined): StepView => {
    if (!id) return { state: "todo" };
    const f = node(id);
    if (!f.exists) return { state: "todo", node: id };
    return { ...judge(review, f.key), node: id, ...(f.file ? { file: f.file } : {}), ...(f.kind ? { kind: f.kind } : {}) };
  };
  const shots: ShotView[] = sb.shots.map((s) => ({
    id: s.id, seen: s.seen,
    ...(s.said ? { said: s.said } : {}), ...(s.onScreen ? { onScreen: s.onScreen } : {}), ...(s.seconds ? { seconds: s.seconds } : {}),
    ...(s.stillOnly ? { stillOnly: true } : {}),
    still: step(s.still, s.reviews?.still),
    ...(sb.kind === "video" && !s.stillOnly ? { clip: step(s.clip, s.reviews?.clip) } : {}),
  }));
  const final = sb.kind === "video" ? { ...judge(sb.reviews?.final, reel?.key ?? null), ...(reel ? { file: reel.file } : {}) } : undefined;

  // a shot's still stage is passed by an approved still, or by an approved clip made without one
  const stillDone = (s: ShotView) => s.still.state === "approved" || (!s.still.node && s.clip?.state === "approved");
  const stage: Stage = plan.state !== "approved" ? "plan"
    : !shots.length || !shots.every(stillDone) ? "stills"
    : sb.kind === "still" ? "done"
    : !shots.every((s) => !s.clip || s.clip.state === "approved") ? "motion"
    : final?.state !== "approved" ? "edit"
    : "done";

  const next: string[] = [];
  let userTurn = false;
  let agentTurn = false;
  const user = (msg: string) => { userTurn = true; next.push(msg); };
  const agent = (msg: string) => { agentTurn = true; next.push(msg); };
  const label = sb.kind === "still" ? "image" : "still";
  // stages the user lets the agent approve itself
  const auto = new Set(sb.autopilot?.approve ?? []);

  if (stage === "plan") {
    if (plan.state === "changes") agent(`The user asked for changes to the plan: "${plan.note ?? ""}". Revise it with set_storyboard.`);
    else if (!shots.length) agent("Write the shot list with set_storyboard.");
    else if (auto.has("plan")) agent("Autopilot is on for the plan: check it against what the user asked for, then approve it yourself (review target \"plan\", on_autopilot: true).");
    else user("Waiting for the user to approve the plan (Storyboard view in the editor, or in this chat). Generate nothing that costs money before that.");
  } else if (stage === "stills" || stage === "motion") {
    const which = stage === "stills" ? "still" : "clip";
    for (const s of shots) {
      const st = which === "still" ? s.still : s.clip!;
      if (which === "still" && stillDone(s)) continue;
      if (which === "clip" && !s.clip) continue;
      const name = `${s.id} ${which === "still" ? label : "clip"}`;
      if (st.state === "todo") {
        agent(!st.node
          ? `${name}: make a node for it and link it to the shot with set_storyboard (${which}: "<node id>").`
          : `${name}: run node "${st.node}".`);
      } else if (st.state === "changes") {
        agent(`${name}: the user asked "${st.note ?? ""}". Change node "${st.node}" (prompt, settings, or bump take) and run it again.`);
      } else if (st.state === "waiting" && auto.has(which === "still" ? "stills" : "clips")) {
        agent(`${name}: autopilot is on: look at node "${st.node}" with preview. If it matches the shot, approve it yourself (review "${s.id}.${which}", on_autopilot: true); if not, change the node and run it again.`);
      } else if (st.state === "waiting") {
        user(`${name}: waiting for the user to review node "${st.node}".`);
      }
    }
  } else if (stage === "edit") {
    if (final!.state === "todo") agent("All clips are approved: add voiceover and music, set_timeline, then render_reel.");
    else if (final!.state === "changes") agent(`The user asked for changes to the cut: "${final!.note ?? ""}". Adjust and render again.`);
    else user("Waiting for the user to review the rendered reel.");
  }
  return {
    kind: sb.kind, brief: sb.brief, ...(sb.script ? { script: sb.script } : {}),
    stage, plan, shots, ...(final ? { final } : {}), next,
    turn: stage === "done" ? "nobody" : agentTurn ? "agent" : userTurn ? "user" : "agent",
  };
}
