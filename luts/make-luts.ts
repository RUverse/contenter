/**
 * Writes the starter LUTs in this folder: `bun luts/make-luts.ts [outDir]`.
 * Each look is a plain function on RGB in 0..1, sampled into a 33-point .cube file.
 * To add one, write a function below and give it a name in LOOKS.
 */
import { join } from "node:path";

type RGB = [number, number, number];

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const luma = ([r, g, b]: RGB) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** Saturation: 0 = grey, 1 = unchanged. */
const saturate = (c: RGB, s: number): RGB => {
  const y = luma(c);
  return c.map((v) => mix(y, v, s)) as RGB;
};
/** Smooth S-curve around mid-grey; amount 0 = none. */
const sCurve = (v: number, amount: number) => mix(v, v * v * (3 - 2 * v), amount);
/** Adds `shadow` to the darks and `highlight` to the brights (split toning). */
const splitTone = (c: RGB, shadow: RGB, highlight: RGB): RGB => {
  const y = luma(c);
  const lo = (1 - y) ** 2, hi = y ** 2;
  return c.map((v, i) => v + shadow[i]! * lo + highlight[i]! * hi) as RGB;
};
/** Black point up, white point down: the faded look of old prints. */
const fade = (v: number, black: number, white: number) => black + v * (white - black);

const LOOKS: Record<string, { title: string; fn: (c: RGB) => RGB }> = {
  "80s-fantasy-film": {
    title: "80s fantasy film: faded, olive-green shadows, creamy highlights",
    fn: (c) => {
      let o = saturate(c, 0.78);
      o = splitTone(o, [-0.025, 0.035, -0.01], [0.035, 0.02, -0.035]);
      o = o.map((v) => fade(sCurve(v, 0.15), 0.06, 0.93)) as RGB;
      return o;
    },
  },
  "warm-70s": {
    title: "70s warm: faded, amber highlights, brown shadows",
    fn: (c) => {
      let o = saturate(c, 0.85);
      o = splitTone(o, [0.03, 0.01, -0.02], [0.06, 0.03, -0.06]);
      o = o.map((v) => fade(v, 0.05, 0.95)) as RGB;
      return o;
    },
  },
  "teal-orange": {
    title: "Teal and orange: cool shadows, warm skin and highlights",
    fn: (c) => {
      let o = splitTone(c, [-0.05, 0.02, 0.06], [0.06, 0.015, -0.05]);
      o = o.map((v) => sCurve(v, 0.25)) as RGB;
      return saturate(o, 1.1);
    },
  },
  "bleach-bypass": {
    title: "Bleach bypass: low colour, hard contrast, silvery",
    fn: (c) => {
      const o = saturate(c, 0.45);
      return o.map((v) => sCurve(v, 0.6)) as RGB;
    },
  },
};

const SIZE = 33;
const outDir = process.argv[2] ?? import.meta.dir;
for (const [name, look] of Object.entries(LOOKS)) {
  const lines = [`TITLE "${look.title}"`, `LUT_3D_SIZE ${SIZE}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  // .cube order: red changes fastest, then green, then blue
  for (let b = 0; b < SIZE; b++) for (let g = 0; g < SIZE; g++) for (let r = 0; r < SIZE; r++) {
    const out = look.fn([r / (SIZE - 1), g / (SIZE - 1), b / (SIZE - 1)]).map(clamp);
    lines.push(out.map((v) => v.toFixed(4)).join(" "));
  }
  await Bun.write(join(outDir, `${name}.cube`), lines.join("\n") + "\n");
  console.log(`${name}.cube`);
}
