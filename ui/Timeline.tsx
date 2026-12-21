import { useEffect, useRef, useState } from "react";
import { api, clock, secs, stripUrl, thumbUrl, usually, waveUrl, type Clip, type Overlay, type Sound, type TextItem, type TimelinePatch } from "./api";
import {
  DEFAULT_MUSIC_MODEL, addNode, hasSound, liveLayout, newItemId, nodePicture, outputKind, overlayTiming, playhead, round2, soundLabel,
  usePlayheadTime, usePlaying, useStudio, type StudioCtx,
} from "./studio";

const LANE_H = 64;
const snap = (t: number) => Math.round(t * 20) / 20;

const saveTimeline = (s: StudioCtx, patch: TimelinePatch) =>
  s.act(() => api.setTimeline(s.project.name, patch)).then((r) => { s.refresh(); return r; });

// ------------------------------------------------------------ actions shared with the keyboard and the settings panel

export async function addEmptyClip(s: StudioCtx, title?: string): Promise<string | undefined> {
  const id = newItemId(s.project, "clip");
  const ok = await saveTimeline(s, { clips: [...s.project.timeline.clips, { id, ...(title ? { title } : {}) }] });
  if (!ok) return undefined;
  // the project on screen doesn't have the clip yet: open its canvas directly
  s.setScene(id);
  s.select(null);
  return id;
}

/** An empty overlay at the playhead: a picture that will sit over the main video. */
export async function addEmptyOverlay(s: StudioCtx): Promise<string | undefined> {
  const id = newItemId(s.project, "over");
  const ok = await saveTimeline(s, { overlays: [...(s.project.timeline.overlays ?? []), { id, start: snap(playhead.time) }] });
  if (!ok) return undefined;
  s.setScene(id);
  s.select(null);
  return id;
}

async function addMediaOverlay(s: StudioCtx, path: string) {
  const id = await addEmptyOverlay(s);
  if (id) await addNode(s, "media.load", { params: { path }, scene: id, wire: false });
}

/** A new clip that shows one of your own files. */
async function addMediaClip(s: StudioCtx, path: string) {
  const id = await addEmptyClip(s);
  if (id) await addNode(s, "media.load", { params: { path }, scene: id, wire: false });
}

/** Cuts the clip under the playhead in two. */
export async function splitAtPlayhead(s: StudioCtx) {
  const { project } = s;
  const clips = project.timeline.clips;
  const lay = liveLayout(project);
  const t = playhead.time;
  const i = clips.findIndex((_, k) => t > lay.at[k]! + 0.15 && t < lay.at[k]! + lay.timings[k]!.len - 0.15);
  if (i < 0) return s.notify("Move the playhead inside a clip to split it.");
  const c = clips[i]!;
  const tm = lay.timings[i]!;
  const offset = t - lay.at[i]!;
  const id = newItemId(project, "clip");
  const isVideo = project.layout.clips.find((x) => x.id === c.id)?.kind === "video";
  const { transition: _, ...rest } = c;
  const [a, b]: [Clip, Clip] = isVideo
    ? [{ ...c, out: round2(tm.in + offset * tm.speed) }, { ...rest, id, in: round2(tm.in + offset * tm.speed) }]
    : [{ ...c, duration: round2(offset) }, { ...rest, id, duration: round2(tm.len - offset) }];
  await saveTimeline(s, { clips: [...clips.slice(0, i), a, b, ...clips.slice(i + 1)] });
}

/** Removes the selected timeline item. A clip takes its canvas (the nodes only it uses) with it. */
export async function removeSelected(s: StudioCtx) {
  const sel = s.selection;
  const tl = s.project.timeline;
  if (!sel || sel.kind === "node") return;
  if (sel.kind === "text") await saveTimeline(s, { texts: tl.texts.filter((_, i) => i !== sel.index) });
  else if (sel.kind === "look") await saveTimeline(s, { look: null });
  else {
    const id = sel.kind === "music" ? "music" : sel.id; // clip, overlay or sound
    const r = await s.act(() => api.removeTimelineItem(s.project.name, id));
    if (r?.removed_nodes.length) s.notify(`Removed it with ${r.removed_nodes.length} ${r.removed_nodes.length === 1 ? "node" : "nodes"} from its canvas. Undo with ⌘Z.`);
    s.refresh();
  }
  s.select(null);
}

// ------------------------------------------------------------ dragging

