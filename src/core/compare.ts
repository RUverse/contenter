import { createCanvas, loadImage } from "@napi-rs/canvas";
import { execBytes, probe } from "./ffmpeg.ts";

/**
 * One picture with frames side by side, each from an image or from a video at a chosen time,
 * labelled underneath. Made for judging a remake: the reference's frame next to your clip at the
 * matching moment. Free and local.
 */

export interface CompareItem {
  /** Absolute path of an image or video. */
  path: string;
  label: string;
  /** Seconds into a video; the middle when left out. Ignored for images. */
  time?: number;
}

const FONT = `"Helvetica Neue", Helvetica, Arial, sans-serif`;

export async function compareFrames(items: CompareItem[], width = 360): Promise<{ jpeg: Uint8Array; items: { label: string; time: number | null }[] }> {
  if (!items.length) throw new Error("nothing to compare");
  const frames = await Promise.all(items.map(async (it) => {
    const m = await probe(it.path);
    if (m.kind === "audio") throw new Error(`${it.label} is a sound; compare pictures`);
    let time: number | null = null;
    const args = ["ffmpeg", "-v", "error"];
    if (m.kind === "video" && m.duration) {
      // a little before the very end, which some files don't have a frame for
      time = Math.min(Math.max(0, it.time ?? m.duration / 2), Math.max(0, m.duration - 0.05));
      args.push("-ss", time.toFixed(3));
    }
    args.push("-i", it.path, "-frames:v", "1", "-vf", `scale=${width * 2}:-2:flags=lanczos`, "-f", "image2pipe", "-c:v", "png", "-");
    const img = await loadImage(Buffer.from(await execBytes(args)));
    return { img, aspect: m.width / m.height, time, label: it.label };
  }));
  // one row at the first item's height, so items of the same shape are exactly `width` wide
  const h = Math.round(width / frames[0]!.aspect);
  const pad = 8, capH = 22;
  const widths = frames.map((f) => Math.round(h * f.aspect));
  const W = pad + widths.reduce((s, w) => s + w + pad, 0);
  const H = pad + h + capH + pad;
  const canvas = createCanvas(W, H);
  const g = canvas.getContext("2d");
  g.fillStyle = "#18181b";
  g.fillRect(0, 0, W, H);
  let x = pad;
  frames.forEach((f, i) => {
    g.drawImage(f.img, x, pad, widths[i]!, h);
    g.fillStyle = "#ededf0";
    g.font = `13px ${FONT}`;
    g.textBaseline = "top";
    // shorten the name, never the time
    const at = f.time === null ? "" : `  ${f.time.toFixed(2)} s`;
    let name = f.label;
    while (name.length > 2 && g.measureText(name + at).width > widths[i]!) name = `${name.slice(0, -2)}…`;
    g.fillText(name + at, x, pad + h + 5);
    x += widths[i]! + pad;
  });
  return {
    jpeg: await canvas.encode("jpeg", 85),
    items: frames.map((f) => ({ label: f.label, time: f.time === null ? null : Number(f.time.toFixed(3)) })),
  };
}
