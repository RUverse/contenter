import { mediaUrl, money, secs, thumbUrl, type Kind } from "./api";
import { useStudio } from "./studio";

export function Preview() {
  const s = useStudio();
  const { project, selection, previewMode } = s;
  const fmt = project.format;

  const nodeId = selection?.kind === "node" ? selection.id
    : selection?.kind === "clip" ? project.timeline.clips[selection.index]?.node
    : selection?.kind === "sound" ? project.timeline.audio?.[selection.index]?.node
    : selection?.kind === "music" ? project.timeline.music?.node
    : undefined;
  const node = nodeId ? project.nodes.find((n) => n.id === nodeId) : undefined;

  let media: { file: string; kind: Kind; version?: number } | null = null;
  let caption = "";
  if (previewMode === "reel") {
    if (project.last_render) {
      media = { file: project.last_render, kind: "video", version: s.reelVersion };
      caption = `Reel, ${fmt.width}×${fmt.height}${typeof project.timeline_seconds === "number" ? `, ${secs(project.timeline_seconds)}` : ""}`;
    }
  } else if (node?.output) {
    media = { file: node.output.file, kind: node.output.kind };
    const o = node.output;
    const size = o.kind === "audio" ? "audio" : `${o.width}×${o.height}`;
    caption = `${node.id}, ${size}${o.duration ? `, ${secs(o.duration)}` : ""}${o.stats?.cost ? `, ${money(o.stats.cost)}` : ""}`;
  }

  const empty = previewMode === "reel"
    ? "Add clips to the timeline, then render the reel."
    : node ? "Generate this node to see it here." : "Select a node to preview its result.";

  return (
    <section className="preview" aria-label="Preview">
      <div className="seg" role="tablist" aria-label="Preview source">
        <button type="button" role="tab" aria-selected={previewMode === "selection"} className={previewMode === "selection" ? "active" : ""} onClick={() => s.setPreviewMode("selection")}>Selected</button>
        <button type="button" role="tab" aria-selected={previewMode === "reel"} className={previewMode === "reel" ? "active" : ""} onClick={() => s.setPreviewMode("reel")}>Reel</button>
      </div>
      <div className="frame" style={{ aspectRatio: `${fmt.width} / ${fmt.height}` }}>
        {media ? (
          media.kind === "video"
            ? <video key={media.file + (media.version ?? "")} src={mediaUrl(media.file, media.version)} controls playsInline loop autoPlay muted={previewMode !== "reel"} />
            : media.kind === "audio"
              ? (
                <div className="frame-audio">
                  <img src={thumbUrl(media.file, 480)} alt="" />
                  <audio key={media.file} src={mediaUrl(media.file)} controls />
                </div>
              )
              : <img src={mediaUrl(media.file)} alt={caption} />
        ) : <p className="frame-empty">{empty}</p>}
      </div>
      <p className="preview-caption num">{caption}</p>
    </section>
  );
}
