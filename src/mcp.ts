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
import { LookSchema } from "./core/grade.ts";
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
- 3D: model.generate (Image → 3D, Meshy) turns a picture of a product or character into a 3D model; connect more sides of the same thing (a character sheet's side and back views) as image2..image4 for a better back. A 3D model can't go on the timeline: model.view gives a picture of it from the front, right, back or left, e.g. as a reference for image.generate or a start image for video.generate (a turnaround from one photo). Needs the Meshy key.
- To reuse how a picture looks (a reverse prompt): image.describe reads an image and gives text (its style by default, or its subject, or a full prompt). Connect that node to the text input of image.generate or video.generate and its words are added to the end of their prompt when they run; preview shows the words. For a look used across projects, save the words as a library style instead.
- To swap a person in an existing video for a character (keep the dance, camera and sound): media.load the video → video.recast with the character's front picture as person1 (needs the fal.ai key). The prompt says who becomes whom and who stays.
- The usual chain for one clip: image.generate (the still) → video.generate with that still as firstFrame. Keep a character or product consistent by connecting the same reference image to every image.generate (ref1). video.frame grabs the last frame of a clip to start the next one from it.
- Workflows are saved projects to start from (list_workflows, create_project_from_workflow): e.g. a UGC product ad from one product photo.
- Characters with a sheet have one picture per view (face close-up, front, three-quarter, side, back) and a project where those are made: to change how a character looks, edit_image the face or front in that sheet, run its views, then update_character_from_sheet (never by generating loose pictures elsewhere). use_character adds a node per view: connect the face and front first, and the side or back when the shot sees them from there.
- Library (list_library): the user's reusable styles, prompt snippets and characters. Instead of pasting the same words into several prompts, write {{style:<id>}}, {{prompt:<id>}} or {{character:<id>}} in any prompt or text param: it is filled in with the entry's text when the node runs, so editing the entry updates every node that uses it (they go out of date together). use_character adds a character's pictures as shared reference nodes; apply_look puts a style's color and film look after a clip.

Work in stages through the project's storyboard, and let the user approve each stage before you pay for the next. They approve or ask for changes per item in the editor; they can also tell you in chat.
1. Plan (free): set_storyboard with a brief, the script and the shots: per shot what is seen, what is said, text on screen and seconds. Short shots (2-4 s) hide model flaws; put the hook in the first 2 s. Then ask the user to look and wait_for_review. Paid runs are refused until the plan is approved.
2. Timeline skeleton (free): set_timeline with one empty clip per shot ({id, title}), so the user sees the structure.
3. Stills (cents each): one image per shot, on that clip's canvas. list_assets has the user's product and character photos. Link each node to its shot (set_storyboard shot_updates: {id, still: node}), run it, preview it, and wait_for_review. On "changes", read the note, change the node (prompt, settings, or bump take) and run again; the item goes back to the user automatically.
4. Motion (most of the cost): video.generate with each approved still as firstFrame, or video.avatar when a person must say exact words. Link it as the shot's clip and set it as the timeline clip's node. Give the estimate first. A clip's run is refused while its still isn't approved.
5. Sound: audio.speech for voiceover (timeline audio), audio.music or an audio asset for music.
Look (free, any time after motion): the easy way to grade everything at once is set_timeline look: {adjust: {warmth, tint, lut (from list_assets), lut_strength, …}, film: {preset, grain, glow, …}}, applied to the whole video under the texts. To copy the colors of a reference video, load it with media.load, grab a typical frame with video.frame (at: "time"), and wire it as the reference of media.match on one clip with save_as; then use the saved LUT (assets/luts/<save_as>.cube) as look.adjust.lut. For one clip only, end its chain with media.adjust and then media.film (or media.match) and point the clip at the last one.
6. Edit: set_timeline (trims, speed, transitions, texts, audio, music), render_reel, preview target "reel", then wait_for_review for the final verdict.
get_storyboard always says the stage and what is next. Every verdict is tied to exactly what the user saw: when you change a planned shot, a node or the cut, that item waits for the user again.
Autopilot: only when the user explicitly tells you, in their own words, to go ahead without checking each step (e.g. "go ahead, generate whatever is needed, cap $50"), record it with set_autopilot: the stages they handed over, the total cap, and their words verbatim. Never turn it on because it seems convenient. While it is on, get_storyboard's next lines tell you which items you approve yourself (review with on_autopilot: true, after checking each result with preview); the editor shows those as approved on autopilot, apart from the user's own verdicts. The final cut always goes to the user.
A still ad uses kind "still": each shot is one finished image (media.fit to the size, media.text for the headline or price); it is done when all images are approved. Files land in output/<project>/.
If the user only wants a quick edit to an existing project (retime a clip, change a prompt), just do it; the storyboard is for making new pieces.
When the user wants a video like one they have, analyze_media it first: plan one shot per continuous take (each take is one video generation; fast camera moves stay inside their take), then draft_from_reference writes that plan for cents (or write it yourself with set_storyboard), and compare checks your clips against the reference.

Running: estimate, then run_nodes with max_cost_usd >= the estimate. How long it takes: estimate gives expected_seconds, from how long the same models took on this machine (video is often 2-5 min, an image well under a minute); tell the user, and while status is "running", call get_run with wait_seconds until then. Check every result with preview before building on it: change the prompt, or trim it on the timeline. To compare versions of a shot (more tries, or other models), use run_takes instead of copying nodes: every version is kept; list_takes shows them and pick_take uses one (free, it is already made). To change part of a picture (a character's earrings, the colour of their pants, a horn from another picture), use edit_image on the node that makes it instead of adding image nodes: mark the areas, say what to change, optionally give a picture to take it from; each edit is a new version of the same node (list_edits, keep_edits to go back). Prefer a model that edits well (list_edits → models).
Read the warnings that estimate and run_nodes return (and the notes on models in list_models): they say what a model will probably refuse, e.g. Seedance and realistic faces. When a node fails, get_run and get_project explain it under failures (a plain title, the provider's words and the fixes that fit); apply_fix applies one. A refused request costs nothing, but retrying the same request is usually refused again.

Cost rules:
- Only generate nodes cost money. Finished nodes are cached; re-running them is free, so never recreate a node just to reuse its output.
- Tell the user the estimate before spending more than about $0.50, and prefer cheap models. list_models has current prices and what each model supports.
- get_balances says what is left with each connected provider (OpenRouter dollars, Meshy credits, Kling units, fal dollars). Check it before a large run, and tell the user when a provider is nearly empty instead of letting runs fail.
- A daily budget is enforced by the server, and a project can have its own spending cap (get_storyboard → spending). If either blocks a run, ask the user; do not try to work around them.`;

const icon = await Bun.file(`${ROOT}/spiral-eye-logo/favicon.png`).bytes();
const server = new McpServer({
  name: "contenter", version: "0.5.0",
  icons: [{ src: `data:image/png;base64,${Buffer.from(icon).toString("base64")}`, mimeType: "image/png", sizes: ["64x64"] }],
}, { instructions: INSTRUCTIONS });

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

server.registerTool("get_balances", {
  title: "Provider balances",
  description:
    "What is left to spend with each connected provider, read from the provider (free): OpenRouter and fal in dollars, Meshy in credits " +
    "(with a dollar estimate), Kling in units of its prepaid packs, with what expires when. A provider whose key may not read its balance says so.",
  inputSchema: { fresh: z.boolean().optional().describe("read again now instead of using the last minute's answer") },
  annotations: { ...readOnly, openWorldHint: true },
}, handler(async (a) => studio.balances(a.fresh)));

server.registerTool("list_assets", {
  title: "List assets",
  description:
    "Media files in assets/ (images, videos, audio for music, 3D models as .glb) with size and duration, and color look files " +
    "(kind \"lut\", .cube) for media.adjust's lut param: the built-in ones in luts/ and the user's own.",
  annotations: readOnly,
}, handler(async () => [
  ...(await studio.listAssets()),
  ...(await studio.listLuts()).map((l) => ({ path: l.path, kind: "lut", name: l.name, ...(l.builtIn ? { built_in: true } : {}) })),
]));

server.registerTool("import_asset", {
  title: "Import asset",
  description: "Copy a local file (image, video or audio, a 3D model as .glb, or a .cube/.3dl LUT) into assets/ so nodes and the timeline can use it.",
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

server.registerTool("make_character_sheet", {
  title: "Make a character sheet",
  description: "Gives a library character the reference pictures that keep them the same in videos: a project (their sheet) with their " +
    "face close-up and full-body front picture, and the three-quarter, side and back views made from those two with their {{character:id}} " +
    "description. The entry is linked to it. Nothing is generated yet: estimate and run_nodes the sheet's views, preview them, then " +
    "update_character_from_sheet. To adjust the character later, edit_image the face or front node in the sheet (the views go out of date " +
    "and are made again from them), then update the library.",
  inputSchema: {
    id: z.string().describe("the character's id"),
    face: z.string().optional().describe("face close-up to start from (default: the character's face picture, or its first)"),
    front: z.string().optional().describe("full-body front picture to start from (default: its front picture, or its second)"),
    backdrop: z.string().optional().describe("the plain backdrop for every view, e.g. \"Plain seamless light grey studio backdrop.\""),
  },
  annotations: edit,
}, handler(async (a) => studio.library.makeSheet(a.id, { face: a.face, front: a.front, backdrop: a.backdrop })));

server.registerTool("update_character_from_sheet", {
  title: "Update a character from their sheet",
  description: "Copies each view's current picture (face, front, three-quarter, side, back) from the character's sheet into the library " +
    "entry, replacing that view's previous picture. Projects that use the character load the same files, so their nodes go out of date " +
    "and follow when generated again. Says which views changed and which aren't made yet. Free.",
  inputSchema: { id: z.string().describe("the character's id") },
  annotations: edit,
}, handler(async (a) => studio.library.updateFromSheet(a.id)));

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
  description: "Add a node to the project graph. Params and inputs are validated immediately; nothing runs. Inputs can be connected later with update_node: connect_first in the reply names the ones the node needs before it can run.",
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

server.registerTool("duplicate_node", {
  title: "Duplicate node",
  description: "Copy a node, keeping its inputs (it is fed by the same nodes), e.g. to try another prompt or model next to the first take. params are merged over the copy's settings (null removes one). Nothing is connected to the copy and nothing runs; point a clip or shot at it when it wins.",
  inputSchema: {
    project,
    id: z.string().describe("the node to copy"),
    new_id: z.string().optional().describe("id for the copy (default: the id with _2, _3, …)"),
    params: z.record(z.string(), z.unknown()).optional().describe("settings that differ from the original, e.g. {prompt: \"...\"}"),
    scene: z.string().nullable().optional().describe("clip whose canvas the copy goes on (default: the original's; null = shared)"),
  },
  annotations: edit,
}, handler(async (a) => studio.duplicateNode(a.project, a.id, { newId: a.new_id, params: a.params, scene: a.scene })));

server.registerTool("rename_node", {
  title: "Rename node",
  description: "Give a node a new id. Every reference follows: other nodes' inputs, timeline clips, overlays, sounds and music, the storyboard's still and clip links, canvas positions, and its last result. Its generated output stays (nothing reruns, verdicts stay).",
  inputSchema: { project, id: z.string(), new_id: z.string().describe("letters, digits, _ and -, starting with a letter") },
  annotations: edit,
}, handler(async (a) => studio.renameNode(a.project, a.id, a.new_id)));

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
  description: "The plan and where it stands: stage (plan, stills, motion, edit, done), each item's state (todo, waiting for the user, approved, changes + the user's note; by: editor, agent or autopilot) and what to do next. autopilot: the stages the user lets you approve yourself (null = none). spending: what the project has spent and its cap (cap_usd null = no cap).",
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
  description: "Record what the user told you in chat about the plan, a shot's still or clip, or the final cut. Only pass on the user's own words; never approve anything yourself, unless autopilot is on for that stage (get_storyboard → autopilot): then, after checking the result with preview, approve it with on_autopilot: true and it is recorded as approved on autopilot. The final cut is never approved on autopilot. (In the editor the user records verdicts directly.)",
  inputSchema: {
    project,
    target: z.string().describe('"plan", "final", or "<shot id>.still" / "<shot id>.clip"'),
    verdict: z.enum(["approved", "changes", "clear"]),
    note: z.string().optional().describe("what the user wants changed (required for changes); on autopilot, why it passes"),
    on_autopilot: z.boolean().optional().describe("true: you approve it yourself under the user's autopilot go-ahead, not passing on their words"),
  },
  annotations: edit,
}, handler(async (a) => studio.review(a.project, a.target as never, a.verdict, a.note, a.on_autopilot ? "autopilot" : "agent")));

server.registerTool("set_autopilot", {
  title: "Set autopilot and spending cap",
  description: "Only when the user explicitly asked for it in their own words. Records their go-ahead for you to approve some stages yourself (approve: plan, stills, clips; the final cut always goes to the user) and the most the project may spend in all (cap_usd; runs that would go over it are refused). user_said is their instruction, quoted word for word; the editor shows it next to the switch. approve: [] turns autopilot off (do that whenever the user wants to check things again); with approve: [] and a cap_usd it only sets the cap. Turning it on needs a cap. Free.",
  inputSchema: {
    project,
    approve: z.array(z.enum(["plan", "stills", "clips"])).describe("stages you may approve yourself; [] = autopilot off"),
    cap_usd: z.number().min(0).optional().describe("the most this project may spend in all, in USD, as the user said (counts what it has spent so far); omit to keep the current cap"),
    user_said: z.string().describe("the user's instruction, word for word, e.g. \"go ahead, generate whatever is needed (cap $50)\""),
  },
  annotations: edit,
}, handler(async (a) => studio.setAutopilot(a.project, { approve: a.approve, cap_usd: a.cap_usd, user_said: a.user_said, set_in: "chat" })));

server.registerTool("save_workflow", {
  title: "Save as workflow",
  description: "Save the project as a reusable workflow (workflows/<id>.json; list_workflows, create_project_from_workflow) with its nodes, timeline, storyboard and layout. Each field turns an exact piece of the project's text into a fill-in field: every place it appears in prompts, scripts, the storyboard, on-screen texts and clip titles becomes {{field}}, and the text becomes the field's default (e.g. each vignette's description, a product name). Its media files become slots to fill. Verdicts and autopilot are not saved, and an existing workflow is never overwritten. Free.",
  inputSchema: {
    project,
    title: z.string().describe("workflow name, e.g. \"Three uncanny vignettes\""),
    description: z.string().describe("what it makes, in a sentence or two, for the person picking it"),
    fields: z.array(z.object({
      label: z.string().describe("what the person fills in, e.g. \"Vignette 1\""),
      text: z.string().describe("the exact text from the project that becomes this field (copied from get_project / get_storyboard)"),
      multiline: z.boolean().optional().describe("a text box rather than one line (default: when the text has line breaks)"),
    }).strict()).optional(),
  },
  annotations: edit,
}, handler(async (a) => studio.saveAsWorkflow(a.project, { title: a.title, description: a.description, fields: a.fields })));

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
  description: "Replace any of: overlays (pictures over the main video: {node, start, in/out or duration}; silent unless volume is set), clips (in order; each may have a title, the node it shows, trims, speed, volume, a transition from the previous clip, a camera move for stills; a clip without a node is an empty slot), texts (overlays), audio (voiceover and other sounds placed at a time), music (a file or an audio node; dips under the audio track), clipVolume, look (colors and film texture for the whole video, applied under the texts: the same settings as media.adjust and media.film). Omitted fields stay unchanged; music=null and look=null remove them. Keep clip ids stable: each id is also that clip's canvas.",
  inputSchema: {
    project,
    clips: z.array(ClipSchema).optional(),
    overlays: z.array(OverlaySchema).optional(),
    texts: z.array(TextSchema).optional(),
    audio: z.array(AudioClipSchema).optional(),
    music: MusicSchema.nullable().optional(),
    clipVolume: z.number().min(0).max(2).optional(),
    look: LookSchema.nullable().optional()
      .describe("the look of the whole video, replacing the current one: adjust (as media.adjust) and/or film (as media.film; {} = 35mm). Applied after clips, transitions and overlays, before texts. null removes it"),
  },
  annotations: edit,
}, handler(async (a) => studio.setTimeline(a.project, {
  clips: a.clips, overlays: a.overlays, texts: a.texts, audio: a.audio, music: a.music, clipVolume: a.clipVolume, look: a.look,
})));

// ------------------------------------------------------------ run

server.registerTool("estimate", {
  title: "Estimate cost",
  description: "What would run, the estimated cost and how long it usually takes (expected_seconds, from earlier runs of the same models here), without spending anything. Also today's budget and the project's spending against its cap. Default targets: the timeline's clips. warnings: what the models will probably refuse (never blocks; fix it first or tell the user).",
  inputSchema: { project, nodes: z.array(z.string()).optional() },
  annotations: { ...readOnly, openWorldHint: true },
}, handler(async (a) => studio.estimate(a.project, a.nodes)));

server.registerTool("run_nodes", {
  title: "Run nodes",
  description: "Generate the given nodes (and anything upstream that isn't cached). Refused if the estimate exceeds max_cost_usd, the daily budget or the project's spending cap. Returns after wait_seconds even if still running; the hint says how long it usually takes.",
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

// takes: several versions of one node side by side, without copying the node

const takeVariant = z.object({
  take: z.number().int().min(0).optional().describe("the node's take param (another try with otherwise identical settings); 0 = none"),
  model: z.string().optional().describe("another model (list_models; it must handle what the node is wired for)"),
  params: z.record(z.string(), z.unknown()).optional().describe("any other params to change for this take (null removes one), e.g. {prompt: \"...\"}"),
}).strict();

server.registerTool("run_takes", {
  title: "Run takes",
  description: "Make other versions of a generate node to compare, WITHOUT changing its saved params or what it shows: more tries " +
    "(count), other models or other params (variants). Each runs on a copy of the graph, all in parallel, and is recorded as a take " +
    "(list_takes); pick_take then makes one the node's result for free. A variant made before is not paid for again. Same spending " +
    "rules as run_nodes (max_cost_usd, daily budget, storyboard approvals). Use estimate_only first to get the price.",
  inputSchema: {
    project,
    node: z.string(),
    variants: z.array(takeVariant).min(1).max(8).optional().describe("settings to try, each on top of the node's saved params; default: one, the saved params"),
    count: z.number().int().min(1).max(8).optional().describe("new tries of each variant (the take number is chosen so each is new); without it a variant made before returns that take"),
    max_cost_usd: z.number().min(0).describe("hard cap for this call; use the estimate"),
    allow_unknown_cost: z.boolean().optional(),
    estimate_only: z.boolean().optional().describe("only say what it would make and cost; spends nothing"),
    wait_seconds: wait,
  },
  annotations: paid,
}, handler(async (a) => {
  const req = { variants: a.variants, count: a.count };
  if (a.estimate_only) return studio.takes.estimate(a.project, a.node, req);
  const run = await studio.takes.start(a.project, a.node, req, {
    maxCostUsd: a.max_cost_usd, allowUnknownCost: a.allow_unknown_cost, storyboard: true,
  }, console.error);
  const summary = await studio.waitRun(run.id, a.wait_seconds ?? 60);
  if (summary.status === "running") return summary;
  const { current_take, takes } = await studio.takes.list(a.project, a.node);
  return { ...summary, current_take, takes: takes.map(({ params: _, ...t }) => t) };
}));

server.registerTool("list_takes", {
  title: "List takes",
  description: "Every version a generate node has made (normal runs, retakes, run_takes), newest first: n, key, model, cost, when, " +
    "which one is in use (current), how its params differ from the node's now, and whether it can be picked. A take made from an " +
    "earlier version of what feeds the node (why_not: inputs) can't be picked. preview a take's file to look at it.",
  inputSchema: { project, node: z.string() },
  annotations: readOnly,
}, handler(async (a) => studio.takes.list(a.project, a.node)));

server.registerTool("pick_take", {
  title: "Pick take",
  description: "Make a take the node's result: the node gets that take's params. Free and immediate (it is cached); everything " +
    "downstream follows as with any change, and a storyboard item showing this node waits for the user's verdict again.",
  inputSchema: {
    project,
    node: z.string(),
    take: z.union([z.number().int().min(1), z.string()]).describe("the take's n, or its key (6+ characters) from list_takes"),
  },
  annotations: edit,
}, handler(async (a) => studio.takes.pick(a.project, a.node, a.take)));

// ------------------------------------------------------------ edits: change parts of a picture

const markSchema = z.union([
  z.object({ type: z.literal("box"), x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0).max(1), h: z.number().gt(0).max(1) })
    .strict().describe("a rectangle: top-left corner and size, as fractions of the picture (0..1 from the top left)"),
  z.object({
    type: z.literal("brush"), points: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).min(1),
    size: z.number().gt(0).max(0.5).describe("stroke width as a fraction of the picture's width"),
  }).strict().describe("a painted stroke through these points (fractions of the picture)"),
]);

server.registerTool("edit_image", {
  title: "Edit a picture",
  description: "Change parts of a picture a node makes (image.generate, a loaded photo, any image node) WITHOUT adding nodes: " +
    "say what to change in notes, each with the areas it applies to (boxes or brush strokes, as fractions of the picture; none = " +
    "the whole picture) and optionally a picture to take it from (ref: an assets/ file or a node's output file). The model is shown " +
    "the picture with numbered coloured marks next to the clean one. keep_rest (default true) pastes the result back inside the marked " +
    "areas only, so nothing else can change. The edit goes on the node as a new version (params.edits) and the node runs: the canvas " +
    "stays one node, and everything wired after it follows. from_version edits an earlier version instead (later edits are dropped; " +
    "list_edits shows versions). Check the result with preview; to go back, keep_edits. Use preview to see the picture and choose " +
    "boxes first. Same spending rules as run_nodes; estimate_only first to get the price.",
  inputSchema: {
    project,
    node: z.string(),
    notes: z.array(z.object({
      text: z.string().min(1).describe("what to change there, in plain words"),
      marks: z.array(markSchema).optional().describe("where; omit for the whole picture"),
      ref: z.string().optional().describe("a picture to take it from, e.g. assets/horn.png"),
    }).strict()).min(1).max(8),
    model: z.string().optional().describe("image model (default: the best editor available; list_edits → models, best first)"),
    keep_rest: z.boolean().optional().describe("only the marked areas may change (default true)"),
    resolution: z.string().optional().describe("model's quality tier, e.g. \"2K\" (default: 2K when it has it)"),
    from_version: z.number().int().min(0).optional().describe("edit this version instead of the latest (0 = the picture before any edit)"),
    max_cost_usd: z.number().min(0).describe("hard cap for this call; use the estimate"),
    allow_unknown_cost: z.boolean().optional(),
    estimate_only: z.boolean().optional().describe("only say what it would cost; spends nothing"),
    wait_seconds: wait,
  },
  annotations: paid,
}, handler(async (a) => {
  const model = a.model ?? (await studio.editHistory(a.project, a.node)).default_model;
  if (!model) throw new Error("no image model that can edit is available");
  const step = { model, notes: a.notes, ...(a.keep_rest === undefined ? {} : { keep_rest: a.keep_rest }), ...(a.resolution ? { resolution: a.resolution } : {}) };
  if (a.estimate_only) return studio.estimateEdit(a.project, a.node, { step, from: a.from_version });
  const run = await studio.startEdit(a.project, a.node, { step, from: a.from_version }, {
    maxCostUsd: a.max_cost_usd, allowUnknownCost: a.allow_unknown_cost, storyboard: true,
  }, console.error);
  return studio.waitRun(run.id, a.wait_seconds ?? 60);
}));

server.registerTool("list_edits", {
  title: "List a picture's versions",
  description: "Every version of a picture: 0 is what the node itself makes, then the result of each edit (edit_image) with the notes " +
    "it was made from. Also the image models that can edit, best first, with what each is good at, and their price per picture.",
  inputSchema: { project, node: z.string() },
  annotations: readOnly,
}, handler(async (a) => studio.editHistory(a.project, a.node)));

server.registerTool("keep_edits", {
  title: "Go back to a version of a picture",
  description: "Make version n the picture's result (0 = before any edit); later edits are dropped from the node. Free and immediate: " +
    "every version is cached, and undo in the editor brings the later ones back.",
  inputSchema: { project, node: z.string(), version: z.number().int().min(0) },
  annotations: edit,
}, handler(async (a) => studio.keepEdits(a.project, a.node, a.version)));

// ------------------------------------------------------------ look

server.registerTool("preview", {
  title: "Preview",
  description: "A strip of evenly spaced frames from a node's output or the rendered reel, so you can check motion, framing and artifacts. For audio it is the waveform plus the duration; for a text node (image.describe), its words.",
  inputSchema: {
    project,
    target: z.string().describe('node id, or "reel"'),
    frames: z.number().int().min(1).max(12).optional().describe("default 6 (ignored for images)"),
    width: z.number().int().min(80).max(720).optional().describe("px per frame, default 200"),
  },
  annotations: readOnly,
}, handler(async (a) => {
  const p = await studio.preview(a.project, a.target, a.frames ?? 6, a.width ?? 200);
  if (!p.jpeg) return new RawContent([text(p.media)]);
  return new RawContent([
    { type: "image", data: Buffer.from(p.jpeg).toString("base64"), mimeType: "image/jpeg" },
    text({ ...p.media, frame_times_s: p.times }),
  ]);
}));

// ------------------------------------------------------------ copy a video

server.registerTool("analyze_media", {
  title: "Analyze a video to copy",
  description:
    "Free and local. Takes a reference video apart: its continuous takes (each one is one video generation), the hard cuts and crossfades " +
    "between them, and the fast camera moves inside a take (snap-zooms, whip-pans, push-ins, fast action) that a plain scene detector " +
    "mistakes for cuts. Also a few frames per take (JPEG paths), loudness (LUFS), silences, sudden sounds, whether the sound is speech, " +
    "music or effects, and a spectrogram. Returns the analysis, what drafting a plan from it would cost, and a contact sheet image " +
    "(a row of frames per take; white lines are cuts, yellow marks are fast moves). Cached per file content.",
  inputSchema: {
    path: z.string().describe("the video: absolute, or relative to the Contenter folder (e.g. assets/reference.mp4)"),
    project: z.string().optional().describe("the project the copy is for, so the draft price fits its format"),
  },
  annotations: readOnly,
}, handler(async (a) => {
  const analysis = await studio.analyzeMedia(a.path);
  const draft = await studio.estimateReferenceDraft(a.path, { project: a.project }).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  const sheet = await Bun.file(`${ROOT}/${analysis.contactSheet}`).arrayBuffer();
  return new RawContent([
    { type: "image", data: Buffer.from(sheet).toString("base64"), mimeType: "image/jpeg" },
    text({ ...analysis, draft_from_reference: draft }),
  ]);
}));

server.registerTool("draft_from_reference", {
  title: "Draft the plan from a reference video",
  description:
    "Paid, a few cents: sends each take's frames and the measured timings of a reference video to a vision model, which writes the " +
    "project's storyboard: a brief with one shared style suffix for every still prompt, and one shot per continuous take whose seen " +
    "field holds the still prompt (the opening frame), the motion in that one take (with its fast camera moves) and its sound, at the " +
    "take's measured length. It replaces the project's plan, which then waits for the user's approval as usual. analyze_media first; " +
    "its draft_from_reference field has the price. Revise the result with set_storyboard like any plan.",
  inputSchema: {
    project,
    path: z.string().describe("the reference video: absolute, or relative to the Contenter folder"),
    notes: z.string().optional().describe("what the user wants different, e.g. their own product, character or setting; leave out to copy as is"),
    model: z.string().optional().describe("an OpenRouter chat model that takes images (default: visionModel in config.json)"),
    max_cost_usd: z.number().min(0).describe("hard cap for this call; use the price from analyze_media"),
  },
  annotations: paid,
}, handler(async (a) => studio.draftFromReference(a.project, a.path, { maxCostUsd: a.max_cost_usd, model: a.model, notes: a.notes })));

server.registerTool("compare", {
  title: "Compare frames side by side",
  description:
    "Free. One picture with frames side by side, each from a node's output, the rendered reel or a file, at a time you choose: e.g. the " +
    "reference video's frame next to your clip at the matching moment, to judge a remake. Items are labelled with their node id or file name.",
  inputSchema: {
    project,
    items: z.array(z.object({
      node: z.string().optional().describe('node id, or "reel"'),
      path: z.string().optional().describe("a file instead of a node: absolute, or relative to the Contenter folder"),
      time: z.number().min(0).optional().describe("seconds into a video (default: its middle)"),
      label: z.string().optional().describe("caption under the frame (default: node id or file name)"),
    }).strict()).min(1).max(8),
    width: z.number().int().min(120).max(720).optional().describe("px per frame, default 360"),
  },
  annotations: readOnly,
}, handler(async (a) => {
  const c = await studio.compare(a.project, a.items, a.width ?? 360);
  return new RawContent([
    { type: "image", data: Buffer.from(c.jpeg).toString("base64"), mimeType: "image/jpeg" },
    text({ items: c.items }),
  ]);
}));

await server.connect(new StdioServerTransport());
console.error(`content-creator MCP ready (root ${ROOT})`);
