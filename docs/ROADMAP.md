# Roadmap

Where Contenter is going. The aim stays the same: the results of the paid tools (Krea, Higgsfield and the like) from cheap pay-per-use models, in an editor simple enough that the node graph never gets in the way.

## Done

- Engine with content-addressed caching, resumable video jobs, spending ledger and a daily budget
- Nodes: your media, text/image → image, text/image → video, talking photo, recast, image → 3D, 3D → image, voiceover, music, crop & resize, adjust colors (with warmth, tint and LUTs), film & VHS look, match colors, add text, grab frame
- Timeline: clips with trim, speed, volume, transitions and camera moves on stills; an overlay lane for cutaways over a talking clip; text; a sound track; music that ducks under speech; split, reorder, undo and redo
- A canvas per clip, with shared nodes for things several clips use
- Live preview of the timeline; full-quality export
- Workflows: save a project and start new ones from it, with media slots and fill-in fields
- MCP server with a storyboard and per-item approvals, so an agent can build a piece while you watch
- Improve prompt, model menus sorted by price that hide models a node can't use
- Settings: providers and their keys, how to connect an agent, the daily limit
- A second provider next to OpenRouter: Kling's own API for the Kling video models
- Meshy as a fourth provider, for 3D: Image → 3D (one picture, or up to four sides of the same thing) with pictures of the model from every side, 3D → Image to use a side of it, and an interactive 3D preview
- Providers as a hub: each provider's balance read from the provider (dollars, credits or units, with what expires when) in Settings and on the home screen, and for the agent (`get_balances`)
- fal.ai as a third provider, for Recast: swap the people in an existing video for a character or anyone in a photo (MiniMax H3 Max Recast, the model behind ElevenLabs' and similar to Higgsfield's Recast)
- HappyWan through fal.ai in Text → Video (from words, or a start and end image), at fal's launch price
- Looks: LUTs with warmth and tint, a Film & VHS node, one look for the whole video, and Match colors, which makes a LUT from a reference frame
- Library of styles, prompt snippets and characters, used through tokens in any prompt
- Takes: every paid version kept; more tries or other models without changing the node; pick one for free
- Run failures explained as they happen, with one-click fixes, model notes and warnings before spending
- Copy a video you like: take, cut and camera-move analysis, a drafted plan, side-by-side comparison
- Autopilot and a spending cap per project; workflows saved with fill-in fields; how long each model usually takes
- Character sheets: face close-up, front, three-quarter, side and back views made from two masters in their own project, linked to the library entry and updated from it in one step
- Edit picture: mark areas with boxes or a brush, a note per area (with a picture to copy from), only the marked areas change; every edit is a cached version of the same node, for the editor and the agent (`edit_image`)

## Next

### Game reels: from a recording to a post

The first complete job Contenter should do end to end: take gameplay recordings, make vertical reels from them, and post them to Instagram, YouTube Shorts and TikTok. Trim, split, speed, transitions, text, music that ducks and a 1080x1920 export at up to 60 fps exist. What is missing, in order:

