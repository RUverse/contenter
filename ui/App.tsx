import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, money, usually, type Asset, type Draft, type Estimate, type ImageModel, type MusicModel, type NodeType, type Project,
  type RunSummary, type SpeechModel, type VideoModel,
} from "./api";
import { CapMeter } from "./Autopilot";
import { SaveWorkflowDialog } from "./SaveWorkflow";
import { Canvas } from "./Canvas";
import { ConfirmSpend } from "./ConfirmSpend";
import { Home } from "./Home";
import { Inspector } from "./Inspector";
import { Library } from "./Library";
import { libraryChanged } from "./libraryForms";
import { Preview } from "./Preview";
import { Settings } from "./Settings";
import { StoryboardView } from "./Storyboard";
import { Ctx, playhead, sceneNodes, sceneTitle, useStudio, type PreviewMode, type Selection, type StudioCtx } from "./studio";
import { Timeline, removeSelected, splitAtPlayhead } from "./Timeline";

interface Toast { id: number; message: string; tone: "info" | "error" }
export type Notify = (message: string, tone?: "info" | "error") => void;

const routeFromHash = () => decodeURIComponent(location.hash.replace(/^#\/?(p\/)?/, "")) || null;
export const openProject = (name: string | null) => { location.hash = name ? `#/p/${encodeURIComponent(name)}` : "#/"; };

export function App() {
  const [route, setRoute] = useState<string | null>(routeFromHash);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [settings, setSettings] = useState(false);
  // goes up each time Settings closes, so model menus pick up a provider that was just connected
  const [providersVersion, setProvidersVersion] = useState(0);
  const openSettings = useCallback(() => setSettings(true), []);
  useEffect(() => {
    const on = () => setRoute(routeFromHash());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);

  const notify = useCallback<Notify>((message, tone = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 9000 : 4500);
  }, []);

  return (
    <>
      {route
        ? <Editor key={route} name={route} notify={notify} openSettings={openSettings} providersVersion={providersVersion} />
        : <Home notify={notify} openSettings={openSettings} providersVersion={providersVersion} />}
      {settings && <Settings notify={notify} onClose={() => { setSettings(false); setProvidersVersion((v) => v + 1); }} />}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <button key={t.id} type="button" className={`toast ${t.tone}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
            {t.message}
          </button>
        ))}
      </div>
    </>
  );
}

const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
};

function Editor({ name, notify, openSettings, providersVersion }: { name: string; notify: Notify; openSettings(): void; providersVersion: number }) {
  const [project, setProject] = useState<Project | null>(null);
  const [missing, setMissing] = useState(false);
  const [types, setTypes] = useState<Record<string, NodeType>>({});
  const [videoModels, setVideoModels] = useState<VideoModel[]>([]);
  const [imageModels, setImageModels] = useState<ImageModel[]>([]);
  const [speechModels, setSpeechModels] = useState<SpeechModel[]>([]);
  const [musicModels, setMusicModels] = useState<MusicModel[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [scene, setSceneNow] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftBusy, setDraftBusy] = useState(false);
  const [previewMode, setPreviewMode] = useState<PreviewMode>("timeline");
  const [reelVersion, setReelVersion] = useState(() => Date.now());
  const [libraryOpen, setLibraryOpen] = useState(() => localStorage.getItem("library") !== "closed");
  const [view, setView] = useState<"canvas" | "board">("canvas");

  const act = useCallback(async <T,>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
      return undefined;
    }
  }, [notify]);

  // ---- loading
  useEffect(() => {
    api.nodeTypes().then((t) => setTypes(Object.fromEntries(t.map((x) => [x.type, x]))));
    playhead.report(0, false);
  }, []);
  useEffect(() => {
    api.videoModels().then(setVideoModels).catch(() => {});
    api.imageModels().then(setImageModels).catch(() => {});
    api.speechModels().then(setSpeechModels).catch(() => {});
    api.musicModels().then(setMusicModels).catch(() => {});
  }, [providersVersion]);

  const refreshAssets = useCallback(() => { api.assets().then(setAssets).catch(() => {}); }, []);
  useEffect(refreshAssets, [refreshAssets]);

  const refreshTimer = useRef<Timer | undefined>(undefined);
  const refreshSeq = useRef(0);
  const refresh = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      // requests can overlap (an edit and a finished output a moment apart); only the newest may land
      const seq = ++refreshSeq.current;
      api.project(name)
        .then((p) => { if (seq === refreshSeq.current) setProject(p); })
        .catch((e) => { if (/not found/.test(String(e.message))) setMissing(true); else notify(String(e.message ?? e), "error"); });
    }, 60);
  }, [name, notify]);
  // also after Settings closes: the daily limit may have changed or been switched off
  useEffect(refresh, [refresh, providersVersion]);

  // ---- live updates: edits from the AI (MCP), the CLI or another tab show up here
  useEffect(() => {
    const es = new EventSource("/api/events");
    es.addEventListener("project", (e) => {
      if ((JSON.parse((e as MessageEvent).data) as { name: string }).name === name) refresh();
    });
    es.addEventListener("outputs", () => refresh());
    // a library entry changed: nodes that use it may be out of date
    es.addEventListener("library", () => { libraryChanged(); refresh(); });
    es.addEventListener("run", (e) => {
      const run = JSON.parse((e as MessageEvent).data) as RunSummary;
      setRuns((rs) => [run, ...rs.filter((r) => r.run_id !== run.run_id)].slice(0, 20));
      if (run.project === name) refresh();
    });
    return () => es.close();
  }, [name, refresh]);

  // ---- the timeline player's quick render follows every change
  const draftKey = project
    ? JSON.stringify([project.timeline, project.format]) + project.nodes.map((n) => `${n.id}:${n.status}:${n.output?.file ?? ""}:${JSON.stringify(n.params)}`).join("|")
    : "";
  const draftSeq = useRef(0);
  useEffect(() => {
    if (!draftKey) return;
    const seq = ++draftSeq.current;
    const t = setTimeout(() => {
      setDraftBusy(true);
      api.draft(name)
        .then((d) => { if (seq === draftSeq.current) setDraft(d); })
        .catch(() => {})
        .finally(() => { if (seq === draftSeq.current) setDraftBusy(false); });
    }, 350);
    return () => clearTimeout(t);
  }, [name, draftKey]);

  // ---- running
  const finishedRef = useRef(new Set<string>());
  const failedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const r of runs) {
      if (r.project !== name) continue;
      // a node that didn't work says so as soon as it fails, in plain words, one per node
      for (const [id, f] of Object.entries(r.failures ?? {})) {
        if (failedRef.current.has(`${r.run_id}/${id}`)) continue;
        failedRef.current.add(`${r.run_id}/${id}`);
        const node = projectRef.current?.nodes.find((n) => n.id === id);
        const where = node?.scene && projectRef.current ? sceneTitle(projectRef.current, node.scene) : id;
        notify(`${where} didn't work: ${f.title}`, "error");
      }
      if (r.status === "running" || finishedRef.current.has(r.run_id)) continue;
      finishedRef.current.add(r.run_id);
      if (r.status === "failed") {
        const rest = Object.entries(r.errors ?? {}).filter(([id]) => !r.failures?.[id]).map(([, e]) => e);
        if (rest.length || !Object.keys(r.failures ?? {}).length) notify(rest.join("\n") || "That didn't work", "error");
      } else if (r.reel) {
        setReelVersion(Date.now());
        setPreviewMode("export");
        notify(`Exported ${r.reel.duration}s video${r.spent_usd ? `, spent ${money(r.spent_usd)}` : ""}`);
      } else if (r.spent_usd) {
        notify(`Generated ${Object.keys(r.outputs).length} ${Object.keys(r.outputs).length === 1 ? "item" : "items"} for ${money(r.spent_usd)}`);
      }
    }
  }, [runs, notify, name]);

  const run = useCallback<StudioCtx["run"]>(async ({ nodes, render, estimate }) => {
    const cap = estimate.estimated_cost_usd * 1.25 + 0.01; // small headroom: providers bill actual seconds
    const r = await act(() => api.run(name, {
      nodes, render, maxCostUsd: cap, allowUnknownCost: !!estimate.unknown_cost_nodes?.length,
    }));
    if (r) setRuns((rs) => [r, ...rs.filter((x) => x.run_id !== r.run_id)]);
  }, [name, act]);

  const projectRef = useRef(project);
  projectRef.current = project;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;

  const sceneExists = (p: Project, id: string) => (id === "music" ? !!p.timeline.music
    : [...p.layout.clips, ...p.layout.overlays].some((c) => c.scene === id || c.id === id) || (p.timeline.audio ?? []).some((a) => a.id === id));
  // a canvas can be asked for a moment before the clip it belongs to has come back from the server
  const wanted = useRef<string | null>(null);
  const setScene = useCallback((id: string | null) => {
    const p = projectRef.current;
    wanted.current = id && p && !sceneExists(p, id) ? id : null;
    if (!wanted.current) setSceneNow(id);
  }, []);

  const select = useCallback((sel: Selection) => {
    setSelection(sel);
    const p = projectRef.current;
    if (!sel || !p) return;
    if (sel.kind === "clip" || sel.kind === "overlay") {
      const lc = (sel.kind === "clip" ? p.layout.clips : p.layout.overlays).find((c) => c.id === sel.id);
      if (!lc) return;
      setScene(lc.scene);
      setView("canvas");
      setPreviewMode("timeline");
      if (playhead.time < lc.at || playhead.time >= lc.at + lc.len) playhead.seek(lc.at + 0.02);
    } else if (sel.kind === "sound") {
      // a sound made on a clip's canvas (the voice of a talking photo) is shown where it is made
      const node = p.nodes.find((n) => n.id === p.timeline.audio?.find((a) => a.id === sel.id)?.node);
      setScene(node?.scene && node.scene !== sel.id ? node.scene : sel.id);
      setView("canvas");
    } else if (sel.kind === "music") {
      if (p.timeline.music?.node) { setScene("music"); setView("canvas"); }
    } else if (sel.kind === "node") {
      setPreviewMode("selected");
      const n = p.nodes.find((x) => x.id === sel.id);
      if (n && sceneRef.current && !sceneNodes(p, sceneRef.current).ids.has(sel.id)) setScene(n.scene ?? null);
    } else setPreviewMode("timeline");
  }, [setScene]);

  // a canvas whose clip is gone falls back to the whole project
  useEffect(() => {
    if (!project) return;
    if (wanted.current && sceneExists(project, wanted.current)) {
      const id = wanted.current;
      wanted.current = null;
      setSceneNow(id);
      setView("canvas");
      if (project.timeline.clips.some((c) => c.id === id)) setSelection((sel) => sel ?? { kind: "clip", id });
      else if (project.timeline.overlays?.some((o) => o.id === id)) setSelection((sel) => sel ?? { kind: "overlay", id });
    } else if (scene && !sceneExists(project, scene)) setSceneNow(null);
  }, [project, scene]);

  // the first clip's canvas is what you see when a project opens
  const opened = useRef(false);
  useEffect(() => {
    if (!project || opened.current) return;
    opened.current = true;
    if (project.storyboard && project.storyboard.stage !== "done") setView("board");
    const first = project.layout.clips[0];
    if (first) setSceneNow(first.scene);
  }, [project]);

  const ctx = useMemo<StudioCtx | null>(() => project && {
    project, types, videoModels, imageModels, speechModels, musicModels, assets, selection, select, scene, setScene, runs,
    draft, draftBusy, previewMode, setPreviewMode, reelVersion, refresh, refreshAssets, notify, act, run,
  }, [project, types, videoModels, imageModels, speechModels, musicModels, assets, selection, select, scene, runs, draft, draftBusy, previewMode, reelVersion, refresh, refreshAssets, notify, act, run]);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  const undo = useCallback((redo = false) => {
    void act(() => (redo ? api.redo(name) : api.undo(name))).then((ok) => { if (ok !== undefined) refresh(); });
  }, [name, act, refresh]);

  // ---- keyboard
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const s = ctxRef.current;
      if (!s) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z" && !typing(e)) {
        e.preventDefault();
        undo(e.shiftKey);
        return;
      }
      if (typing(e) || mod || e.altKey) return;
      if (e.key === " ") {
        if ((e.target as HTMLElement | null)?.tagName === "BUTTON") return;
        e.preventDefault();
        s.setPreviewMode("timeline");
        playhead.toggle();
      } else if (e.key.toLowerCase() === "s") {
        void splitAtPlayhead(s);
      } else if ((e.key === "Backspace" || e.key === "Delete") && s.selection && s.selection.kind !== "node") {
        e.preventDefault();
        void removeSelected(s);
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [undo]);

  const toggleLibrary = () => setLibraryOpen((o) => {
    localStorage.setItem("library", o ? "closed" : "open");
    return !o;
  });

  if (missing) {
    return (
      <div className="empty-app">
        <div>
          <p>There is no project called “{name}”.</p>
          <button type="button" className="btn" onClick={() => openProject(null)}>All projects</button>
        </div>
      </div>
    );
  }
  if (!ctx) return <div className="empty-app"><p className="project-opening" role="status">Opening…</p></div>;

  return (
    <Ctx.Provider value={ctx}>
      <ReactFlowProvider>
        <div className={`app ${libraryOpen ? "" : "library-closed"}`}>
          <TopBar ctx={ctx} onUndo={undo} openSettings={openSettings} />
          <Library open={libraryOpen} onToggle={toggleLibrary} />
          <main className="canvas-area">
            <CanvasHeader view={view} setView={setView} />
            {view === "board" ? <StoryboardView /> : <Canvas />}
          </main>
          <aside className="side-panel">
            <Preview />
            <Inspector />
          </aside>
          <Timeline />
        </div>
      </ReactFlowProvider>
    </Ctx.Provider>
  );
}

