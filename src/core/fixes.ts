import { registry } from "../nodes/index.ts";
import { alwaysHasSound, videoModel, videoModels } from "../providers/index.ts";
import { modelFamily, modelLabel, notesFor, type ModelNote, type NoteRule } from "../providers/notes.ts";
import { imageModel, pricePerSecond, type VideoModel } from "../providers/openrouter.ts";
import { classify, type Failure, type FailureCode, type FixId } from "./refusals.ts";
import type { Graph, GraphNode } from "./types.ts";

/**
 * One-click fixes for a node that didn't work, and warnings before spending, both from what is
 * known about the models (providers/notes.ts) and how the graph is wired. A fix only edits the
 * graph; generating again is a separate, priced step.
 */

/** A fix as offered on a failed node. `model`: the model switch_video_model moves to. `caution`: a side effect always worth saying. */
export interface Fix { id: FixId; label: string; note?: string; caution?: string; model?: string }

/** A failed node's error explained, with the fixes that fit it. */
export type FailureView = Omit<Failure, "fixes"> & { fixes: Fix[] };

/** Explains why node `id` failed and which fixes fit it as it is wired now. */
export async function describeFailure(graph: Graph, id: string, message: string): Promise<FailureView> {
  const node = graph.nodes[id];
  const f = classify(message, { type: node?.type, model: str(node?.params?.model) || undefined });
  return { ...f, fixes: await offerFixes(graph, id, f.fixes, f.code).catch(() => []) };
}

/** Something that will probably go wrong if this runs. Never blocks. */
export interface Warning { node: string; rule: NoteRule; text: string }

const REF_INPUTS = /^ref\d+$/;
const SFX_ONLY = "Sound effects only, no music.";
const usdPerSecond = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2).replace(/0$/, "")}/s`;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Where an input's picture comes from: the node that made it, and the filters (crop, colours, …) it passed on the way. */
export function imageSource(graph: Graph, id: string, input: "firstFrame" | "lastFrame" = "firstFrame"): { id: string; node: GraphNode; via: string[] } | null {
  let src = graph.nodes[id]?.inputs?.[input];
  const via: string[] = [];
  while (src && via.length < 50) {
    const n = graph.nodes[src];
    if (!n) return null;
    const def = registry[n.type];
    if (def?.io.gives === "same" && n.inputs?.media) {
      via.push(src);
      src = n.inputs.media;
      continue;
    }
    return { id: src, node: n, via };
  }
  return null;
}

const faceNote = (model: string) => notesFor(model).find((n) => n.rule === "face_start_image");
const refsOf = (n: GraphNode) => Object.keys(n.inputs ?? {}).filter((k) => REF_INPUTS.test(k));
const soundOn = (n: GraphNode) => n.params?.generate_audio === true || alwaysHasSound(str(n.params?.model));
const hasTake = (type: string) => !!(registry[type]?.params as unknown as { shape?: Record<string, unknown> } | undefined)?.shape?.take;

/** Why a start image would be refused under a face rule, in a few words; null when it is the kind it takes. */
function faceProblem(note: ModelNote, src: { node: GraphNode } | null): string | null {
  if (!src) return null;
  const n = src.node;
  if (n.type === "image.generate") {
    const model = str(n.params?.model);
    if (!note.trusts?.test(model)) return `it is made by ${modelLabel(model)}`;
    if (refsOf(n).length) return "it is made with a reference image";
    return null;
  }
  if (n.type === "media.load") return "it is a picture of yours";
  return `it comes from ${registry[n.type]?.title ?? n.type}`;
}

// ------------------------------------------------------------ warnings

const MUSIC_WORD = "music(?:al)?|melod(?:y|ies|ic)|songs?|singing|score|soundtrack|tunes?|jingle|lullaby";
const MUSIC = new RegExp(`\\b(${MUSIC_WORD})\\b`, "i");
/** "no music", "without music or singing": asking for no music is fine. */
const NO_MUSIC = new RegExp(`\\b(?:no|without|not any|avoid)\\s+(?:\\w+\\s+){0,2}?(?:${MUSIC_WORD})\\b(?:\\s*(?:,|or|and|nor)\\s*(?:${MUSIC_WORD})\\b)*`, "gi");

/** The word in a prompt that asks for music, if any. */
export function musicWord(prompt: string): string | null {
  if (/sound effects only/i.test(prompt)) return null;
  return MUSIC.exec(prompt.replace(NO_MUSIC, " "))?.[1] ?? null;
}

/**
 * What will probably be refused among the nodes about to run (`ids`). A start image is checked
 * when either it or the clip it starts will run, so a still isn't paid for only to be refused later.
 */
export function preflight(graph: Graph, ids: string[]): Warning[] {
  const running = new Set(ids);
  const out: Warning[] = [];
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (node.type !== "video.generate") continue;
    const model = str(node.params?.model);
    const family = modelFamily(model);
    for (const note of notesFor(model)) {
      if (note.rule === "face_start_image") {
        for (const input of ["firstFrame", "lastFrame"] as const) {
          const src = imageSource(graph, id, input);
          if (!src || !(running.has(id) || running.has(src.id))) continue;
          const why = faceProblem(note, src);
          if (!why) continue;
          out.push({
            node: id, rule: note.rule,
            text: `${family} will likely refuse this ${input === "firstFrame" ? "start" : "end"} image if it shows a realistic face: ${why}, ` +
              `and ${family} only takes faces that ${note.remakeWith ? modelLabel(note.remakeWith) : "its own image model"} made from words alone.`,
          });
        }
      }
      if (note.rule === "music_with_sound" && running.has(id) && soundOn(node)) {
        const word = musicWord(str(node.params?.prompt));
        if (word) {
          out.push({
            node: id, rule: note.rule,
            text: `With sound on, asking for "${word}" may trip ${family}'s copyright filter after minutes of work. Ask for sound effects only.`,
          });
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------ offering fixes

