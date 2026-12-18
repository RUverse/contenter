/** Rebuild the app icons from the static master with `bun spiral-eye-logo/make-icons.ts`. */
import { createCanvas, loadImage } from "@napi-rs/canvas";

const master = await Bun.file(`${import.meta.dir}/spiral-eye.svg`).text();

function icon(size: number, radius: number) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 320 320">
  <rect width="320" height="320" rx="${radius}" fill="#f5c542"/>
  <g transform="translate(24 52)" color="#18181b">
${master.trim()}
  </g>
</svg>\n`;
}

await Bun.write(`${import.meta.dir}/favicon.svg`, icon(320, 66));

// Home screens apply their own corner mask, so give them an opaque, square image.
for (const [file, size, radius] of [["favicon.png", 64, 66], ["apple-touch-icon.png", 180, 0]] as const) {
  const canvas = createCanvas(size, size);
  const image = await loadImage(Buffer.from(icon(size * 4, radius)));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, size, size);
  await Bun.write(`${import.meta.dir}/${file}`, await canvas.encode("png"));
}
