import { useEffect, useRef } from "react";
import { mediaUrl, money, secs, thumbUrl, type Kind } from "./api";
import { ModelView } from "./ModelView";
import { playhead, useStudio } from "./studio";

export function Preview() {
  const s = useStudio();
  const { project, selection, previewMode } = s;
  const fmt = project.format;
  const mode = previewMode === "export" && !project.last_render ? "timeline" : previewMode;

  const nodeId = selection?.kind === "node" ? selection.id
    : selection?.kind === "clip" ? project.timeline.clips.find((c) => c.id === selection.id)?.node
    : selection?.kind === "overlay" ? project.timeline.overlays?.find((o) => o.id === selection.id)?.node
    : selection?.kind === "sound" ? project.timeline.audio?.find((a) => a.id === selection.id)?.node
    : selection?.kind === "music" ? project.timeline.music?.node
    : undefined;
  const node = nodeId ? project.nodes.find((n) => n.id === nodeId) : undefined;

  const tab = (m: typeof mode, label: string) => (
    <button type="button" role="tab" aria-selected={mode === m} className={mode === m ? "active" : ""} onClick={() => s.setPreviewMode(m)}>{label}</button>
  );

  let body: React.ReactNode;
  let caption: React.ReactNode = "";
  if (mode === "timeline") {
    body = <TimelinePlayer />;
    const pending = s.draft?.pending.length ?? 0;
    const stale = s.draft?.stale?.length ?? 0;
    caption = !project.timeline.clips.length ? ""
      : s.draftBusy && !s.draft?.file ? "Preparing the preview…"
      : pending ? `${pending} ${pending === 1 ? "clip isn't" : "clips aren't"} made yet and ${pending === 1 ? "shows" : "show"} as grey`
      : stale ? `${stale} ${stale === 1 ? "clip is" : "clips are"} out of date and ${stale === 1 ? "plays its" : "play their"} earlier version`
      : `Quick preview, ${secs(project.timeline_seconds)}${s.draftBusy ? ", updating…" : ""}`;
  } else if (mode === "export") {
    body = <video key={project.last_render! + s.reelVersion} src={mediaUrl(project.last_render!, s.reelVersion)} controls playsInline />;
    caption = (
      <>Exported video, {fmt.width}×{fmt.height}. <a href={mediaUrl(project.last_render!, s.reelVersion)} download={`${project.name}.mp4`}>Download</a></>
    );
  } else {
    // a node whose settings changed still shows what it made last, labelled as such
    const o = node?.output ?? node?.previous?.output;
    const earlier = !!node && !node.output && !!o;
    const media: { file: string; kind: Kind } | null = o ? { file: o.file, kind: o.kind } : null;
    if (media && node && o) {
      body = media.kind === "text" ? <p className="frame-words">{o.text}</p>
        : media.kind === "model"
        ? <ModelView file={media.file} label={`3D model made by ${node.id}`} />
        : media.kind === "video"
        ? <video key={media.file} src={mediaUrl(media.file)} controls playsInline loop autoPlay muted />
        : media.kind === "audio"
          ? <div className="frame-audio"><img src={thumbUrl(media.file, 480)} alt="" /><audio key={media.file} src={mediaUrl(media.file)} controls /></div>
          : <img src={mediaUrl(media.file)} alt={`Result of ${node.id}`} />;
      caption = (
        <>{earlier ? "Earlier result, out of date. " : ""}{node.title}, {o.kind === "text" ? "text" : o.kind === "audio" ? "sound" : o.kind === "model" ? "3D model, drag to turn it" : `${o.width}×${o.height}`}{o.duration ? `, ${secs(o.duration)}` : ""}{o.stats?.cost ? `, ${money(o.stats.cost)}` : ""}. {o.kind === "model"
          ? <a href={mediaUrl(media.file)} download={`${node.id}.glb`}>Download .glb</a>
          : <a href={mediaUrl(media.file)} target="_blank" rel="noreferrer">Open</a>}</>
      );
    } else {
      body = <p className="frame-empty">{node ? (node.status === "empty" ? "Choose a file for this node." : "Not made yet. Press Generate on the node.") : "Select a node to see its result here."}</p>;
    }
  }

  return (
    <section className="preview" aria-label="Preview">
      <div className="seg" role="tablist" aria-label="What the preview shows">
        {tab("timeline", "Timeline")}
        {tab("selected", "Selected")}
        {project.last_render && tab("export", "Export")}
      </div>
      <div className="frame" style={{ aspectRatio: `${fmt.width} / ${fmt.height}` }}>{body}</div>
      <p className="preview-caption num">{caption}</p>
    </section>
  );
}

/** Plays the quick render of the timeline and keeps the timeline's playhead in step with it. */
function TimelinePlayer() {
  const s = useStudio();
  const ref = useRef<HTMLVideoElement>(null);
  const file = s.draft?.file ?? null;

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    let raf = 0;
    const tick = () => {
      playhead.report(v.currentTime, !v.paused && !v.ended);
      if (!v.paused && !v.ended) raf = requestAnimationFrame(tick);
    };
    const start = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); };
    const stop = () => { cancelAnimationFrame(raf); playhead.report(v.currentTime, false); };
    const meta = () => { if (playhead.time > 0.05) v.currentTime = Math.min(playhead.time, Math.max(0, v.duration - 0.05)); };
    const seeked = () => playhead.report(v.currentTime, !v.paused && !v.ended);
    v.addEventListener("play", start);
    v.addEventListener("pause", stop);
    v.addEventListener("ended", stop);
    v.addEventListener("loadedmetadata", meta);
    v.addEventListener("seeked", seeked);
    const offSeek = playhead.onSeek((t) => { if (Number.isFinite(v.duration)) v.currentTime = Math.min(t, v.duration); });
    const offToggle = playhead.onToggle(() => {
      if (v.paused) { if (v.ended) v.currentTime = 0; void v.play().catch(() => {}); } else v.pause();
    });
    return () => {
      cancelAnimationFrame(raf);
      playhead.report(playhead.time, false);
      v.removeEventListener("play", start);
      v.removeEventListener("pause", stop);
      v.removeEventListener("ended", stop);
      v.removeEventListener("loadedmetadata", meta);
      v.removeEventListener("seeked", seeked);
      offSeek();
      offToggle();
    };
  }, [file]);

  if (!s.project.timeline.clips.length) return <p className="frame-empty">Add a clip to the timeline and it plays here.</p>;
  if (!file) return <p className="frame-empty">{s.draftBusy ? "Preparing the preview…" : "No preview yet."}</p>;
  return <video ref={ref} key={file} src={mediaUrl(file)} controls playsInline />;
}