/** Video models that could take over a clip: start from the same images, the same shape, sound if it had sound; cheapest first. */
async function standIns(node: GraphNode, code?: FailureCode): Promise<{ m: VideoModel; perSecond: number }[]> {
  const current = str(node.params?.model);
  const family = current.split("/")[0] + "/" + modelFamily(current).toLowerCase();
  const aspect = str(node.params?.aspect_ratio);
  const resolution = str(node.params?.resolution);
  const first = !!node.inputs?.firstFrame;
  const fits = (m: VideoModel) =>
    !!m.supported_durations?.length
    && !m.id.toLowerCase().startsWith(family)
    && !(code === "face_refused" && faceNote(m.id))
    && (!first || !!m.supported_frame_images?.includes("first_frame"))
    && (!node.inputs?.lastFrame || !!m.supported_frame_images?.includes("last_frame"))
    && (!m.needs_first_frame || first)
    && (!aspect || !m.supported_aspect_ratios || m.supported_aspect_ratios.includes(aspect));
  const priced = (await videoModels()).filter(fits).flatMap((m) => {
    const res = m.supported_resolutions?.includes(resolution) ? resolution : m.supported_resolutions?.includes("720p") ? "720p" : m.supported_resolutions?.[0];
    const perSecond = pricePerSecond(m, res, soundOn(node) && !!m.generate_audio, first);
    return perSecond == null ? [] : [{ m, perSecond }];
  });
  // a clip that had sound keeps it, when any model that fits can make sound
  const sound = priced.filter((x) => x.m.generate_audio);
  return (soundOn(node) && sound.length ? sound : priced).sort((a, b) => a.perSecond - b.perSecond);
}

const shortName = (m: VideoModel) => (m.name ? m.name.replace(/^[^:]+:\s*/, "") : modelLabel(m.id));

