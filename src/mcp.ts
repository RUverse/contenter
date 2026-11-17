#!/usr/bin/env bun
/**
 * MCP server (stdio): lets an AI client (Claude Code, Claude Desktop, ...) build reels with the
 * same engine as the CLI. stdout belongs to the protocol, so all logging goes to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Studio } from "./app.ts";
import { ROOT, setupEnv } from "./core/env.ts";
import { AudioClipSchema, ClipSchema, MusicSchema, TextSchema } from "./core/project.ts";

console.log = console.error;
await setupEnv();
const studio = new Studio(ROOT);

const INSTRUCTIONS = `Content Creator makes marketing media from node graphs: short vertical videos (reels, ads) assembled on a timeline, and still images (ad visuals, thumbnails).

Every node says what it takes and gives, e.g. image + text → video + audio (list_node_types shows it per node type, get_project per node as it is wired now). Kinds are image, video, audio and text; text is typed into the node (prompt, script). An output only connects to an input that accepts its kind.

Work in stages through the project's storyboard, and let the user approve each stage before you pay for the next. They see the storyboard, every node and the timeline live in the editor, where they approve or ask for changes per item; they can also tell you in chat.
1. Plan (free): set_storyboard with a brief, the script and the shots: per shot what is seen, what is said, text on screen and seconds. Short shots (2-4 s) hide model flaws; put the hook in the first 2 s. Then ask the user to look and wait_for_review. Paid runs are refused until the plan is approved.
2. Stills (cents each): one image per shot. list_assets has the user's product and character photos; image.generate with those as references keeps them consistent. Link each node to its shot (set_storyboard shot_updates: {id, still: node}), run it, preview it, and wait_for_review. On "changes", read the note, change the node (prompt, settings, or bump take) and run again; the item goes back to the user automatically.
3. Motion (most of the cost): video.generate with each approved still as firstFrame, or video.avatar when a person must say exact words. Link it as the shot's clip. Give the estimate first. A clip's run is refused while its still isn't approved.
4. Sound: audio.speech for voiceover, audio.music (or an audio asset) for music.
5. Edit: set_timeline (clips with trims, texts, audio, music), render_reel, preview target "reel", then wait_for_review for the final verdict.
get_storyboard always says the stage and what is next. Every verdict is tied to exactly what the user saw: when you change a planned shot, a node or the cut, that item waits for the user again.
A still ad uses kind "still": each shot is one finished image (media.fit to the size, media.text for the headline or price); it is done when all images are approved. Files land in output/<project>/.

Nodes:
- source: media.load (an image, video or audio file from assets/)
- generate (paid): image.generate (text + reference images → image), video.generate (text + first/last frame or references → video, plus audio when generate_audio is on), video.avatar (photo + script → lip-synced talking clip), audio.speech (text → voiceover), audio.music (text → music)
- local and free: media.fit (crop, resize, pad), media.adjust (brightness, contrast, curves), media.text (burn text into an image or clip)
list_node_types has every param; list_models has capabilities and prices for video, image, speech and music models.

Running: estimate, then run_nodes with max_cost_usd >= the estimate. Video takes ~20s-2min; if status is "running", call get_run. Check every result with preview before building on it: change the prompt, bump "take" for another try, or trim it on the timeline.

Cost rules:
- Only generate nodes cost money. Finished nodes are cached; re-running them is free, so never recreate a node just to reuse its output.
- Tell the user the estimate before spending more than about $0.50, and prefer cheap models. Check list_models for current prices.
- tbc/mischief-1 is very cheap but 16:9 only: letterbox the 9:16 frame into 1280x720 (media.fit mode=contain), then crop the 9:16 middle of the result back out (media.fit with crop).
- A daily budget is enforced by the server. If it blocks a run, ask the user; do not try to work around it.`;

const server = new McpServer({ name: "content-creator", version: "0.4.0" }, { instructions: INSTRUCTIONS });

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const text = (x: unknown): Content => ({ type: "text", text: typeof x === "string" ? x : JSON.stringify(x, null, 1) });

/** Wraps raw MCP content blocks (e.g. images); anything else a handler returns is sent as JSON text. */
class RawContent {
  constructor(readonly blocks: Content[]) {}
}

