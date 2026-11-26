import { z } from "zod";
import { pcmToWav, probe, sniffAudioExt } from "../core/ffmpeg.ts";
import type { NodeDef } from "../core/types.ts";
import {
  createSpeech, fileToDataUrl, generateAudio, musicModel, musicPrice, speechModel, speechPrice,
} from "../providers/openrouter.ts";

// ------------------------------------------------------------------ audio.speech

const SpeechParams = z.object({
  model: z.string().describe("OpenRouter speech model id (list_models kind=speech). Good default: elevenlabs/eleven-v4-turbo"),
  text: z.string().describe("exactly what is said"),
  voice: z.string().optional().describe("one of the model's voices (list_models kind=speech shows them); keep it the same across clips for a consistent character"),
  instructions: z.string().optional().describe('delivery, e.g. "dry, deadpan, slow"; only some models follow it (Gemini, Fish Audio)'),
  speed: z.number().min(0.5).max(2).optional().describe("playback speed, 1 = normal; only some models"),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new reading with otherwise identical settings"),
}).strict();

/** These providers only return headerless PCM; everything else is asked for MP3. */
const PCM_ONLY = /gemini.*tts|heygen-voice/i;

export const speech: NodeDef<z.infer<typeof SpeechParams>> = {
  type: "audio.speech",
  title: "Voiceover",
  group: "sound",
  hint: "A voice that says exactly your text. Goes on the Sound track.",
  description:
    "Text → audio: a voiceover that says exactly the given text, in a voice you pick. Put it on the timeline's " +
    "sound track. Optional voiceSample (audio) clones that voice, on models that support cloning " +
    "(e.g. fish-audio/s2.1-pro). Paid, usually well under a cent per sentence.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["text"], gives: ["audio"] },
  textParams: ["text"],
  output: () => "audio",
  inputs: {
    voiceSample: { kind: "audio", optional: true, more: true, label: "Voice to copy", description: "a recording of the voice to clone (only some models)" },
  },
  params: SpeechParams,

  async validate(p, _inputs, running) {
    if (running && !p.text.trim()) throw new Error("Type the text to speak first.");
    const m = await speechModel(p.model);
    const voices = m.supported_voices ?? [];
    if (p.voice && voices.length && !voices.includes(p.voice)) {
      throw new Error(`${m.id} has no voice "${p.voice}". Voices: ${voices.slice(0, 40).join(", ")}${voices.length > 40 ? ", …" : ""}`);
    }
  },

  async estimateCost(p) {
    return speechPrice(await speechModel(p.model), p.text.length);
  },

  async run(p, inputs, ctx) {
    const m = await speechModel(p.model);
    const pcm = PCM_ONLY.test(m.id);
    const body: Record<string, unknown> = { model: m.id, input: p.text, response_format: pcm ? "pcm" : "mp3" };
    // without a sample, models that need a voice get their first one so the node works out of the box
    const voice = p.voice ?? (inputs.voiceSample ? undefined : m.supported_voices?.[0]);
    if (voice) body.voice = voice;
    if (p.instructions) body.instructions = p.instructions;
    if (p.speed !== undefined) body.speed = p.speed;
    if (inputs.voiceSample) {
      body.input_references = [{ type: "input_audio", input_audio: { data: await fileToDataUrl(inputs.voiceSample.path) } }];
    }

    ctx.log(`speaking ${p.text.length} characters with ${m.id}${voice ? ` (${voice})` : ""}`);
    const res = await createSpeech(body);
    let bytes = res.bytes;
    let ext = sniffAudioExt(bytes);
    if (!ext) {
      const rate = Number(/rate=(\d+)/.exec(res.contentType)?.[1] ?? 24000);
      const channels = Number(/channels=(\d+)/.exec(res.contentType)?.[1] ?? 1);
      bytes = pcmToWav(bytes, rate, channels);
      ext = "wav";
    }
    const out = ctx.tmpPath(ext);
    await Bun.write(out, bytes);
    // the API reports a speech request's cost only minutes later, so book the published price
    const cost = speechPrice(m, p.text.length);
    if (cost > 0) ctx.addCost(cost);
    return probe(out);
  },
};

// ------------------------------------------------------------------ audio.music

const MusicParams = z.object({
  model: z.string().describe("OpenRouter music model id (list_models kind=music), e.g. google/lyria-3-clip-preview (30 s clip)"),
  prompt: z.string().describe('genre, mood, tempo, instruments; say "instrumental, no vocals" for a background track'),
  seed: z.number().int().optional(),
  take: z.number().int().optional().describe("not sent to the model; bump to get a new track with otherwise identical settings"),
}).strict();

export const music: NodeDef<z.infer<typeof MusicParams>> = {
  type: "audio.music",
  title: "Music",
  group: "sound",
  hint: "A background track from a description.",
  description:
    "Text → audio: a music track from a description (about 30 s with the clip model). Use it as the timeline's " +
    "music; it loops or is cut to the length of the piece. Paid, a few cents per track.",
  category: "generate",
  paid: true,
  version: 1,
  io: { takes: ["text"], gives: ["audio"] },
  textParams: ["prompt"],
  output: () => "audio",
  inputs: {},
  params: MusicParams,

  async validate(p, _inputs, running) {
    if (running && !p.prompt.trim()) throw new Error("Describe the music first.");
    await musicModel(p.model);
  },

  async estimateCost(p) {
    return musicPrice(await musicModel(p.model));
  },

  async run(p, _inputs, ctx) {
    const m = await musicModel(p.model);
    ctx.log(`composing with ${m.id}`);
    const res = await generateAudio({
      model: m.id,
      messages: [{ role: "user", content: p.prompt }],
      audio: { format: "mp3" },
      ...(p.seed !== undefined ? { seed: p.seed } : {}),
    });
    let bytes = res.bytes;
    let ext = sniffAudioExt(bytes);
    if (!ext) {
      bytes = pcmToWav(bytes, 48000, 2);
      ext = "wav";
    }
    const out = ctx.tmpPath(ext);
    await Bun.write(out, bytes);
    const cost = res.cost ?? musicPrice(m);
    if (cost) {
      ctx.addCost(cost);
      ctx.log(`completed, cost $${cost.toFixed(3)}`);
    }
    return probe(out);
  },
};