/** Says which clip's canvas is open, and steps between clips. */
function CanvasHeader({ view, setView }: { view: "canvas" | "board"; setView(v: "canvas" | "board"): void }) {
  const { project, scene, setScene, select } = useStudio();
  const clips = project.layout.clips;
  const at = clips.findIndex((c) => c.scene === scene);
  const go = (i: number) => { const c = clips[i]; if (c) select({ kind: "clip", id: c.id }); };
  return (
    <div className="canvas-head">
      <div className="crumbs">
        {view === "board" ? <span className="crumb-title">Storyboard</span> : scene ? (
          <>
            <button type="button" className="crumb" onClick={() => setScene(null)}>Whole project</button>
            <span className="crumb-sep" aria-hidden="true">/</span>
            <span className="crumb-title">{sceneTitle(project, scene)}</span>
            {at >= 0 && <span className="crumb-count num">clip {at + 1} of {clips.length}</span>}
            {at >= 0 && clips.length > 1 && (
              <span className="crumb-steps">
                <button type="button" className="icon-btn" disabled={at === 0} onClick={() => go(at - 1)} aria-label="Previous clip">‹</button>
                <button type="button" className="icon-btn" disabled={at === clips.length - 1} onClick={() => go(at + 1)} aria-label="Next clip">›</button>
              </span>
            )}
          </>
        ) : (
          <>
            <span className="crumb-title">Whole project</span>
            <span className="crumb-count">{project.nodes.length ? "every node, on every clip" : ""}</span>
          </>
        )}
      </div>
      <div className="seg" role="tablist" aria-label="Main view">
        <button type="button" role="tab" aria-selected={view === "canvas"} className={view === "canvas" ? "active" : ""} onClick={() => setView("canvas")}>Canvas</button>
        <button type="button" role="tab" aria-selected={view === "board"} className={view === "board" ? "active" : ""} onClick={() => setView("board")}>
          Storyboard{project.storyboard?.turn === "user" ? <span className="dot-you" aria-label="waiting for you" /> : null}
        </button>
      </div>
    </div>
  );
}

