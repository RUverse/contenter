import { z } from "zod";

/**
 * Autopilot is the user's go-ahead for the agent to approve some storyboard stages on its own
 * ("go ahead, generate whatever is needed, cap $50"). It lives with the storyboard. Turning it on
 * in the editor is the user's own act; over MCP the agent has to quote what the user said, and
 * the editor shows that quote. Approvals made on autopilot are recorded as such, so they never
 * look like the user's own. The final cut is never approved on autopilot.
 */
export const AUTOPILOT_STAGES = ["plan", "stills", "clips"] as const;
export type AutopilotStage = (typeof AUTOPILOT_STAGES)[number];

export const AutopilotSchema = z.object({
  /** The stages the agent may approve by itself. */
  approve: z.array(z.enum(AUTOPILOT_STAGES)).min(1),
  /** The user's words, verbatim, when the agent turned it on from the chat. */
  user_said: z.string().optional(),
  set_at: z.string(),
  /** "editor": the user turned it on there; "chat": the agent did, quoting the user. */
  set_in: z.enum(["editor", "chat"]),
}).strict();

export type Autopilot = z.infer<typeof AutopilotSchema>;

/** What the project has spent against its cap. null cap = no cap. */
export interface ProjectSpending {
  cap_usd: number | null;
  spent_usd: number;
  in_flight_usd: number;
  remaining_usd: number | null;
}

/** Which autopilot stage a review target belongs to; "final" never does. */
export function stageOf(target: string): AutopilotStage | "final" {
  if (target === "plan") return "plan";
  if (target === "final") return "final";
  return target.endsWith(".clip") ? "clips" : "stills";
}

const STAGE_WORDS: Record<AutopilotStage, string> = { plan: "the plan", stills: "stills", clips: "clips" };

/** Throws, in words the agent can act on, unless autopilot lets it record this approval itself. */
export function checkAutopilotReview(autopilot: Autopilot | undefined, target: string, verdict: string): void {
  const stage = stageOf(target);
  if (stage === "final") {
    throw new Error("The final cut is never approved on autopilot. Show the user the export (preview target \"reel\") and wait_for_review, or pass on their own verdict without on_autopilot.");
  }
  if (verdict !== "approved") {
    throw new Error("On autopilot you only record approvals. To redo something, change the node and run it again; to undo a verdict the user gave, pass on their words without on_autopilot.");
  }
  if (!autopilot) {
    throw new Error("Autopilot is off for this project, so you can't approve anything yourself. Ask the user, or record their own verdict without on_autopilot.");
  }
  if (!autopilot.approve.includes(stage)) {
    throw new Error(`Autopilot doesn't cover ${STAGE_WORDS[stage]} (it covers ${autopilot.approve.map((s) => STAGE_WORDS[s]).join(", ")}). Ask the user to review it.`);
  }
}

/** The stages in their usual order, without repeats. */
export const orderStages = (stages: readonly AutopilotStage[]): AutopilotStage[] => AUTOPILOT_STAGES.filter((s) => stages.includes(s));
