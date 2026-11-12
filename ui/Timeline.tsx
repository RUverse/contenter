import { useEffect, useRef, useState } from "react";
import { api, secs, stripUrl, thumbUrl, type Clip } from "./api";
import { hasSound, outputKind, useStudio } from "./studio";

const LANE_H = 56;

export function Timeline() {
  const s = useStudio();
  const { project } = s;
  const tl = project.timeline;
  const [px, setPx] = useState(() => Number(localStorage.getItem("tl-zoom")) || 90);
  const [adding, setAdding] = useState<{ rect: DOMRect; lane: "video" | "sound" } | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  useEffect(() => localStorage.setItem("tl-zoom", String(px)), [px]);

  const save = (patch: Parameters<typeof api.setTimeline>[1]) =>
    s.act(() => api.setTimeline(project.name, patch)).then((r) => { s.refresh(); return r; });

  // lay clips end to end
  let t = 0;
  const laid = tl.clips.map((c, i) => {
    const node = project.nodes.find((n) => n.id === c.node);
    const out = node?.output;
    const kind = out?.kind ?? (node ? outputKind(project, node.id) : null);
    const full = out?.duration;
    const start = c.in ?? 0;
    const dur = kind === "image" ? c.duration ?? 3 : full ? Math.max(0.1, Math.min(c.out ?? full, full) - start) : (c.out ?? 4) - start;
    const item = { c, i, node, out, kind, full, start, dur, at: t };
    t += dur;
    return item;
  });
  const total = t;
  const longestText = Math.max(0, ...tl.texts.map((x) => x.end));
  const sounds = (tl.audio ?? []).map((a, i) => {
    const node = project.nodes.find((n) => n.id === a.node);
    const full = node?.output?.duration;
    const dur = Math.max(0.2, Math.min(a.out ?? full ?? 3, full ?? Infinity) - (a.in ?? 0));
    return { a, i, node, dur };
  });
  const lastSound = Math.max(0, ...sounds.map((x) => x.a.start + x.dur));
  const span = Math.max(total, longestText, lastSound, 8) + 2;
  const sel = s.selection;

  const addClip = (nodeId: string) => {
    setAdding(null);
    const kind = outputKind(project, nodeId);
    const clip: Clip = kind === "image" ? { node: nodeId, duration: 3 } : { node: nodeId };
    void save({ clips: [...tl.clips, clip] }).then((r) => r && s.select({ kind: "clip", index: tl.clips.length }));
  };
  const addSound = (nodeId: string) => {
    setAdding(null);
    // after the last sound, so a new line doesn't talk over the previous one
    const start = Number(lastSound.toFixed(1));
    void save({ audio: [...(tl.audio ?? []), { node: nodeId, start }] }).then((r) => r && s.select({ kind: "sound", index: sounds.length }));
  };
  const addText = () => {
    const start = tl.texts.length ? Number(Math.min(Math.max(0, total - 2), tl.texts.at(-1)!.end).toFixed(1)) : 0;
    void save({ texts: [...tl.texts, { text: "Your hook here", start, end: start + 2, position: "top" }] })
      .then((r) => r && s.select({ kind: "text", index: tl.texts.length }));
  };
  const reorder = (from: number, to: number) => {
    if (from === to) return;
    const next = tl.clips.slice();
    const [c] = next.splice(from, 1);
    next.splice(to, 0, c!);
    void save({ clips: next }).then(() => s.select({ kind: "clip", index: to }));
  };

  const candidates = project.nodes.filter((n) => {
    const k = outputKind(project, n.id);
    return k === "video" || k === "image";
  });
  const soundCandidates = project.nodes.filter(hasSound);

  return (
    <section className="timeline" aria-label="Timeline">
      <div className="tl-bar">
        <span className="tl-total num">{secs(total)}</span>
        <span className="tl-format num">{project.format.width}×{project.format.height}, {project.format.fps} fps</span>
        <div className="topbar-spacer" />
        <button type="button" className="icon-btn" onClick={() => setPx((p) => Math.max(30, p / 1.4))} aria-label="Zoom out">−</button>
        <button type="button" className="icon-btn" onClick={() => setPx((p) => Math.min(400, p * 1.4))} aria-label="Zoom in">+</button>
      </div>
      <div className="tl-scroll">
        <div className="tl-inner" style={{ width: `calc(var(--track-label) + ${span * px}px)` }}>
          <div className="tl-ruler" aria-hidden="true">
            {Array.from({ length: Math.ceil(span) + 1 }, (_, i) => (
              <span key={i} className="tick" style={{ left: i * px }}>{px >= 40 || i % 2 === 0 ? `${i}s` : ""}</span>
            ))}
          </div>

          <div className="track">
            <span className="track-label">Video</span>
            <div className="lane" style={{ height: LANE_H }}>
              {laid.map(({ c, i, node, out, kind, full, start, dur, at }) => {
                const w = dur * px;
                let bg: React.CSSProperties = {};
                if (out?.kind === "video" && full) {
                  const frameW = LANE_H * (out.width / out.height);
                  const n = Math.max(2, Math.min(48, Math.round((full * px) / frameW)));
                  bg = { backgroundImage: `url("${stripUrl(out.file, n, LANE_H * 2)}")`, backgroundSize: `${full * px}px 100%`, backgroundPosition: `${-start * px}px 0` };
                } else if (out?.kind === "image" || (node?.type === "media.load" && kind === "image")) {
                  bg = { backgroundImage: `url("${thumbUrl(out?.file ?? String(node!.params.path), 120)}")`, backgroundSize: "auto 100%", backgroundRepeat: "repeat-x" };
                }
                const selected = sel?.kind === "clip" && sel.index === i;
                return (
                  <button
                    key={`${i}-${c.node}`}
                    type="button"
                    className={`clip ${selected ? "is-selected" : ""} ${out || node?.type === "media.load" ? "" : "pending"} ${dragFrom === i ? "dragging" : ""}`}
                    style={{ left: at * px, width: Math.max(8, w - 2), ...bg }}
                    onClick={() => s.select({ kind: "clip", index: i })}
                    draggable
                    onDragStart={(e) => { setDragFrom(i); e.dataTransfer.effectAllowed = "move"; }}
                    onDragEnd={() => setDragFrom(null)}
                    onDragOver={(e) => { if (dragFrom !== null) e.preventDefault(); }}
                    onDrop={(e) => { e.preventDefault(); if (dragFrom !== null) reorder(dragFrom, i); setDragFrom(null); }}
                    title={`${c.node}, ${secs(dur)}. Drag to reorder.`}
                  >
                    <span className="clip-label">{c.node} <span className="num">{secs(dur)}</span></span>
                    {!out && node?.type !== "media.load" && <span className="clip-pending">Not generated yet</span>}
                  </button>
                );
              })}
              <div className="lane-add" style={{ left: total * px + 8 }}>
                <button type="button" className="add-btn" aria-expanded={adding?.lane === "video"} aria-label="Add a clip"
                  onClick={(e) => { const rect = e.currentTarget.getBoundingClientRect(); setAdding((a) => (a ? null : { rect, lane: "video" })); }}>+</button>
                {adding?.lane === "video" && (
                  <AddMenu anchor={adding.rect} onClose={() => setAdding(null)}>
                    {candidates.length ? candidates.map((n) => (
                      <button key={n.id} type="button" onClick={() => addClip(n.id)}>
                        {n.output || n.type === "media.load" ? <img src={thumbUrl(n.output?.file ?? String(n.params.path), 60)} alt="" /> : <span className="menu-ph" />}
                        <span>{n.id}</span>
                        <span className="muted">{n.status === "ready" || n.status === "source" ? (n.output?.duration ? secs(n.output.duration) : "") : "not generated"}</span>
                      </button>
                    )) : <p className="hint">Add an image or video node on the canvas first.</p>}
                  </AddMenu>
                )}
              </div>
            </div>
          </div>

          <div className="track">
            <span className="track-label">Text</span>
            <div className="lane text-lane">
              {tl.texts.map((x, i) => (
                <button key={i} type="button" className={`text-item ${sel?.kind === "text" && sel.index === i ? "is-selected" : ""}`}
                  style={{ left: x.start * px, width: Math.max(16, (x.end - x.start) * px - 2) }}
                  onClick={() => s.select({ kind: "text", index: i })} title={x.text}>
                  {x.text.split("\n")[0]}
                </button>
              ))}
              <button type="button" className="add-btn small" style={{ left: Math.max(total, longestText) * px + 8 }} onClick={addText} aria-label="Add text">+</button>
            </div>
          </div>

          <div className="track">
            <span className="track-label">Sound</span>
            <div className="lane text-lane">
              {sounds.map(({ a, i, node, dur }) => (
                <button key={i} type="button" className={`sound-item ${sel?.kind === "sound" && sel.index === i ? "is-selected" : ""} ${node?.output ? "" : "pending"}`}
                  style={{ left: a.start * px, width: Math.max(16, dur * px - 2), ...(node?.output ? { backgroundImage: `url("${thumbUrl(node.output.file, 480)}")` } : {}) }}
                  onClick={() => s.select({ kind: "sound", index: i })} title={`${a.node}, starts at ${secs(a.start)}`}>
                  <span className="clip-label">{a.node}</span>
                </button>
              ))}
              <div className="lane-add small" style={{ left: lastSound * px + 8 }}>
                <button type="button" className="add-btn small" aria-expanded={adding?.lane === "sound"} aria-label="Add a sound"
                  onClick={(e) => { const rect = e.currentTarget.getBoundingClientRect(); setAdding((x) => (x ? null : { rect, lane: "sound" })); }}>+</button>
                {adding?.lane === "sound" && (
                  <AddMenu anchor={adding.rect} onClose={() => setAdding(null)}>
                    {soundCandidates.length ? soundCandidates.map((n) => (
                      <button key={n.id} type="button" onClick={() => addSound(n.id)}>
                        <span className="menu-ph" />
                        <span>{n.id}</span>
                        <span className="muted">{n.output?.duration ? secs(n.output.duration) : "not generated"}</span>
                      </button>
                    )) : <p className="hint">Add a Text to speech node, or drop a recording onto the canvas first.</p>}
                  </AddMenu>
                )}
              </div>
            </div>
          </div>

          <div className="track">
            <span className="track-label">Music</span>
            <div className="lane music-lane">
              {tl.music ? (
                <button type="button" className={`music-item ${sel?.kind === "music" ? "is-selected" : ""}`} style={{ left: 0, width: Math.max(40, total * px - 2) }}
                  onClick={() => s.select({ kind: "music" })}>
                  ♪ {tl.music.node ?? tl.music.path?.split("/").pop()}
                </button>
              ) : (
                <button type="button" className="add-btn small" style={{ left: 8 }} onClick={() => s.select({ kind: "music" })} aria-label="Add music">+</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function AddMenu({ children, onClose, anchor }: { children: React.ReactNode; onClose(): void; anchor: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [onClose]);
  // fixed position so the timeline's scroll area can't clip it
  const style = { left: Math.min(anchor.left, window.innerWidth - 260), bottom: window.innerHeight - anchor.top + 6 };
  return <div ref={ref} className="add-menu" role="menu" style={style}>{children}</div>;
}