/** Follows the pointer from a press until release. `moved` is false for a plain click. */
function drag(e: React.PointerEvent, onMove: (dx: number) => void, onEnd: (dx: number, moved: boolean) => void) {
  if (e.button !== 0) return;
  e.stopPropagation();
  const x0 = e.clientX;
  let moved = false;
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - x0;
    if (Math.abs(dx) > 3) moved = true;
    if (moved) onMove(dx);
  };
  const up = (ev: PointerEvent) => {
    removeEventListener("pointermove", move);
    onEnd(ev.clientX - x0, moved);
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up, { once: true });
}

export function Timeline() {
  const s = useStudio();
  const { project } = s;
  const tl = project.timeline;
  const [px, setPx] = useState(() => Number(localStorage.getItem("tl-zoom")) || 80);
  const [menu, setMenu] = useState<{ rect: DOMRect; lane: "video" | "overlay" | "sound" | "music" } | null>(null);
  // edits being dragged, shown before they are saved
  const [clipEdit, setClipEdit] = useState<Clip[] | null>(null);
  const [textEdit, setTextEdit] = useState<TextItem[] | null>(null);
  const [soundEdit, setSoundEdit] = useState<Sound[] | null>(null);
  const [overEdit, setOverEdit] = useState<Overlay[] | null>(null);
  const [moving, setMoving] = useState<{ id: string; dx: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => localStorage.setItem("tl-zoom", String(px)), [px]);
  useEffect(() => { setClipEdit(null); setTextEdit(null); setSoundEdit(null); setOverEdit(null); }, [tl]);

  const clips = clipEdit ?? tl.clips;
  const texts = textEdit ?? tl.texts;
  const audio = soundEdit ?? tl.audio ?? [];
  const lay = liveLayout(project, clips);
  const total = lay.total;
  const info = new Map(project.layout.clips.map((c) => [c.id, c]));
  const nodes = new Map(project.nodes.map((n) => [n.id, n]));
  const sounds = audio.map((a) => {
    const full = nodes.get(a.node)?.output?.duration;
    return { a, node: nodes.get(a.node), dur: Math.max(0.2, Math.min(a.out ?? full ?? 3, full ?? Infinity) - (a.in ?? 0)) };
  });
  const lastSound = Math.max(0, ...sounds.map((x) => x.a.start + x.dur));
  const overlays = (overEdit ?? tl.overlays ?? []).map((o) => ({ o, tm: overlayTiming(project, o), node: o.node ? nodes.get(o.node) : undefined }));
  const overInfo = new Map(project.layout.overlays.map((o) => [o.id, o]));
  const span = Math.max(total, ...texts.map((x) => x.end), lastSound, ...overlays.map((x) => x.o.start + x.tm.len), 6) + 3;

  // ---- overlays: drag to move, the edges to trim
  const dragOverlay = (e: React.PointerEvent, o: Overlay, part: "move" | "in" | "out") => {
    const base = tl.overlays ?? [];
    const l = overInfo.get(o.id);
    const full = l?.full ?? 0;
    const isVideo = l?.kind === "video";
    const speed = o.speed ?? 1;
    let next = base;
    drag(e, (dx) => {
      const d = dx / px;
      let edited: Overlay;
      if (part === "move") edited = { ...o, start: Math.max(0, snap(o.start + d)) };
      else if (!isVideo) edited = { ...o, duration: Math.max(0.3, snap((o.duration ?? 3) + d)) };
      else if (part === "out") edited = { ...o, out: Math.min(full, Math.max((o.in ?? 0) + 0.2, snap((o.out ?? full) + d * speed))) };
      else {
        // trimming the front keeps the end where it is: the overlay starts later by what was cut
        const cut = Math.max(-(o.in ?? 0), Math.min(((o.out ?? full) - 0.2) - (o.in ?? 0), snap(d * speed)));
        edited = { ...o, in: (o.in ?? 0) + cut, start: Math.max(0, o.start + cut / speed) };
      }
      next = base.map((x) => (x.id === o.id ? edited : x));
      setOverEdit(next);
    }, (_dx, moved) => {
      if (!moved) return s.select({ kind: "overlay", id: o.id });
      void commit({ overlays: next }, () => setOverEdit(null));
    });
  };
  const sel = s.selection;
  const save = (patch: TimelinePatch) => saveTimeline(s, patch);

  const commit = async (patch: TimelinePatch, reset: () => void) => { if (!(await save(patch))) reset(); };

  // ---- clips: drag the body to reorder, the edges to trim
  const moveClip = (e: React.PointerEvent, i: number) => {
    const c = clips[i]!;
    drag(e, (dx) => setMoving({ id: c.id, dx }), (dx, moved) => {
      setMoving(null);
      if (!moved) return s.select({ kind: "clip", id: c.id });
      const center = lay.at[i]! + lay.timings[i]!.len / 2 + dx / px;
      const others = clips.filter((_, k) => k !== i);
      const to = others.filter((o) => {
        const k = clips.indexOf(o);
        return lay.at[k]! + lay.timings[k]!.len / 2 < center;
      }).length;
      if (to === i) return;
      const next = [...others.slice(0, to), c, ...others.slice(to)];
      // a transition belongs to the cut it sits on; the clip that is now first can't have one
      void save({ clips: next.map((x, k) => (k === 0 && x.transition ? { ...x, transition: undefined } : x)) });
    });
  };
  const trimClip = (e: React.PointerEvent, i: number, edge: "in" | "out") => {
    const c = tl.clips[i]!;
    const l = info.get(c.id);
    const full = l?.full ?? 0;
    const isVideo = l?.kind === "video";
    const speed = c.speed ?? 1;
    let next = tl.clips;
    drag(e, (dx) => {
      const d = dx / px;
      let edited: Clip;
      if (!isVideo) edited = { ...c, duration: Math.max(0.3, snap((c.duration ?? 3) + d)) };
      else if (edge === "out") edited = { ...c, out: Math.min(full, Math.max((c.in ?? 0) + 0.2, snap((c.out ?? full) + d * speed))) };
      else edited = { ...c, in: Math.max(0, Math.min((c.out ?? full) - 0.2, snap((c.in ?? 0) + d * speed))) };
      next = tl.clips.map((x, k) => (k === i ? edited : x));
      setClipEdit(next);
    }, (_dx, moved) => {
      if (!moved) return;
      const done = next.map((x) => (x.out !== undefined && Math.abs(x.out - (info.get(x.id)?.full ?? -1)) < 0.03 ? { ...x, out: undefined } : x))
        .map((x) => (x.in === 0 ? { ...x, in: undefined } : x));
      void commit({ clips: done }, () => setClipEdit(null));
    });
  };

  // ---- texts and sounds: drag to move, the edges of a text to stretch
  const dragText = (e: React.PointerEvent, i: number, part: "move" | "start" | "end") => {
    const t = tl.texts[i]!;
    let next = tl.texts;
    drag(e, (dx) => {
      const d = dx / px;
      const start = part === "end" ? t.start : Math.max(0, snap(t.start + d));
      const end = part === "start" ? t.end : part === "move" ? snap(start + (t.end - t.start)) : snap(t.end + d);
      const edited = part === "start" ? { ...t, start: Math.min(start, t.end - 0.2) } : part === "end" ? { ...t, end: Math.max(end, t.start + 0.2) } : { ...t, start, end };
      next = tl.texts.map((x, k) => (k === i ? edited : x));
      setTextEdit(next);
    }, (_dx, moved) => {
      if (!moved) return s.select({ kind: "text", index: i });
      void commit({ texts: next }, () => setTextEdit(null));
    });
  };
  const dragSound = (e: React.PointerEvent, a: Sound) => {
    const base = tl.audio ?? [];
    let next = base;
    drag(e, (dx) => {
      next = base.map((x) => (x.id === a.id ? { ...x, start: Math.max(0, snap(a.start + dx / px)) } : x));
      setSoundEdit(next);
    }, (_dx, moved) => {
      if (!moved) return s.select({ kind: "sound", id: a.id });
      void commit({ audio: next }, () => setSoundEdit(null));
    });
  };

  // ---- the ruler scrubs
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    const left = e.currentTarget.getBoundingClientRect().left;
    const at = (x: number) => Math.max(0, Math.min(total, (x - left) / px));
    s.setPreviewMode("timeline");
    playhead.seek(at(e.clientX));
    const x0 = e.clientX;
    drag(e, (dx) => playhead.seek(at(x0 + dx)), () => {});
  };

  // ---- adding
  const open = (lane: "video" | "overlay" | "sound" | "music") => (e: React.MouseEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setMenu((m) => (m?.lane === lane ? null : { rect, lane }));
  };
  const addClipFromNode = (nodeId: string) => {
    const id = newItemId(project, "clip");
    void save({ clips: [...tl.clips, { id, node: nodeId }] }).then((r) => r && s.select({ kind: "clip", id }));
  };
  const addText = () => {
    const start = Math.max(0, Math.min(snap(playhead.time), Math.max(0, total - 0.5)));
    void save({ texts: [...tl.texts, { text: "Your text", start, end: snap(start + 2), position: "top" }] })
      .then((r) => r && s.select({ kind: "text", index: tl.texts.length }));
  };
  const addSoundFromNode = (nodeId: string) => {
    const id = newItemId(project, "sound");
    void save({ audio: [...(tl.audio ?? []), { id, node: nodeId, start: Number(lastSound.toFixed(1)) }] }).then((r) => r && s.select({ kind: "sound", id }));
  };
  const addVoiceover = async () => {
    const id = newItemId(project, "sound");
    const node = await addNode(s, "audio.speech", { scene: id, wire: false });
    if (!node) return;
    const ok = await save({ audio: [...(tl.audio ?? []), { id, node, start: snap(playhead.time) }] });
    if (ok) { s.setScene(id); s.select({ kind: "node", id: node }); }
  };
  const addMusic = async () => {
    const node = await addNode(s, "audio.music", { scene: "music", wire: false, params: { model: DEFAULT_MUSIC_MODEL, prompt: "" } });
    if (!node) return;
    const ok = await save({ music: { node } });
    if (ok) { s.setScene("music"); s.select({ kind: "node", id: node }); }
  };
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const up = await s.act(() => api.upload([...files]));
    if (!up) return;
    s.refreshAssets();
    for (const a of up) if (a.kind === "image" || a.kind === "video") await addMediaClip(s, a.path);
  };

  const usedByClips = new Set([...tl.clips, ...(tl.overlays ?? [])].map((c) => c.node));
  const looseNodes = project.nodes.filter((n) => (n.kind === "video" || n.kind === "image") && !usedByClips.has(n.id));
  const visualAssets = s.assets.filter((a) => a.kind === "image" || a.kind === "video");
  const audioAssets = s.assets.filter((a) => a.kind === "audio");
  const usedBySounds = new Set((tl.audio ?? []).map((a) => a.node));
  const soundNodes = project.nodes.filter((n) => hasSound(n) && !usedBySounds.has(n.id) && n.id !== tl.music?.node);

  const fit = () => {
    const w = (scroller.current?.clientWidth ?? 800) - 90;
    setPx(Math.max(20, Math.min(400, w / Math.max(4, total + 1))));
  };

  return (
    <section className="timeline" aria-label="Timeline">
      <div className="tl-bar">
        <PlayButton />
        <Clock total={total} />
        <button type="button" className="btn ghost small" onClick={() => void splitAtPlayhead(s)} disabled={!tl.clips.length} title="Cut the clip under the playhead in two (S)">Split</button>
        {sel && sel.kind !== "node" && <button type="button" className="btn ghost small" onClick={() => void removeSelected(s)} title="Remove the selected item (Delete)">Delete</button>}
        <button type="button" className={`btn small look-btn ${sel?.kind === "look" ? "active" : "ghost"}`} onClick={() => s.select({ kind: "look" })}
          title="Colors and film texture for the whole video">Look of the whole video{tl.look ? <span className="look-on" aria-label="(on)" /> : null}</button>
        <div className="topbar-spacer" />
        <span className="tl-format num">{project.format.width}×{project.format.height}, {project.format.fps} fps</span>
        <button type="button" className="btn ghost small" onClick={fit}>Fit</button>
        <button type="button" className="icon-btn" onClick={() => setPx((p) => Math.max(20, p / 1.4))} aria-label="Zoom out">−</button>
        <button type="button" className="icon-btn" onClick={() => setPx((p) => Math.min(400, p * 1.4))} aria-label="Zoom in">+</button>
      </div>
      <div className="tl-scroll" ref={scroller} onPointerDown={(e) => { if (e.target === e.currentTarget) s.select(null); }}>
        <div className="tl-inner" style={{ width: `calc(var(--track-label) + ${span * px}px)` }}>
          <div className="tl-ruler" onPointerDown={scrub} title="Click or drag to move the playhead">
            {Array.from({ length: Math.ceil(span) + 1 }, (_, i) => (
              <span key={i} className="tick" style={{ left: i * px }}>{px >= 40 || i % 2 === 0 ? `${i}s` : ""}</span>
            ))}
          </div>
          <Needle px={px} />

          <div className="track">
            <span className="track-label" title="Pictures laid over the main video for a while: close-ups, cutaways. The main video's sound keeps playing under them.">Overlay</span>
            <div className="lane over-lane">
              {overlays.map(({ o, tm, node }) => {
                const l = overInfo.get(o.id);
                const out = node?.output ?? (l?.stale ? node?.previous?.output : undefined);
                const pic = out?.file ?? nodePicture(node);
                let bg: React.CSSProperties = {};
                if (out?.kind === "video" && out.duration) {
                  const frameW = 44 * (out.width / out.height);
                  const n = Math.max(2, Math.min(48, Math.round((out.duration * px) / frameW)));
                  bg = { backgroundImage: `url("${stripUrl(out.file, n, 88)}")`, backgroundSize: `${(out.duration * px) / tm.speed}px 100%`, backgroundPosition: `${-(tm.in / tm.speed) * px}px 0` };
                } else if (pic && node?.kind === "image") {
                  bg = { backgroundImage: `url("${thumbUrl(pic, 120)}")`, backgroundSize: "auto 100%", backgroundRepeat: "repeat-x" };
                }
                const state = !o.node ? "empty" : l?.ready ? "" : node?.status === "running" ? "pending making" : l?.stale ? "stale" : "pending";
                return (
                  <div key={o.id} role="button" tabIndex={0}
                    className={`clip over ${sel?.kind === "overlay" && sel.id === o.id ? "is-selected" : ""} ${s.scene && l?.scene === s.scene ? "is-open" : ""} ${state}`}
                    style={{ left: o.start * px, width: Math.max(10, tm.len * px - 2), ...bg }}
                    onPointerDown={(e) => dragOverlay(e, o, "move")}
                    onKeyDown={(e) => { if (e.key === "Enter") s.select({ kind: "overlay", id: o.id }); }}
                    title={`${o.title ?? o.node ?? "Empty overlay"}: covers the main video from ${secs(o.start)} for ${secs(tm.len)}. Drag to move, drag an edge to trim.`}>
                    <span className="clip-label">{o.title ?? o.node ?? "Empty"} <span className="num">{secs(tm.len)}</span></span>
                    {state === "pending" && <span className="clip-note">Not made yet</span>}
                    {state === "stale" && <span className="clip-note stale" title="Something it is made from changed. It still plays its earlier version until you generate it again.">Out of date</span>}
                    {state === "pending making" && <span className="clip-note" title={node?.typical_seconds ? `Generating: this ${usually(node.typical_seconds)}` : undefined}><span className="pulse" aria-hidden="true" />Generating…</span>}
                    {l?.kind === "video" && <span className="trim start" onPointerDown={(e) => dragOverlay(e, o, "in")} />}
                    <span className="trim end" onPointerDown={(e) => dragOverlay(e, o, "out")} />
                  </div>
                );
              })}
              {clips.length > 0 && (
                <button type="button" className="add-btn small" style={{ left: Math.max(total, ...overlays.map((x) => x.o.start + x.tm.len), 0) * px + 8 }}
                  aria-expanded={menu?.lane === "overlay"} aria-label="Add an overlay at the playhead" title="Add a picture over the main video, at the playhead" onClick={open("overlay")}>+</button>
              )}
            </div>
          </div>

          <div className="track">
            <span className="track-label" title="The main video. Clips play one after another, each with its own sound.">Video</span>
            <div className="lane" style={{ height: LANE_H }}>
              {clips.map((c, i) => {
                const node = c.node ? nodes.get(c.node) : undefined;
                const l = info.get(c.id);
                const tm = lay.timings[i]!;
                // a clip whose settings changed keeps showing what it made before, marked out of date
                const out = node?.output ?? (l?.stale ? node?.previous?.output : undefined);
                // clips that blend into each other meet in the middle of the transition, so every edge stays grabbable
                const lead = lay.overlap[i]! / 2;
                const trail = (lay.overlap[i + 1] ?? 0) / 2;
                const w = (tm.len - lead - trail) * px;
                const pic = out?.file ?? nodePicture(node);
                let bg: React.CSSProperties = {};
                if (out?.kind === "video" && out.duration) {
                  const frameW = LANE_H * (out.width / out.height);
                  const n = Math.max(2, Math.min(48, Math.round((out.duration * px) / frameW)));
                  bg = { backgroundImage: `url("${stripUrl(out.file, n, LANE_H * 2)}")`, backgroundSize: `${(out.duration * px) / tm.speed}px 100%`, backgroundPosition: `${-(tm.in / tm.speed + lead) * px}px 0` };
                } else if (pic && (node?.kind === "image" || out?.kind === "video")) {
                  bg = { backgroundImage: `url("${thumbUrl(pic, 120)}")`, backgroundSize: "auto 100%", backgroundRepeat: "repeat-x" };
                }
                const selected = sel?.kind === "clip" && sel.id === c.id;
                const isOpen = !!s.scene && l?.scene === s.scene;
                const state = !c.node ? "empty" : l?.ready ? "" : node?.status === "running" ? "pending making" : l?.stale ? "stale" : "pending";
                const dx = moving?.id === c.id ? moving.dx : 0;
                return (
                  <div
                    key={c.id}
                    role="button" tabIndex={0}
                    className={`clip ${selected ? "is-selected" : ""} ${isOpen ? "is-open" : ""} ${state} ${dx ? "dragging" : ""}`}
                    style={{ left: (lay.at[i]! + lead) * px, width: Math.max(10, w - 2), transform: dx ? `translateX(${dx}px)` : undefined, ...bg }}
                    onPointerDown={(e) => moveClip(e, i)}
                    onKeyDown={(e) => { if (e.key === "Enter") s.select({ kind: "clip", id: c.id }); }}
                    title={`${c.title ?? c.node ?? "Empty clip"}, ${secs(tm.len)}. Click to open its canvas, drag to reorder, drag an edge to trim.`}
                  >
                    {lay.overlap[i]! > 0 && <span className="clip-transition" style={{ width: Math.max(8, lead * px) }} title={`${c.transition!.type.replace("-", " ")} from the previous clip`} />}
                    {out?.audio && out.duration && (c.volume ?? 1) > 0 ? (
                      <span className="clip-wave" title="This clip's own sound" style={{
                        backgroundImage: `url("${waveUrl(out.file, 640)}")`, backgroundSize: `${(out.duration * px) / tm.speed}px 100%`,
                        backgroundPosition: `${-(tm.in / tm.speed + lead) * px}px 0`,
                      }} />
                    ) : null}
                    <span className="clip-label">{c.title ?? c.node ?? "Empty"} <span className="num">{secs(tm.len)}</span></span>
                    {out?.audio && c.volume === 0 ? <span className="clip-note right">sound off</span> : null}
                    {out?.kind === "video" && !out.audio ? <span className="clip-note right">silent</span> : null}
                    {state === "pending" && <span className="clip-note">Not made yet</span>}
                    {state === "stale" && <span className="clip-note stale" title="Something it is made from changed. It still plays its earlier version until you generate it again.">Out of date</span>}
                    {state === "pending making" && <span className="clip-note" title={node?.typical_seconds ? `Generating: this ${usually(node.typical_seconds)}` : undefined}><span className="pulse" aria-hidden="true" />Generating…</span>}
                    {state === "empty" && <span className="clip-note">Empty clip</span>}
                    {l?.kind === "video" && <span className="trim start" onPointerDown={(e) => trimClip(e, i, "in")} />}
                    <span className="trim end" onPointerDown={(e) => trimClip(e, i, "out")} />
                  </div>
                );
              })}
              <div className="lane-add" style={{ left: total * px + (clips.length ? 8 : 0) }}>
                <button type="button" className={clips.length ? "add-btn" : "add-btn first"} aria-expanded={menu?.lane === "video"} aria-label="Add a clip" onClick={open("video")}>
                  {clips.length ? "+" : "+ Add your first clip"}
                </button>
              </div>
            </div>
          </div>

          <div className="track">
            <span className="track-label" title="Words on screen for a while.">Text</span>
            <div className="lane thin">
              {texts.map((x, i) => (
                <div key={i} role="button" tabIndex={0}
                  className={`text-item ${sel?.kind === "text" && sel.index === i ? "is-selected" : ""}`}
                  style={{ left: x.start * px, width: Math.max(16, (x.end - x.start) * px - 2) }}
                  onPointerDown={(e) => dragText(e, i, "move")}
                  onKeyDown={(e) => { if (e.key === "Enter") s.select({ kind: "text", index: i }); }}
                  title={`${x.text}. Drag to move, drag an edge to change when it shows.`}>
                  <span className="trim start" onPointerDown={(e) => dragText(e, i, "start")} />
                  {x.text.split("\n")[0]}
                  <span className="trim end" onPointerDown={(e) => dragText(e, i, "end")} />
                </div>
              ))}
              <button type="button" className="add-btn small" style={{ left: Math.max(total, ...texts.map((x) => x.end), 0) * px + 8 }} onClick={addText} aria-label="Add text at the playhead" title="Add text at the playhead">+</button>
            </div>
          </div>

          <div className="track">
            <span className="track-label" title="Separate sounds placed at a time: a voiceover, an effect. They play whatever picture is on screen. A clip's own sound stays on the clip.">Sound</span>
            <div className="lane thin">
              {sounds.map(({ a, node, dur }) => (
                <div key={a.id} role="button" tabIndex={0}
                  className={`sound-item ${sel?.kind === "sound" && sel.id === a.id ? "is-selected" : ""} ${node?.output ? "" : "pending"}`}
                  style={{ left: a.start * px, width: Math.max(16, dur * px - 2), ...(node?.output ? { backgroundImage: `url("${waveUrl(node.output.file)}")` } : {}) }}
                  onPointerDown={(e) => dragSound(e, a)}
                  onKeyDown={(e) => { if (e.key === "Enter") s.select({ kind: "sound", id: a.id }); }}
                  title={`${soundLabel(project, a)}. A separate sound that starts at ${secs(a.start)}, whatever picture is on screen. Drag to move.`}>
                  <span className="clip-label">{soundLabel(project, a)}</span>
                </div>
              ))}
              <div className="lane-add small" style={{ left: lastSound * px + 8 }}>
                <button type="button" className="add-btn small" aria-expanded={menu?.lane === "sound"} aria-label="Add a sound" onClick={open("sound")}>+</button>
              </div>
            </div>
          </div>

          <div className="track">
            <span className="track-label" title="One track under everything. It turns itself down while someone is talking.">Music</span>
            <div className="lane thin">
              {tl.music ? (
                <button type="button" className={`music-item ${sel?.kind === "music" ? "is-selected" : ""}`} style={{ left: 0, width: Math.max(60, total * px - 2) }}
                  onClick={() => s.select({ kind: "music" })}>
                  ♪ {tl.music.node ?? tl.music.path?.split("/").pop()}
                </button>
              ) : (
                <button type="button" className="add-btn small" style={{ left: 8 }} aria-expanded={menu?.lane === "music"} onClick={open("music")} aria-label="Add music">+</button>
              )}
            </div>
          </div>
        </div>
      </div>

      <input ref={fileRef} type="file" hidden multiple accept="image/*,video/*" onChange={(e) => void upload(e.target.files)} />
      {menu?.lane === "video" && (
        <AddMenu anchor={menu.rect} onClose={() => setMenu(null)}>
          <button type="button" className="strong" onClick={() => { setMenu(null); void addEmptyClip(s); }}>
            <span className="menu-ph plus">+</span><span>Empty clip</span><span className="muted">make it on its canvas</span>
          </button>
          <button type="button" onClick={() => { setMenu(null); fileRef.current?.click(); }}>
            <span className="menu-ph plus">↑</span><span>Upload a photo or video</span><span />
          </button>
          {visualAssets.length > 0 && <p className="menu-heading">Your media</p>}
          {visualAssets.map((a) => (
            <button key={a.path} type="button" onClick={() => { setMenu(null); void addMediaClip(s, a.path); }}>
              <img src={thumbUrl(a.path, 60)} alt="" /><span>{a.path.replace("assets/", "")}</span><span className="muted">{a.duration ? secs(a.duration) : ""}</span>
            </button>
          ))}
          {looseNodes.length > 0 && <p className="menu-heading">Nodes not on the timeline</p>}
          {looseNodes.map((n) => (
            <button key={n.id} type="button" onClick={() => { setMenu(null); addClipFromNode(n.id); }}>
              {nodePicture(n) ? <img src={thumbUrl(nodePicture(n)!, 60)} alt="" /> : <span className="menu-ph" />}
              <span>{n.id}</span><span className="muted">{n.output?.duration ? secs(n.output.duration) : n.status === "not run" ? "not made yet" : ""}</span>
            </button>
          ))}
        </AddMenu>
      )}
      {menu?.lane === "overlay" && (
        <AddMenu anchor={menu.rect} onClose={() => setMenu(null)}>
          <button type="button" className="strong" onClick={() => { setMenu(null); void addEmptyOverlay(s); }}>
            <span className="menu-ph plus">+</span><span>Empty overlay</span><span className="muted">make it on its canvas</span>
          </button>
          {visualAssets.length > 0 && <p className="menu-heading">Your media</p>}
          {visualAssets.map((a) => (
            <button key={a.path} type="button" onClick={() => { setMenu(null); void addMediaOverlay(s, a.path); }}>
              <img src={thumbUrl(a.path, 60)} alt="" /><span>{a.path.replace("assets/", "")}</span><span className="muted">{a.duration ? secs(a.duration) : ""}</span>
            </button>
          ))}
          {looseNodes.length > 0 && <p className="menu-heading">Nodes not on the timeline</p>}
          {looseNodes.map((n) => (
            <button key={n.id} type="button" onClick={() => {
              setMenu(null);
              const id = newItemId(project, "over");
              void save({ overlays: [...(tl.overlays ?? []), { id, node: n.id, start: snap(playhead.time) }] }).then((r) => r && s.select({ kind: "overlay", id }));
            }}>
              {nodePicture(n) ? <img src={thumbUrl(nodePicture(n)!, 60)} alt="" /> : <span className="menu-ph" />}
              <span>{n.id}</span><span className="muted">{n.output?.duration ? secs(n.output.duration) : ""}</span>
            </button>
          ))}
          <p className="hint">An overlay covers the picture while the main video's sound keeps playing.</p>
        </AddMenu>
      )}
      {menu?.lane === "sound" && (
        <AddMenu anchor={menu.rect} onClose={() => setMenu(null)}>
          <button type="button" className="strong" onClick={() => { setMenu(null); void addVoiceover(); }}>
            <span className="menu-ph plus">+</span><span>New voiceover</span><span className="muted">a voice reads your text</span>
          </button>
          {soundNodes.length > 0 && <p className="menu-heading">Sounds in this project</p>}
          {soundNodes.map((n) => (
            <button key={n.id} type="button" onClick={() => { setMenu(null); addSoundFromNode(n.id); }}>
              <span className="menu-ph" /><span>{n.id}</span><span className="muted">{n.output?.duration ? secs(n.output.duration) : outputKind(project, n.id) === "video" ? "sound of a clip" : "not made yet"}</span>
            </button>
          ))}
          {audioAssets.length > 0 && <p className="menu-heading">Your media</p>}
          {audioAssets.map((a) => (
            <button key={a.path} type="button" onClick={async () => {
              setMenu(null);
              const id = newItemId(project, "sound");
              const node = await addNode(s, "media.load", { params: { path: a.path }, scene: id, wire: false });
              if (node) void save({ audio: [...(tl.audio ?? []), { id, node, start: Number(lastSound.toFixed(1)) }] });
            }}>
              <span className="menu-ph" /><span>{a.path.replace("assets/", "")}</span><span className="muted">{a.duration ? secs(a.duration) : ""}</span>
            </button>
          ))}
        </AddMenu>
      )}
      {menu?.lane === "music" && (
        <AddMenu anchor={menu.rect} onClose={() => setMenu(null)}>
          <button type="button" className="strong" onClick={() => { setMenu(null); void addMusic(); }}>
            <span className="menu-ph plus">+</span><span>Generate music</span><span className="muted">from a description</span>
          </button>
          {audioAssets.length > 0 && <p className="menu-heading">Your media</p>}
          {audioAssets.map((a) => (
            <button key={a.path} type="button" onClick={() => { setMenu(null); void save({ music: { path: a.path } }).then((r) => r && s.select({ kind: "music" })); }}>
              <span className="menu-ph" /><span>{a.path.replace("assets/", "")}</span><span className="muted">{a.duration ? secs(a.duration) : ""}</span>
            </button>
          ))}
          {!audioAssets.length && <p className="hint">Or upload a song in Your media.</p>}
        </AddMenu>
      )}
    </section>
  );
}