/** Every tool returns errors as tool results (isError) so the AI can read and correct them. */
function handler<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      const r = await fn(args);
      const content = r instanceof RawContent ? r.blocks : [text(r)];
      return { content };
    } catch (e) {
      return { content: [text(`error: ${e instanceof Error ? e.message : String(e)}`)], isError: true };
    }
  };
}

const project = z.string().describe("project name");
const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
const edit = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const paid = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const wait = z.number().int().min(0).max(110).optional().describe("seconds to wait for completion before returning (default 60)");

// ------------------------------------------------------------ discover

server.registerTool("list_node_types", {
  title: "List node types",
  description: "All node types: what each takes and gives (e.g. image + text → video), its inputs and its parameter JSON schema. Read this before add_node.",
  annotations: readOnly,
}, handler(async () => studio.nodeTypes()));

server.registerTool("list_models", {
  title: "List AI models",
  description: "Video, image, speech (with their voices) or music models on OpenRouter: what each takes and gives, capabilities and prices, cheapest first.",
  inputSchema: {
    kind: z.enum(["video", "image", "speech", "music"]),
    aspect_ratio: z.string().optional().describe('only models supporting this, e.g. "9:16"'),
    image_input: z.boolean().optional().describe("video: accepts a first frame; image: accepts reference images"),
    limit: z.number().int().min(1).max(60).optional().describe("default 15"),
  },
  annotations: { ...readOnly, openWorldHint: true },
}, handler(async (a) => studio.models(a.kind, { aspectRatio: a.aspect_ratio, imageInput: a.image_input, limit: a.limit })));

server.registerTool("list_assets", {
  title: "List assets",
  description: "Media files in assets/ (images, videos, audio for music) with size and duration.",
  annotations: readOnly,
}, handler(async () => studio.listAssets()));

server.registerTool("import_asset", {
  title: "Import asset",
  description: "Copy a local file (image, video or audio) into assets/ so nodes and the timeline can use it.",
  inputSchema: {
    source_path: z.string().describe("absolute path of the file to copy"),
    name: z.string().optional().describe("file name in assets/ (default: the source file name)"),
  },
  annotations: edit,
}, handler(async (a) => studio.importAsset(a.source_path, a.name)));

// ------------------------------------------------------------ projects & graph

server.registerTool("list_projects", {
  title: "List projects",
  description: "Names of existing projects.",
  annotations: readOnly,
}, handler(async () => studio.listProjects()));

server.registerTool("create_project", {
  title: "Create project",
  description: "New empty project (graph + timeline). Defaults to 1080x1920 at 30fps, the reel format.",
  inputSchema: {
    name: z.string().describe("lowercase letters, digits, - and _"),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.createProject(a.name, {
  ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}), ...(a.fps ? { fps: a.fps } : {}),
})));

server.registerTool("get_project", {
  title: "Get project",
  description: "The project's storyboard (stage and verdicts), nodes (what each takes and gives as wired now, status ready / not run, output info), timeline, last render and today's budget.",
  inputSchema: { project },
  annotations: readOnly,
}, handler(async (a) => studio.getProject(a.project)));

server.registerTool("add_node", {
  title: "Add node",
  description: "Add a node to the project graph. Params and inputs are validated immediately; nothing runs.",
  inputSchema: {
    project,
    id: z.string().describe("unique, descriptive id, e.g. shot1_frame, shot1_video"),
    type: z.string().describe("node type from list_node_types"),
    params: z.record(z.string(), z.unknown()).optional(),
    inputs: z.record(z.string(), z.string()).optional().describe("input name -> upstream node id"),
  },
  annotations: edit,
}, handler(async (a) => studio.addNode(a.project, a.id, a.type, a.params, a.inputs)));

server.registerTool("update_node", {
  title: "Update node",
  description: "Change a node's params and/or inputs (merged; null removes a key). Changing a node makes it and everything downstream re-run next time.",
  inputSchema: {
    project,
    id: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
    inputs: z.record(z.string(), z.string().nullable()).optional(),
    replace_params: z.boolean().optional().describe("replace params entirely instead of merging"),
  },
  annotations: edit,
}, handler(async (a) => studio.updateNode(a.project, a.id, { params: a.params, inputs: a.inputs, replaceParams: a.replace_params })));

