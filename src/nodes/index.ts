import type { NodeDef } from "../core/types.ts";
import { music, speech } from "./audio.ts";
import { avatar } from "./avatar.ts";
import { describeImage } from "./describe.ts";
import { imageGenerate } from "./image-generate.ts";
import { adjust, film, fit, frame, load } from "./media.ts";
import { match } from "./match.ts";
import { modelGenerate, modelView } from "./model3d.ts";
import { recast } from "./recast.ts";
import { text } from "./text.ts";
import { videoGenerate } from "./video-generate.ts";

export const registry: Record<string, NodeDef> = Object.fromEntries(
  [load, imageGenerate, describeImage, videoGenerate, recast, avatar, modelGenerate, modelView, speech, music, fit, adjust, film, match, text, frame].map((d) => [d.type, d as NodeDef]),
);
