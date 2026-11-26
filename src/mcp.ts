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
import { AudioClipSchema, ClipSchema, MusicSchema, OverlaySchema, TextSchema } from "./core/project.ts";
import { LIBRARY_KINDS, StyleSchema } from "./core/library.ts";
import { FIX_IDS } from "./core/refusals.ts";

console.log = console.error;
await setupEnv();
const studio = new Studio(ROOT);

const INSTRUCTIONS = `Contenter makes short videos (reels, ads, animations) and still images from AI models, cheaply. A project is a timeline of clips; every clip has its own small canvas of nodes that make what the clip shows. The user watches everything you do live in the editor and can change any of it by hand afterwards, so keep the project tidy and readable.

How a project is put together
- Timeline: clips in order (the main video; each clip plays its own sound), overlays (pictures laid over the main video at a time, e.g. product close-ups over a talking head: the main clip's sound keeps playing under them), texts, a sound track (separate sounds placed at a time: voiceover, effects) and music. set_timeline writes it; each clip and overlay has an id.
- Sound stays with its picture: a talking clip belongs on the main video whole, with cutaways as overlays on top. Don't split a talking clip around b-roll or copy its audio to the sound track.
- Canvas per clip: pass scene: "<clip id>" to add_node so the node appears on that clip's canvas, and point the clip at the node that makes its picture (clip.node). Nodes used by several clips (a character sheet, a product photo) get no scene: they are shared.
- Nodes say what they take and give, e.g. image + text → video. list_node_types has every node, its inputs and params; get_project shows each node as wired now. An output only connects to an input of the same kind.
- The usual chain for one clip: image.generate (the still) → video.generate with that still as firstFrame. Keep a character or product consistent by connecting the same reference image to every image.generate (ref1). video.frame grabs the last frame of a clip to start the next one from it.
- Workflows are saved projects to start from (list_workflows, create_project_from_workflow): e.g. a UGC product ad from one product photo.
- Library (list_library): the user's reusable styles, prompt snippets and characters. Instead of pasting the same words into several prompts, write {{style:<id>}}, {{prompt:<id>}} or {{character:<id>}} in any prompt or text param: it is filled in with the entry's text when the node runs, so editing the entry updates every node that uses it (they go out of date together). use_character adds a character's pictures as shared reference nodes; apply_look puts a style's color and film look after a clip.

Work in stages through the project's storyboard, and let the user approve each stage before you pay for the next. They approve or ask for changes per item in the editor; they can also tell you in chat.
1. Plan (free): set_storyboard with a brief, the script and the shots: per shot what is seen, what is said, text on screen and seconds. Short shots (2-4 s) hide model flaws; put the hook in the first 2 s. Then ask the user to look and wait_for_review. Paid runs are refused until the plan is approved.
2. Timeline skeleton (free): set_timeline with one empty clip per shot ({id, title}), so the user sees the structure.
3. Stills (cents each): one image per shot, on that clip's canvas. list_assets has the user's product and character photos. Link each node to its shot (set_storyboard shot_updates: {id, still: node}), run it, preview it, and wait_for_review. On "changes", read the note, change the node (prompt, settings, or bump take) and run again; the item goes back to the user automatically.
4. Motion (most of the cost): video.generate with each approved still as firstFrame, or video.avatar when a person must say exact words. Link it as the shot's clip and set it as the timeline clip's node. Give the estimate first. A clip's run is refused while its still isn't approved.
5. Sound: audio.speech for voiceover (timeline audio), audio.music or an audio asset for music.
Look (free, any time after motion): to match a period or filmic look, end each clip's chain with media.adjust (warmth, tint, a LUT from list_assets) and then media.film (film grain, glow, VHS…), and point the clip at the last one.
6. Edit: set_timeline (trims, speed, transitions, texts, audio, music), render_reel, preview target "reel", then wait_for_review for the final verdict.
get_storyboard always says the stage and what is next. Every verdict is tied to exactly what the user saw: when you change a planned shot, a node or the cut, that item waits for the user again.
A still ad uses kind "still": each shot is one finished image (media.fit to the size, media.text for the headline or price); it is done when all images are approved. Files land in output/<project>/.
If the user only wants a quick edit to an existing project (retime a clip, change a prompt), just do it; the storyboard is for making new pieces.

Running: estimate, then run_nodes with max_cost_usd >= the estimate. Video takes ~20s-5min; if status is "running", call get_run. Check every result with preview before building on it: change the prompt, bump "take" for another try, or trim it on the timeline.
Read the warnings that estimate and run_nodes return (and the notes on models in list_models): they say what a model will probably refuse, e.g. Seedance and realistic faces. When a node fails, get_run and get_project explain it under failures (a plain title, the provider's words and the fixes that fit); apply_fix applies one. A refused request costs nothing, but retrying the same request is usually refused again.

Cost rules:
- Only generate nodes cost money. Finished nodes are cached; re-running them is free, so never recreate a node just to reuse its output.
- Tell the user the estimate before spending more than about $0.50, and prefer cheap models. list_models has current prices and what each model supports.
- A daily budget is enforced by the server. If it blocks a run, ask the user; do not try to work around it.`;

