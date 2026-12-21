/** Rebuild the app icons from the masters with `bun spiral-eye-logo/make-icons.ts`. */
import { createCanvas, loadImage } from "@napi-rs/canvas";

const master = await Bun.file(`${import.meta.dir}/spiral-eye.svg`).text();
const animated = await Bun.file(`${import.meta.dir}/spiral-eye-animated.svg`).text();

function icon(size: number, radius: number, art = master) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 320 320">
  <rect width="320" height="320" rx="${radius}" fill="#f5c542"/>
  <g transform="translate(24 52)" color="#18181b">
${art.trim()}
  </g>
</svg>\n`;
}

await Bun.write(`${import.meta.dir}/favicon.svg`, icon(320, 66));
// The tab icon: the eye moves in browsers that animate SVG favicons (Firefox), and shows its
// first frame, the same as favicon.svg, in those that don't (Chrome).
await Bun.write(`${import.meta.dir}/favicon-animated.svg`, icon(320, 66, animated));

// Home screens apply their own corner mask, so give them an opaque, square image.
for (const [file, size, radius] of [["favicon.png", 64, 66], ["apple-touch-icon.png", 180, 0]] as const) {
  const canvas = createCanvas(size, size);
  const image = await loadImage(Buffer.from(icon(size * 4, radius)));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, size, size);
  await Bun.write(`${import.meta.dir}/${file}`, await canvas.encode("png"));
}