function TopBar({ ctx, onUndo, openSettings }: { ctx: StudioCtx; onUndo(redo?: boolean): void; openSettings(): void }) {
  const p = ctx.project;
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [savingWorkflow, setSavingWorkflow] = useState(false);

  const filled = p.timeline.clips.some((c) => c.node);
  const key = JSON.stringify([p.timeline.clips.map((c) => c.node), p.timeline.audio, p.timeline.music?.node]) + p.nodes.map((n) => `${n.status}${n.cost ?? ""}`).join();
  useEffect(() => {
    if (!filled) { setEstimate(null); setBlocked(null); return; }
    let alive = true;
    api.estimate(p.name)
      .then((e) => { if (alive) { setEstimate(e); setBlocked(null); } })
      .catch((e) => { if (alive) { setEstimate(null); setBlocked(e instanceof Error ? e.message : String(e)); } });
    return () => { alive = false; };
  }, [p.name, key, filled]);

  const active = ctx.runs.find((r) => r.status === "running" && r.project === p.name);
  // also true for work started elsewhere (your agent, the CLI, or before this page was reloaded)
  const making = p.nodes.filter((n) => n.status === "running").length;
  const busy = !!active || making > 0;
  const b = p.budget;
  const used = Math.min(1, (b.spent_today_usd + b.in_flight_usd) / Math.max(0.01, b.daily_budget_usd));
  const toGenerate = estimate ? estimate.will_run.filter((id) => ctx.types[p.nodes.find((n) => n.id === id)?.type ?? ""]?.paid).length : 0;
  // how many of those already have a result from before a change
  const outOfDate = estimate ? estimate.will_run.filter((id) => !!p.nodes.find((n) => n.id === id)?.previous).length : 0;
  const hasEmpty = p.timeline.clips.some((c) => !c.node);

  return (
    <header className="topbar">
      <button type="button" className="home-btn" onClick={() => openProject(null)} title="All projects">
        <span className="wordmark">Contenter</span>
      </button>
      <span className="crumb-sep" aria-hidden="true">/</span>
      {renaming ? (
        <form className="rename" onSubmit={(e) => {
          e.preventDefault();
          const title = new FormData(e.currentTarget).get("title") as string;
          setRenaming(false);
          if (title.trim() && title !== p.title) void ctx.act(() => api.renameProject(p.name, title)).then(ctx.refresh);
        }}>
          <input name="title" autoFocus defaultValue={p.title} aria-label="Project name" onBlur={(e) => e.currentTarget.form?.requestSubmit()} onKeyDown={(e) => e.key === "Escape" && setRenaming(false)} />
        </form>
      ) : (
        <button type="button" className="project-title" onClick={() => setRenaming(true)} title="Rename">{p.title}</button>
      )}
      <div className="menu-wrap">
        <button type="button" className="icon-btn" aria-label="Project menu" aria-expanded={menu} onClick={() => { setMenu((m) => !m); setConfirmDelete(false); }}>⋯</button>
        {menu && (
          <div className="menu" role="menu" onMouseLeave={() => setMenu(false)}>
            <button type="button" role="menuitem" onClick={() => { setMenu(false); void ctx.act(() => api.duplicateProject(p.name)).then((r) => r && openProject(r.name)); }}>Duplicate</button>
            <button type="button" role="menuitem" onClick={() => { setMenu(false); setSavingWorkflow(true); }}>Save as a workflow…</button>
            {confirmDelete
              ? <button type="button" role="menuitem" className="danger" onClick={() => void ctx.act(() => api.deleteProject(p.name)).then((r) => r !== undefined && openProject(null))}>Yes, delete this project</button>
              : <button type="button" role="menuitem" className="danger" onClick={() => setConfirmDelete(true)}>Delete…</button>}
          </div>
        )}
        {savingWorkflow && <SaveWorkflowDialog onClose={() => setSavingWorkflow(false)} />}
      </div>
      <span className="undo-group">
        <button type="button" className="icon-btn" disabled={!p.history.undo} onClick={() => onUndo(false)} aria-label="Undo" title="Undo (⌘Z)">
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 2.5 7 6 10.5M3 7h6.5a4 4 0 0 1 0 8H7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" transform="translate(0 -2)" /></svg>
        </button>
        <button type="button" className="icon-btn" disabled={!p.history.redo} onClick={() => onUndo(true)} aria-label="Redo" title="Redo (⇧⌘Z)">
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 13.5 7 10 10.5M13 7H6.5a4 4 0 0 0 0 8H9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" transform="translate(0 -2)" /></svg>
        </button>
      </span>
      <div className="topbar-spacer" />
      {active ? (
        <span className="run-status">
          <span className="pulse" aria-hidden="true" />
          {active.log_tail.at(-1)?.replace(/^\[[^\]]+\]\s*/, "") ?? "Working"} <span className="num">{active.elapsed_s}s</span>
          {active.expected_seconds ? <span className="muted"> · {usually(active.expected_seconds)}</span> : null}
        </span>
      ) : making > 0 ? (
        <span className="run-status"><span className="pulse" aria-hidden="true" />Generating {making} {making === 1 ? "node" : "nodes"}…</span>
      ) : null}
      <button type="button" className="icon-btn" onClick={openSettings} aria-label="Settings" title="Settings: providers, connect your agent, spending">
        <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      {b.limit_enabled && (
        <div className="budget" title={`Spent today, of your daily limit of ${money(b.daily_budget_usd)} (change it or switch it off in Settings)`}>
          <span><span className="num">{money(b.spent_today_usd)}</span> of <span className="num">{money(b.daily_budget_usd)}</span> today</span>
          <span className="meter" aria-hidden="true"><span style={{ width: `${used * 100}%` }} /></span>
        </div>
      )}
      <CapMeter />
      {toGenerate > 0 && !busy && (
        <ConfirmSpend
          className="btn" estimate={estimate}
          label={outOfDate === toGenerate
            ? `Update ${toGenerate === 1 ? "what's out of date" : `all ${toGenerate} out of date`}`
            : `Generate ${toGenerate === 1 ? "what's missing" : `all ${toGenerate} missing`}`}
          onRun={() => estimate && ctx.run({ nodes: estimate.targets, estimate })}
        />
      )}
      <ConfirmSpend
        className="btn primary"
        disabled={!filled || hasEmpty || !estimate || busy}
        title={busy ? "Wait for the generation that is running" : hasEmpty ? "A clip on the timeline is still empty" : blocked ?? (filled ? undefined : "Add a clip to the timeline first")}
        estimate={estimate}
        label="Export video"
        onRun={() => estimate && ctx.run({ render: true, estimate })}
      />
    </header>
  );
}
