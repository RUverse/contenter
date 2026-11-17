import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, money, type Asset, type Estimate, type ImageModel, type MusicModel, type NodeType, type Project, type RunSummary,
  type SpeechModel, type VideoModel,
} from "./api";
import { Canvas } from "./Canvas";
import { Inspector } from "./Inspector";
import { Preview } from "./Preview";
import { Sidebar } from "./Sidebar";
import { Ctx, autoLayout, type Selection, type StudioCtx } from "./studio";
import { Timeline } from "./Timeline";
import { ConfirmSpend } from "./ConfirmSpend";
import { StoryboardView } from "./Storyboard";

interface Toast { id: number; message: string; tone: "info" | "error" }

export function App() {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [current, setCurrent] = useState<string | null>(() => localStorage.getItem("project"));
  const [project, setProject] = useState<Project | null>(null);
  const [types, setTypes] = useState<Record<string, NodeType>>({});
  const [videoModels, setVideoModels] = useState<VideoModel[]>([]);
  const [imageModels, setImageModels] = useState<ImageModel[]>([]);
  const [speechModels, setSpeechModels] = useState<SpeechModel[]>([]);
  const [musicModels, setMusicModels] = useState<MusicModel[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [previewMode, setPreviewMode] = useState<"selection" | "reel">("selection");
  const [reelVersion, setReelVersion] = useState(() => Date.now());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem("sidebar") !== "closed");

  const notify = useCallback((message: string, tone: "info" | "error" = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 9000 : 4500);
  }, []);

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
    api.projects().then((list) => {
      setProjects(list);
      setCurrent((c) => (c && list.includes(c) ? c : list[0] ?? null));
    });
    api.nodeTypes().then((t) => setTypes(Object.fromEntries(t.map((x) => [x.type, x]))));
    api.videoModels().then(setVideoModels).catch(() => {});
    api.imageModels().then(setImageModels).catch(() => {});
    api.speechModels().then(setSpeechModels).catch(() => {});
    api.musicModels().then(setMusicModels).catch(() => {});
  }, []);

  const refreshAssets = useCallback(() => { api.assets().then(setAssets).catch(() => {}); }, []);
  useEffect(refreshAssets, [refreshAssets]);

  const currentRef = useRef(current);
  currentRef.current = current;
  const refreshTimer = useRef<Timer | undefined>(undefined);
  const refreshSeq = useRef(0);
  const refresh = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      const name = currentRef.current;
      // requests can overlap (an edit and a finished output a moment apart); only the newest may land
      const seq = ++refreshSeq.current;
      if (name) {
        api.project(name)
          .then((p) => { if (currentRef.current === name && seq === refreshSeq.current) setProject(p); })
          .catch((e) => notify(String(e.message ?? e), "error"));
      }
    }, 60);
  }, [notify]);

  useEffect(() => {
    if (!current) return;
    localStorage.setItem("project", current);
    setProject(null);
    setSelection(null);
    refresh();
  }, [current, refresh]);

  // ---- live updates: edits from the AI (MCP), the CLI or another tab show up here
  useEffect(() => {
    const es = new EventSource("/api/events");
    es.addEventListener("project", (e) => {
      if ((JSON.parse((e as MessageEvent).data) as { name: string }).name === currentRef.current) refresh();
    });
    es.addEventListener("outputs", () => refresh());
    es.addEventListener("run", (e) => {
      const run = JSON.parse((e as MessageEvent).data) as RunSummary;
      setRuns((rs) => [run, ...rs.filter((r) => r.run_id !== run.run_id)].slice(0, 20));
      if (run.project === currentRef.current) refresh();
    });
    return () => es.close();
  }, [refresh]);

  // ---- running
  const finishedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const r of runs) {
      if (r.status === "running" || finishedRef.current.has(r.run_id)) continue;
      finishedRef.current.add(r.run_id);
      if (r.status === "failed") {
        notify(Object.values(r.errors ?? {}).join("\n") || "Run failed", "error");
      } else if (r.reel) {
        setReelVersion(Date.now());
        setPreviewMode("reel");
        notify(`Reel rendered: ${r.reel.duration}s${r.spent_usd ? `, spent ${money(r.spent_usd)}` : ""}`);
      } else {
        notify(`Generated ${Object.keys(r.outputs).filter((k) => r.outputs[k]).join(", ")}${r.spent_usd ? ` for ${money(r.spent_usd)}` : ""}`);
      }
    }
  }, [runs, notify]);

  const run = useCallback<StudioCtx["run"]>(async ({ nodes, render, estimate }) => {
    if (!current) return;
    const cap = estimate.estimated_cost_usd * 1.25 + 0.01; // small headroom: providers bill actual seconds
    const r = await act(() => api.run(current, {
      nodes, render, maxCostUsd: cap, allowUnknownCost: !!estimate.unknown_cost_nodes?.length,
    }));
    if (r) setRuns((rs) => [r, ...rs.filter((x) => x.run_id !== r.run_id)]);
  }, [current, act]);

  const nextPosition = useCallback(() => {
    if (!project?.nodes.length) return { x: 40, y: 40 };
    // saved positions win; nodes added by the AI or CLI use the auto-layout spot they are drawn at
    const placed = { ...autoLayout(project), ...project.ui.positions };
    const ps = project.nodes.map((n) => placed[n.id]!).filter(Boolean);
    return { x: Math.max(...ps.map((p) => p.x)) + 300, y: Math.min(...ps.map((p) => p.y)) };
  }, [project]);

  const ctx = useMemo<StudioCtx | null>(() => project && {
    project, types, videoModels, imageModels, speechModels, musicModels, assets, selection, select: setSelection, runs,
    previewMode, setPreviewMode, reelVersion, refresh, refreshAssets, notify, act, run, nextPosition,
  }, [project, types, videoModels, imageModels, speechModels, musicModels, assets, selection, runs, previewMode, reelVersion, refresh, refreshAssets, notify, act, run, nextPosition]);

  const toggleSidebar = () => setSidebarOpen((o) => {
    localStorage.setItem("sidebar", o ? "closed" : "open");
    return !o;
  });

  return (
    <div className={`app ${sidebarOpen ? "" : "sidebar-closed"}`}>
      <TopBar
        projects={projects ?? []} current={current} onSwitch={setCurrent} ctx={ctx}
        onToggleSidebar={toggleSidebar} sidebarOpen={sidebarOpen}
        onCreate={async (name) => {
          const ok = await act(() => api.createProject(name));
          if (ok) {
            setProjects((p) => [...(p ?? []), name].sort());
            setCurrent(name);
          }
        }}
      />
      {ctx ? (
        <Ctx.Provider value={ctx}>
          <ReactFlowProvider>
            <Sidebar open={sidebarOpen} />
            <main className="canvas-area">
              <MainView key={ctx.project.name} hasBoard={!!ctx.project.storyboard} name={ctx.project.name} />
            </main>
            <aside className="side-panel">
              <Preview />
              <Inspector />
            </aside>
            <Timeline />
          </ReactFlowProvider>
        </Ctx.Provider>
      ) : (
        <div className="empty-app">
          {projects && !projects.length ? <p>Create a project to start: name it in the top bar.</p> : <p>Loading…</p>}
        </div>
      )}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <button key={t.id} type="button" className={`toast ${t.tone}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
            {t.message}
          </button>
        ))}
      </div>
    </div>
  );
}

function TopBar(props: {
  projects: string[]; current: string | null; onSwitch(name: string): void; onCreate(name: string): void;
  ctx: StudioCtx | null; onToggleSidebar(): void; sidebarOpen: boolean;
}) {
  const { ctx } = props;
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [estimate, setEstimate] = useState<Estimate | null>(null);

  const p = ctx?.project;
  const clipsKey = JSON.stringify([p?.timeline.clips, p?.timeline.audio, p?.timeline.music?.node]) + (p?.nodes.map((n) => n.status).join() ?? "");
  useEffect(() => {
    if (!p || !p.timeline.clips.length) return setEstimate(null);
    api.estimate(p.name).then(setEstimate).catch(() => setEstimate(null));
  }, [p?.name, clipsKey]);

  const active = ctx?.runs.find((r) => r.status === "running" && r.project === p?.name);
  const b = p?.budget;
  const used = b ? Math.min(1, (b.spent_today_usd + b.in_flight_usd) / Math.max(0.01, b.daily_budget_usd)) : 0;

  return (
    <header className="topbar">
      <button type="button" className="icon-btn" onClick={props.onToggleSidebar} aria-label={props.sidebarOpen ? "Hide sidebar" : "Show sidebar"} aria-expanded={props.sidebarOpen}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      </button>
      <span className="wordmark">Contenter</span>
      {creating ? (
        <form className="new-project" onSubmit={(e) => { e.preventDefault(); if (name.trim()) props.onCreate(name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-")); setCreating(false); setName(""); }}>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="project-name" aria-label="New project name" onBlur={() => !name && setCreating(false)} />
          <button type="submit" className="btn">Create</button>
        </form>
      ) : (
        <div className="project-picker">
          <select value={props.current ?? ""} onChange={(e) => props.onSwitch(e.target.value)} aria-label="Project">
            {props.projects.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
          <button type="button" className="btn ghost" onClick={() => setCreating(true)}>New project</button>
        </div>
      )}
      <div className="topbar-spacer" />
      {active && (
        <span className="run-status">
          <span className="pulse" aria-hidden="true" />
          {active.log_tail.at(-1)?.replace(/^\[[^\]]+\]\s*/, "") ?? "Running"} <span className="num">{active.elapsed_s}s</span>
        </span>
      )}
      {b && (
        <div className="budget" title={`Daily budget: ${money(b.daily_budget_usd)} (config.json)`}>
          <span><span className="num">{money(b.spent_today_usd)}</span> of <span className="num">{money(b.daily_budget_usd)}</span> today</span>
          <span className="meter" aria-hidden="true"><span style={{ width: `${used * 100}%` }} /></span>
        </div>
      )}
      {ctx && p && (
        <ConfirmSpend
          className="btn primary"
          disabled={!p.timeline.clips.length || !estimate || !!active}
          estimate={estimate}
          label="Render reel"
          onRun={() => estimate && ctx.run({ render: true, estimate })}
        />
      )}
    </header>
  );
}

/** The storyboard (what you're making and what's approved) or the node canvas (how it's made). */
function MainView({ hasBoard, name }: { hasBoard: boolean; name: string }) {
  const stored = () => { try { return localStorage.getItem(`view:${name}`); } catch { return null; } };
  const [view, setView] = useState<"board" | "nodes">(() => (stored() as "board" | "nodes" | null) ?? (hasBoard ? "board" : "nodes"));
  // a storyboard written by the agent while you watch: show it
  const hadBoard = useRef(hasBoard);
  useEffect(() => {
    if (hasBoard && !hadBoard.current) setView("board");
    hadBoard.current = hasBoard;
  }, [hasBoard]);
  const pick = (v: "board" | "nodes") => {
    setView(v);
    try { localStorage.setItem(`view:${name}`, v); } catch {}
  };
  return (
    <>
      <div className="seg view-switch" role="tablist" aria-label="Main view">
        <button type="button" role="tab" aria-selected={view === "board"} className={view === "board" ? "active" : ""} onClick={() => pick("board")}>Storyboard</button>
        <button type="button" role="tab" aria-selected={view === "nodes"} className={view === "nodes" ? "active" : ""} onClick={() => pick("nodes")}>Nodes</button>
      </div>
      {view === "board" ? <StoryboardView /> : <Canvas />}
    </>
  );
}
