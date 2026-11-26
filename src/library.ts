import { constants, copyFile, mkdir } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import type { Studio } from "./app.ts";
import { kindFromPath } from "./core/ffmpeg.ts";
import {
  LIBRARY_ID, LIBRARY_KINDS, Library, usesEntry,
  type LibraryEntry, type LibraryItem, type LibraryKind, type Style,
} from "./core/library.ts";
import { listProjects, loadProject, saveProject, type Project } from "./core/project.ts";
import { registry } from "./nodes/index.ts";

/** What can be saved to the library: the entry's fields, and for a character the pictures to copy in. */
export interface LibrarySave {
  kind: LibraryKind;
  title: string;
  text?: string;
  /** Default: worked out from the title (a free one). */
  id?: string;
  notes?: string;
  models?: Style["models"];
  look?: Style["look"];
  voice?: string;
  /** Characters: picture files to copy into the character's folder (assets/…, output/…, or any absolute path). */
  images?: string[];
  /** Characters: copy the picture this node made (or loads). */
  from_node?: { project: string; node: string };
  /** Replace the entry with this id if there is one (yours, or a built-in one). Pictures are added to its own. */
  overwrite?: boolean;
}

/** Changes to an entry; null removes an optional field. Built-in entries are saved as your own version. */
export type LibraryPatch = Partial<Record<"title" | "text" | "notes" | "voice", string | null>> & {
  models?: Style["models"] | null;
  look?: Style["look"] | null;
};

const slug = (title: string, fallback: string) =>
  title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;

/** The fields stored in an entry's file (what a listed item adds is dropped). */
function stored(item: LibraryItem): LibraryEntry {
  const { token: _t, builtin: _b, replaces_builtin: _r, file: _f, paths: _p, ...entry } = item;
  return entry as LibraryEntry;
}

/** Everything the editor and the agent do with the library, on top of the files (core/library.ts). */
export class StudioLibrary {
  readonly store: Library;

  constructor(private readonly studio: Studio) {
    this.store = new Library(studio.root);
  }

  list(opts: { kind?: LibraryKind; search?: string } = {}) {
    if (opts.kind && !LIBRARY_KINDS.includes(opts.kind)) throw new Error(`unknown kind "${opts.kind}" (style, prompt or character)`);
    return this.store.list(opts);
  }

  get(kind: LibraryKind, id: string) {
    return this.store.need(kind, id);
  }

  expandText(text: string) {
    return this.store.expandText(text);
  }

