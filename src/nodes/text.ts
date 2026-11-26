import { z } from "zod";
import { ROOT } from "../core/env.ts";
import { exec, probe } from "../core/ffmpeg.ts";
import { TextSchema } from "../core/project.ts";
import { fontExists, renderTextPng } from "../core/text.ts";
import type { NodeDef } from "../core/types.ts";

// same look options as timeline text, minus the timing: the text stays for the whole image or clip
const Params = TextSchema.omit({ start: true, end: true, fade: true })
  .extend({ text: z.string().describe("text to burn in; use \\n for line breaks, emoji are supported") })
  .strict();

export const text: NodeDef<z.infer<typeof Params>> = {
  type: "media.text",
  title: "Add text",
  group: "tools",
  hint: "A headline or caption burned into an image or clip.",
  description:
    "Image or video + text → the same with the text burned in: a headline on a still ad, a price tag, a caption " +
    "that stays for a whole clip. Chain several for several lines of different styles. For text that appears and " +
    "disappears during a video, use the timeline's texts instead. Free and local.",
  category: "filter",
  version: 1,
  io: { takes: [["image", "video"], "text"], gives: "same" },
  textParams: ["text"],
  output: (_p, inputs) => inputs.media ?? null,
  inputs: { media: { kind: ["image", "video"], label: "Image or video" } },
  params: Params,

  validate(p, _inputs, running) {
    if (running && !p.text.trim()) throw new Error("Type the text first.");
    if (p.font && !fontExists(ROOT, p.font)) throw new Error(`font "${p.font}" not found; use a system font or put a file in assets/fonts`);
  },

  async run(p, { media }, ctx) {
    const src = media!;
    const png = await renderTextPng(ROOT, { ...p, start: 0, end: 1 }, src.width, src.height);
    const args = ["ffmpeg", "-v", "error", "-y", "-i", src.path];
    let out: string;
    if (src.kind === "image") {
      out = ctx.tmpPath("png");
      args.push("-i", png, "-filter_complex", "[0:v][1:v]overlay=0:0", "-frames:v", "1", "-update", "1", out);
    } else {
      out = ctx.tmpPath("mp4");
      args.push(
        "-loop", "1", "-i", png, "-filter_complex", "[0:v][1:v]overlay=0:0:shortest=1[v]",
        "-map", "[v]", "-map", "0:a?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
        "-c:a", "copy", "-movflags", "+faststart", out,
      );
    }
    await exec(args);
    return probe(out);
  },
};
