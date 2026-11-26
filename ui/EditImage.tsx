/**
 * Edit picture: mark parts of a picture and say what to change there, like Photoshop's AI markup
 * or Higgsfield's Draw-to-Edit. Each note has a colour and a number, the areas it applies to
 * (boxes or brush strokes; none = the whole picture) and optionally a picture to take it from
 * (paste one with ⌘V). Applying makes a new version of the same node: the canvas stays one node,
 * every version is kept, and going back to one is free.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, mediaUrl, money, thumbUrl, usually, type EditEstimate, type EditHistory, type EditMark, type EditStep, type EditVersion, type ProjectNode,
} from "./api";
import { canEditPicture, editsOf, modelName, useStudio } from "./studio";

/** The same colours, in the same order, as the marks the model is shown (src/core/edits.ts). */
const COLORS = ["#ff2d55", "#0a84ff", "#ffd60a", "#30d158", "#bf5af2", "#ff9f0a", "#64d2ff", "#ffffff"];
const colorOf = (i: number) => COLORS[i % COLORS.length]!;
const darkInk = (i: number) => [2, 6, 7].includes(i % COLORS.length);
const MAX_NOTES = 8;

type Tool = "box" | "brush";
interface DraftNote { id: number; text: string; marks: EditMark[]; ref?: string }
interface Draft { notes: DraftNote[]; model: string | null; keepRest: boolean; resolution: string | null }

/** Unfinished notes per picture, so closing the editor by accident loses nothing. */
const drafts = new Map<string, Draft>();
let noteSeq = 1;

const r4 = (n: number) => Math.round(n * 10000) / 10000;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^\[[^\]]+\]\s*/, "");
const priceText = (e: EditEstimate) =>
  e.unknown_cost_nodes?.length ? (e.estimated_cost_usd ? `~${money(e.estimated_cost_usd)} or more` : "an unknown amount")
    : e.estimated_cost_usd ? `~${money(e.estimated_cost_usd)}` : "free, made before";

function markBox(m: EditMark): { x: number; y: number } {
  if (m.type === "box") return { x: m.x, y: m.y };
  return { x: Math.min(...m.points.map((p) => p[0])), y: Math.min(...m.points.map((p) => p[1])) };
}

function stepOf(d: Draft): EditStep | null {
  if (!d.model || !d.notes.length || d.notes.some((n) => !n.text.trim())) return null;
  return {
    model: d.model,
    notes: d.notes.map((n) => ({ text: n.text.trim(), ...(n.marks.length ? { marks: n.marks } : {}), ...(n.ref ? { ref: n.ref } : {}) })),
    ...(d.keepRest ? {} : { keep_rest: false }),
    ...(d.resolution ? { resolution: d.resolution } : {}),
  };
}

const fromStep = (step: EditStep): DraftNote[] => step.notes.map((n) => ({ id: noteSeq++, text: n.text, marks: n.marks ?? [], ...(n.ref ? { ref: n.ref } : {}) }));

/**
 * "Edit picture" on a node card or in its settings. Render it whatever the node's state: the
 * editor stays open while its edit is being made, when the button itself is not offered.
 */