const server = new McpServer({ name: "contenter", version: "0.5.0" }, { instructions: INSTRUCTIONS });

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
  description: "Video, image, speech (with their voices) or music models on OpenRouter: what each takes and gives, capabilities and prices, cheapest first. notes: what is known to make a model refuse a request (read them before choosing).",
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
  description:
    "Media files in assets/ (images, videos, audio for music) with size and duration, and color look files " +
    "(kind \"lut\", .cube) for media.adjust's lut param: the built-in ones in luts/ and the user's own.",
  annotations: readOnly,
}, handler(async () => [
  ...(await studio.listAssets()),
  ...(await studio.listLuts()).map((l) => ({ path: l.path, kind: "lut", name: l.name, ...(l.builtIn ? { built_in: true } : {}) })),
]));

server.registerTool("import_asset", {
  title: "Import asset",
  description: "Copy a local file (image, video or audio, or a .cube/.3dl LUT) into assets/ so nodes and the timeline can use it.",
  inputSchema: {
    source_path: z.string().describe("absolute path of the file to copy"),
    name: z.string().optional().describe("file name in assets/ (default: the source file name)"),
  },
  annotations: edit,
}, handler(async (a) => studio.importAsset(a.source_path, a.name)));

// ------------------------------------------------------------ library

const libraryKind = z.enum(LIBRARY_KINDS).describe("style (words for a look, plus an optional color/film look), prompt (a reusable snippet) or character (a description plus reference pictures)");
const libraryId = z.string().describe("the entry's id, as in its token {{kind:id}}");

server.registerTool("list_library", {
  title: "List library",
  description: "The user's library of reusable styles, prompt snippets and characters (built-in starters and their own): each with its token to put in prompts, its text, and for styles the recommended models, notes and look; for characters their pictures (paths usable in media.load).",
  inputSchema: {
    kind: libraryKind.optional(),
    search: z.string().optional().describe("words to look for in the title, id, text or notes"),
  },
  annotations: readOnly,
}, handler(async (a) => studio.library.list({ kind: a.kind, search: a.search })));

server.registerTool("get_library_item", {
  title: "Get library item",
  description: "One library entry in full: its token, text, notes, recommended models, look (styles) or pictures and voice (characters).",
  inputSchema: { kind: libraryKind, id: libraryId },
  annotations: readOnly,
}, handler(async (a) => studio.library.get(a.kind, a.id)));

server.registerTool("save_library_item", {
  title: "Save to library",
  description: "Save a style, prompt snippet or character to the user's library so it can be reused in this and later projects. A character's pictures are copied in: from files (images) or from what a node made (from_node). Saving over an existing id needs overwrite (a built-in entry is then replaced by the user's own version; given fields replace, pictures are added). Returns the entry with its token.",
  inputSchema: {
    kind: libraryKind,
    title: z.string().describe("a short name, e.g. \"Noir night\" or \"Mara\""),
    text: z.string().optional().describe("what the token is replaced with: a style paragraph, a snippet, or a character's description (required except for characters, which default to their name)"),
    id: z.string().optional().describe("lowercase letters, digits and -; default: made from the title"),
    notes: z.string().optional().describe("tips for whoever uses it next, e.g. which models refuse it"),
    models: StyleSchema.shape.models.describe("styles: the image and video model ids it works well with"),
    look: StyleSchema.shape.look.describe("styles: params for media.adjust and media.film that apply_look puts after a clip"),
    voice: z.string().optional().describe("characters: a voice name for audio.speech or video.avatar"),
    images: z.array(z.string()).optional().describe("characters: picture files to copy in (assets/..., output/..., or absolute paths)"),
    from_node: z.object({ project: z.string(), node: z.string() }).optional().describe("characters: copy the picture this node made or loads"),
    overwrite: z.boolean().optional().describe("replace the entry with this id if there is one"),
  },
  annotations: edit,
}, handler(async (a) => studio.library.save(a)));

server.registerTool("delete_library_item", {
  title: "Delete library item",
  description: "Delete one of the user's own library entries (moved to .cache/trash/library). Built-in entries can't be deleted; deleting the user's version of one brings the built-in back. Lists the projects that still use it.",
  inputSchema: { kind: libraryKind, id: libraryId },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
}, handler(async (a) => studio.library.remove(a.kind, a.id)));

server.registerTool("use_character", {
  title: "Use a character",
  description: "Put a library character in a project: one shared media.load node (no scene) per picture, labelled with the character's name (pictures already in the project are reused). Returns the node ids and the token. Connect the nodes to ref1.. of image.generate or video.generate and put the token in their prompts.",
  inputSchema: { project, id: libraryId },
  annotations: edit,
}, handler(async (a) => studio.library.useCharacter(a.project, a.id)));

