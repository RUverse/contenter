import { useEffect, useState } from "react";
import { api, type JsonSchema, type Look, type ProjectNode } from "./api";
import { NumberField, SelectField, VALUE_LABELS, label, lookField } from "./Inspector";
import { sceneTitle, upstreamOf, useStudio } from "./studio";

type Part = "adjust" | "film";
/** The node whose settings each part of the look has. */
const NODE_TYPE: Record<Part, string> = { adjust: "media.adjust", film: "media.film" };

/**
 * The look of the whole video: the settings of Adjust colors and Film & VHS look, applied to the
 * whole picture when the video is put together, under the texts.
 */
export function LookInspector() {
  const s = useStudio();
  const look: Look = s.project.timeline.look ?? {};
  const save = (next: Look) => {
    const adjust = next.adjust && Object.keys(next.adjust).length ? next.adjust : undefined;
    const clean = adjust || next.film ? { ...(adjust ? { adjust } : {}), ...(next.film ? { film: next.film } : {}) } : null;
    return s.act(() => api.setTimeline(s.project.name, { look: clean })).then(s.refresh);
  };

  const fields = (part: Part) => {
    const props = s.types[NODE_TYPE[part]]?.params.properties ?? {};
    const draft = look[part] ?? {};
    const set = (patch: Record<string, unknown>) => {
      const next: Record<string, unknown> = { ...draft };
      for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined || v === "") delete next[k]; else next[k] = v; }
      void save({ ...look, [part]: next });
    };
    const field = ([key, schema]: [string, JsonSchema]) =>
      lookField(NODE_TYPE[part], key, schema, draft, set) ?? <PlainField key={key} name={key} schema={schema} value={draft[key]} set={set} />;
    const shown = Object.entries(props).filter(([k]) => !(part === "adjust" && k === "lut_strength" && !draft.lut));
    const advanced = new Set(["gamma"]);
    const extra = shown.filter(([k]) => advanced.has(k));
    return (
      <div className="fields">
        {shown.filter(([k]) => !advanced.has(k)).map(field)}
        {extra.length > 0 && (
          <details className="advanced">
            <summary>More settings</summary>
            {extra.map(field)}
          </details>
        )}
      </div>
    );
  };

  return (
    <div className="node-inspector look-inspector">
      <header className="insp-head k-look"><h2>Look of the whole video</h2></header>
      <p className="hint">
        Colors and film texture for everything at once: every clip, transition and overlay. Texts stay clean on top.
        The player shows it as you change it. Free.
      </p>
      <p className="hint">
        To copy the colors of a film, add <em>Match colors</em> to a frame of one clip, with a frame of the film as its reference,
        and save its look. It then shows up under Look file.
      </p>

      <h3 className="side-heading">Colors</h3>
      {fields("adjust")}

      <h3 className="side-heading">Film & VHS</h3>
      <label className="field check wide">
        <input type="checkbox" checked={!!look.film} onChange={(e) => void save({ ...look, film: e.target.checked ? { preset: "35mm" } : undefined })} />
        <span>Film grain, glow and softness, or a VHS tape look</span>
      </label>
      {look.film && fields("film")}

      {(look.adjust || look.film) && (
        <div className="button-row">
          <button type="button" className="btn ghost small danger" onClick={() => void save({})}>Remove the look</button>
        </div>
      )}
    </div>
  );
}

/** A setting without a control of its own: a list to pick from, or a number. */
function PlainField({ name, schema, value, set }: { name: string; schema: JsonSchema; value: unknown; set(patch: Record<string, unknown>): void }) {
  if (schema.enum) {
    return <SelectField label={label(name)} value={value} options={schema.enum} labels={VALUE_LABELS[name] ?? Object.fromEntries(schema.enum.map((o) => [o, o.replace(/_/g, " ")]))} onChange={(v) => set({ [name]: v })} />;
  }
  return <NumberField label={label(name)} value={value} min={schema.minimum} max={schema.maximum} step={0.1} onCommit={(v) => set({ [name]: v })} />;
}

/**
 * The name Match colors saves its look under. Saved on Enter or when leaving the field, so a
 * half-typed name never becomes a file.
 */
export function SaveAsField({ label: title, value, onCommit, node }: { label: string; value: unknown; onCommit(v: string | null): void; node?: ProjectNode }) {
  const s = useStudio();
  const saved = typeof value === "string" ? value : "";
  const [v, setV] = useState(saved);
  useEffect(() => setV(saved), [saved]);
  const commit = () => {
    const next = v.trim();
    if (next !== saved) onCommit(next || null);
  };
  const ready = !!saved && node?.status === "ready" && node.params.save_as === saved;
  const useForWholeVideo = async () => {
    const look = s.project.timeline.look ?? {};
    const ok = await s.act(() => api.setTimeline(s.project.name, { look: { ...look, adjust: { ...look.adjust, lut: `assets/luts/${saved}.cube` } } }));
    if (!ok) return;
    s.refresh();
    s.select({ kind: "look" });
    // a clip made from this node already has the look: with the whole video's look on top it gets it twice
    const twice = node && [...s.project.timeline.clips, ...(s.project.timeline.overlays ?? [])]
      .filter((c) => c.node && upstreamOf(s.project, c.node).has(node.id));
    if (twice?.length) {
      s.notify(`${twice.map((c) => sceneTitle(s.project, c.id)).join(", ")} already ${twice.length === 1 ? "has" : "have"} this look from Match colors, so now ${twice.length === 1 ? "it gets" : "they get"} it twice. Point ${twice.length === 1 ? "it" : "them"} at the video before Match colors, or turn its strength down.`);
    }
  };
  return (
    <>
      <label className="field wide">
        <span className="field-label">{title}</span>
        <input type="text" value={v} maxLength={60} placeholder="e.g. 80s film"
          onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
      </label>
      <p className="hint look-note">
        {saved ? (
          <>
            Saved to your looks as “{saved}”, at full strength: pick it under Look file in Adjust colors, or in the look of the
            whole video.{" "}
            {ready && <button type="button" className="link-btn" onClick={() => void useForWholeVideo()}>Use it for the whole video</button>}
          </>
        ) : "Give it a name to keep this look and use it on other clips, or on the whole video."}
      </p>
    </>
  );
}