function PlayButton() {
  const s = useStudio();
  const playing = usePlaying();
  return (
    <button type="button" className="play-btn" onClick={() => { s.setPreviewMode("timeline"); playhead.toggle(); }} aria-label={playing ? "Pause" : "Play"} title="Play or pause (Space)">
      {playing
        ? <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z" fill="currentColor" /></svg>
        : <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.2v9.6L10.6 6z" fill="currentColor" /></svg>}
    </button>
  );
}

function Clock({ total }: { total: number }) {
  const t = usePlayheadTime();
  return <span className="tl-clock num"><strong>{clock(Math.min(t, total))}</strong> / {clock(total)}</span>;
}

/** The playhead line across every lane. */
function Needle({ px }: { px: number }) {
  const t = usePlayheadTime();
  return <span className="needle" style={{ transform: `translateX(${t * px}px)` }} aria-hidden="true" />;
}

function AddMenu({ children, onClose, anchor }: { children: React.ReactNode; onClose(): void; anchor: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".add-btn")) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [onClose]);
  // fixed position so the timeline's scroll area can't clip it
  const style = { left: Math.max(8, Math.min(anchor.left, window.innerWidth - 320)), bottom: window.innerHeight - anchor.top + 6 };
  return <div ref={ref} className="add-menu" role="menu" style={style}>{children}</div>;
}
