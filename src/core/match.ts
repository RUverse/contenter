/**
 * Color matching for the Match colors node: measures the colors of two sets of pixels and builds
 * a 3D LUT that moves one toward the other. It is a Reinhard-style transfer in CIELAB, with two
 * refinements that matter for film looks: the tone curve is matched by percentiles (so lifted
 * blacks and soft highlights carry over), and the color cast is matched separately from the
 * darkest pixels to the brightest (so green shadows and pink highlights do too). Every step is
 * limited so a very different reference can't blow the picture out. Pure: no ffmpeg or files.
 */

type Triple = [number, number, number];

// ------------------------------------------------------------------ sRGB <-> CIELAB (D65)

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const XN = 0.95047, ZN = 1.08883;
const EPS = 216 / 24389, KAPPA = 24389 / 27;
const f = (t: number) => (t > EPS ? Math.cbrt(t) : (KAPPA * t + 16) / 116);
const fInv = (t: number) => (t * t * t > EPS ? t * t * t : (116 * t - 16) / KAPPA);

/** RGB in 0..1 → L* (0..100), a*, b*. */
export function rgbToLab(r: number, g: number, b: number): Triple {
  const R = toLinear(r), G = toLinear(g), B = toLinear(b);
  const fx = f((0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / XN);
  const fy = f(0.2126729 * R + 0.7151522 * G + 0.072175 * B);
  const fz = f((0.0193339 * R + 0.119192 * G + 0.9503041 * B) / ZN);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** L*, a*, b* → RGB, not clamped (values outside 0..1 are out of gamut). */
export function labToRgb(L: number, a: number, b: number): Triple {
  const fy = (L + 16) / 116;
  const x = fInv(fy + a / 500) * XN, y = fInv(fy), z = fInv(fy - b / 200) * ZN;
  return [
    toGamma(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    toGamma(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    toGamma(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

// ------------------------------------------------------------------ measuring

/** Percentiles of L* that pin the tone curve: black point, shadows, midtones, highlights, white point. */
const PERCENTILES = [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99];
/** L* is also kept at these many even steps of rank, to tell how dark a lightness is within a picture. */
const LEVELS = 32;
/**
 * Tone bands whose color cast is matched separately, by rank (0 = the darkest pixel, 1 = the
 * brightest), so the shadows of one picture get the color of the shadows of the other whatever
 * their exposure. Each band is a bell of this width around its center.
 */
const BANDS = [0.05, 0.27, 0.5, 0.73, 0.95];
const BAND_SIGMA = 0.12;
const bandWeight = (rank: number, center: number) => Math.exp(-((rank - center) ** 2) / (2 * BAND_SIGMA * BAND_SIGMA));

export interface ColorStats {
  /** L* at each of PERCENTILES. */
  quantiles: number[];
  /** L* at ranks 0, 1/LEVELS, … 1. */
  levels: number[];
  /** Mean a* and b* in each tone band. */
  bandA: number[];
  bandB: number[];
  /** How far a* and b* spread around their band's mean: how colorful the picture is. */
  spreadA: number;
  spreadB: number;
}

/** How dark L* is within the picture: 0 = its darkest, 1 = its brightest. */
function rankOf(levels: number[], L: number): number {
  const n = levels.length - 1;
  if (L <= levels[0]!) return 0;
  if (L >= levels[n]!) return 1;
  let i = 0;
  while (levels[i + 1]! < L) i++;
  return (i + (L - levels[i]!) / (levels[i + 1]! - levels[i]!)) / n;
}

/** The mean a*, b* at a rank: the band means blended by how close it is to each band. */
function castAt(s: Pick<ColorStats, "bandA" | "bandB">, rank: number): [number, number] {
  let w = 0, a = 0, b = 0;
  BANDS.forEach((c, k) => {
    const wk = bandWeight(rank, c);
    w += wk;
    a += wk * s.bandA[k]!;
    b += wk * s.bandB[k]!;
  });
  return [a / w, b / w];
}

/** Color statistics of RGB24 pixels (3 bytes per pixel). */
export function measure(rgb: Uint8Array): ColorStats {
  const n = Math.floor(rgb.length / 3);
  if (n < 16) throw new Error("not enough pixels to measure colors");
  const Ls = new Float32Array(n), As = new Float32Array(n), Bs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [L, a, b] = rgbToLab(rgb[3 * i]! / 255, rgb[3 * i + 1]! / 255, rgb[3 * i + 2]! / 255);
    Ls[i] = L; As[i] = a; Bs[i] = b;
  }
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort((x, y) => Ls[x]! - Ls[y]!);
  const at = (p: number) => Ls[order[Math.round(p * (n - 1))]!]!;
  const quantiles = PERCENTILES.map(at);
  const levels = Array.from({ length: LEVELS + 1 }, (_, k) => at(k / LEVELS));

  const bandA: number[] = [], bandB: number[] = [];
  for (const c of BANDS) {
    let w = 0, a = 0, b = 0;
    for (let r = 0; r < n; r++) {
      const i = order[r]!, wi = bandWeight(r / (n - 1), c);
      w += wi; a += wi * As[i]!; b += wi * Bs[i]!;
    }
    bandA.push(a / w);
    bandB.push(b / w);
  }

  let va = 0, vb = 0;
  for (let r = 0; r < n; r++) {
    const i = order[r]!;
    const [ca, cb] = castAt({ bandA, bandB }, r / (n - 1));
    va += (As[i]! - ca) ** 2;
    vb += (Bs[i]! - cb) ** 2;
  }
  return { quantiles, levels, bandA, bandB, spreadA: Math.sqrt(va / n), spreadB: Math.sqrt(vb / n) };
}

// ------------------------------------------------------------------ the transfer

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Limits: how far lightness may move, how steep or flat the tone curve may get, how much color may change. */
const MAX_SHIFT = 28;
const MIN_SLOPE = 0.35, MAX_SLOPE = 2.2;
const MIN_GAIN = 0.5, MAX_GAIN = 1.6;
const MAX_CAST = 15;

/** Monotone cubic through the points (Fritsch–Carlson), so the curve never bends back or overshoots. */
function monotoneCurve(xs: number[], ys: number[]): (x: number) => number {
  const n = xs.length;
  const h = xs.slice(1).map((x, i) => x - xs[i]!);
  const d = h.map((hi, i) => (ys[i + 1]! - ys[i]!) / hi);
  const m = xs.map((_, i) => {
    if (i === 0) return d[0]!;
    if (i === n - 1) return d[n - 2]!;
    const d0 = d[i - 1]!, d1 = d[i]!;
    if (d0 * d1 <= 0) return 0;
    const w1 = 2 * h[i]! + h[i - 1]!, w2 = h[i]! + 2 * h[i - 1]!;
    return (w1 + w2) / (w1 / d0 + w2 / d1);
  });
  return (x) => {
    if (x <= xs[0]!) return ys[0]! + m[0]! * (x - xs[0]!);
    if (x >= xs[n - 1]!) return ys[n - 1]! + m[n - 1]! * (x - xs[n - 1]!);
    let i = 0;
    while (x > xs[i + 1]!) i++;
    const t = (x - xs[i]!) / h[i]!, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i]! + (t3 - 2 * t2 + t) * h[i]! * m[i]! + (-2 * t3 + 3 * t2) * ys[i + 1]! + (t3 - t2) * h[i]! * m[i + 1]!;
  };
}

/** Lightness curve that puts the source's percentiles where the reference has them, within the limits. */
export function toneCurve(src: number[], ref: number[]): (L: number) => number {
  const xs: number[] = [], ys: number[] = [];
  src.forEach((x, i) => {
    if (xs.length && x - xs.at(-1)! < 1) return; // knots need some room between them
    xs.push(x);
    ys.push(clamp(ref[i]!, x - MAX_SHIFT, x + MAX_SHIFT));
  });
  if (xs.length < 2) {
    const shift = clamp(ref[Math.floor(ref.length / 2)]! - src[Math.floor(src.length / 2)]!, -MAX_SHIFT, MAX_SHIFT);
    return (L) => clamp(L + shift, 0, 100);
  }
  // keep each segment's slope sane, working outward from the middle knot
  const mid = Math.floor(xs.length / 2);
  const slope = (i: number, j: number) => clamp((ys[j]! - ys[i]!) / (xs[j]! - xs[i]!), MIN_SLOPE, MAX_SLOPE);
  for (let i = mid + 1; i < xs.length; i++) ys[i] = ys[i - 1]! + slope(i - 1, i) * (xs[i]! - xs[i - 1]!);
  for (let i = mid - 1; i >= 0; i--) ys[i] = ys[i + 1]! - slope(i, i + 1) * (xs[i + 1]! - xs[i]!);
  // black and white: carry on from the end knots with a gentle slope
  const lo = clamp((ys[1]! - ys[0]!) / (xs[1]! - xs[0]!), MIN_SLOPE, 1.5);
  const hi = clamp((ys.at(-1)! - ys.at(-2)!) / (xs.at(-1)! - xs.at(-2)!), MIN_SLOPE, 1.5);
  if (xs[0]! > 0.5) { ys.unshift(ys[0]! - lo * xs[0]!); xs.unshift(0); }
  if (xs.at(-1)! < 99.5) { ys.push(ys.at(-1)! + hi * (100 - xs.at(-1)!)); xs.push(100); }
  const curve = monotoneCurve(xs, ys.map((y) => clamp(y, 0, 100)));
  return (L) => clamp(curve(L), 0, 100);
}

/**
 * A size³ LUT (RGB triples in 0..1, red changing fastest, as in .cube files) that moves colors
 * measured as `src` toward `ref`.
 */
export function matchLut(src: ColorStats, ref: ColorStats, size = 33): Float32Array {
  const tone = toneCurve(src.quantiles, ref.quantiles);
  const gainA = clamp(ref.spreadA / Math.max(src.spreadA, 0.5), MIN_GAIN, MAX_GAIN);
  const gainB = clamp(ref.spreadB / Math.max(src.spreadB, 0.5), MIN_GAIN, MAX_GAIN);
  const out = new Float32Array(size ** 3 * 3);
  let o = 0;
  for (let bi = 0; bi < size; bi++) for (let gi = 0; gi < size; gi++) for (let ri = 0; ri < size; ri++) {
    const rgb: Triple = [ri / (size - 1), gi / (size - 1), bi / (size - 1)];
    const [L, a, b] = rgbToLab(...rgb);
    const L2 = tone(L);
    // take away the source's cast at this tone and put the reference's in, limited
    const rank = rankOf(src.levels, L);
    const [sa, sb] = castAt(src, rank);
    const [ra, rb] = castAt(ref, rank);
    let da = ra - sa, db = rb - sb;
    const cast = Math.hypot(da, db);
    if (cast > MAX_CAST) { da *= MAX_CAST / cast; db *= MAX_CAST / cast; }
    const a2 = sa + da + (a - sa) * gainA;
    const b2 = sb + db + (b - sb) * gainB;
    // out of gamut: lower the color (not the lightness) until it fits, rather than clipping channels
    let res = labToRgb(L2, a2, b2);
    if (res.some((v) => v < -1e-4 || v > 1 + 1e-4)) {
      let lo = 0, hi = 1;
      for (let k = 0; k < 14; k++) {
        const t = (lo + hi) / 2;
        if (labToRgb(L2, a2 * t, b2 * t).some((v) => v < -1e-4 || v > 1 + 1e-4)) hi = t;
        else lo = t;
      }
      res = labToRgb(L2, a2 * lo, b2 * lo);
    }
    for (let c = 0; c < 3; c++) out[o++] = clamp(res[c]!, 0, 1);
  }
  return out;
}

/** The LUT at `strength` 0..1: that much of its change, the rest of the picture left as it was. */
export function blendLut(lut: Float32Array, size: number, strength: number): Float32Array {
  const s = clamp(strength, 0, 1);
  const out = new Float32Array(lut.length);
  let o = 0;
  for (let bi = 0; bi < size; bi++) for (let gi = 0; gi < size; gi++) for (let ri = 0; ri < size; ri++) {
    for (const v of [ri, gi, bi]) {
      const id = v / (size - 1);
      out[o] = id + s * (lut[o]! - id);
      o++;
    }
  }
  return out;
}

/** The LUT as a .cube file. `notes` become comment lines. */
export function cubeText(lut: Float32Array, size: number, title: string, notes: string[] = []): string {
  const lines = [`TITLE "${title.replace(/"/g, "'")}"`, ...notes.map((n) => `# ${n}`), `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let i = 0; i < lut.length; i += 3) lines.push(`${lut[i]!.toFixed(5)} ${lut[i + 1]!.toFixed(5)} ${lut[i + 2]!.toFixed(5)}`);
  return lines.join("\n") + "\n";
}
