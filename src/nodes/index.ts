import type { NodeDef } from "../core/types.ts";
import { imageGenerate } from "./image-generate.ts";
import { adjust, fit, load } from "./media.ts";
import { videoGenerate } from "./video-generate.ts";

export const registry: Record<string, NodeDef> = Object.fromEntries(
  [load, fit, adjust, imageGenerate, videoGenerate].map((d) => [d.type, d as NodeDef]),
);
