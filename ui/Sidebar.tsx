import { useRef, useState } from "react";
import { api, thumbUrl, type Asset, type NodeType } from "./api";
import { Signature } from "./Sig";
import { TEMPLATES, addChain, defaultParams, idBaseFor, newNodeId, useStudio, type Template } from "./studio";

type Tab = "nodes" | "filters" | "templates";

export const DND_NODE = "application/x-studio-node";
export const DND_ASSET = "application/x-studio-asset";

const PRICE_HINT: Record<string, string> = {
  "image.generate": "from about $0.01 per image",
  "video.generate": "from about $0.01 per second",
  "video.avatar": "about $0.05 per second",
  "audio.speech": "under 1¢ per sentence",
  "audio.music": "about $0.04 per track",
};

export function Sidebar({ open }: { open: boolean }) {
  const [tab, setTab] = useState<Tab>("nodes");
  if (!open) return <nav className="sidebar" aria-label="Library" hidden />;
  return (
    <nav className="sidebar" aria-label="Library">
      <div className="tabs" role="tablist">
        {(["nodes", "filters", "templates"] as Tab[]).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? "tab active" : "tab"} onClick={() => setTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div className="sidebar-body">
        {tab === "nodes" && <NodesTab />}
        {tab === "filters" && <TypeList category="filter" />}
        {tab === "templates" && <TemplatesTab />}
      </div>
    </nav>
  );
}

function NodesTab() {
  return (
    <>
      <Assets />
      <h3 className="side-heading">Generate</h3>
      <TypeList category="generate" />
    </>
  );
}

function TypeList({ category }: { category: NodeType["category"] }) {
  const s = useStudio();
  const list = Object.values(s.types).filter((t) => t.category === category);
  const add = (t: NodeType) => {
    const id = newNodeId(s.project, idBaseFor(t.type));
    void s.act(() => api.addNode(s.project.name, { id, type: t.type, params: defaultParams(t.type), position: s.nextPosition() }))
      .then((ok) => { if (ok) { s.refresh(); s.select({ kind: "node", id }); } });
  };
  return (
    <ul className="type-list">
      {list.map((t) => (
        <li key={t.type}>
          <button
            type="button"
            className={`type-item cat-${t.category}`}
            draggable
            onDragStart={(e) => { e.dataTransfer.setData(DND_NODE, t.type); e.dataTransfer.effectAllowed = "copy"; }}
            onClick={() => add(t)}
            title="Drag onto the canvas, or click to add"
          >
            <span className="type-title">{t.title}</span>
            <Signature takes={t.takes} gives={t.gives} />
            <span className="type-desc">{HINT[t.type] ?? firstSentence(t.description)}</span>
            {PRICE_HINT[t.type] && <span className="type-price">{PRICE_HINT[t.type]}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

const firstSentence = (s: string) => s.split(/(?<=\.)\s/)[0] ?? s;

/** One plain line per node for the library; the chips above it already say what goes in and out. */
const HINT: Record<string, string> = {
  "image.generate": "A new picture from a description. Reference photos keep a character or product the same.",
  "video.generate": "A clip from a description, or a still brought to life. Can include sound and speech.",
  "video.avatar": "A photo that says exactly your script, with lip sync.",
  "audio.speech": "A voiceover that says exactly your text, in a voice you pick.",
  "audio.music": "A background track from a description.",
  "media.fit": "Crop, resize or pad to an exact size.",
  "media.adjust": "Brightness, contrast, saturation and tone curves.",
  "media.text": "A headline or caption burned into an image or clip.",
};

function Assets() {
  const s = useStudio();
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const visual = s.assets.filter((a) => a.kind !== "audio");
  const audio = s.assets.filter((a) => a.kind === "audio");

  const upload = async (files: File[]) => {
    if (!files.length) return;
    const ok = await s.act(() => api.upload(files));
    if (ok) { s.refreshAssets(); s.notify(`Added ${ok.map((a) => a.path.replace("assets/", "")).join(", ")}`); }
  };
  const addAsset = (a: Asset) => {
    const id = newNodeId(s.project, idBaseFor("media.load", a.path));
    void s.act(() => api.addNode(s.project.name, { id, type: "media.load", params: { path: a.path }, position: s.nextPosition() }))
      .then((ok) => { if (ok) { s.refresh(); s.select({ kind: "node", id }); } });
  };

  return (
    <section
      className={`assets ${dragOver ? "drag-over" : ""}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); void upload([...e.dataTransfer.files]); }}
    >
      <div className="side-heading-row">
        <h3 className="side-heading">Your media</h3>
        <button type="button" className="btn ghost small" onClick={() => fileRef.current?.click()}>Upload</button>
        <input ref={fileRef} type="file" multiple hidden accept="image/*,video/*,audio/*" onChange={(e) => void upload([...(e.target.files ?? [])])} />
      </div>
      {visual.length ? (
        <ul className="asset-grid">
          {visual.map((a) => (
            <li key={a.path}>
              <button
                type="button"
                className="asset"
                draggable
                onDragStart={(e) => { e.dataTransfer.setData(DND_ASSET, a.path); e.dataTransfer.effectAllowed = "copy"; }}
                onClick={() => addAsset(a)}
                title={`${a.path} (${a.width}×${a.height}). Drag onto the canvas, or click to add.`}
              >
                <img src={thumbUrl(a.path, 160)} alt="" loading="lazy" />
                <span>{a.path.replace("assets/", "")}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">Drop photos, videos or sound here to use them.</p>
      )}
      {audio.length > 0 && (
        <ul className="audio-list">
          {audio.map((a) => (
            <li key={a.path}>
              <button
                type="button"
                className="audio-asset"
                draggable
                onDragStart={(e) => { e.dataTransfer.setData(DND_ASSET, a.path); e.dataTransfer.effectAllowed = "copy"; }}
                onClick={() => addAsset(a)}
                title={`${a.path}. Drag onto the canvas, or click to add.`}
              >
                <span aria-hidden="true">♪</span> {a.path.replace("assets/", "")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TemplatesTab() {
  const s = useStudio();
  const [picking, setPicking] = useState<Template | null>(null);
  const images = s.assets.filter((a) => a.kind === "image");

  const apply = async (t: Template, asset: string) => {
    setPicking(null);
    const last = await addChain(s, t.build(s.project, asset), s.nextPosition());
    if (last) s.select({ kind: "node", id: last });
  };

  return (
    <ul className="type-list">
      {TEMPLATES.map((t) => (
        <li key={t.id}>
          <button type="button" className="type-item cat-generate" onClick={() => setPicking(picking?.id === t.id ? null : t)} aria-expanded={picking?.id === t.id}>
            <span className="type-title">{t.title}</span>
            <span className="type-desc">{t.description}</span>
          </button>
          {picking?.id === t.id && (
            <div className="template-pick">
              <p className="hint">Pick a photo to start from.</p>
              {images.length ? (
                <ul className="asset-grid">
                  {images.map((a) => (
                    <li key={a.path}>
                      <button type="button" className="asset" onClick={() => void apply(t, a.path)}>
                        <img src={thumbUrl(a.path, 160)} alt="" loading="lazy" />
                        <span>{a.path.replace("assets/", "")}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="hint">Upload a photo in the Nodes tab first.</p>}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
