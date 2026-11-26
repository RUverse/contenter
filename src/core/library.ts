import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { adjust, film } from "../nodes/media.ts";
import { LIBRARY_KINDS, TOKEN, tokenOf, type LibraryKind } from "./library-tokens.ts";

export { LIBRARY_KINDS, libraryTokens, tokenOf, usesEntry, type LibraryKind } from "./library-tokens.ts";

/**
 * The library: styles, prompt snippets and characters to reuse across projects. Like everything
 * else it is files: one JSON file per entry in library/<kind>s/, and a character is a folder
 * (library/characters/<id>/entry.json plus its pictures). The starters that ship with Contenter
 * live in library/builtin/ with the same layout; an entry of yours with the same id replaces one.
 *
 * Any text a node reads can say {{style:<id>}}, {{prompt:<id>}} or {{character:<id>}}. The engine
 * swaps in the entry's text before it works out the node's cache key and before the node runs,
 * so changing an entry makes every node that uses it out of date.
 */

export const LIBRARY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const Id = z.string().regex(LIBRARY_ID, "lowercase letters, digits and -");
const common = {
  id: Id,
  title: z.string().trim().min(1, "give it a name").max(80),
  text: z.string(),
  notes: z.string().optional(),
};

export const StyleSchema = z.object({
  ...common,
  kind: z.literal("style"),
  /** Models this style was made with and works well on. */
  models: z.object({ image: z.string().optional(), video: z.string().optional() }).strict().optional(),
  /** A free color and film look to put after a clip: params of Adjust colors and Film & VHS look. */
  look: z.object({ adjust: adjust.params.optional(), film: film.params.optional() }).strict().optional(),
}).strict();

export const PromptSchema = z.object({ ...common, kind: z.literal("prompt") }).strict();

/**
 * The views a character sheet has, in the order references are given: a close-up of the face
 * (identity and small details), then the whole figure from the front, three-quarter, side and back,
 * so a model never has to guess how they look from an angle it wasn't shown.
 */
export const CHARACTER_VIEWS = ["face", "front", "three-quarter", "side", "back"] as const;
export type CharacterView = (typeof CHARACTER_VIEWS)[number];
export const VIEW_LABELS: Record<CharacterView, string> = {
  face: "Face close-up", front: "Front", "three-quarter": "Three-quarter", side: "Side", back: "Back",
};
const ViewSchema = z.enum(CHARACTER_VIEWS);

export const CharacterSchema = z.object({
  ...common,
  kind: z.literal("character"),
  /** Picture files in the character's folder. */
  images: z.array(z.string().regex(/^[^/\\]+$/, "a file name in the character's folder")).default([]),
  /** Which view each picture shows (picture file → view). */
  views: z.record(z.string(), ViewSchema).optional(),
  /** The project the pictures are made in, and the node that makes each view: "Update from project" copies them again. */
  source: z.object({ project: z.string(), nodes: z.partialRecord(ViewSchema, z.string()) }).strict().optional(),
  /** A voice name for Voiceover and Talking photo. */
  voice: z.string().optional(),
}).strict();

export const LibraryEntrySchema = z.discriminatedUnion("kind", [StyleSchema, PromptSchema, CharacterSchema]);
export type LibraryEntry = z.infer<typeof LibraryEntrySchema>;
export type Style = z.infer<typeof StyleSchema>;
export type Character = z.infer<typeof CharacterSchema>;

/** An entry as listed: where it is, whether it ships with Contenter, and the token to use it. */
export type LibraryItem = LibraryEntry & {
  token: string;
  builtin: boolean;
  /** Yours, and it replaces a built-in entry with the same id (deleting it brings that one back). */
  replaces_builtin?: boolean;
  /** The entry's file, relative to the project root. */
  file: string;
  /** Characters: their pictures, relative to the project root (usable as a media.load path). */
  paths?: string[];
};

const folder = (kind: LibraryKind) => `${kind}s`;

/** Whether any string in a JSON value might hold a token (cheap, no disk). */
function mentions(v: unknown): boolean {
  if (typeof v === "string") return v.includes("{{") && v.includes(":");
  if (Array.isArray(v)) return v.some(mentions);
  if (v && typeof v === "object") return Object.values(v).some(mentions);
  return false;
}

export class Library {
  readonly dir: string;
  private cache: { at: number; items: Promise<Map<string, LibraryItem>> } | null = null;

  constructor(readonly root: string) {
    this.dir = join(root, "library");
  }

  /** Forget what was read, after a change made here or noticed on disk. */
  invalidate() {
    this.cache = null;
  }

  /** Every entry, yours over the built-in ones, keyed "kind:id". Re-read at most once a second. */
  private items(): Promise<Map<string, LibraryItem>> {
    if (this.cache && Date.now() - this.cache.at < 1000) return this.cache.items;
    const items = this.read();
    this.cache = { at: Date.now(), items };
    items.catch(() => { if (this.cache?.items === items) this.cache = null; });
    return items;
  }