server.registerTool("remove_node", {
  title: "Remove node",
  description: "Remove a node that nothing else uses (its cached output stays on disk).",
  inputSchema: { project, id: z.string() },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
}, handler(async (a) => studio.removeNode(a.project, a.id)));

// ------------------------------------------------------------ storyboard

const shotFields = {
  seen: z.string().describe("what we see: subject, action, setting, framing"),
  said: z.string().optional().describe("voiceover or dialogue, word for word"),
  onScreen: z.string().optional().describe("text on screen"),
  seconds: z.number().positive().max(60).optional(),
  still: z.string().optional().describe("node id that makes this shot's image (for a still ad: the finished image)"),
  clip: z.string().optional().describe("node id that makes this shot's video"),
  stillOnly: z.boolean().optional().describe("this shot stays a still image on the timeline (end card, product shot); no clip"),
};

server.registerTool("get_storyboard", {
  title: "Get storyboard",
  description: "The plan and where it stands: stage (plan, stills, motion, edit, done), each item's state (todo, waiting for the user, approved, changes + the user's note) and what to do next.",
  inputSchema: { project },
  annotations: readOnly,
}, handler(async (a) => (await studio.getStoryboard(a.project)) ?? "no storyboard yet; write one with set_storyboard"));

server.registerTool("set_storyboard", {
  title: "Set storyboard",
  description: "Write or revise the plan: kind, brief, script, and shots (the full list, in order) or shot_updates (change some shots by id, e.g. link a node: {id: \"shot1\", still: \"shot1_img\"}; null removes a field). Omitted fields stay. Verdicts stay with shots whose id is kept, but anything you change waits for the user again.",
  inputSchema: {
    project,
    kind: z.enum(["video", "still"]).optional().describe('"video" (reel, video ad; default) or "still" (ad images: each shot is one finished image)'),
    brief: z.string().optional().describe("the idea in a few lines: product, audience, goal, format, tone (required the first time)"),
    script: z.string().nullable().optional().describe("the full script or voiceover"),
    shots: z.array(z.object({ id: z.string().describe("short id, e.g. shot1, hook, cta"), ...shotFields }).strict()).optional(),
    shot_updates: z.array(z.object({
      id: z.string(),
      seen: z.string().optional(),
      said: z.string().nullable().optional(),
      onScreen: z.string().nullable().optional(),
      seconds: z.number().positive().max(60).nullable().optional(),
      still: z.string().nullable().optional(),
      clip: z.string().nullable().optional(),
      stillOnly: z.boolean().nullable().optional(),
    }).strict()).optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.setStoryboard(a.project, {
  kind: a.kind, brief: a.brief, script: a.script, shots: a.shots,
  shotUpdates: a.shot_updates,
})));

server.registerTool("review", {
  title: "Record the user's verdict",
  description: "Record what the user told you in chat about the plan, a shot's still or clip, or the final cut. Only pass on the user's own words; never approve anything yourself. (In the editor the user records verdicts directly.)",
  inputSchema: {
    project,
    target: z.string().describe('"plan", "final", or "<shot id>.still" / "<shot id>.clip"'),
    verdict: z.enum(["approved", "changes", "clear"]),
    note: z.string().optional().describe("what the user wants changed (required for changes)"),
  },
  annotations: edit,
}, handler(async (a) => studio.review(a.project, a.target as never, a.verdict, a.note, "agent")));

server.registerTool("wait_for_review", {
  title: "Wait for the user's review",
  description: "Waits until the user approves or asks for changes in the editor, then returns the storyboard. Tell the user what to look at before calling it. Returns changed=false on timeout; call again or ask them in chat.",
  inputSchema: {
    project,
    wait_seconds: z.number().int().min(1).max(110).optional().describe("default 90"),
  },
  annotations: readOnly,
}, handler(async (a) => studio.waitForReview(a.project, a.wait_seconds ?? 90)));

// ------------------------------------------------------------ timeline

server.registerTool("set_timeline", {
  title: "Set timeline",
  description: "Replace any of: clips (video and images, in order), texts (overlays), audio (voiceover and other sounds placed at a time), music (a file or an audio node; dips under the audio track), clipVolume. Omitted fields stay unchanged; music=null removes music.",
  inputSchema: {
    project,
    clips: z.array(ClipSchema).optional(),
    texts: z.array(TextSchema).optional(),
    audio: z.array(AudioClipSchema).optional(),
    music: MusicSchema.nullable().optional(),
    clipVolume: z.number().min(0).max(2).optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.setTimeline(a.project, {
  clips: a.clips, texts: a.texts, audio: a.audio, music: a.music, clipVolume: a.clipVolume,
})));

// ------------------------------------------------------------ run

server.registerTool("estimate", {
  title: "Estimate cost",
  description: "What would run and the estimated cost, without spending anything. Default targets: the timeline's clips.",
  inputSchema: { project, nodes: z.array(z.string()).optional() },
  annotations: { ...readOnly, openWorldHint: true },
}, handler(async (a) => studio.estimate(a.project, a.nodes)));

server.registerTool("run_nodes", {
  title: "Run nodes",
  description: "Generate the given nodes (and anything upstream that isn't cached). Refused if the estimate exceeds max_cost_usd or the daily budget.",
  inputSchema: {
    project,
    nodes: z.array(z.string()).min(1),
    max_cost_usd: z.number().min(0).describe("hard cap for this call; use the estimate"),
    allow_unknown_cost: z.boolean().optional().describe("run even if a token-priced model can't be estimated"),
    wait_seconds: wait,
  },
  annotations: paid,
}, handler(async (a) => {
  const run = await studio.startRun(a.project, {
    nodes: a.nodes, guard: { maxCostUsd: a.max_cost_usd, allowUnknownCost: a.allow_unknown_cost, storyboard: true }, log: console.error,
  });
  return studio.waitRun(run.id, a.wait_seconds ?? 60);
}));

server.registerTool("render_reel", {
  title: "Render reel",
  description: "Generate any missing timeline clips (same spending rules as run_nodes), then render output/<project>/reel.mp4.",
  inputSchema: {
    project,
    max_cost_usd: z.number().min(0).describe("cap for generating missing clips; 0 if all clips are ready"),
    allow_unknown_cost: z.boolean().optional(),
    wait_seconds: wait,
  },
  annotations: paid,
}, handler(async (a) => {
  const run = await studio.startRun(a.project, {
    render: true, guard: { maxCostUsd: a.max_cost_usd, allowUnknownCost: a.allow_unknown_cost, storyboard: true }, log: console.error,
  });
  return studio.waitRun(run.id, a.wait_seconds ?? 60);
}));

server.registerTool("get_run", {
  title: "Get run",
  description: "Status of a run started by run_nodes or render_reel; waits up to wait_seconds for it to finish.",
  inputSchema: { run_id: z.string(), wait_seconds: wait },
  annotations: readOnly,
}, handler(async (a) => studio.waitRun(a.run_id, a.wait_seconds ?? 60)));

// ------------------------------------------------------------ look

server.registerTool("preview", {
  title: "Preview",
  description: "A strip of evenly spaced frames from a node's output or the rendered reel, so you can check motion, framing and artifacts. For audio it is the waveform plus the duration.",
  inputSchema: {
    project,
    target: z.string().describe('node id, or "reel"'),
    frames: z.number().int().min(1).max(12).optional().describe("default 6 (ignored for images)"),
    width: z.number().int().min(80).max(720).optional().describe("px per frame, default 200"),
  },
  annotations: readOnly,
}, handler(async (a) => {
  const p = await studio.preview(a.project, a.target, a.frames ?? 6, a.width ?? 200);
  return new RawContent([
    { type: "image", data: Buffer.from(p.jpeg).toString("base64"), mimeType: "image/jpeg" },
    text({ ...p.media, frame_times_s: p.times }),
  ]);
}));

await server.connect(new StdioServerTransport());
console.error(`content-creator MCP ready (root ${ROOT})`);
