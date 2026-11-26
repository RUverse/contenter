import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Project } from "./api";
import { useStudio } from "./studio";

/** Node settings that hold words (prompts, scripts, on-screen text), offered as fields to fill in. */
const WORD_SETTINGS = ["prompt", "text", "script", "instructions", "motion_prompt"];
/** Settings that name a file, a model or a voice: never turned into fields (matches the server). */
const NOT_WORDS = new Set(["path", "lut", "model", "voice", "voice_id", "font"]);

interface Field { key: number; label: string; text: string; multiline: boolean }

/** Every piece of writing in the project that could become a field, with where it is. */
function projectTexts(p: Project): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  const sb = p.storyboard;
  if (sb) {
    out.push({ where: "Storyboard: the idea", text: sb.brief });
    if (sb.script) out.push({ where: "Storyboard: script", text: sb.script });
    sb.shots.forEach((x, i) => {
      out.push({ where: `Shot ${i + 1} (${x.id}): what we see`, text: x.seen });
      if (x.said) out.push({ where: `Shot ${i + 1} (${x.id}): what is said`, text: x.said });
      if (x.onScreen) out.push({ where: `Shot ${i + 1} (${x.id}): on screen`, text: x.onScreen });
    });
  }
  for (const n of p.nodes) {
    for (const k of WORD_SETTINGS) {
      const v = n.params[k];
      if (typeof v === "string" && v.trim()) out.push({ where: `${n.title} “${n.id}”: ${k.replace(/_/g, " ")}`, text: v });
    }
  }
  p.timeline.texts.forEach((t, i) => out.push({ where: `Text ${i + 1} on the video`, text: t.text }));
  [...p.timeline.clips, ...(p.timeline.overlays ?? [])].forEach((c) => { if (c.title) out.push({ where: `Clip “${c.id}”: title`, text: c.title }); });
  const seen = new Set<string>();
  return out.filter((x) => x.text.trim() && !seen.has(x.text) && seen.add(x.text));
}

/** All the words a field can replace, as the server sees them. */
function allWords(p: Project): string[] {
  const words: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") words.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!NOT_WORDS.has(k)) walk(x);
  };
  p.nodes.forEach((n) => walk(n.params));
  const sb = p.storyboard;
  if (sb) words.push(sb.brief, sb.script ?? "", ...sb.shots.flatMap((x) => [x.seen, x.said ?? "", x.onScreen ?? ""]));
  words.push(...p.timeline.texts.map((t) => t.text), ...[...p.timeline.clips, ...(p.timeline.overlays ?? [])].map((c) => c.title ?? ""));
  return words;
}

const count = (words: string[], text: string) => {
  const t = text.trim();
  if (t.length < 2) return 0;
  return words.reduce((n, w) => n + w.split(t).length - 1, 0);
};

const shortLabel = (where: string) => where.replace(/^Shot (\d+) \(([^)]+)\).*$/, "Shot $1").replace(/^.*“([^”]+)”.*$/, "$1").replace(/^Storyboard: /, "").slice(0, 40);

/**
 * Saves the project as a workflow to start new projects from. Fields are the words someone fills in
 * when they start one: pick an exact piece of the project's text (a shot's description, a product
 * name) and every place it appears becomes that field, with this project's words as the default.
 */
export function SaveWorkflowDialog({ onClose }: { onClose(): void }) {
  const s = useStudio();
  const p = s.project;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.storyboard?.brief.split("\n")[0]?.slice(0, 240) ?? "");
  const [fields, setFields] = useState<Field[]>([]);
  const [busy, setBusy] = useState(false);
  const nextKey = useRef(1);
  const texts = useMemo(() => projectTexts(p), [p]);
  const words = useMemo(() => allWords(p), [p]);

  const add = (label = "", text = "") => {
    setFields((f) => [...f, { key: nextKey.current++, label, text, multiline: text.includes("\n") || text.length > 80 }]);
  };
  const change = (key: number, patch: Partial<Field>) => setFields((f) => f.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const places = fields.map((f) => count(words, f.text));
  const ready = title.trim() && !busy && fields.every((f, i) => f.label.trim() && places[i]! > 0);

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    const r = await s.act(() => api.saveWorkflow(p.name, {
      title, description,
      fields: fields.map((f) => ({ label: f.label, text: f.text, multiline: f.multiline })),
    }));
    setBusy(false);
    if (!r) return;
    s.notify(`Saved “${r.title}” as a workflow${r.fields.length ? ` with ${r.fields.length} ${r.fields.length === 1 ? "field" : "fields"} to fill in` : ""}. Start new projects from it on the home screen.`);
    onClose();
  };

  return (
    <dialog ref={dialog} className="dialog save-wf" onClose={onClose} onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h2>Save as a workflow</h2>
        <p className="muted">A workflow is this project to start new ones from: its nodes, timeline and storyboard. Your media become slots to fill in. Approvals are not kept.</p>
        <label className="field">
          <span className="field-label">Name</span>
          <input type="text" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">What it makes</span>
          <textarea rows={2} value={description} placeholder="Three uncanny vignettes in the style of an 1980s dark fantasy film." onChange={(e) => setDescription(e.target.value)} />
        </label>

        <div className="field">
          <span className="field-label">Fields to fill in</span>
          <span className="hint">
            Words that change from one video to the next, like each shot's description or a product name. Pick the exact words from
            this project: they are replaced everywhere they appear, and kept as the example.
          </span>
          {fields.map((f, i) => (
            <div key={f.key} className="wf-field">
              <div className="wf-field-row">
                <input type="text" aria-label={`Field ${i + 1} name`} placeholder="Name, e.g. Vignette 1" value={f.label} onChange={(e) => change(f.key, { label: e.target.value })} />
                <label className="field check">
                  <input type="checkbox" checked={f.multiline} onChange={(e) => change(f.key, { multiline: e.target.checked })} />
                  <span>Several lines</span>
                </label>
                <button type="button" className="icon-btn" aria-label={`Remove field ${i + 1}`} onClick={() => setFields((x) => x.filter((y) => y.key !== f.key))}>×</button>
              </div>
              <textarea rows={f.multiline ? 3 : 1} aria-label={`Field ${i + 1}: the words it replaces`} value={f.text}
                placeholder="Paste the exact words from the project"
                onChange={(e) => change(f.key, { text: e.target.value })} />
              <span className={`hint ${f.text.trim() && !places[i] ? "field-error" : ""}`}>
                {!f.text.trim() ? "Paste the exact words from the project, or add the field from the list below."
                  : places[i] ? `Found in ${places[i]} ${places[i] === 1 ? "place" : "places"}.`
                  : "Not found in the project. Copy the words exactly as they appear."}
              </span>
            </div>
          ))}
          <div className="button-row">
            {texts.length > 0 && (
              <select className="wf-pick" value="" aria-label="Add a field from the project's text"
                onChange={(e) => { const t = texts[Number(e.target.value)]; if (t) add(shortLabel(t.where), t.text); }}>
                <option value="">Add a field from…</option>
                {texts.map((t, i) => <option key={i} value={i}>{t.where}: {t.text.slice(0, 50)}{t.text.length > 50 ? "…" : ""}</option>)}
              </select>
            )}
            <button type="button" className="btn small ghost" onClick={() => add()}>Add an empty field</button>
          </div>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!ready}>Save workflow</button>
        </div>
      </form>
    </dialog>
  );
}
