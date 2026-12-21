import { useRef, useState } from "react";
import { api, thumbUrl, type Asset, type Group, type Kind } from "./api";
import { LibraryTab } from "./LibraryTab";
import { KindIcon } from "./Sig";
import { addNode, useStudio } from "./studio";

export const DND_NODE = "application/x-studio-node";
export const DND_ASSET = "application/x-studio-asset";

/** What you can add, named by what goes in and what comes out. */
const ITEMS: { group: Group; title: string; type: string; hint: string; price?: string; gives: Kind; wire: boolean }[] = [
  { group: "image", title: "Text → Image", type: "image.generate", gives: "image", wire: false, hint: "A new picture from your description.", price: "from 1¢" },
  { group: "image", title: "Image → Image", type: "image.generate", gives: "image", wire: true, hint: "Change a picture, or put the same person or product in a new scene.", price: "from 1¢" },
  { group: "image", title: "Describe image", type: "image.describe", gives: "text", wire: true, hint: "Writes down a picture's style, or everything in it, as words another node can use.", price: "under 1¢" },
  { group: "video", title: "Image → Video", type: "video.generate", gives: "video", wire: true, hint: "Bring a still picture to life.", price: "from 3¢ a second" },
  { group: "video", title: "Text → Video", type: "video.generate", gives: "video", wire: false, hint: "A clip straight from your description.", price: "from 3¢ a second" },
  { group: "video", title: "Recast", type: "video.recast", gives: "video", wire: true, hint: "Swap the people in a video for the people in your photos, keeping the moves, camera and sound.", price: "about 30¢ a second" },
  { group: "3d", title: "Image → 3D", type: "model.generate", gives: "model", wire: true, hint: "A 3D model of the thing or person in a picture. Connect more sides for a better back.", price: "about 60¢ (30 Meshy credits)" },
  { group: "3d", title: "3D → Image", type: "model.view", gives: "image", wire: true, hint: "A 3D model from the front, a side or the back, to use as a picture." },
  { group: "video", title: "Talking photo", type: "video.avatar", gives: "video", wire: true, hint: "A photo of a person says exactly your script.", price: "about 5¢ a second" },
  { group: "sound", title: "Voiceover", type: "audio.speech", gives: "audio", wire: false, hint: "A voice reads your text.", price: "under 1¢ a sentence" },
  { group: "sound", title: "Music", type: "audio.music", gives: "audio", wire: false, hint: "A background track from a description.", price: "about 4¢" },
  { group: "tools", title: "Crop & resize", type: "media.fit", gives: "image", wire: true, hint: "Make it vertical, square or wide." },
  { group: "tools", title: "Adjust colors", type: "media.adjust", gives: "image", wire: true, hint: "Brightness, warmth, tint and color looks (LUTs)." },
  { group: "tools", title: "Film & VHS look", type: "media.film", gives: "image", wire: true, hint: "Film grain, glow, flicker, or an old VHS tape." },
  { group: "tools", title: "Match colors", type: "media.match", gives: "image", wire: true, hint: "Make the colors look like a reference: a frame of the film you are copying." },
  { group: "tools", title: "Add text", type: "media.text", gives: "image", wire: true, hint: "A headline burned into the picture." },
  { group: "tools", title: "Grab frame", type: "video.frame", gives: "image", wire: true, hint: "A still from a video, to start the next clip where this one ends." },
];
const GROUPS: { id: Group; label: string }[] = [
  { id: "image", label: "Image" }, { id: "video", label: "Video" }, { id: "3d", label: "3D" }, { id: "sound", label: "Sound" }, { id: "tools", label: "Free tools" },
];