  async save(input: LibrarySave): Promise<LibraryItem> {
    const { kind } = input;
    if (!LIBRARY_KINDS.includes(kind)) throw new Error(`unknown kind "${kind}" (style, prompt or character)`);
    if (!input.title?.trim()) throw new Error("Give it a name.");
    if (kind !== "character" && !input.text?.trim()) throw new Error("Write the text to save first.");
    if (kind !== "character" && (input.images?.length || input.from_node)) throw new Error("Only a character has pictures.");
    if (kind !== "style" && (input.look || input.models)) throw new Error("Only a style has a look and recommended models.");

    let id = input.id?.trim();
    if (id) {
      if (!LIBRARY_ID.test(id)) throw new Error(`"${id}" can't be an id: use lowercase letters, digits and - (e.g. "noir-night").`);
      const existing = await this.store.get(kind, id);
      if (existing && !input.overwrite) {
        throw new Error(`There is already a ${kind} called "${id}"${existing.builtin ? " (built in)" : ""}. Pass overwrite to replace it, or pick another id.`);
      }
      if (existing) {
        const sources = await this.pictureSources(input);
        const updated = await this.update(kind, id, {
          title: input.title, ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}), ...(input.voice !== undefined ? { voice: input.voice } : {}),
          ...(input.models !== undefined ? { models: input.models } : {}), ...(input.look !== undefined ? { look: input.look } : {}),
        });
        return sources.length ? this.addPictures(updated, sources) : updated;
      }
    } else {
      const base = slug(input.title, kind);
      id = base;
      for (let i = 2; await this.store.get(kind, id); i++) id = `${base.slice(0, 60)}-${i}`;
    }

    const sources = kind === "character" ? await this.pictureSources(input) : [];
    const common = { id, title: input.title.trim(), ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}) };
    const entry: LibraryEntry = kind === "style"
      ? { ...common, kind, text: input.text!.trim(), ...(input.models ? { models: input.models } : {}), ...(input.look ? { look: input.look } : {}) }
      : kind === "prompt"
        ? { ...common, kind, text: input.text!.trim() }
        // a character's token says at least its name
        : { ...common, kind, text: input.text?.trim() || input.title.trim(), images: [], ...(input.voice ? { voice: input.voice } : {}) };
    const item = await this.store.write(entry);
    return sources.length ? this.addPictures(item, sources) : item;
  }

  async update(kind: LibraryKind, id: string, patch: LibraryPatch): Promise<LibraryItem> {
    const item = await this.store.need(kind, id);
    const next = stored(item) as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (k === "title" || k === "text") {
        const t = typeof v === "string" ? v.trim() : "";
        if (k === "title" && !t) throw new Error("Give it a name.");
        if (k === "text" && !t && kind !== "character") throw new Error("The text can't be empty.");
        // a character's token says at least its name
        next[k] = t || String(patch.title ?? item.title).trim();
      } else if (v === null || v === "") delete next[k];
      else next[k] = typeof v === "string" ? v.trim() : v;
    }
    // your own version of a built-in character takes its pictures along
    if (item.builtin && item.kind === "character") {
      const dir = join(this.studio.root, "library", "characters", id);
      await mkdir(dir, { recursive: true });
      for (const [i, img] of item.images.entries()) {
        await copyFile(join(this.studio.root, item.paths![i]!), join(dir, img), constants.COPYFILE_FICLONE);
      }
    }
    return this.store.write(next as LibraryEntry);
  }

  /** Removes your own entry (kept in .cache/trash/library) and says which projects still mention it. */
  async remove(kind: LibraryKind, id: string) {
    const r = await this.store.remove(kind, id);
    const still = await this.usage(kind, id);
    return {
      removed: `${kind}:${id}`, ...r,
      ...(still.length ? { still_used_in: still, warning: r.builtin_back ? undefined : "These nodes now refer to something that isn't in the library; they can't run until you change them." } : {}),
    };
  }

  /** Projects whose nodes use the entry: by token, or (a character) by loading its pictures. */
  async usage(kind: LibraryKind, id: string): Promise<{ project: string; nodes: string[] }[]> {
    const folders = [join("library", "characters", id) + sep, join("library", "builtin", "characters", id) + sep];
    const out: { project: string; nodes: string[] }[] = [];
    for (const name of await listProjects(this.studio.root)) {
      const p = await loadProject(this.studio.root, name).catch(() => null);
      if (!p) continue;
      const nodes = Object.entries(p.graph.nodes).filter(([, n]) => usesEntry(n.params ?? {}, kind, id)
        || (kind === "character" && n.type === "media.load" && folders.some((f) => String(n.params?.path ?? "").startsWith(f))))
        .map(([nid]) => nid);
      if (nodes.length) out.push({ project: name, nodes });
    }
    return out;
  }

  // ------------------------------------------------------------ characters

  /** Absolute paths of the pictures to copy into a character, checked. */
  private async pictureSources(input: Pick<LibrarySave, "images" | "from_node">): Promise<string[]> {
    const out: string[] = [];
    for (const p of input.images ?? []) {
      const abs = resolve(this.studio.root, p);
      if (!(await Bun.file(abs).exists())) throw new Error(`file not found: ${p}`);
      if (kindFromPath(abs) !== "image") throw new Error(`${p} is not a picture; a character keeps pictures only.`);
      out.push(abs);
    }
    if (input.from_node) {
      const { project, node } = input.from_node;
      const p = await loadProject(this.studio.root, project);
      const n = p.graph.nodes[node];
      if (!n) throw new Error(`node "${node}" not found`);
      let path: string | undefined;
      if (n.type === "media.load") path = n.params?.path ? resolve(this.studio.root, String(n.params.path)) : undefined;
      else path = (await this.studio.engine.status(p.graph, [node]))[0]?.media?.path;
      if (!path || !(await Bun.file(path).exists())) throw new Error(`"${node}" has no picture yet: generate it first.`);
      if (kindFromPath(path) !== "image") throw new Error(`"${node}" makes ${kindFromPath(path)}, not a picture.`);
      out.push(path);
    }
    return out;
  }

  /** Copies pictures into a character's folder (free names) and adds them to its entry. */
  private async addPictures(item: LibraryItem, sources: string[]): Promise<LibraryItem> {
    if (item.kind !== "character") throw new Error("Only a character has pictures.");
    const dir = join(this.studio.root, "library", "characters", item.id);
    await mkdir(dir, { recursive: true });
    const images = [...item.images];
    for (const src of sources) {
      const ext = extname(src).toLowerCase() || ".png";
      // cached results are named by their hash: name those after the character instead
      const fromCache = relative(this.studio.root, src).startsWith(`.cache${sep}`);
      const stem = (fromCache ? item.id : basename(src, extname(src))).replace(/[^\w.-]+/g, "-").replace(/^[-.]+/, "").slice(0, 48) || item.id;
      let name = `${stem}${ext}`;
      for (let i = 2; images.includes(name) || (await Bun.file(join(dir, name)).exists()); i++) name = `${stem}-${i}${ext}`;
      await copyFile(src, join(dir, name), constants.COPYFILE_FICLONE);
      images.push(name);
    }
    return this.store.write({ ...(stored(item) as Extract<LibraryEntry, { kind: "character" }>), images });
  }

  /**
   * Puts a character in a project: one shared node (no canvas of its own) per picture, named after
   * the character, ready to connect as a reference. Pictures already in the project are reused.
   */
  async useCharacter(project: string, id: string) {
    const item = await this.store.need("character", id);
    if (!item.paths?.length) throw new Error(`${item.title} has no pictures yet. Add one with "Save as character" on an image node.`);
    const p = await loadProject(this.studio.root, project);
    const nodes: { id: string; path: string; added: boolean }[] = [];
    for (const path of item.paths) {
      const have = Object.entries(p.graph.nodes).find(([, n]) => n.type === "media.load" && n.params?.path === path);
      if (have) { nodes.push({ id: have[0], path, added: false }); continue; }
      const nid = freeId(p, id);
      p.graph.nodes[nid] = { type: "media.load", params: { path, label: item.title.slice(0, 60) }, inputs: {} };
      nodes.push({ id: nid, path, added: true });
    }
    if (nodes.some((n) => n.added)) {
      this.studio.engine.check(p.graph, nodes.map((n) => n.id));
      await saveProject(this.studio.root, p);
    }
    return {
      token: item.token, nodes,
      hint: `Connect ${nodes.length === 1 ? "this node" : "these nodes"} to a reference input (ref1…) of image.generate or video.generate, and put ${item.token} in its prompt.`,
    };
  }

  // ------------------------------------------------------------ looks

  /**
   * Adds a style's look after what a clip shows, on that clip's canvas: Adjust colors, then Film &
   * VHS look, whichever the style has. The clip then shows the last one. Free and local.
   */
  async applyLook(project: string, clipId: string, id: string) {
    const style = await this.store.need("style", id);
    if (style.kind !== "style" || !style.look || (!style.look.adjust && !style.look.film)) throw new Error(`${style.title} has no look to apply; it is words only.`);
    const lut = style.look.adjust?.lut;
    if (lut && !(await Bun.file(resolve(this.studio.root, lut)).exists())) throw new Error(`${style.title}'s look uses ${lut}, which isn't there.`);
    const p = await loadProject(this.studio.root, project);
    const clip = [...p.timeline.clips, ...(p.timeline.overlays ?? [])].find((c) => c.id === clipId);
    if (!clip) throw new Error(`no clip or overlay "${clipId}" on the timeline`);
    if (!clip.node || !p.graph.nodes[clip.node]) throw new Error("This clip is empty: make its picture first, then apply the look.");
    const shown = clip.node;
    const scene = p.graph.nodes[shown]!.scene || clip.id;
    const at = p.ui?.scenePositions?.[scene]?.[shown] ?? p.ui?.positions?.[shown];
    const added: string[] = [];
    let last = shown;
    for (const [type, params] of [["media.adjust", style.look.adjust], ["media.film", style.look.film]] as const) {
      if (!params) continue;
      const nid = freeId(p, type === "media.adjust" ? "adjust" : "film");
      p.graph.nodes[nid] = { type, params: structuredClone(params) as Record<string, unknown>, inputs: { media: last }, scene };
      await registry[type]!.validate?.(params as never, { media: last }, false);
      if (at) p.ui = { ...p.ui, positions: { ...p.ui?.positions, [nid]: { x: at.x + 340 * (added.length + 1), y: at.y } } };
      added.push(nid);
      last = nid;
    }
    // same picture, same length: trims stay as they are
    clip.node = last;
    this.studio.engine.check(p.graph, added);
    await saveProject(this.studio.root, p);
    return { clip: clip.id, nodes: added, shows: last, look: style.token };
  }
}

/** A free node id: `<stem>_1`, `<stem>_2`… (the editor names nodes the same way). */
function freeId(p: Project, base: string): string {
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "n$1").slice(0, 48) || "node";
  for (let i = 1; ; i++) if (!p.graph.nodes[`${stem}_${i}`]) return `${stem}_${i}`;
}