/** The fixes among `candidates` that fit this node as it is wired, with plain labels. */
export async function offerFixes(graph: Graph, id: string, candidates: FixId[], code?: FailureCode): Promise<Fix[]> {
  const node = graph.nodes[id];
  if (!node) return [];
  const video = node.type === "video.generate";
  const prompt = str(node.params?.prompt);
  const out: Fix[] = [];
  for (const fix of candidates) {
    if (fix === "remake_start_image" && video) {
      const note = faceNote(str(node.params?.model));
      const src = imageSource(graph, id);
      if (!note?.remakeWith || src?.node.type !== "image.generate") continue;
      const refs = refsOf(src.node).length;
      if (str(src.node.params?.model) === note.remakeWith && !refs) continue;
      const direct = src.via.at(-1) ?? id;
      const others = Object.entries(graph.nodes).filter(([k, n]) => k !== direct && Object.values(n.inputs ?? {}).includes(src.id)).length;
      out.push({
        id: fix, label: `Remake the start image with ${modelLabel(note.remakeWith)}`,
        ...(refs ? { caution: "The character may look different." } : {}),
        note: `It is made again from its words alone${refs ? ", without the reference image, so the character may look different. Describe them in its words" : ", so it will look different"}.` +
          (others ? ` It is also used by ${others} other ${others === 1 ? "node" : "nodes"}.` : ""),
      });
    } else if (fix === "switch_video_model" && video) {
      for (const { m, perSecond } of (await standIns(node, code).catch(() => [])).slice(0, 2)) {
        out.push({ id: fix, model: m.id, label: `Use ${shortName(m)} instead`, note: `${usdPerSecond(perSecond)}${m.generate_audio ? ", can make sound" : ", silent"}. Settings it doesn't have move to the nearest ones it does.` });
      }
    } else if (fix === "sound_effects_only" && video && soundOn(node) && !/sound effects only/i.test(prompt)) {
      out.push({ id: fix, label: "Ask for sound effects only", note: `Adds “${SFX_ONLY}” to what you asked for.` });
    } else if (fix === "turn_off_sound" && video && node.params?.generate_audio === true) {
      out.push({ id: fix, label: "Make it silent", note: "Turns its sound off. Add music or a voiceover on the timeline instead." });
    } else if (fix === "try_again" && registry[node.type]?.paid && hasTake(node.type)) {
      out.push({ id: fix, label: "Try again", note: "A new try with the same settings." });
    }
  }
  return out;
}

// ------------------------------------------------------------ applying fixes

/** The value in `allowed` nearest to `value`: the same one when allowed, else the closest number or ratio. */
function nearest<T extends string | number>(value: T | undefined, allowed: T[] | null | undefined): T | undefined {
  if (value === undefined || !allowed?.length || allowed.includes(value)) return value;
  const num = (v: string | number) => (typeof v === "number" ? v : v.includes(":") ? Number(v.split(":")[0]) / Number(v.split(":")[1]) : Number.parseFloat(v));
  const target = num(value);
  if (!Number.isFinite(target)) return allowed[0];
  return allowed.filter((a) => Number.isFinite(num(a))).reduce((a, b) => (Math.abs(num(b) - target) < Math.abs(num(a) - target) ? b : a), allowed[0]!);
}

/** Moves a node's settings onto what `model` supports, dropping what it can't take. */
function setVideoModel(node: GraphNode, m: VideoModel) {
  const p: Record<string, unknown> = { ...node.params, model: m.id };
  const fit = (key: string, allowed: (string | number)[] | null) => {
    if (p[key] === undefined || !allowed) return;
    const v = nearest(p[key] as string | number, allowed.filter((a) => a !== -1));
    if (v === undefined) delete p[key];
    else p[key] = v;
  };
  fit("duration", m.supported_durations);
  fit("resolution", m.supported_resolutions);
  fit("aspect_ratio", m.supported_aspect_ratios);
  delete p.size;
  if (!m.generate_audio) delete p.generate_audio;
  if (!m.seed) delete p.seed;
  node.params = p;
}

/**
 * Applies a fix to the graph in place. Throws a plain sentence when it doesn't fit.
 * Returns the nodes it changed and what happened.
 */