  private async read(): Promise<Map<string, LibraryItem>> {
    const out = new Map<string, LibraryItem>();
    for (const builtin of [true, false]) {
      const base = builtin ? join(this.dir, "builtin") : this.dir;
      for (const kind of LIBRARY_KINDS) {
        const names = (await readdir(join(base, folder(kind))).catch(() => [] as string[])).filter((n) => !n.startsWith(".")).sort();
        for (const name of names) {
          const id = kind === "character" ? name : name.replace(/\.json$/, "");
          if (kind !== "character" && !name.endsWith(".json")) continue;
          const rel = join("library", ...(builtin ? ["builtin"] : []), folder(kind), kind === "character" ? join(name, "entry.json") : name);
          const f = Bun.file(join(this.root, rel));
          if (!(await f.exists())) continue;
          try {
            const entry = LibraryEntrySchema.parse({ ...((await f.json()) as object), id, kind });
            const replaced = out.get(`${kind}:${id}`);
            out.set(`${kind}:${id}`, {
              ...entry, token: tokenOf(kind, id), builtin, file: rel,
              ...(!builtin && replaced?.builtin ? { replaces_builtin: true } : {}),
              ...(entry.kind === "character" ? { paths: entry.images.map((img) => join(rel, "..", img)) } : {}),
            });
          } catch (e) {
            console.error(`${rel} is not a valid library entry: ${e instanceof Error ? e.message : e}`);
          }
        }
      }
    }
    return out;
  }

  /** Entries of one kind (or all), matching words in the title, id, text or notes; sorted by kind, then title. */
  async list(opts: { kind?: LibraryKind; search?: string } = {}): Promise<LibraryItem[]> {
    const words = (opts.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    return [...(await this.items()).values()]
      .filter((e) => !opts.kind || e.kind === opts.kind)
      .filter((e) => words.every((w) => `${e.id} ${e.title} ${e.text} ${e.notes ?? ""}`.toLowerCase().includes(w)))
      .sort((a, b) => LIBRARY_KINDS.indexOf(a.kind) - LIBRARY_KINDS.indexOf(b.kind) || a.title.localeCompare(b.title));
  }

  async get(kind: LibraryKind, id: string): Promise<LibraryItem | null> {
    return (await this.items()).get(`${kind}:${id}`) ?? null;
  }

  async need(kind: LibraryKind, id: string): Promise<LibraryItem> {
    const item = await this.get(kind, id);
    if (!item) throw new Error(`There is no ${kind} called "${id}" in the library.`);
    return item;
  }

  /** Where your own entry lives (whether or not it exists yet). */
  userFile(kind: LibraryKind, id: string): string {
    return kind === "character" ? join(this.dir, "characters", id, "entry.json") : join(this.dir, folder(kind), `${id}.json`);
  }

  /** Writes your own entry (creating or replacing it). Pictures must already be in its folder. */
  async write(entry: LibraryEntry): Promise<LibraryItem> {
    const parsed = LibraryEntrySchema.safeParse(entry);
    if (!parsed.success) throw new Error(`invalid library entry:\n${z.prettifyError(parsed.error)}`);
    const clean = parsed.data;
    const file = this.userFile(clean.kind, clean.id);
    await mkdir(join(file, ".."), { recursive: true });
    const { id: _, ...body } = clean;
    const tmp = `${file}.${process.pid}.tmp`;
    await Bun.write(tmp, JSON.stringify(body, null, 2) + "\n");
    await rename(tmp, file);
    this.invalidate();
    return (await this.get(clean.kind, clean.id))!;
  }

  /** Removes your own entry: moved to .cache/trash/library, so nothing is lost for good. Built-in ones stay. */
  async remove(kind: LibraryKind, id: string): Promise<{ kept_at: string; builtin_back: boolean }> {
    const item = await this.need(kind, id);
    if (item.builtin) throw new Error(`"${item.title}" ships with Contenter and can't be deleted. Save your own version with the same id to replace it.`);
    const src = kind === "character" ? join(this.dir, "characters", id) : this.userFile(kind, id);
    const trash = join(this.root, ".cache", "trash", "library");
    await mkdir(trash, { recursive: true });
    const dest = join(trash, `${kind}-${id}-${Date.now()}${kind === "character" ? "" : ".json"}`);
    await rename(src, dest).catch(async () => { await rm(src, { recursive: true, force: true }); });
    this.invalidate();
    return { kept_at: dest.slice(this.root.length + 1), builtin_back: !!item.replaces_builtin };
  }

  /** Text with every token replaced by its entry's text (entries may use other entries). */
  async expandText(text: string): Promise<string> {
    if (!mentions(text)) return text;
    const items = await this.items();
    const fill = (s: string, trail: string[]): string => s.replace(TOKEN, (all, rawKind: string, id: string) => {
      const kind = rawKind.toLowerCase() as LibraryKind;
      if (!LIBRARY_KINDS.includes(kind)) {
        throw new Error(`${all}: the library has styles, prompts and characters; write {{style:<id>}}, {{prompt:<id>}} or {{character:<id>}}.`);
      }
      const item = items.get(`${kind}:${id}`);
      if (!item) throw new Error(`${all} is not in the library: there is no ${kind} called "${id}".`);
      if (trail.includes(item.token)) throw new Error(`${item.token} uses itself (${[...trail, item.token].join(" → ")}).`);
      return fill(item.text, [...trail, item.token]);
    });
    return fill(text, []);
  }

  /** A node's params with tokens replaced in every string. Returns the same object when there are none. */
  async expand(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!mentions(params)) return params;
    const walk = async (v: unknown): Promise<unknown> => {
      if (typeof v === "string") return this.expandText(v);
      if (Array.isArray(v)) return Promise.all(v.map(walk));
      if (v && typeof v === "object") return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await walk(x)])));
      return v;
    };
    return (await walk(params)) as Record<string, unknown>;
  }
}