**1. Make recordings usable**
- Large files. Uploads stop at 128 MB (Bun's default; a bigger file gets HTTP 413) and are held in memory, which is a minute or two of gameplay. Stream uploads to disk, and let a local install use a file where it is, without copying it.
- Reframing per clip. A 16:9 recording on a 9:16 timeline is cut to its middle, about a third of its width. Each clip needs a layout: a crop you drag (with a start and end position, so it follows the action), the whole picture over a blurred background, or two areas stacked (gameplay above; the HUD, a face camera or a second angle below).
- A font that ships with the app. The default, Avenir Next, exists only on Macs, so exporting any text fails on Linux and Windows.

**2. Make a good reel quickly**
- Mark moments: play a long recording, press a key at each good moment, and get each as a clip. Then suggestions from loudness and motion peaks, reusing the video analysis. Gameplay often has no speech, so finding clips from a transcript is not enough.
- Punch: freeze frame, speed ramp, zoom on a point, and a few sound effects.
- Captions (below), for a voiceover or commentary.
- A *Game reel* workflow: hook, gameplay, payoff, end card with the game's name and where to get it.
- Safe areas: show each app's buttons and caption area over the preview.

**3. Post it** (rules checked in the platforms' own docs, 21 December 2026)
- A **Publish** panel on a finished export: caption, hashtags and cover per platform, AI-made disclosure, preview, and a record of what was posted where. Nothing is sent without a click; the agent can prepare a post, not send it.
- *By hand* first: open the export on a phone from a QR code, with the caption ready to copy. Works for all three, needs no approval.
- *YouTube*: directly with your own Google project. Since 2 November 2026 uploads from unverified projects are no longer locked to private; the default limit is 100 a day. Google's Personal mode needs no verification when you are the only user. YouTube can hold a video until a set time itself.
- *Instagram*: directly with your own Meta app. Needs a professional (business or creator) account; an app that serves only your own account needs no App Review. Uploading a file from this computer needs the Facebook Login or Unified Login variant; the Instagram Login variant only takes a public link. Trial reels (shown to non-followers first) are available.
- *TikTok*: not directly with a personal app. TikTok's review refuses apps for private or personal use, and an app that hasn't been audited can only post privately. Options: by hand, a posting service that has been audited (Zernio, Upload-Post) as one more provider with its key in Settings, or our own audited app once Contenter is a public product with a website.
- Scheduling Instagram and TikTok needs something that is on at that time: an always-on Contenter (a home server) or a posting service.

**4. Learn from it**
- Views, retention and likes per post next to the project that made it, so the next hook is chosen on evidence.

### Easy to download and run

Keep one app: a local server with a web interface. The editor needs ffmpeg, large local files and keys that stay on your machine, which a hosted website can't give; and the same server can run at home and be opened from a laptop or phone, which a purely native app can't. So the native part is a shell around it, not a second app.

- **Separate the data folder from the code.** Today both are the repo folder, so a packaged app has nowhere to write. Projects, media, results, library and keys move to one folder the user can choose (`~/Contenter` by default), with existing folders found and kept. This comes first: it also makes updates, backups and moving to another computer safe.
- **One download per system** with `bun build --compile`. Tried in December 2026 on Linux: with a separate data folder, a single file served the editor, took an upload and exported a 1080x1920 60 fps video with text. Still to do: include ffmpeg (and meet its licence terms), the built-in LUTs, workflows and starters, and give the MCP server a command that doesn't need the repo. Build and test on each system, since the text renderer is a native module.
- **Then a desktop shell** with its own window, a file picker, drag and drop from the Finder, export notifications and updates. Tauri with the compiled server inside is the first candidate: small, and the most mature of the light ones. Electrobun fits Bun best but did worst in an independent comparison (July 2026); Electron is the safe fallback if the system's own web view causes trouble. Mac and Windows need code signing, or people get a warning when they open it.
- Not a rewrite in Swift or similar, unless real-time playback of many layers becomes the bottleneck.

**What decides more than native or web:** whether Contenter stays a tool people run with their own keys, or becomes a product with one-click *Connect TikTok*. One-click connection for other people needs apps approved by Google, Meta and TikTok, a website with a privacy policy, and a small server to keep the app secrets, which can't be in a download or an open repo.

### Subtitles and captions

Burned-in captions are what makes a reel watchable with the sound off, and the piece most worth taking from [OpenShorts](https://github.com/mutonby/openshorts), which transcribes with faster-whisper at word level and burns the result in with a choice of styles.

- A **Captions** lane on the timeline, filled from what is said: transcribe the sound track and the clips' own speech with word-level timestamps (whisper.cpp or faster-whisper locally, which is free; a hosted speech-to-text model as the alternative).
- Caption styles: word-by-word highlight, two-line blocks, karaoke fill; font, colour, position and safe areas reuse the text overlay renderer.
- Edit the words in a transcript panel; a correction retimes itself.
- Export an `.srt`/`.vtt` next to the video for platforms that take a caption file.
- For scripts the app already knows (voiceover text, talking-photo script), skip transcription and only align the words to the audio.

### Dubbing

OpenShorts dubs through ElevenLabs into 30+ languages with voice cloning. The same result here, built from nodes that already exist:

- **Translate** the transcript with a text model, keeping line lengths close to the original timing.
- **Speak** it with the Voiceover node. Its *voice to copy* input already clones a voice on models that support it, so the dub keeps the speaker.
- **Fit**: stretch or compress each line to its slot, and duck the original speech under it or remove it.
- **Lip sync** (optional): a video + audio → video node that re-times the mouth to the new language.
- One click: *Dub this project into…* makes a copy of the project per language, with captions translated too.

### More from OpenShorts worth having

- **Long video → clips**: paste a link or upload a long video, find the best moments from the transcript with a text model, and put each on the timeline as a clip.
- **Reframing on a face**: follow the speaker automatically, on top of the manual reframing in *Game reels*.
- **Hook overlays**: suggest the opening line from what is said in the clip, as an editable text item.
- **Edit by transcript**: click words to cut them out.
- **Titles, descriptions and thumbnails** for the finished video.

### Motion graphics

Animated titles, lower thirds, price tags, progress bars and logo stings are drawn, not generated, so they should be exact and free to render.

- A **Motion graphics** node that renders a small animation to a clip with a transparent background, to sit on the Overlay lane over any picture.
- Rendered with [Remotion](https://www.remotion.dev) (React components turned into video). It can output video with an alpha channel, can be driven from a script, runs on Bun, and is free for individuals and companies of up to three people. It needs a headless Chrome, which it downloads on first use.
- Start with a handful of templates with plain settings (text, colours, timing). Because a composition is React code, your agent can write new ones on request; Remotion publishes agent skills for that.
- The overlay lane needs position, size and transparency first, so an animation can sit in a corner or along the bottom rather than cover the frame.

## Later

**More ways to generate**
- More of Meshy: text → 3D, retexture, and rigging and animation (a character model that walks or dances, rendered as a clip); a turntable clip of a 3D model, rendered locally
- More direct providers (more of fal.ai's models, Replicate, a local ComfyUI or Ollama) behind the same nodes, so a node can use whichever is cheapest; and the rest of Kling's API (Kling 4.0, 2.6 with sound, lip sync, avatar)
- Lip sync node (video + audio → video), upscale and frame interpolation nodes, background removal, video → video restyle
- More text nodes (a script writer, describe a video) and text inputs on more nodes (voiceover, music), now that *Describe image* lets words flow from one node into another's prompt
- A sound-effects node, once a sound-effects model is on OpenRouter (today effects come from the video models' own sound)
- Start-and-end-frame chains made in one step ("continue this clip")

**Editing**
- Overlays with position and size: logo in a corner, picture-in-picture
- Keyframes for position, scale and opacity; text animation presets
- Reverse (speed ramps and freeze frame are in *Game reels*)
- Beat detection to cut on the music
- A Compare view in the editor (the agent has `compare`): the reference next to your clips at matched moments

**Still ads**
- One design exported in several sizes
- Brand kit: colours, fonts, logo

**Workflow and agent**
- Workflow gallery with previews; share a workflow with its example output
- Batch: run one workflow over a list (ten products, ten ads)
- Agent can propose a change as a diff you accept on the canvas
- Cost report per project and per model
- Library: edit notes, models and looks in the editor; remove a character's pictures; a product kind
- More model notes as refusals are seen (only Seedance's are recorded so far)
