import type { NodeDef } from "../core/types.ts";
import { music, speech } from "./audio.ts";
import { avatar } from "./avatar.ts";
import { imageGenerate } from "./image-generate.ts";
import { adjust, fit, load } from "./media.ts";
import { text } from "./text.ts";
import { videoGenerate } from "./video-generate.ts";

export const registry: Record<string, NodeDef> = Object.fromEntries(
  [load, fit, adjust, text, imageGenerate, videoGenerate, avatar, speech, music].map((d) => [d.type, d as NodeDef]),
);
