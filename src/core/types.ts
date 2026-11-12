import type { z } from "zod";

export type MediaKind = "image" | "video";

/** A piece of media produced or loaded by a node. Always a file on disk. */
export interface Media {
  kind: MediaKind;
  path: string;
  width: number;
  height: number;
  /** Seconds, videos only. */
  duration?: number;
  hasAudio?: boolean;
  /** How this output was made: USD spent and wall-clock seconds (generated nodes). */
  stats?: { cost?: number; seconds?: number };
}

export interface InputSpec {
  kind: MediaKind | MediaKind[];
  optional?: boolean;
  description?: string;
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
  /** Async checks (e.g. against model capabilities); runs before anything executes. */
  validate?(params: P): Promise<void> | void;
  /** Best-effort USD estimate; null when unknown. */
  estimateCost?(params: P): Promise<number | null> | number | null;
  run(params: P, inputs: Record<string, Media>, ctx: NodeContext): Promise<Media>;
}

export interface GraphNode {
  type: string;
  params?: Record<string, unknown>;
  /** input name -> id of the upstream node */
  inputs?: Record<string, string>;
}

export interface Graph {
  nodes: Record<string, GraphNode>;
}
