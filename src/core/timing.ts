/**
 * Timeline arithmetic shared by the renderer, the project view and the AI's tools: how long each
 * clip plays, where it starts, and how much it overlaps the one before it (transitions).
 * Pure functions, no I/O.
 */

export interface TimedClip {
  in?: number;
  out?: number;
  duration?: number;
  speed?: number;
  transition?: { duration?: number };
}

export interface ClipTiming {
  /** Seconds into the source where the clip starts. */
  in: number;
  /** Seconds of source used. */
  src: number;
  speed: number;
  /** Seconds it plays on the timeline. */
  len: number;
}

export const STILL_SECONDS = 3;
export const TRANSITION_SECONDS = 0.5;

/**
 * `media`: what the clip shows, or what it is expected to show before it is generated
 * (kind and planned length). null = an empty clip.
 */
export function clipTiming(c: TimedClip, media: { kind: string; duration?: number } | null): ClipTiming {
  if (!media || media.kind !== "video") {
    const len = c.duration ?? STILL_SECONDS;
    return { in: 0, src: len, speed: 1, len };
  }
  const full = media.duration ?? 0;
  const start = Math.min(c.in ?? 0, Math.max(0, full));
  const end = full ? Math.min(c.out ?? full, full) : c.out ?? start;
  const speed = c.speed ?? 1;
  const src = Math.max(0, end - start);
  return { in: start, src, speed, len: src / speed };
}

export interface Layout {
  /** Start of each clip on the timeline. */
  at: number[];
  /** Seconds each clip overlaps the previous one (0 = hard cut). */
  overlap: number[];
  total: number;
}

/** Lays clips end to end; a transition pulls a clip back over the end of the previous one. */
export function layoutClips(clips: { len: number; transition?: { duration?: number } }[]): Layout {
  const at: number[] = [];
  const overlap: number[] = [];
  let t = 0;
  clips.forEach((c, i) => {
    const prev = clips[i - 1];
    // never more than half of either clip, so a clip with transitions on both sides still fits
    const ov = prev && c.transition ? Math.max(0, Math.min(c.transition.duration ?? TRANSITION_SECONDS, prev.len / 2, c.len / 2)) : 0;
    t -= ov;
    at.push(t);
    overlap.push(ov);
    t += c.len;
  });
  return { at, overlap, total: Math.max(0, t) };
}
