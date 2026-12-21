import type { DataKind, Sig } from "./api";

const PLURAL: Record<DataKind, string> = { image: "images", video: "videos", audio: "sounds", model: "3D models", text: "texts" };
/** The words people use: the Sound lane, a video "with sound". */
const NAME: Record<DataKind, string> = { image: "image", video: "video", audio: "sound", model: "3D model", text: "text" };

/** 12px glyph per data kind, drawn with the current text color. */
export function KindIcon({ kind }: { kind: DataKind }) {
  const common = { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", stroke: "currentColor", strokeWidth: 1.2, "aria-hidden": true } as const;
  switch (kind) {
    case "image":
      return <svg {...common}><rect x="1.2" y="2" width="9.6" height="8" rx="1.4" /><path d="M1.6 8.6l2.7-2.7 2 2 1.5-1.5 2.6 2.6" strokeLinejoin="round" /><circle cx="8" cy="4.6" r="0.8" fill="currentColor" stroke="none" /></svg>;
    case "video":
      return <svg {...common}><rect x="1.2" y="2" width="9.6" height="8" rx="1.4" /><path d="M5 4.3v3.4L7.9 6z" fill="currentColor" strokeLinejoin="round" /></svg>;
    case "audio":
      return <svg {...common} strokeLinecap="round"><path d="M2 5v2M4.3 3.2v5.6M6.6 1.8v8.4M8.9 3.8v4.4M11 5.2v1.6" /></svg>;
    case "model":
      return <svg {...common} strokeLinejoin="round"><path d="M6 1.4l4.3 2.4v4.6L6 10.8 1.7 8.4V3.8z" /><path d="M1.9 3.9L6 6.2l4.1-2.3M6 6.2v4.4" /></svg>;
    case "text":
      return <svg {...common} strokeLinecap="round"><path d="M2.4 2.6h7.2M6 2.6v7" /></svg>;
  }
}

/** One or several kinds as a labeled chip: "image", "2 images", "image or video". */
function Chip({ item, count }: { item: DataKind | DataKind[]; count: number }) {
  if (Array.isArray(item)) {
    return (
      <span className="sig-chip" title="One of these">
        {item.map((k, i) => (
          <span key={k} className="sig-alt">{i > 0 && <span className="sig-op">or</span>}<KindIcon kind={k} />{NAME[k]}</span>
        ))}
      </span>
    );
  }
  return <span className={`sig-chip kind-${item}`}><KindIcon kind={item} />{count > 1 ? `${count} ${PLURAL[item]}` : NAME[item]}</span>;
}

function side(list: Sig) {
  // collapse repeats of the same kind into one chip with a count
  const out: { item: DataKind | DataKind[]; count: number }[] = [];
  for (const item of list) {
    const same = !Array.isArray(item) && out.find((o) => o.item === item);
    if (same) same.count++;
    else out.push({ item, count: 1 });
  }
  return out.map((o, i) => (
    <span key={i} className="sig-part">{i > 0 && <span className="sig-op">+</span>}<Chip item={o.item} count={o.count} /></span>
  ));
}

const words = (list: Sig) => list.map((x) => (Array.isArray(x) ? x.map((k) => NAME[k]).join(" or ") : NAME[x])).join(" plus ");

/** "image + text → video + audio": what a node takes and what it gives. */
export function Signature({ takes, gives }: { takes: Sig; gives: Sig | "same" }) {
  const out = gives === "same" ? null : gives;
  const label = `${takes.length ? `Takes ${words(takes)}` : "Takes nothing"}, gives ${out ? words(out) : "the same kind"}`;
  return (
    <span className="sig" role="img" aria-label={label}>
      {takes.length > 0 && <span className="sig-side">{side(takes)}<span className="sig-arrow" aria-hidden="true">→</span></span>}
      <span className="sig-side">{out ? side(out) : <span className="sig-chip">same</span>}</span>
    </span>
  );
}