server.registerTool("apply_look", {
  title: "Apply a style's look",
  description: "Add a library style's look after what a clip or overlay shows, on its canvas: media.adjust then media.film (whichever the style has), and point the clip at the last one. Free and local; check it with preview.",
  inputSchema: { project, clip: z.string().describe("clip or overlay id on the timeline"), id: libraryId.describe("the style's id") },
  annotations: edit,
}, handler(async (a) => studio.library.applyLook(a.project, a.clip, a.id)));

// ------------------------------------------------------------ projects & graph

server.registerTool("list_projects", {
  title: "List projects",
  description: "Names of existing projects.",
  annotations: readOnly,
}, handler(async () => studio.listProjects()));

server.registerTool("list_workflows", {
  title: "List workflows",
  description: "Saved workflows to start a project from: what each makes, the media it needs (inputs) and the words to fill in (fields).",
  annotations: readOnly,
}, handler(async () => studio.workflows()));

server.registerTool("create_project_from_workflow", {
  title: "Create project from a workflow",
  description: "New project with the workflow's nodes and timeline already in place. Nothing is generated yet. Inputs left out stay empty slots the user fills in the editor.",
  inputSchema: {
    name: z.string().describe("lowercase letters, digits, - and _"),
    workflow: z.string().describe("workflow id from list_workflows"),
    title: z.string().optional().describe("display name"),
    inputs: z.record(z.string(), z.string()).optional().describe("input id -> file path, e.g. {product: \"assets/bottle.png\"}"),
    fields: z.record(z.string(), z.string()).optional().describe("field id -> words, e.g. {product_name: \"Glow Serum\"}"),
  },
  annotations: edit,
}, handler(async (a) => {
  const p = await studio.createFromWorkflow(a.name, a.workflow, { title: a.title, inputs: a.inputs, fields: a.fields });
  return studio.getProject(p.name);
}));

server.registerTool("create_project", {
  title: "Create project",
  description: "New empty project (graph + timeline). Defaults to 1080x1920 at 30fps, the reel format.",
  inputSchema: {
    name: z.string().describe("lowercase letters, digits, - and _"),
    title: z.string().optional().describe("display name, e.g. \"Umbrella man\""),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.createProject(a.name, {
  ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}), ...(a.fps ? { fps: a.fps } : {}),
}, a.title)));

server.registerTool("get_project", {
  title: "Get project",
  description: "The project's storyboard (stage and verdicts), nodes (what each takes and gives as wired now, which clip's canvas it is on, status ready / not run, output info), timeline, where each clip sits (layout), last render and today's budget.",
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
    scene: z.string().optional().describe("id of the timeline clip (or sound) whose canvas the node goes on; omit for nodes shared by several clips"),
  },
  annotations: edit,
}, handler(async (a) => studio.addNode(a.project, a.id, a.type, a.params, a.inputs, { scene: a.scene })));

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
  description: "Replace any of: overlays (pictures over the main video: {node, start, in/out or duration}; silent unless volume is set), clips (in order; each may have a title, the node it shows, trims, speed, volume, a transition from the previous clip, a camera move for stills; a clip without a node is an empty slot), texts (overlays), audio (voiceover and other sounds placed at a time), music (a file or an audio node; dips under the audio track), clipVolume. Omitted fields stay unchanged; music=null removes music. Keep clip ids stable: each id is also that clip's canvas.",
  inputSchema: {
    project,
    clips: z.array(ClipSchema).optional(),
    overlays: z.array(OverlaySchema).optional(),
    texts: z.array(TextSchema).optional(),
    audio: z.array(AudioClipSchema).optional(),
    music: MusicSchema.nullable().optional(),
    clipVolume: z.number().min(0).max(2).optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.setTimeline(a.project, {
  clips: a.clips, overlays: a.overlays, texts: a.texts, audio: a.audio, music: a.music, clipVolume: a.clipVolume,
})));

// ------------------------------------------------------------ run

server.registerTool("estimate", {
  title: "Estimate cost",
  description: "What would run and the estimated cost, without spending anything. Default targets: the timeline's clips. warnings: what the models will probably refuse (never blocks; fix it first or tell the user).",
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

server.registerTool("apply_fix", {
  title: "Apply a fix to a failed node",
  description:
    "Fix a node that didn't work, using one of the fixes its failure offers (get_run or get_project → failures). " +
    "remake_start_image: the image.generate that makes the video's start image switches to the image model the video model trusts " +
    "(Seedream 5.5 for Seedance) and drops its reference images, keeping the prompt (the character may look different). " +
    "switch_video_model: another video model (pass model, e.g. the one the fix names; settings move to what it supports). " +
    "sound_effects_only: adds \"Sound effects only, no music.\" to the prompt. turn_off_sound: generate_audio=false. " +
    "try_again: bumps take. Free and undoable like any edit; nothing runs. Returns the new estimate: then run_nodes.",
  inputSchema: {
    project,
    node: z.string().describe("the node that failed (the key in failures)"),
    fix: z.enum(FIX_IDS),
    model: z.string().optional().describe("switch_video_model: the video model to use (default: the cheapest that fits)"),
  },
  annotations: edit,
}, handler(async (a) => studio.applyFix(a.project, a.node, a.fix, { model: a.model })));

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
