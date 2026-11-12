# Contenter

A small tool for making marketing media (reels, video ads, still ads) from AI models on OpenRouter, without the cost of hosted tools or the complexity of ComfyUI.

- A **project** is a node graph plus a timeline, stored in `projects/<name>/project.json`.
- **Nodes** produce media, and each one says what it takes and gives: `image + text → video + audio`, `text → audio`, `image → image`. Some call AI models; others are free local ffmpeg steps. Any output connects to any input that accepts its kind, so models can be mixed freely.
- The **timeline** puts node outputs in order, trims them, adds text overlays, a sound track (voiceover) and music, and renders one MP4. A still ad needs no timeline: its last node is the result.
- Three front ends drive the same engine: the **editor UI**, an **MCP server** (so your own AI agent can build things for you, step by step), and a **CLI**. They all edit the same project files, so changes from one show up in the others immediately.

## Setup

Requires [Bun](https://bun.sh) and ffmpeg. Put your key in `.env`:

```
OPENROUTER_API_KEY=sk-or-v1-...
```

## Editor

```sh
bun run ui        # http://127.0.0.1:5170  (bun run ui:dev for hot reload while developing)
```

- **Sidebar:** your media (drop photos, videos or sound to upload), generate nodes, filters, and templates ("Animate a photo", "Same character, new scene", "Make a photo talk", "Still ad with a headline").
- **Canvas:** drag nodes in, connect outputs to inputs (only compatible ones snap), select to edit, Backspace to delete. Each card shows what it takes and gives as wired right now, its result, status, cost and generation time.
- **Preview:** the selected node's result or the rendered reel, always in a true 9:16 frame.
- **Settings:** fields come from each node's schema. Model fields list prices, and duration, resolution and aspect ratio only offer what the chosen model supports. "New take" re-rolls a finished generation.
- **Timeline:** clips as filmstrips (drag to reorder, select to trim), text overlays, a Sound lane for voiceover, and music (a file or a generated track) that turns itself down while the Sound lane plays.
- **Spending:** nothing paid runs on one click. Paid buttons show the estimate ("Generate ~$0.12") and need a second click ("Spend ~$0.12"). The daily budget meter is in the top bar.
- **Live updates:** when an AI builds a reel over MCP, you watch the nodes and timeline appear in the editor.

## Let your AI agent do it (MCP)

Copy `.mcp.example.json` to `.mcp.json` to register the server for Claude Code in this folder. Approve it once, then ask something like:

> Make a 10s reel of the character in assets/character.png: one shot of him in a café, one twirling his mustache, hook text "Monday mornings be like". Keep it under $0.50.

The server tells the agent to work the way people who make good AI ads work, and to show you each stage before paying for the next:

1. **Plan** (free): idea, script and shot list.
2. **Stills** (cents): one image per shot, refined until you approve.
3. **Motion** (most of the cost): each approved still becomes a clip.
4. **Sound:** voiceover and music.
5. **Edit:** timeline, text, render to `output/<project>/reel.mp4`.

You watch the project fill in live in the editor and can change any node yourself.

**Claude Desktop:** add this to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "content-creator": {
      "command": "/opt/homebrew/bin/bun",
      "args": ["/absolute/path/to/contenter/src/mcp.ts"]
    }
  }
}
```

### Tools

| group | tools |
|---|---|
| discover | `list_node_types`, `list_models`, `list_assets`, `import_asset` |
| build | `list_projects`, `create_project`, `get_project`, `add_node`, `update_node`, `remove_node` |
| timeline | `set_timeline` (clips with in/out, text overlays, sound track, music) |
| run | `estimate` (free), `run_nodes`, `render_reel`, `get_run` |
| look | `preview`: a frame strip of any node or the reel (a waveform for audio), so the AI can see its results |

### Spending guardrails

- Every paid call (`run_nodes`, `render_reel`) must pass `max_cost_usd`. It is refused before anything runs if the estimate is higher.
- A daily budget (`config.json` → `dailyBudgetUsd`, default $5) is enforced across all calls. Runs still in progress count against it.
- Models priced per token have no estimate. Those runs are refused unless `allow_unknown_cost` is set.
- Every paid generation is logged to `.cache/ledger.jsonl`.

## CLI

```sh
bun run gen character-hook --dry-run     # plan + cost, spends nothing
bun run gen character-hook veo_clip      # generate specific nodes (default: timeline clips)
bun run render character-hook            # generate missing clips + render the reel
bun run models --aspect 9:16             # video models + $/s   (--image, --speech, --music for the others)
bun run mcp                              # start the MCP server on stdio
```

The CLI has no budget caps, since you run it yourself, but it still writes to the ledger.

## Nodes

| type | takes → gives | |
|---|---|---|
| `media.load` | → image, video or audio | a file from `assets/` |
| `media.fit` | image or video → same | crop, then cover/contain to an exact size |
| `media.adjust` | image or video → same | brightness, contrast, saturation, gamma, tone-curve presets |
| `media.text` | image or video + text → same | burn in a headline, price or caption (still ads) |
| `image.generate` 💲 | text + images → image | reference images keep a character or product the same |
| `video.generate` 💲 | text + image → video (+ audio) | first/last frame or reference images; sound and speech when `generate_audio` is on |
| `video.avatar` 💲 | image + text → video + audio | a photo that says exactly your script, lip-synced |
| `audio.speech` 💲 | text → audio | voiceover in a voice you pick |
| `audio.music` 💲 | text → audio | a background track |

## Why it's fast and cheap

- **Results are cached by content.** A node reruns only when its params or upstream change. A paid generation is never repeated by accident. For a new variation, bump `take`.
- **Interrupted jobs resume.** Video job ids are saved before polling, so a killed run picks up the same job instead of paying again.
- **Bad settings fail before spending.** Params are checked against OpenRouter's published model capabilities first.
- **One ffmpeg pass per render.** Trims, scaling, concat, text and music mix happen in a single command. An unchanged timeline returns the cached render instantly.
- **Previews are small.** The AI gets ~30 KB JPEG frame strips, not videos.

## Layout

```
src/app.ts        service layer shared by UI + CLI + MCP (rules, budgets, runs)
src/server.ts     editor web server: JSON API, media with range requests, thumbnails, live events
src/mcp.ts        MCP server (stdio)
src/cli.ts        command line
src/core/         engine, projects, timeline render, text overlays, previews, ledger
src/nodes/        node definitions (schema + description + run)
src/providers/    OpenRouter client (video + image APIs, model capabilities, prices)
ui/               editor (React + React Flow, bundled by Bun, no build step)
projects/         one folder per project
assets/           source media; assets/fonts/ for extra fonts
```

## Roadmap

1. ✅ Engine + CLI
2. ✅ MCP server, timeline (clips, trims, text, music), image generation
3. ✅ Editor UI foundation: sidebar, canvas, preview, settings, timeline, live updates
4. ✅ Typed nodes (takes → gives), voiceover, music, talking avatar, text on images, sound track
5. Storyboard: the plan (idea, script, shots) lives in the project; you approve or ask for changes per shot, and the agent reads that before it spends
6. Takes and comparison: several takes or models per shot side by side, pick the winner
7. Still ads: one design exported in several sizes, logo overlay, brand kit (colors, fonts, logo)
8. Finishing: upscale, grain and grade, captions from speech, crossfades
