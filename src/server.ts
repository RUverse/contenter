/**
 * Local web app: serves the editor UI, a JSON API over the same Studio the CLI and MCP use,
 * media files (with range requests for video seeking), thumbnails, and a live event stream.
 * Project edits made anywhere (UI, CLI, an AI over MCP) show up in open editors immediately.
 */
import { statSync, watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import index from "../ui/index.html";
import { Studio } from "./app.ts";
import type { LibraryKind } from "./core/library.ts";
import type { LibraryPatch, LibrarySave } from "./library.ts";
import { ROOT, setupEnv } from "./core/env.ts";
import { filmstrip, thumbnail } from "./core/preview.ts";
import { providerStatus } from "./providers/index.ts";
import { FIX_IDS, type FixId } from "./core/refusals.ts";
import type { TakesRequest } from "./takes.ts";

await setupEnv();
const studio = new Studio(ROOT);
const PORT = Number(process.env.PORT ?? 5170);
const DEV = process.env.NODE_ENV !== "production";

// ------------------------------------------------------------ live events (SSE)

const enc = new TextEncoder();
const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();

function broadcast(event: string, data: unknown) {
  const msg = enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const c of clients) {
    try { c.enqueue(msg); } catch { clients.delete(c); }
  }
}

const timers = new Map<string, Timer>();
function debounced(key: string, ms: number, fn: () => void) {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => { timers.delete(key); fn(); }, ms));
}

await mkdir(join(ROOT, "projects"), { recursive: true });
await mkdir(join(ROOT, ".cache", "nodes"), { recursive: true });
watch(join(ROOT, "projects"), { recursive: true }, (_e, file) => {
  const f = String(file ?? "");
  const name = f.split(sep)[0];
  // saves are atomic (temp file renamed over project.json); macOS reports either name
  if (name && f.includes("project.json")) debounced(`p:${name}`, 120, () => broadcast("project", { name }));
});
// Outputs finished by another process (CLI, MCP) change node status in every project. File
// watching drops events in a burst of writes and renames, so check the folder's modified time
// instead: it changes whenever a file is added, renamed or removed. One stat per second.
const nodesDir = join(ROOT, ".cache", "nodes");
let nodesStamp = statSync(nodesDir).mtimeMs;
setInterval(() => {
  try {
    const m = statSync(nodesDir).mtimeMs;
    if (m !== nodesStamp) {
      nodesStamp = m;
      broadcast("outputs", {});
    }
  } catch {}
}, 1000);
studio.onRunUpdate((run) => broadcast("run", run));
// a library entry changed (here, in the agent's process or by hand): nodes that use it may be out of date now
await mkdir(join(ROOT, "library"), { recursive: true });
watch(join(ROOT, "library"), { recursive: true }, () => {
  studio.library.store.invalidate();
  debounced("library", 150, () => broadcast("library", {}));
});
// a node that failed in another process (your agent, the CLI) shows its error here as soon as it is saved
await mkdir(join(ROOT, ".cache", "last"), { recursive: true });
watch(join(ROOT, ".cache", "last"), { recursive: true }, (_e, file) => {
  if (String(file ?? "").endsWith(".error.json")) debounced("errors", 200, () => broadcast("outputs", {}));
});

// ------------------------------------------------------------ helpers

const json = (x: unknown, status = 200) => Response.json(x ?? null, { status });