export function EditPictureButton({ node, small }: { node: ProjectNode; small?: boolean }) {
  const [open, setOpen] = useState(false);
  const offer = canEditPicture(node) && node.status !== "running";
  if (!open && !offer) return null;
  return (
    <>
      {offer && (
        <button type="button" className={small ? "link-btn nodrag" : "btn small ghost"} onClick={() => setOpen(true)}
          title="Mark parts of the picture and say what to change. Each edit is a new version of this node.">
          {small ? "Edit" : "Edit picture…"}
        </button>
      )}
      {open && <EditDialog node={node} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The colour slot of the note being drawn for (a note just added may not be in the list yet). */
function liveIndex(notes: DraftNote[], id: number): number {
  const i = notes.findIndex((n) => n.id === id);
  return i < 0 ? notes.length : i;
}

/** The marks of every note, drawn over the picture in their colours. */
function Marks({ notes, active, live, W, H }: { notes: DraftNote[]; active: number | null; live: { note: number; mark: EditMark } | null; W: number; H: number }) {
  const draw = (m: EditMark, color: string, key: string, dim: boolean) => m.type === "box"
    ? <rect key={key} x={m.x * W} y={m.y * H} width={m.w * W} height={m.h * H} fill={color} fillOpacity={0.16} stroke={color}
        strokeWidth={2.5} vectorEffect="non-scaling-stroke" opacity={dim ? 0.6 : 1} />
    : <polyline key={key} points={(m.points.length === 1 ? [m.points[0]!, m.points[0]!] : m.points).map(([x, y]) => `${x * W},${y * H}`).join(" ")}
        fill="none" stroke={color} strokeOpacity={dim ? 0.35 : 0.5} strokeWidth={m.size * W} strokeLinecap="round" strokeLinejoin="round" />;
  return (
    <>
      {notes.map((n, i) => n.marks.map((m, j) => draw(m, colorOf(i), `${n.id}-${j}`, active !== null && active !== n.id)))}
      {live && draw(live.mark, colorOf(liveIndex(notes, live.note)), "live", false)}
    </>
  );
}

/** Choose a picture for a note to take from: upload one, or one already in the project. */
function RefPicker({ onPick, onClose }: { onPick(path: string): void; onClose(): void }) {
  const s = useStudio();
  const fileRef = useRef<HTMLInputElement>(null);
  const pictures = useMemo(() => {
    const seen = new Set<string>();
    const out: { path: string; label: string }[] = [];
    for (const n of s.project.nodes) {
      const f = n.output?.kind === "image" ? n.output.file : undefined;
      if (f && !seen.has(f)) { seen.add(f); out.push({ path: f, label: n.id }); }
    }
    for (const a of s.assets) {
      if (a.kind === "image" && !seen.has(a.path)) { seen.add(a.path); out.push({ path: a.path, label: a.path.replace(/^assets\//, "") }); }
    }
    return out;
  }, [s.project.nodes, s.assets]);
  const upload = async (files: FileList | null) => {
    const file = files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    const saved = await s.act(() => api.upload([file]));
    if (saved?.[0]) { s.refreshAssets(); onPick(saved[0].path); }
  };
  return (
    <div className="ref-picker" role="group" aria-label="Choose a picture">
      <div className="ref-picker-head">
        <button type="button" className="btn small" onClick={() => fileRef.current?.click()}>Upload…</button>
        <span className="hint">or paste one with ⌘V, or pick one below</span>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>×</button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void upload(e.target.files)} />
      </div>
      <div className="ref-picker-grid">
        {pictures.map((p) => (
          <button key={p.path} type="button" title={p.label} onClick={() => onPick(p.path)}>
            <img src={thumbUrl(p.path, 160)} alt="" loading="lazy" draggable={false} />
          </button>
        ))}
        {!pictures.length && <p className="hint">No pictures in this project yet.</p>}
      </div>
    </div>
  );
}

function NoteCard({ note, index, active, onActivate, onChange, onRemove }: {
  note: DraftNote; index: number; active: boolean; onActivate(): void; onChange(patch: Partial<DraftNote>): void; onRemove(): void;
}) {
  const [picking, setPicking] = useState(false);
  const text = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (active && !note.text) text.current?.focus(); }, [active]);
  const areas = note.marks.length;
  return (
    <li className={`edit-note${active ? " is-active" : ""}`} onPointerDown={onActivate}>
      <div className="edit-note-head">
        <span className="note-num" style={{ background: colorOf(index), color: darkInk(index) ? "#000" : "#fff" }}>{index + 1}</span>
        <span className="muted">{areas ? `${areas} area${areas === 1 ? "" : "s"} marked` : "Whole picture"}</span>
        {areas > 0 && <button type="button" className="link-btn" onClick={() => onChange({ marks: [] })}>Clear marks</button>}
        <button type="button" className="icon-btn" aria-label={`Remove note ${index + 1}`} onClick={onRemove}>×</button>
      </div>
      <textarea ref={text} rows={2} value={note.text} placeholder={areas ? "What should change here?" : "What should change in the whole picture?"}
        onChange={(e) => onChange({ text: e.target.value })} aria-label={`Note ${index + 1}`} />
      {note.ref ? (
        <div className="edit-note-ref">
          <img src={thumbUrl(note.ref, 120)} alt="" draggable={false} />
          <span className="hint">The model takes it from this picture.</span>
          <button type="button" className="link-btn" onClick={() => onChange({ ref: undefined })}>Remove</button>
        </div>
      ) : (
        <button type="button" className="link-btn" onClick={() => setPicking((p) => !p)} aria-expanded={picking}>
          Add a picture to take it from…
        </button>
      )}
      {picking && !note.ref && <RefPicker onPick={(ref) => { onChange({ ref }); setPicking(false); }} onClose={() => setPicking(false)} />}
    </li>
  );
}

function VersionStrip({ versions, shown, latest, making, onShow }: {
  versions: EditVersion[]; shown: number; latest: number; making: boolean; onShow(n: number): void;
}) {
  return (
    <div className="edit-versions" role="group" aria-label="Versions">
      {versions.map((v) => {
        const words = v.step?.notes.map((n, i) => `${i + 1}. ${n.text}`).join("\n");
        return (
          <button key={v.n} type="button" aria-pressed={v.n === shown} onClick={() => onShow(v.n)}
            className={v.n === latest ? "is-latest" : v.n > latest ? "is-dropped" : undefined}
            title={v.n ? `Edit ${v.n}${v.step ? ` (${modelName(v.step.model)})` : ""}\n${words ?? ""}` : "The picture before any edit"}>
            {v.output ? <img src={thumbUrl(v.output.file, 160)} alt="" draggable={false} />
              : <span className="edit-version-empty">{making && v.n === latest ? <span className="pulse" aria-hidden="true" /> : "not made"}</span>}
            <span className="edit-version-label">{v.n ? `Edit ${v.n}` : "Original"}</span>
          </button>
        );
      })}
    </div>
  );
}

function EditDialog({ node: initial, onClose }: { node: ProjectNode; onClose(): void }) {
  const s = useStudio();
  const project = s.project.name;
  const node = s.project.nodes.find((n) => n.id === initial.id) ?? initial;
  const draftKey = `${project}/${node.id}`;
  const dialog = useRef<HTMLDialogElement>(null);
  const svg = useRef<SVGSVGElement>(null);

  const [history, setHistory] = useState<EditHistory | null>(null);
  const [view, setView] = useState<number | null>(null);
  const [draft, setDraftState] = useState<Draft>(() => drafts.get(draftKey) ?? { notes: [], model: null, keepRest: true, resolution: null });
  const [active, setActive] = useState<number | null>(() => draft.notes.at(-1)?.id ?? null);
  const [tool, setTool] = useState<Tool>("box");
  const [brush, setBrush] = useState(0.035);
  const [live, setLive] = useState<{ note: number; mark: EditMark; start: [number, number] } | null>(null);
  const [hover, setHover] = useState<[number, number] | null>(null);
  const [before, setBefore] = useState(false);
  const [price, setPrice] = useState<EditEstimate | null>(null);
  const [confirm, setConfirm] = useState<{ step: EditStep; from: number; est: EditEstimate; clear: boolean } | null>(null);
  const [waiting, setWaiting] = useState<{ version: number; clear: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const setDraft = useCallback((fn: (d: Draft) => Draft) => {
    setDraftState((d) => {
      const next = fn(d);
      drafts.set(draftKey, next);
      return next;
    });
  }, [draftKey]);

  useEffect(() => { dialog.current?.showModal(); }, []);

  // every refresh of the project: an edit finished, a version was picked, something upstream changed
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    api.edits(project, node.id).then((h) => { if (mine === seq.current) setHistory(h); }).catch((e) => setProblem(message(e)));
  }, [project, node.id, s.project]);

  // the model: the one the last edit used, else the best editor available
  useEffect(() => {
    if (history && !draft.model) setDraft((d) => ({ ...d, model: history.default_model }));
  }, [history?.default_model]);

  const versions = history?.versions ?? [];
  const latest = Math.max(0, editsOf(node.params).length);
  const shown = Math.min(view ?? latest, Math.max(0, versions.length - 1));
  // the picture to draw on: the version shown, or the last one before it that is made
  const base = versions.slice(0, shown + 1).reverse().find((v) => v.output);
  const pic = before && shown > 0 ? versions.slice(0, shown).reverse().find((v) => v.output)?.output ?? base?.output : base?.output;
  const W = base?.output?.width ?? 1000;
  const H = base?.output?.height ?? 1000;
  const making = node.status === "running" || !!waiting;
  const step = stepOf(draft);
  const stepKey = JSON.stringify([step, shown]);

  // an edit that was started: show its result when it is made, or why it wasn't
  useEffect(() => {
    if (!waiting || !history) return;
    const v = history.versions[waiting.version];
    if (v?.output) {
      setWaiting(null);
      setView(null);
      if (waiting.clear) {
        setDraft((d) => ({ ...d, notes: [] }));
        setActive(null);
      }
    } else if (!history.running && node.status !== "running" && node.error) {
      setWaiting(null);
      setProblem(node.failure?.title ? `${node.failure.title}. ${node.failure.detail}` : node.error);
    }
  }, [history, waiting, node.status, node.error]);

  // the price of the edit as it stands, a moment after it changes
  useEffect(() => {
    setPrice(null);
    if (!step || making) return;
    let alive = true;
    const t = setTimeout(() => {
      api.estimateEdit(project, node.id, { step, from: shown }).then((e) => alive && setPrice(e)).catch(() => {});
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [stepKey, making]);

  // ---- notes

  const updateNote = (id: number, patch: Partial<DraftNote>) =>
    setDraft((d) => ({ ...d, notes: d.notes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }));
  const addNote = (patch: Partial<DraftNote> = {}): number | null => {
    if (draft.notes.length >= MAX_NOTES) {
      s.notify(`At most ${MAX_NOTES} notes in one edit. Apply these first, then make another edit.`);
      return null;
    }
    const id = noteSeq++;
    setDraft((d) => ({ ...d, notes: [...d.notes, { id, text: "", marks: [], ...patch }] }));
    setActive(id);
    return id;
  };
  const removeNote = (id: number) => {
    setDraft((d) => ({ ...d, notes: d.notes.filter((n) => n.id !== id) }));
    if (active === id) setActive(null);
  };

  // ---- drawing

  const point = (e: React.PointerEvent): [number, number] => {
    const r = svg.current!.getBoundingClientRect();
    return [clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height)];
  };
  const down = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || making || before) return;
    let id = active !== null && draft.notes.some((n) => n.id === active) ? active : null;
    if (id === null) id = addNote();
    if (id === null) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    const [x, y] = point(e);
    setLive({
      note: id, start: [x, y],
      mark: tool === "box" ? { type: "box", x, y, w: 0, h: 0 } : { type: "brush", size: brush, points: [[r4(x), r4(y)]] },
    });
  };
  const move = (e: React.PointerEvent<SVGSVGElement>) => {
    const [x, y] = point(e);
    if (tool === "brush") setHover([x, y]);
    if (!live) return;
    if (live.mark.type === "box") {
      const [x0, y0] = live.start;
      setLive({ ...live, mark: { type: "box", x: Math.min(x0, x), y: Math.min(y0, y), w: Math.abs(x - x0), h: Math.abs(y - y0) } });
    } else {
      const last = live.mark.points.at(-1)!;
      // skip points closer than a fraction of the brush: smooth enough, and a short list to save
      if (Math.hypot(x - last[0], (y - last[1]) * (H / W)) < live.mark.size / 4) return;
      setLive({ ...live, mark: { ...live.mark, points: [...live.mark.points, [r4(x), r4(y)]] } });
    }
  };
  const up = () => {
    if (!live) return;
    let m = live.mark;
    if (m.type === "box") {
      // a click without a drag marks a small square around the spot
      if (m.w < 0.01 && m.h < 0.01) {
        const side = 0.08;
        m = { type: "box", x: clamp01(live.start[0] - side / 2), y: clamp01(live.start[1] - (side * W) / H / 2), w: side, h: (side * W) / H };
        m = { ...m, w: Math.min(m.w, 1 - m.x), h: Math.min(m.h, 1 - m.y) };
      }
      m = { type: "box", x: r4(m.x), y: r4(m.y), w: Math.max(0.0001, r4(m.w)), h: Math.max(0.0001, r4(m.h)) };
    }
    const target = live.note;
    setLive(null);
    setDraft((d) => ({ ...d, notes: d.notes.map((n) => (n.id === target ? { ...n, marks: [...n.marks, m] } : n)) }));
  };

  // ---- pasting a picture: it goes on the note being written (or a new one)

  const paste = async (e: React.ClipboardEvent) => {
    const file = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
    if (!file) return;
    e.preventDefault();
    const named = new File([file], `pasted-${Date.now()}.${file.type.split("/")[1] ?? "png"}`, { type: file.type });
    const saved = await s.act(() => api.upload([named]));
    if (!saved?.[0]) return;
    s.refreshAssets();
    const target = active !== null && draft.notes.some((n) => n.id === active) ? active : null;
    if (target !== null) updateNote(target, { ref: saved[0].path });
    else addNote({ ref: saved[0].path });
  };

  // ---- running

  /** clear: the notes are done with once it is made (a new edit); a retry keeps what is being written. */
  const ask = async (req: { step: EditStep; from: number }, clear: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      const est = await api.estimateEdit(project, node.id, req);
      if (!est.estimated_cost_usd && !est.unknown_cost_nodes?.length) await start(req, est, clear);
      else setConfirm({ ...req, est, clear });
    } catch (e) {
      setProblem(message(e));
    } finally {
      setBusy(false);
    }
  };
  const start = async (req: { step: EditStep; from: number }, est: EditEstimate, clear: boolean) => {
    const r = await s.act(() => api.startEdit(project, node.id, {
      ...req, maxCostUsd: est.estimated_cost_usd * 1.25 + 0.01, allowUnknownCost: !!est.unknown_cost_nodes?.length,
    }));
    if (!r) return;
    setWaiting({ version: req.from + 1, clear });
    s.refresh();
  };
  const goBack = async (n: number) => {
    const r = await s.act(() => api.keepEdits(project, node.id, n));
    if (!r) return;
    setView(null);
    s.notify(n ? `Back to edit ${n}. Undo (⌘Z) brings the later ones back.` : "Back to the picture before any edit. Undo (⌘Z) brings the edits back.");
    s.refresh();
  };

  const shownStep = shown > 0 ? versions[shown]?.step : undefined;
  const dropped = latest - shown;
  const anyMarks = draft.notes.some((n) => n.marks.length);
  const allMarked = draft.notes.length > 0 && draft.notes.every((n) => n.marks.length);
  const models = history?.models ?? [];
  const modelInfo = models.find((m) => m.id === draft.model);
  const tiers = s.imageModels.find((m) => m.id === draft.model)?.resolutions ?? [];
  const why = !draft.notes.length ? "Mark an area on the picture, or add a note for the whole picture."
    : draft.notes.some((n) => !n.text.trim()) ? "Say what to change in every note." : !draft.model ? "Choose a model." : null;

  const keys = (e: React.KeyboardEvent) => {
    // keys pressed here are for the editor, not the canvas behind it (Delete would remove the node)
    e.stopPropagation();
    const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if (typing) return;
    if (e.key === "b") setTool("box");
    else if (e.key === "p") setTool("brush");
    else if (e.key === "[") setBrush((b) => Math.max(0.005, b / 1.25));
    else if (e.key === "]") setBrush((b) => Math.min(0.2, b * 1.25));
    else if ((e.metaKey || e.ctrlKey) && e.key === "z" && active !== null) {
      e.preventDefault();
      setDraft((d) => ({ ...d, notes: d.notes.map((n) => (n.id === active ? { ...n, marks: n.marks.slice(0, -1) } : n)) }));
    }
  };

  return (
    <dialog ref={dialog} className="dialog edit-studio" onClose={onClose} onKeyDown={keys} onPaste={(e) => void paste(e)}
      aria-label={`Edit picture: ${node.id}`}>
      <div className="edit-body">
        <section className="edit-stage-wrap">
          <header className="edit-toolbar">
            <h2>Edit picture <span className="muted">{node.id}</span></h2>
            <div className="seg" role="group" aria-label="Marking tool">
              <button type="button" aria-pressed={tool === "box"} onClick={() => setTool("box")} title="Draw a box around what to change (B)">Box</button>
              <button type="button" aria-pressed={tool === "brush"} onClick={() => setTool("brush")} title="Paint over what to change (P)">Brush</button>
            </div>
            {tool === "brush" && (
              <label className="edit-brush" title="Brush size ([ and ])">
                <span className="hint">Size</span>
                <input type="range" min={0.005} max={0.2} step={0.005} value={brush} onChange={(e) => setBrush(Number(e.target.value))} />
              </label>
            )}
            <span className="edit-toolbar-gap" />
            {shown > 0 && (
              <button type="button" className="btn small ghost" onPointerDown={() => setBefore(true)} onPointerUp={() => setBefore(false)}
                onPointerLeave={() => setBefore(false)} title="Hold to see the version before this one">
                Hold to compare
              </button>
            )}
            {base?.output && <a className="btn small ghost" href={mediaUrl(base.output.file)} target="_blank" rel="noreferrer">Full size</a>}
            <button type="button" className="icon-btn" aria-label="Close" onClick={() => dialog.current?.close()}>×</button>
          </header>

          <div className="edit-stage">
            {pic ? (
              <div className="edit-pic">
                <img src={mediaUrl(pic.file)} alt={`Version ${shown} of ${node.id}`} draggable={false} />
                {!before && (
                  <svg ref={svg} className={`edit-draw tool-${tool}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none"
                    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => setHover(null)}>
                    <Marks notes={draft.notes} active={active} live={live} W={W} H={H} />
                    {tool === "brush" && hover && !live && (
                      <circle cx={hover[0] * W} cy={hover[1] * H} r={(brush * W) / 2} fill="none" stroke="#fff" strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke" pointerEvents="none" />
                    )}
                  </svg>
                )}
                {!before && draft.notes.map((n, i) => n.marks[0] && (
                  <span key={n.id} className="edit-label" style={{
                    left: `${markBox(n.marks[0]).x * 100}%`, top: `${markBox(n.marks[0]).y * 100}%`,
                    background: colorOf(i), color: darkInk(i) ? "#000" : "#fff",
                  }}>{i + 1}</span>
                ))}
                {before && <span className="edit-before-flag">Before</span>}
                {making && (
                  <div className="edit-making" role="status">
                    <span className="pulse" aria-hidden="true" />Editing…{node.typical_seconds ? <span className="muted"> {usually(node.typical_seconds)}</span> : null}
                  </div>
                )}
              </div>
            ) : <p className="hint">{history ? "This picture isn't made yet. Generate it first, then edit it." : "Loading…"}</p>}
          </div>

          {versions.length > 1 && (
            <div className="edit-versions-row">
              <VersionStrip versions={versions} shown={shown} latest={latest} making={making} onShow={(n) => setView(n === latest ? null : n)} />
              <div className="edit-version-actions">
                {dropped > 0 && (
                  <>
                    <span className="hint">Version {shown} of {latest}. An edit from here replaces the {dropped === 1 ? "edit" : `${dropped} edits`} after it.</span>
                    <button type="button" className="btn small" disabled={making} onClick={() => void goBack(shown)}
                      title="Free: every version is kept. Undo (⌘Z) brings the later edits back.">Use this version</button>
                  </>
                )}
                {dropped === 0 && shownStep && (
                  <>
                    <button type="button" className="btn small ghost" disabled={making}
                      onClick={() => { setDraft((d) => ({ ...d, notes: fromStep(shownStep), model: shownStep.model, keepRest: shownStep.keep_rest !== false, resolution: shownStep.resolution ?? null })); setView(shown - 1); }}
                      title="Bring this edit's notes back to change them; applying replaces it">Change this edit</button>
                    <button type="button" className="btn small ghost" disabled={making || busy}
                      onClick={() => void ask({ step: { ...shownStep, take: (shownStep.take ?? 0) + 1 }, from: shown - 1 }, false)}
                      title="The same notes, another try">Try again</button>
                    <button type="button" className="btn small ghost" disabled={making} onClick={() => void goBack(shown - 1)}
                      title="Free. Undo (⌘Z) brings it back.">Undo this edit</button>
                  </>
                )}
              </div>
            </div>
          )}
        </section>

        <aside className="edit-side" aria-label="Notes">
          <div className="edit-side-scroll">
            <h3 className="side-heading">What to change</h3>
            <p className="hint">
              Draw a box or paint over a part of the picture, then say what should change there. A note without marks is for the
              whole picture. Paste a picture (⌘V) to have it copied, like a horn or an earring from another photo.
            </p>
            <ol className="edit-notes">
              {draft.notes.map((n, i) => (
                <NoteCard key={n.id} note={n} index={i} active={active === n.id} onActivate={() => setActive(n.id)}
                  onChange={(patch) => updateNote(n.id, patch)} onRemove={() => removeNote(n.id)} />
              ))}
            </ol>
            <button type="button" className="btn small ghost" onClick={() => addNote()} disabled={draft.notes.length >= MAX_NOTES}>
              + Note for the whole picture
            </button>
          </div>

          <div className="edit-apply">
            <label className="field wide">
              <span className="field-label">Model</span>
              <select value={draft.model ?? ""} onChange={(e) => setDraft((d) => ({ ...d, model: e.target.value || null, resolution: null }))}>
                {!draft.model && <option value="">Choose a model</option>}
                {models.filter((m) => m.note).length > 0 && (
                  <optgroup label="Best at editing">
                    {models.filter((m) => m.note).map((m) => <option key={m.id} value={m.id}>{modelName(m.id)} · {m.usd ? `~${money(m.usd)}` : "priced by use"}</option>)}
                  </optgroup>
                )}
                <optgroup label="Other models">
                  {models.filter((m) => !m.note).map((m) => <option key={m.id} value={m.id}>{modelName(m.id)} · {m.usd ? `~${money(m.usd)}` : "priced by use"}</option>)}
                </optgroup>
              </select>
            </label>
            {modelInfo?.note && <p className="hint">{modelInfo.note}</p>}
            {tiers.length > 0 && (
              <label className="field wide">
                <span className="field-label">Quality</span>
                <select value={draft.resolution ?? ""} onChange={(e) => setDraft((d) => ({ ...d, resolution: e.target.value || null }))}>
                  <option value="">{tiers.includes("2K") ? "2K (default)" : "Default"}</option>
                  {tiers.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>
            )}
            <label className="field check wide" title={anyMarks && !allMarked ? "A note for the whole picture can change all of it." : undefined}>
              <input type="checkbox" checked={draft.keepRest && allMarked} disabled={!allMarked}
                onChange={(e) => setDraft((d) => ({ ...d, keepRest: e.target.checked }))} />
              <span>Change only the marked areas. Everything else stays exactly as it is.</span>
            </label>
            {dropped > 0 && draft.notes.length > 0 && (
              <p className="hint">This edits version {shown}: the {dropped === 1 ? "edit" : `${dropped} edits`} after it will be replaced. Undo brings them back.</p>
            )}
            {problem && <p className="field-error" role="alert">{problem}</p>}
            {confirm ? (
              <div className="run-confirm">
                <button type="button" className="btn spend" onClick={() => { const c = confirm; setConfirm(null); void start({ step: c.step, from: c.from }, c.est, c.clear); }}>
                  Spend {priceText(confirm.est)}
                </button>
                <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
              </div>
            ) : (
              <button type="button" className="btn generate wide" disabled={!step || busy || making}
                onClick={() => step && void ask({ step, from: shown }, true)} title={why ?? "Makes a new version of this picture"}>
                {making ? "Editing…" : "Apply edit"}
                {price && step && !making ? <span className="price num">{priceText(price)}</span> : null}
              </button>
            )}
            {why && !making && <p className="hint">{why}</p>}
          </div>
        </aside>
      </div>
    </dialog>
  );
}