export async function applyFix(graph: Graph, id: string, fix: FixId, opts: { model?: string } = {}): Promise<{ changed: string[]; message: string }> {
  const node = graph.nodes[id];
  if (!node) throw new Error(`node "${id}" not found`);
  const video = node.type === "video.generate";
  const needVideo = () => { if (!video) throw new Error("That fix is for a video node (video.generate)."); };
  const params = { ...(node.params ?? {}) };

  if (fix === "remake_start_image") {
    needVideo();
    const note = faceNote(str(params.model));
    if (!note?.remakeWith) throw new Error(`${modelFamily(str(params.model))} has no image model it is known to trust; switch the video model instead.`);
    const src = imageSource(graph, id);
    if (!src) throw new Error("Nothing is connected as its start image.");
    if (src.node.type !== "image.generate") throw new Error("Its start image wasn't generated here, so it can't be remade. Make one with Text → Image, or switch the video model.");
    const im = await imageModel(note.remakeWith);
    const enumOf = (key: string) => { const s = im.supported_parameters[key]; return s?.type === "enum" ? s.values : null; };
    const p: Record<string, unknown> = { ...src.node.params, model: note.remakeWith };
    for (const key of ["aspect_ratio", "resolution"]) {
      const allowed = enumOf(key);
      if (p[key] !== undefined && allowed && !allowed.includes(String(p[key]))) {
        const v = key === "aspect_ratio" ? nearest(String(p[key]), allowed.filter((a) => a !== "auto")) : undefined;
        if (v === undefined) delete p[key];
        else p[key] = v;
      }
    }
    if (!im.supported_parameters.seed) delete p.seed;
    const dropped = refsOf(src.node);
    src.node.params = p;
    src.node.inputs = Object.fromEntries(Object.entries(src.node.inputs ?? {}).filter(([k]) => !REF_INPUTS.test(k)));
    return {
      changed: [src.id],
      message: `“${src.id}” will be made with ${modelLabel(note.remakeWith)} from its words alone` +
        `${dropped.length ? `, without the reference image, so the character may look different` : ""}. Generate the clip to make both.`,
    };
  }

  if (fix === "switch_video_model") {
    needVideo();
    const target = opts.model ?? (await standIns(node))[0]?.m.id;
    if (!target) throw new Error("No other video model fits this clip.");
    const m = await videoModel(target);
    if (node.inputs?.firstFrame && !m.supported_frame_images?.includes("first_frame")) throw new Error(`${m.name || m.id} can't start from an image.`);
    if (node.inputs?.lastFrame && !m.supported_frame_images?.includes("last_frame")) throw new Error(`${m.name || m.id} can't end on an image.`);
    if (m.needs_first_frame && !node.inputs?.firstFrame) throw new Error(`${m.name || m.id} needs a start image.`);
    setVideoModel(node, m);
    return { changed: [id], message: `“${id}” now uses ${shortName(m)}. Generate it to see.` };
  }

  if (fix === "sound_effects_only") {
    needVideo();
    const prompt = str(params.prompt).trim();
    if (/sound effects only/i.test(prompt)) throw new Error("It already asks for sound effects only.");
    node.params = { ...params, prompt: prompt ? `${prompt}${/[.!?]$/.test(prompt) ? "" : "."} ${SFX_ONLY}` : SFX_ONLY };
    return { changed: [id], message: `“${id}” now asks for sound effects only, no music.` };
  }

  if (fix === "turn_off_sound") {
    needVideo();
    if (alwaysHasSound(str(params.model))) throw new Error("This model always makes sound; switch the model instead.");
    if (params.generate_audio !== true) throw new Error("Its sound is already off.");
    node.params = { ...params, generate_audio: false };
    return { changed: [id], message: `“${id}” will be silent. Add music or a voiceover on the timeline.` };
  }

  if (fix === "try_again") {
    if (!hasTake(node.type)) throw new Error("This node makes the same result every time, so there is nothing to try again.");
    node.params = { ...params, take: (typeof params.take === "number" ? params.take : 0) + 1 };
    return { changed: [id], message: `“${id}” is ready for a new try.` };
  }

  throw new Error(`unknown fix "${fix}"`);
}