function api<R extends Request>(fn: (req: R) => unknown | Promise<unknown>) {
  return async (req: R) => {
    try {
      return json(await fn(req));
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  };
}

const ALLOWED = ["assets", "output", ".cache", "library"].map((d) => join(ROOT, d) + sep);
function safePath(p: string | null): string | null {
  if (!p) return null;
  const abs = resolve(ROOT, p);
  return ALLOWED.some((a) => abs.startsWith(a)) ? abs : null;
}

async function serveFile(req: Request, abs: string, immutable: boolean): Promise<Response> {
  const file = Bun.file(abs);
  if (!(await file.exists())) return new Response("not found", { status: 404 });
  const size = file.size;
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Content-Type": file.type,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(file, { headers });
}

// ------------------------------------------------------------ server

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 120,
  development: DEV ? { hmr: true, console: true } : false,
  routes: {
    "/": index,

    "/api/home": {
      GET: api(async () => ({
        projects: await studio.projectsOverview(), workflows: await studio.workflows(), budget: await studio.budget(),
        connected: providerStatus().find((p) => p.id === "openrouter")!.connected,
      })),
    },
    "/api/settings": {
      GET: api(() => studio.settings()),
      PUT: api(async (req) => studio.setSpending((await req.json()) as { daily_budget_usd?: number; limit_enabled?: boolean })),
    },
    "/api/settings/providers/:id": {
      PUT: api(async (req) => studio.setProviderKey(req.params.id, ((await req.json()) as { key: string }).key)),
      DELETE: api((req) => studio.setProviderKey(req.params.id, null)),
    },
    "/api/settings/providers/:id/test": { POST: api((req) => studio.testProvider(req.params.id)) },
    "/api/settings/balances": { GET: api((req) => studio.balances(new URL(req.url).searchParams.has("fresh"))) },
    "/api/projects": {
      GET: api(() => studio.listProjects()),
      POST: api(async (req) => {
        const b = (await req.json()) as {
          title: string; format?: Record<string, number>; workflow?: string; inputs?: Record<string, string>; fields?: Record<string, string>;
        };
        const p = await studio.createProjectTitled(b.title, b);
        return { name: p.name, title: p.title ?? p.name };
      }),
    },
    "/api/projects/:name": {
      GET: api((req) => studio.getProject(req.params.name)),
      PATCH: api(async (req) => studio.renameProject(req.params.name, ((await req.json()) as { title: string }).title)),
      DELETE: api((req) => studio.deleteProject(req.params.name)),
    },
    "/api/projects/:name/duplicate": {
      POST: api(async (req) => studio.duplicateProject(req.params.name, ((await req.json().catch(() => ({}))) as { title?: string }).title)),
    },
    "/api/projects/:name/workflow": {
      POST: api(async (req) => studio.saveAsWorkflow(req.params.name, (await req.json()) as {
        title: string; description?: string; fields?: { label: string; text: string; multiline?: boolean }[];
      })),
    },
    "/api/projects/:name/autopilot": {
      // the user's own switch in the editor; approve [] turns it off
      PUT: api(async (req) => {
        const b = (await req.json()) as { approve: ("plan" | "stills" | "clips")[]; cap_usd?: number };
        return studio.setAutopilot(req.params.name, { approve: b.approve ?? [], cap_usd: b.cap_usd, set_in: "editor" });
      }),
    },
    "/api/projects/:name/cap": {
      PUT: api(async (req) => studio.setProjectCap(req.params.name, ((await req.json()) as { cap_usd: number | null }).cap_usd)),
    },
    "/api/projects/:name/undo": { POST: api((req) => studio.undo(req.params.name)) },
    "/api/projects/:name/redo": { POST: api((req) => studio.redo(req.params.name)) },
    "/api/projects/:name/draft": { POST: api((req) => studio.draft(req.params.name)) },
    "/api/projects/:name/nodes": {
      POST: api(async (req) => {
        const b = (await req.json()) as {
          id: string; type: string; params?: Record<string, unknown>; inputs?: Record<string, string>;
          position?: { x: number; y: number }; scene?: string;
        };
        return studio.addNode(req.params.name, b.id, b.type, b.params, b.inputs, { position: b.position, scene: b.scene, attach: true });
      }),
    },
    "/api/projects/:name/nodes/:id": {
      PATCH: api(async (req) => {
        const b = (await req.json()) as { params?: Record<string, unknown>; inputs?: Record<string, string | null>; replaceParams?: boolean };
        return studio.updateNode(req.params.name, req.params.id, { ...b, follow: true });
      }),
      DELETE: api((req) => studio.removeNode(req.params.name, req.params.id, { cascade: true })),
    },
    "/api/projects/:name/nodes/:id/replace": {
      POST: api(async (req) => studio.replaceEverywhere(req.params.name, req.params.id, ((await req.json()) as { to: string }).to)),
    },
    "/api/projects/:name/nodes/:id/restore": { POST: api((req) => studio.restorePrevious(req.params.name, req.params.id)) },
    "/api/projects/:name/nodes/:id/fix": {
      POST: api(async (req) => {
        const b = (await req.json()) as { fix: FixId; model?: string };
        if (!FIX_IDS.includes(b.fix)) throw new Error(`unknown fix "${b.fix}"`);
        return studio.applyFix(req.params.name, req.params.id, b.fix, { model: b.model });
      }),
    },
    "/api/projects/:name/nodes/:id/improve": {
      POST: api(async (req) => studio.improvePrompt(req.params.name, req.params.id, ((await req.json()) as { text: string }).text)),
    },
    "/api/projects/:name/nodes/:id/takes": {
      GET: api((req) => studio.takes.list(req.params.name, req.params.id)),
      POST: api(async (req) => {
        const b = (await req.json()) as TakesRequest & { maxCostUsd: number; allowUnknownCost?: boolean };
        const run = await studio.takes.start(req.params.name, req.params.id, { variants: b.variants, count: b.count }, {
          maxCostUsd: b.maxCostUsd, allowUnknownCost: b.allowUnknownCost,
        });
        return studio.summarizeRun(run);
      }),
    },
    "/api/projects/:name/nodes/:id/takes/estimate": {
      POST: api(async (req) => studio.takes.estimate(req.params.name, req.params.id, (await req.json()) as TakesRequest)),
    },
    "/api/projects/:name/nodes/:id/takes/pick": {
      POST: api(async (req) => studio.takes.pick(req.params.name, req.params.id, ((await req.json()) as { take: string | number }).take)),
    },
    "/api/projects/:name/nodes/:id/edits": {
      GET: api((req) => studio.editHistory(req.params.name, req.params.id)),
      POST: api(async (req) => {
        const b = (await req.json()) as { step: unknown; from?: number; maxCostUsd: number; allowUnknownCost?: boolean };
        const run = await studio.startEdit(req.params.name, req.params.id, { step: b.step, from: b.from }, {
          maxCostUsd: b.maxCostUsd, allowUnknownCost: b.allowUnknownCost,
        });
        return studio.summarizeRun(run);
      }),
    },
    "/api/projects/:name/nodes/:id/edits/estimate": {
      POST: api(async (req) => studio.estimateEdit(req.params.name, req.params.id, (await req.json()) as { step: unknown; from?: number })),
    },
    "/api/projects/:name/nodes/:id/edits/keep": {
      POST: api(async (req) => studio.keepEdits(req.params.name, req.params.id, Number(((await req.json()) as { version: number }).version))),
    },
    "/api/projects/:name/timeline/:id": {
      DELETE: api((req) => studio.removeTimelineItem(req.params.name, req.params.id)),
    },
    "/api/projects/:name/positions": {
      PUT: api(async (req) => {
        const b = (await req.json()) as { positions: Record<string, { x: number; y: number }>; scene?: string };
        return studio.setPositions(req.params.name, b.positions, b.scene);
      }),
    },
    "/api/projects/:name/timeline": {
      PUT: api(async (req) => studio.setTimeline(req.params.name, (await req.json()) as never)),
    },
    "/api/projects/:name/storyboard": {
      PUT: api(async (req) => studio.setStoryboard(req.params.name, (await req.json()) as never)),
    },
    "/api/projects/:name/review": {
      POST: api(async (req) => {
        const b = (await req.json()) as { target: string; verdict: "approved" | "changes" | "clear"; note?: string };
        return studio.review(req.params.name, b.target as never, b.verdict, b.note, "editor");
      }),
    },
    "/api/projects/:name/estimate": {
      POST: api(async (req) => {
        const b = (await req.json()) as { nodes?: string[] };
        return studio.estimate(req.params.name, b.nodes);
      }),
    },
    "/api/projects/:name/run": {
      POST: api(async (req) => {
        const b = (await req.json()) as { nodes?: string[]; render?: boolean; maxCostUsd: number; allowUnknownCost?: boolean };
        const run = await studio.startRun(req.params.name, {
          nodes: b.nodes, render: b.render, guard: { maxCostUsd: b.maxCostUsd, allowUnknownCost: b.allowUnknownCost },
        });
        return studio.summarizeRun(run);
      }),
    },
    "/api/runs/:id": { GET: api((req) => studio.waitRun(req.params.id, 0)) },
    "/api/node-types": { GET: api(() => studio.nodeTypes()) },
    "/api/models": {
      GET: api((req) => {
        const kind = new URL(req.url).searchParams.get("kind");
        return studio.models(kind === "image" || kind === "speech" || kind === "music" ? kind : "video", { limit: 100 });
      }),
    },
    "/api/budget": { GET: api(() => studio.budget()) },
    "/api/assets": {
      GET: api(() => studio.listAssets()),
      POST: api(async (req) => {
        const form = await req.formData();
        const files = form.getAll("file").filter((f): f is File => f instanceof File);
        if (!files.length) throw new Error("no file uploaded");
        return Promise.all(files.map(async (f) => studio.saveAsset(f.name, await f.arrayBuffer())));
      }),
    },
    "/api/library": {
      GET: api((req) => {
        const q = new URL(req.url).searchParams;
        return studio.library.list({ kind: (q.get("kind") || undefined) as LibraryKind | undefined, search: q.get("q") ?? undefined });
      }),
      POST: api(async (req) => studio.library.save((await req.json()) as LibrarySave)),
    },
    "/api/library/expand": {
      POST: api(async (req) => ({ text: await studio.library.expandText(String(((await req.json()) as { text?: string }).text ?? "")) })),
    },
    "/api/library/character/:id/sheet": {
      POST: api(async (req) => studio.library.makeSheet(req.params.id, (await req.json().catch(() => ({}))) as { backdrop?: string })),
    },
    "/api/library/character/:id/update": {
      POST: api((req) => studio.library.updateFromSheet(req.params.id)),
    },
    "/api/library/:kind/:id": {
      GET: api((req) => studio.library.get(req.params.kind as LibraryKind, req.params.id)),
      PATCH: api(async (req) => studio.library.update(req.params.kind as LibraryKind, req.params.id, (await req.json()) as LibraryPatch)),
      DELETE: api((req) => studio.library.remove(req.params.kind as LibraryKind, req.params.id)),
    },
    "/api/projects/:name/character": {
      POST: api(async (req) => studio.library.useCharacter(req.params.name, ((await req.json()) as { id: string }).id)),
    },
    "/api/projects/:name/look": {
      POST: api(async (req) => {
        const b = (await req.json()) as { clip: string; id: string };
        return studio.library.applyLook(req.params.name, b.clip, b.id);
      }),
    },
    // copy a video you like: analyze it (free), price the draft, draft the plan (paid, cents)
    "/api/analyze": {
      POST: api(async (req) => {
        const b = (await req.json()) as { path: string; project?: string; notes?: string };
        if (!safePath(b.path)) throw new Error("Pick a video from Your media.");
        const analysis = await studio.analyzeMedia(b.path);
        const draft = await studio.estimateReferenceDraft(b.path, { project: b.project, notes: b.notes })
          .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
        return { ...analysis, draft };
      }),
    },
    "/api/analyze/estimate": {
      POST: api(async (req) => {
        const b = (await req.json()) as { path: string; project?: string; notes?: string };
        if (!safePath(b.path)) throw new Error("Pick a video from Your media.");
        return studio.estimateReferenceDraft(b.path, { project: b.project, notes: b.notes });
      }),
    },
    "/api/projects/:name/draft-from-reference": {
      POST: api(async (req) => {
        const b = (await req.json()) as { path: string; maxCostUsd: number; notes?: string };
        if (!safePath(b.path)) throw new Error("Pick a video from Your media.");
        return studio.draftFromReference(req.params.name, b.path, { maxCostUsd: b.maxCostUsd, notes: b.notes });
      }),
    },
    "/api/luts": {
      GET: api(() => studio.listLuts()),
      POST: api(async (req) => {
        const file = (await req.formData()).get("file");
        if (!(file instanceof File)) throw new Error("no file uploaded");
        return studio.saveLut(file.name, await file.arrayBuffer());
      }),
    },
    "/api/events": (req) => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      let ping: Timer | undefined;
      const close = () => {
        clients.delete(ctrl);
        clearInterval(ping);
      };
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          clients.add(c);
          c.enqueue(enc.encode(": connected\n\n"));
          ping = setInterval(() => {
            try { c.enqueue(enc.encode(": ping\n\n")); } catch { close(); }
          }, 20_000);
        },
        cancel: close,
      });
      req.signal.addEventListener("abort", close);
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    },
  },

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/media") {
      const abs = safePath(url.searchParams.get("p"));
      if (!abs) return new Response("forbidden", { status: 403 });
      return serveFile(req, abs, abs.startsWith(join(ROOT, ".cache") + sep));
    }
    if (url.pathname === "/thumb") {
      const abs = safePath(url.searchParams.get("p"));
      if (!abs) return new Response("forbidden", { status: 403 });
      if (!(await Bun.file(abs).exists())) return new Response("not found", { status: 404 });
      const w = Math.min(640, Math.max(32, Number(url.searchParams.get("w") ?? 240)));
      try {
        return serveFile(req, await thumbnail(join(ROOT, ".cache"), abs, w, url.searchParams.has("wave")), false);
      } catch {
        return new Response("no thumbnail", { status: 404 });
      }
    }
    if (url.pathname === "/strip") {
      const abs = safePath(url.searchParams.get("p"));
      if (!abs) return new Response("forbidden", { status: 403 });
      if (!(await Bun.file(abs).exists())) return new Response("not found", { status: 404 });
      const n = Number(url.searchParams.get("n") ?? 8);
      const h = Math.min(240, Math.max(24, Number(url.searchParams.get("h") ?? 64)));
      try {
        return serveFile(req, await filmstrip(join(ROOT, ".cache"), abs, n, h), false);
      } catch {
        return new Response("no filmstrip", { status: 404 });
      }
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`Contenter is running at ${server.url}`);
