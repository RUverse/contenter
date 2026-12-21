import type { z } from "zod";

/** What a node makes. "text" is words (a description of a picture), wired into other nodes' prompts. */
export type MediaKind = "image" | "video" | "audio" | "model" | "text";
/** The sides a 3D model is pictured from, turning around it. */
export const MODEL_VIEWS = ["front", "right", "back", "left"] as const;
export type ModelView = (typeof MODEL_VIEWS)[number];
/** What a node can take or give: something another node made, or free text typed into the node (prompt, script). */
export type DataKind = MediaKind;

/** Something produced or loaded by a node. Always a file on disk. */
export interface Media {
  kind: MediaKind;
  path: string;
  /** Pixels; 0 for audio and text. 3D models: the size of their pictures (views). */
  width: number;
  height: number;
  /** Seconds, videos and audio. */
  duration?: number;
  /** Videos: has a soundtrack. */
  hasAudio?: boolean;
  /** 3D models (a .glb file): pictures of it from around, PNG files next to it (see modelViews). */
  views?: Partial<Record<ModelView, string>>;
  /** Text: the words themselves (the file holds the same). */
  text?: string;
  /** How this output was made: USD spent and wall-clock seconds (generated nodes). */
  stats?: { cost?: number; seconds?: number };
}

export interface InputSpec {
  kind: MediaKind | MediaKind[];
  optional?: boolean;
  description?: string;
  /** Plain name shown on the node card, e.g. "Start image". */
  label?: string;
  /** Hidden on the card until it is connected or the one before it is (keeps cards short). */
  more?: boolean;
  /**
   * Text inputs: the param the connected words are added to, after what is typed there. The
   * engine does this before the node runs, so the node only ever sees the finished param.
   */
  into?: string;
}

export interface NodeContext {
  /** Temp file path for this node's output; the engine moves it into the cache when run() resolves. */
  tmpPath(ext: string): string;
  /** Per-node scratch file that survives crashes (e.g. a remote job id), keyed by the node's cache key. */
  statePath(name: string): string;
  log(msg: string): void;
  /** Record money spent (USD) by this node run. */
  addCost(usd: number): void;
}

export interface NodeDef<P = any> {
  type: string;
  title: string;
  /** Shown to the AI (MCP) and in the UI. Say what it does and when to use it. */
  description: string;
  category: "source" | "generate" | "filter";
  /** Where it sits in the editor's library. */
  group: "media" | "image" | "video" | "3d" | "sound" | "tools";
  /** One plain line for people (the description is written for the AI). */
  hint: string;
  /** Title as wired right now, e.g. "Image → Video" once a start image is connected. */
  titleFor?(inputs: Record<string, string>): string;
  /**
   * What this node type can take and give, shown in the library and to the AI
   * (e.g. image + text → video + audio). A nested list means "one of these".
   */
  io: { takes: (DataKind | DataKind[])[]; gives: DataKind[] | "same" };
  /** Params that hold free text the node reads (prompt, script): the "text" in its signature. May depend on what is connected. */
  textParams?: string[] | ((inputs: Record<string, string>) => string[]);
  /** Kind of media this node gives, known before it runs. `inputs`: the kind arriving on each connected input. */
  output(params: P, inputs: Record<string, MediaKind>): MediaKind | null;
  /** Videos: whether the result has a soundtrack. Omitted = same as the "media" input. */
  sound?(params: P): boolean;
  /** Running this node can spend money. */
  paid?: boolean;
  /** Bump when the implementation changes output, to invalidate old cache entries. */
  version: number;
  inputs: Record<string, InputSpec>;
  /** Param schema: validation + JSON schema for the AI + (later) the UI inspector. */
  params: z.ZodType<P>;
  /** false = never cached (cheap pass-through nodes like loading a file). */
  cache?: boolean;
  /** Extra cache-key material beyond params and inputs, e.g. a source file's content hash. */
  identity?(params: P): Promise<string> | string;
  /**
   * Async checks (e.g. against model capabilities). `inputs`: input name → connected node id.
   * `running` is false while the node is only being edited, so a node with its text still empty
   * can be added and filled in; it is true when the node is about to run.
   */
  validate?(params: P, inputs: Record<string, string>, running: boolean): Promise<void> | void;
  /**
   * Best-effort USD estimate; null when unknown. `inputs`: what is already made upstream (when
   * known), for prices that follow an input, e.g. the length of a source video.
   */
  estimateCost?(params: P, inputs?: Record<string, Media>): Promise<number | null> | number | null;
  run(params: P, inputs: Record<string, Media>, ctx: NodeContext): Promise<Media>;
}

export interface GraphNode {
  type: string;
  params?: Record<string, unknown>;
  /** input name -> id of the upstream node */
  inputs?: Record<string, string>;
  /** Id of the timeline item (clip or sound) whose canvas this node lives on; none = shared. */
  scene?: string;
}

export interface Graph {
  nodes: Record<string, GraphNode>;
}
