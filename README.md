# Contenter

A small studio for making AI videos, reels and ads on your own machine, paying only for the models you use (through [OpenRouter](https://openrouter.ai)) instead of a subscription. It has a timeline like a video editor and a node canvas like ComfyUI, without ComfyUI's complexity.

- A **project** is a timeline of clips, plus overlays, text, a sound track and music.
- Every **clip has its own canvas**. Add a clip, and the canvas above it is where you make what the clip shows: a *Text → Image* node with your description, then an *Image → Video* node connected to it. The last node is what plays on the timeline.
- **Nodes are named by what goes in and what comes out.** Each card has its prompt, its model (with the price) and a Generate button that tells you what it costs before it spends.
- **Workflows** are saved projects to start from: nodes, timeline and all. Two are included: a UGC product ad from one product photo, and a painterly animation of a man sharing his umbrella in New York.
- Your **AI agent** can drive all of it over MCP (Claude Code, Claude Desktop, …) while you watch in the editor, and you can change anything by hand afterwards.
- **Copy a video you like**: Contenter finds its continuous takes, cuts and camera moves and reads its sound, and can draft the plan for a remake.
- **3D models** from a picture (through [Meshy](https://www.meshy.ai)): turn a product or a character into a model you can turn around, download as `.glb`, or use from any side as a picture.
- A **library** keeps the styles, prompt snippets and characters you reuse, and **looks** (LUTs, film grain, VHS, *Match colors*) grade one clip or the whole video.

Everything is a file in this folder: projects in `projects/`, your media in `assets/`, results in `output/`. Color looks (LUTs) for *Adjust colors* come from `luts/` (a few built in; `bun luts/make-luts.ts` remakes them) and from any `.cube` file you add, which goes to `assets/luts/`. The library is `library/` (starters in `library/builtin/`; your own entries are not in git).

## Setup

Requires [Bun](https://bun.sh) and ffmpeg.

```sh
bun install
bun run ui        # http://127.0.0.1:5170  (bun run ui:dev reloads while you change the code)
```

Open **Settings** (top right) and paste your [OpenRouter key](https://openrouter.ai/settings/keys). It is checked, then saved to `.env` in this folder; you can also write `OPENROUTER_API_KEY=sk-or-v1-...` there yourself.

## The editor

**Home** lists your projects and the workflows. *New project* asks for a name and a shape (vertical 9:16, portrait 4:5, square, wide 16:9).

**Timeline** (bottom)
- *Video*: the main picture. Click **+** for an empty clip, an upload, or one of your files. Click a clip to open its canvas. Drag a clip to reorder it, drag its edges to trim it. **Split** (or `S`) cuts the clip under the playhead in two.
- **A clip's sound belongs to the clip.** A video with sound shows its waveform as a strip under its picture, and the two always move together. Clips without sound say *silent*.
- *Overlay*: pictures laid over the main video for a while, such as a product close-up while someone keeps talking. An overlay covers the picture only; the main video's sound keeps playing under it. Drag it to where it should appear.
- Per clip, in the settings on the right: name, start and end, speed, the volume of its own sound, a transition from the previous clip (crossfade, dip to black, slide, wipe, zoom, blur), and a slow camera move for still images.
- *Text*: titles and captions that appear for a while; drag to move, drag the edges to change when they show.
- *Sound*: separate sounds that aren't part of a clip (a voiceover, an effect), each placed at a time. They play whatever picture is on screen, and moving clips does not move them.
- *Music*: one track under everything, which turns itself down while someone is talking.
- *Look of the whole video* (timeline bar): Adjust colors and Film & VHS settings for everything at once, applied over clips, transitions and overlays but under the text, in the preview and the export.
- The ruler moves the playhead; `Space` plays. The player on the right shows a quick half-size render of the timeline that updates as you edit. Clips that aren't generated yet show as grey, at their planned length.

**Canvas** (middle)
- Shows the nodes of the open clip. *Whole project* shows every node at once. Nodes that several clips use (a product photo, a character sheet) are shared and appear on every clip's canvas.
- An empty clip asks what it should show and adds the nodes for you: describe an image and bring it to life, describe a video, a person who talks, or your own file.
- Click a node in the library on the left and it is added to the open canvas, already connected when that makes sense. Or drag it in and connect the dots yourself: only matching kinds snap together (blue image, pink video, green sound).
- Wiring is forgiving. Let go of a wire anywhere on a node and it goes into the first free input that fits. To change a connection, pull it out of its input and drop it on another input or node; drop it on empty canvas to remove it. Clicking a wire shows a button that removes it.
- Shared nodes stay on every clip's canvas whether or not anything is connected to them, and you can drag them wherever you like; each canvas remembers its own arrangement.
- A node that several clips use says so on its card (*used in 3 clips*), and its settings list every node that takes it. To change a reference for every clip, change that node itself: everything made from it goes out of date together and is updated in one go from the top bar. To change it for one clip, add a node after it on that clip's canvas; if you then want that new version everywhere, its settings offer *Use this node there instead*.
- A clip that is out of date keeps playing its earlier version on the timeline and in the preview, marked *Out of date*, until it is generated again. Export always uses current results.
- **Generate** shows what the node costs; the first click works out the full price including any earlier step that isn't made yet, the second click spends. **Improve prompt** rewrites a rough idea into a fuller prompt for well under a cent. **Try again** makes a new version with the same settings.
- A result you paid for is never dropped from view. Change a node's settings or connections afterwards and its last result stays on the card, marked *Out of date*, with **Generate again** and a link to go back to the settings that made it (free). A node's settings are locked while it is generating.
- A model menu lists the cheapest models first and greys out the ones that can't do what the node is wired for (for example, a model that can't start from an image). It also shows what is known about the chosen model, such as what it tends to refuse.
- **Edit picture** (*Edit* on any picture's card, or in its settings): change parts of a picture without adding nodes. Draw a box or paint over an area, and say in a note what should change there; each note gets its own colour and number. A note without marks is for the whole picture. Paste a picture (`⌘V`) onto a note to have it copied, such as a horn or an earring from another photo. *Change only the marked areas* (on by default) pastes the result back inside the marks with soft edges, so nothing else can change. The model is shown the picture with your numbered marks next to the clean one, the way Photoshop's AI markup and Higgsfield's Draw-to-Edit work, since the image models have no masks. Each edit is a new version of the same node: the strip under the picture shows them all. *Use this version* goes back to one for free, *Change this edit* brings its notes back, *Try again* makes another try of the same notes, and *Hold to compare* shows the version before. The card says *2 edits*, and what is wired after the node follows the latest version. Model menus list the models that edit best first (Nano Banana 2.1 for faces and details, GPT Image 2.6 for big changes of shape).
- **Takes**: every version a paid node makes is kept. In its settings, *2 more tries* and *Try another model…* make new versions without changing the node (price shown first); open one big or two side by side and *Use this one* (free, it's already made). A take made from an earlier version of what feeds the node is marked and can't be used. The card says *3 takes*.
- **When a node doesn't work**, its card says why in plain words as soon as it happens, with buttons that fix it: remake the start image with Seedream, use another model, ask for sound effects only, make it silent, or try again. A fix only changes settings (`⌘Z` undoes it); Generate shows the price before spending. The provider's own words are under *Details*. Before you spend, *Spend $x* warns about what a model will probably refuse.

**Top bar**: undo and redo (`⌘Z`, `⇧⌘Z`; they also undo what your agent did), today's spending against your daily limit (and the project's spending against its cap, when it has one), **Generate all missing**, and **Export video**, which renders the full-quality file to `output/<project>/reel.mp4`. The **⋯** menu duplicates or deletes the project, or saves it as a workflow.

**Settings** (top right on the home screen, the gear in the editor's top bar)
- *Providers*: every AI service you connect, in one place. *What's left* shows the balance of each connected provider, read from the provider itself (OpenRouter and fal in dollars, Meshy in credits with a dollar estimate, Kling in units of its prepaid packs, with what lapses when), marked when it runs low, with a *Top up* link; the home screen shows the same in one line. Each card says what the provider powers here, and you can connect or disconnect it, check the connection, and see what a second of video costs through each. A key is checked before it is saved, and a key that doesn't work never replaces one that does. The page only ever shows the last four characters of a saved key. fal only shows its balance to keys made with the Full, Read-only or Billing preset; with an ordinary key the card says so.
- *Connect your agent*: the exact command and config for Claude Code, Claude Desktop and other MCP clients, with this folder's paths filled in.
- *Spending*: the daily limit and what is left of it today. The limit can be switched off; the meter then disappears from the editor's top bar.

**Storyboard** (tab next to Canvas) is where an agent's plan lives: you approve it, then each shot's image, then each clip, then the cut. Details below.
- **Copy a video you like**: pick or upload a video and Contenter finds its continuous takes (each becomes one generated clip), tells cuts and crossfades from fast camera moves inside a take, and reads its sound. Free. *Draft the plan from it* (a few cents) has a vision model write the plan: one shot per take with its opening still, its motion and its sound.
- **Autopilot**: hand stages (plan, stills, clips) to your agent with a spending cap for the project. It approves those on its own, shown as *Agent approved · on autopilot*; the final cut always comes back to you. A cap can also be set on its own: runs that would go over it are refused, for you and your agent.

**Library** (tab on the left): styles, prompt snippets and characters you reuse. In any prompt write `{{style:name}}`, `{{prompt:name}}` or `{{character:name}}`; it is filled in when the node runs, and changing the entry makes every node that uses it out of date. *Save to library* under a prompt keeps the selected words; *Save as character* in a picture's settings keeps a person's photos and description. A style can carry a look (*Apply look to this clip*).

**Character sheets.** Video models keep a person the same when they have seen them from every side, so a character can have a sheet: five pictures, each labelled with its view. A face close-up (identity and small details) and the whole figure from the front, three-quarter, side and back, standing relaxed on one plain backdrop. That is the set Kling's own guide asks for (front, side, back and a detail shot), plus the three-quarter view turnaround sheets add. *Make a character sheet* on a character (it needs a face close-up and a front picture) creates a project from the *Character sheet* workflow. The face and the front are the two pictures you adjust, with Edit picture. The three-quarter, side and back views are made from those two and the character's description, so after an adjustment they are out of date and *Generate all missing* makes them again. When they look right, *Update from sheet* copies all five into the library entry. Projects that use the character load those files, so they follow the next time they are generated. *Add to project* adds one node per view (*Pink Devil · Back*); connect the face and front first, and the side or back when a shot sees them from there. A picture node takes up to eight references.

### Nodes

| in the library | type | takes → gives | |
|---|---|---|---|
| Your media | `media.load` | → image, video or audio | a file from `assets/`, or an empty slot to fill |
| Text → Image, Image → Image | `image.generate` 💲 | text + images → image | up to 8 reference images keep a person or product the same (a character's sheet, a product, a place), or are edited; *Text to add* takes another node's words |
| Describe image | `image.describe` 💲 | image → text | a reverse prompt: a vision model writes down a picture's style (or what is in it, or a full prompt for it). Connect it to *Text to add* on an image or video node and the words go at the end of that prompt, so one reference picture gives several nodes the same look. Copy the words, or save them as a library style |
| Text → Video, Image → Video | `video.generate` 💲 | text + image → video (+ sound) | start and end images; the card says *with sound* or *silent*, and the model menu says which models can make sound; *Text to add* takes another node's words |
| Image → 3D | `model.generate` 💲 | image (up to 4) → 3D model | a textured 3D model (`.glb`) of the thing or person in the picture, plus pictures of it from the front, right, back and left. Connect the same thing from other sides (a character sheet's side and back views) and Meshy doesn't have to guess them. Meshy 7.5 (best), 7.1, or 6 Lite (cheaper, less detail); Ultra detail, material maps, an A or T pose for characters, a face count for lighter files. Needs the Meshy key |
| 3D → Image | `model.view` | 3D model → image | the model from the front, right, back or left, to use as a reference picture or a start image (a turnaround from one photo) |
| Talking photo | `video.avatar` 💲 | image + text → video + audio | a photo says exactly your script, lip-synced |
| Recast | `video.recast` 💲 | video + image + text → video + audio | swaps the people in a video (5-30 s) for the people in your photos, one photo per person, keeping the moves, camera, cuts and sound; the prompt says who becomes whom. Needs the fal.ai key |
| Voiceover | `audio.speech` 💲 | text → audio | a voice you pick reads your text |
| Music | `audio.music` 💲 | text → audio | a background track |
| Crop & resize | `media.fit` | image or video → same | vertical, square, wide, or any size |
| Adjust colors | `media.adjust` | image or video → same | brightness, contrast, color strength, warmth and tint, a color look from a LUT file with a strength, tone curves |
| Film & VHS look | `media.film` | image or video → same | 35mm, 16mm, Super 8 or VHS as a starting point; grain, softness, glow, vignette, flicker, gate weave, low resolution, color bleed, scanlines; black bars |
| Match colors | `media.match` | image or video + reference → same | moves its colors toward a reference frame (black and white levels, the cast in shadows and highlights, colorfulness); save the match as a LUT to reuse, or *Use it for the whole video* |
| Add text | `media.text` | image or video + text → same | a headline burned into the picture |
| Grab frame | `video.frame` | video → image | the last frame of a clip, to start the next clip from it |

Free nodes run by themselves as soon as they have what they need. Paid ones (💲) never run without you confirming the price.

### Workflows

A workflow is a JSON file in `workflows/`: a project's nodes, timeline and layout, the media slots to fill (`inputs`), and the words that get dropped into its prompts (`fields`, written `{{like_this}}`). Starting from one creates a normal project; nothing is generated until you say so.

- **UGC product ad** (`ugc-product-ad`, about $0.90): one product photo in, an 11-second vertical ad out. A creator holds the product and talks to the camera (Talking photo, one clip on the Video lane), two close-ups of the product sit on the Overlay lane while the voice keeps going, with on-screen text and music.
- **Character sheet** (`character-sheet`, about $0.20): a face close-up and a full-body front picture in; the three-quarter, side and back views out, in the same backdrop and light. Usually started from a library character with *Make a character sheet*.
- **Umbrella man in New York** (`umbrella-man`, about $0.60): four painterly shots with crossfades and a closing line. One character sheet is connected to every shot, so he looks the same throughout.

*Save as a workflow* in a project's ⋯ menu writes your own, and asks which of the project's words (a product name, a scene description) become fill-in fields.

## Providers

| provider | what it adds | how it charges |
|---|---|---|
| **OpenRouter** (needed) | every node: images, video, voices, music, the prompt helper | pay as you go from credit you top up |
| **Kling, direct** (optional) | Kling 4.0 Flash (up to 20 s, always with sound, up to 9 reference images, write `@image_1` in the prompt to point at one) and Kling 2.5 Turbo (animates a start image) | prepaid packs of units that expire: trial packs from $9 for 30 days, standard packs from $500 for 180 days |
| **Meshy** (optional) | the *Image → 3D* node: one picture of a product, a prop or a character (or up to four of its sides) becomes a textured 3D model with pictures of it from every side | credits from a Meshy plan (the API needs Pro, $20 a month for 1,000 credits, less paid yearly) or credit packs: 30 credits (about $0.60) for a textured model with Meshy 7.5, 15 with Meshy 6 Lite, +5 for Ultra detail |
| **fal.ai** (optional) | *HappyWan · fal.ai* in Text → Video: Alibaba's HappyWan from words, or from a start image, an end image or both, 2-45 s, sound included. And the *Recast* node: MiniMax H3 Max Recast, the model behind ElevenLabs' Recast. A video (5-30 s, no shot over 15 s) and one photo per new person give back the same video with those people in it, keeping the moves, camera, cuts and sound | pay as you go from credit you top up. HappyWan: $0.05 a second at 480p, $0.10 at 720p, $0.20 at 1080p, half that until 14 January 2027. Recast: $0.17 a second at 1080p ($0.085 at 768p), plus about $0.15 per second of source video |

Going direct is about which models you can reach, not about price. In November 2026 a second of 720p video cost $0.03 with the cheapest models on OpenRouter (Veo 3.1 Lite, Grok Imagine Video 1.5 Lite), $0.042 with Kling 2.5 Turbo and $0.094 with Kling 4.0 Flash at Kling's list prices. Settings shows the current comparison. A direct provider's models appear in the model menus once its key is saved, marked *direct* (or *through fal.ai*). fal.ai adds HappyWan, which OpenRouter also sells but fal sells at half price until 14 January 2027, and a node: *Recast* (Add → Video), for swapping a person in a video you already have, such as a library character into a dance clip.

A provider is a small driver: an entry in `src/providers/index.ts` (name, key, what it powers, a free connection check and, when the provider has one, a free balance check) and, for video, three functions in the shape of `src/providers/kling.ts` or `src/providers/fal.ts`: start a job, report on it, download the result.

## Let your AI agent do it (MCP)

Settings → *Connect your agent* has the command for your client with this folder's paths filled in. By hand: copy `.mcp.example.json` to `.mcp.json` (use the absolute path to `src/mcp.ts` if your client doesn't start servers from this folder), approve it once, then ask something like:

> Make a 12 second reel for my coffee brand from assets/bag.png: three shots, a voiceover, music. Keep it under $1.

or

> Start a project from the umbrella-man workflow, but set it in Tokyo at night.

The server tells the agent to work in stages through the storyboard, with your approval between them:

1. **Plan** (free): idea, script and shot list. Your agent can't spend money until you approve it.
2. **Stills** (cents): one image per shot, each on its clip's canvas. You approve each or ask for changes; the agent reads your note and redoes it.
3. **Motion** (most of the cost): each approved still becomes a clip. A clip can't be generated while its still isn't approved.
4. **Sound:** voiceover and music.
5. **Edit:** timeline, text, export, then your verdict on the cut.

You give verdicts in the editor (the agent waits with `wait_for_review`) or tell the agent in chat (it records them with `review`, marked "via your agent"). A verdict sticks to exactly what you saw: when the agent changes that shot, node or cut, it comes back to you.

**Autopilot:** tell your agent "go ahead, generate whatever is needed (cap $50)" and it records your words with `set_autopilot`. It then approves the stages you handed over on its own, after checking each result. The final cut always comes back to you.

**Claude Desktop:** add this to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "contenter": {
      "command": "/opt/homebrew/bin/bun",
      "args": ["/absolute/path/to/contenter/src/mcp.ts"]
    }
  }
}
```

| group | tools |
|---|---|
| edit | `edit_image` (notes with boxes or brush strokes and a picture to copy from, on any picture node; a new version of the same node), `list_edits` (versions, and the models that edit best), `keep_edits` (go back to a version; free) |
| discover | `list_node_types`, `list_models` (with notes on what a model refuses), `list_assets` (media and LUTs), `import_asset`, `list_workflows` |
| library | `list_library`, `get_library_item`, `save_library_item`, `delete_library_item`, `use_character` (a node per view), `make_character_sheet`, `update_character_from_sheet`, `apply_look` |
| build | `list_projects`, `create_project`, `create_project_from_workflow`, `get_project`, `add_node` (with `scene`: the clip whose canvas it goes on), `update_node`, `remove_node`, `duplicate_node`, `rename_node`, `save_workflow` (with fill-in fields) |
| plan | `get_storyboard`, `set_storyboard`, `review`, `wait_for_review`, `set_autopilot` |
| timeline | `set_timeline` (clips with trims, speed, volume, transitions and camera moves; overlays over the main video; texts; sound track; music; `look`: one grade for the whole video) |
| run | `estimate` (free; warnings, and how long it usually takes), `run_nodes`, `apply_fix`, `render_reel`, `get_run` |
| takes | `run_takes` (more tries or other models, without changing the node), `list_takes`, `pick_take` |
| copy | `analyze_media` (takes, cuts, camera moves, sound; free), `draft_from_reference` (a plan from it; cents), `compare` (frames side by side) |
| look | `preview`: a frame strip of any node or the exported video (a waveform for audio), so the AI can see its results |

### Spending guardrails

- In the editor nothing paid runs on one click, and every button shows its price first.
- For the agent: paid runs are refused until you approve the plan, and a shot's clip is refused until you approve its still. Every paid call must pass `max_cost_usd` and is refused if the estimate is higher.
- A project can have a spending cap (Storyboard tab → *Autopilot*); runs that would go over it are refused, for you and your agent.
- A daily limit (Settings → *Spending*, or `config.json` → `dailyBudgetUsd`; default $5) covers the editor and the agent. Runs still in progress count against it. It can be switched off there (`dailyBudgetEnabled: false`); the per-call maximum for the agent stays.
- Every paid generation is logged to `.cache/ledger.jsonl`.

## CLI

```sh
bun run gen my-project --dry-run         # what would run and what it costs; spends nothing
bun run gen my-project shot1             # generate specific nodes (default: everything on the timeline)
bun run render my-project                # generate what's missing, then export
bun run models --aspect 9:16             # video models and $/s   (--image, --speech, --music for the others)
bun run mcp                              # start the MCP server on stdio
```

The CLI has no budget caps, since you run it yourself, but it still writes to the ledger.

## Why it's fast and cheap

- **Results are cached by content.** A node reruns only when its settings or what feeds it change, so a paid generation is never repeated by accident.
- **Interrupted jobs resume.** Video job ids are saved before polling, so a killed run picks up the same job instead of paying again.
- **Bad settings fail before spending.** Settings are checked against the model's published capabilities first.
- **One ffmpeg pass per render.** Trims, speed, transitions, text and the sound mix happen in a single command; an unchanged timeline returns the cached render at once.
- **Prices learned from use.** Models billed by the token (Nano Banana, GPT Image) have no list price, so their estimate is what they cost in your last runs, from the ledger.
- **Cheap models first.** Model menus are sorted by price, and `config.json` → `promptModel` picks the small text model behind *Improve prompt*; `visionModel` picks the one that looks at pictures: it drafts a plan from a reference video and writes for *Describe image* (a node can name a cheaper one under More settings).
- **Nothing you paid for is lost.** Every paid result is recorded in `.cache/takes/`, so a version can always be found and used again, and a node's last error is kept in `.cache/last/` until it is fixed.
- **Refusals are spotted early.** Known model rules (such as Seedance refusing start images with realistic faces it didn't make) are warned about before spending; a refused request costs nothing.

## Layout

```
src/app.ts        everything the editor, the CLI and the MCP server can do (rules, budgets, runs)
src/server.ts     editor web server: JSON API, media with range requests, thumbnails, live events
src/mcp.ts        MCP server (stdio)
src/cli.ts        command line
src/core/         engine and cache, projects and undo history, timeline timing and render, storyboard, workflows
src/nodes/        node definitions (settings, description, run)
src/providers/    providers and their keys: OpenRouter (video, image, speech, music, text; capabilities and prices), Kling direct (video) and fal.ai (HappyWan, Recast)
ui/               the editor (React + React Flow, bundled by Bun, no build step)
workflows/        saved workflows
luts/             built-in color looks (.cube) and the script that makes them
library/          reusable styles, snippets and characters (builtin/ is shared; the rest is yours, not in git)
projects/         one folder per project        (yours; not in git)
assets/           your media; assets/fonts/ for extra fonts   (yours; not in git)
docs/ROADMAP.md   what is planned
```

## License

[MIT](LICENSE) © [Strai](https://strai.cc).
