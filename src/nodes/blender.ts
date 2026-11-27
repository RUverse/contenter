import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { exec, probe } from "../core/ffmpeg.ts";
import type { NodeDef } from "../core/types.ts";
import { fileHash } from "./media.ts";

/**
 * A Blender scene rendered on this machine: a Python script that builds the scene (and/or a .blend
 * file), rendered headless to a video or one still. Free. The usual source for Blockout → Video: grey
 * boxes, a mannequin and a camera move that an agent can write and change in code.
 */

const Params = z.object({
  script: z.string().optional().describe(
    "Python file (relative to the project root, e.g. assets/blender/street.py) run inside Blender before rendering. It builds " +
    "or changes the scene with bpy: objects, materials, the camera and its animation, and the render settings (resolution, fps, " +
    "frame range, engine). Runs on a .blend when one is given, otherwise on Blender's empty default scene"),
  blend: z.string().optional().describe(".blend file to open first (relative to the project root)"),
  still: z.boolean().optional().describe("render one picture instead of the animation"),
  frame: z.number().int().optional().describe("which frame the still is (default: the scene's first frame)"),
}).strict();

type BlenderParams = z.infer<typeof Params>;

/** Blender's own program: BLENDER_PATH, or the usual places it is installed. */
async function blenderPath(): Promise<string> {
  const candidates = [process.env.BLENDER_PATH, "/Applications/Blender.app/Contents/MacOS/Blender", "/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender"];
  for (const c of candidates) if (c && (await Bun.file(c).exists())) return c;
  const which = Bun.which("blender");
  if (which) return which;
  throw new Error("Blender isn't installed (or set BLENDER_PATH in .env to where it is).");
}

/** Runs the user's script, then renders into `out` and writes what was rendered to `out/info.json`. */
const RUNNER = `
import bpy, json, os, sys, runpy
args = json.loads(sys.argv[sys.argv.index("--") + 1])
if args["script"]:
    runpy.run_path(args["script"], run_name="__main__")
scene = bpy.context.scene
if scene.camera is None:
    raise SystemExit("The scene has no camera: add one and set scene.camera.")
r = scene.render
r.image_settings.file_format = "PNG"
r.image_settings.color_mode = "RGB"
fps = r.fps / r.fps_base
if args["still"]:
    f = args["frame"] if args["frame"] is not None else scene.frame_start
    scene.frame_set(f)
    r.filepath = os.path.join(args["out"], "still.png")
    bpy.ops.render.render(write_still=True)
else:
    r.filepath = os.path.join(args["out"], "f_")
    bpy.ops.render.render(animation=True)
w = int(r.resolution_x * r.resolution_percentage / 100)
h = int(r.resolution_y * r.resolution_percentage / 100)
json.dump({"fps": fps, "start": scene.frame_start, "end": scene.frame_end, "width": w, "height": h}, open(os.path.join(args["out"], "info.json"), "w"))
`;

export const blender: NodeDef<BlenderParams> = {
  type: "media.blender",
  title: "3D scene (Blender)",
  group: "media",
  hint: "A Blender scene rendered on this computer, such as a grey-box blockout with a camera move. Free.",
  description:
    "Renders a Blender scene on this machine (free): a Python script that builds the scene with bpy (and/or a .blend file), " +
    "rendered headless to a video, or one still with still=true. Use it for blockouts that video.blockout turns into finished " +
    "shots: simple shapes for buildings and props in flat distinct colors, a plain grey mannequin per person, the camera and " +
    "its move keyframed, the scene's resolution set to the clip's shape (e.g. 720x1280 at 24 fps) and EEVEE for speed. " +
    "Editing the script or .blend makes the node out of date. Needs Blender installed (BLENDER_PATH to override where).",
  category: "source",
  version: 1,
  io: { takes: [], gives: ["video", "image"] },
  output: (p) => (p.still ? "image" : "video"),
  inputs: {},
  params: Params,
  async identity({ script, blend }) {
    if (!script && !blend) throw new Error("Give the scene a script or a .blend file.");
    return [script ? `py:${await fileHash(script)}` : "", blend ? `blend:${await fileHash(blend)}` : ""].join("|");
  },
  async run(p, _inputs, ctx) {
    const bin = await blenderPath();
    const out = await mkdtemp(join(tmpdir(), "contenter-blender-"));
    try {
      const runner = join(out, "runner.py");
      await Bun.write(runner, RUNNER);
      const args = JSON.stringify({ script: p.script ? resolve(p.script) : null, out, still: !!p.still, frame: p.frame ?? null });
      ctx.log(`rendering ${p.script ?? p.blend} in Blender`);
      const started = Date.now();
      await exec([bin, "-b", ...(p.blend ? [resolve(p.blend)] : ["--factory-startup"]), "--python-exit-code", "1", "--python", runner, "--", args]);
      const info = (await Bun.file(join(out, "info.json")).json()) as { fps: number; start: number; end: number };
      ctx.log(`rendered in ${((Date.now() - started) / 1000).toFixed(0)} s`);
      if (p.still) {
        const dest = ctx.tmpPath("png");
        await Bun.write(dest, Bun.file(join(out, "still.png")));
        return probe(dest);
      }
      const frames = (await readdir(out)).filter((f) => /^f_\d+\.png$/.test(f)).sort();
      if (!frames.length) throw new Error("Blender rendered no frames: check the scene's frame range.");
      const digits = frames[0]!.match(/\d+/)![0].length;
      const dest = ctx.tmpPath("mp4");
      await exec(["ffmpeg", "-v", "error", "-y", "-framerate", String(info.fps), "-start_number", String(info.start), "-i", join(out, `f_%0${digits}d.png`),
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-c:v", "libx264", "-crf", "14", "-preset", "medium", "-movflags", "+faststart", dest]);
      return probe(dest);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  },
};