export function Library({ open, onToggle }: { open: boolean; onToggle(): void }) {
  const [tab, setTab] = useState<"nodes" | "media" | "library">("nodes");
  if (!open) {
    return (
      <nav className="library closed" aria-label="Library">
        <button type="button" className="icon-btn" onClick={onToggle} aria-label="Show the library" title="Show the library">+</button>
      </nav>
    );
  }
  return (
    <nav className="library" aria-label="Library">
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "nodes"} className={tab === "nodes" ? "tab active" : "tab"} onClick={() => setTab("nodes")}>Add</button>
        <button type="button" role="tab" aria-selected={tab === "media"} className={tab === "media" ? "tab active" : "tab"} onClick={() => setTab("media")}>Your media</button>
        <button type="button" role="tab" aria-selected={tab === "library"} className={tab === "library" ? "tab active" : "tab"} onClick={() => setTab("library")}>Library</button>
        <button type="button" className="icon-btn tabs-end" onClick={onToggle} aria-label="Hide the library" title="Hide">‹</button>
      </div>
      <div className="library-body">{tab === "nodes" ? <Nodes /> : tab === "media" ? <Assets /> : <LibraryTab />}</div>
    </nav>
  );
}

function Nodes() {
  const s = useStudio();
  return (
    <>
      {GROUPS.map((g) => (
        <section key={g.id} aria-label={g.label}>
          <h3 className="side-heading">{g.label}</h3>
          <ul className="type-list">
            {ITEMS.filter((t) => t.group === g.id && s.types[t.type]).map((t) => (
              <li key={t.title}>
                <button
                  type="button" className="type-item" draggable
                  onDragStart={(e) => { e.dataTransfer.setData(DND_NODE, t.type); e.dataTransfer.effectAllowed = "copy"; }}
                  onClick={() => void addNode(s, t.type, { wire: t.wire })}
                  title="Click to add it to the open canvas, or drag it where you want it"
                >
                  <span className={`kind-dot k-${t.gives}`} aria-hidden="true"><KindIcon kind={t.gives} /></span>
                  <span className="type-text">
                    <span className="type-title">{t.title}</span>
                    <span className="type-desc">{t.hint}</span>
                    {t.price && <span className="type-price">{t.price}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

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
  const add = (a: Asset) => void addNode(s, "media.load", { params: { path: a.path }, wire: false });
  const drag = (a: Asset) => (e: React.DragEvent) => { e.dataTransfer.setData(DND_ASSET, a.path); e.dataTransfer.effectAllowed = "copy"; };

  return (
    <section
      className={`assets ${dragOver ? "drag-over" : ""}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); void upload([...e.dataTransfer.files]); }}
    >
      <button type="button" className="btn wide" onClick={() => fileRef.current?.click()}>Upload photos, videos or sound</button>
      <input ref={fileRef} type="file" multiple hidden accept="image/*,video/*,audio/*,.glb,model/gltf-binary" onChange={(e) => void upload([...(e.target.files ?? [])])} />
      {visual.length ? (
        <ul className="asset-grid">
          {visual.map((a) => (
            <li key={a.path}>
              <button type="button" className="asset" draggable onDragStart={drag(a)} onClick={() => add(a)}
                title={`${a.path.replace("assets/", "")} (${a.kind === "model" ? "3D model" : `${a.width}×${a.height}`}). Click to add it to the open canvas, or drag it onto the canvas or the timeline.`}>
                {a.kind === "model"
                  ? <span className="asset-model k-model" aria-label="3D model"><KindIcon kind="model" /></span>
                  : <img src={thumbUrl(a.path, 160)} alt="" loading="lazy" />}
                <span>{a.path.replace("assets/", "")}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="hint">Files you upload show up here. You can also drop them straight onto the canvas.</p>}
      {audio.length > 0 && (
        <ul className="audio-list">
          {audio.map((a) => (
            <li key={a.path}>
              <button type="button" className="audio-asset" draggable onDragStart={drag(a)} onClick={() => add(a)} title={a.path.replace("assets/", "")}>
                <span aria-hidden="true">♪</span> {a.path.replace("assets/", "")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
