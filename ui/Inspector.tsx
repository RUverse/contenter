import { useEffect, useRef, useState } from "react";
import { FILM_BARS, FILM_CONTROLS, FILM_CONTROL_INFO, FILM_PRESETS, resolveFilm, type FilmControl, type FilmPreset } from "../src/core/looks";
import {
  MOTIONS, TRANSITIONS, api, mediaUrl, money, secs, type Clip, type JsonSchema, type Lut, type Overlay, type ProjectNode, type Sound, type TextItem,
} from "./api";
import { FullPrompt, SaveAsCharacter, libraryChanged } from "./libraryForms";
import { LookInspector, SaveAsField } from "./LookInspector";
import { ModelSelect, PromptBox, RunButton, StaleNote, useNodeDraft } from "./nodeform";
import { Signature } from "./Sig";
import {
  DESCRIBE_WHAT, FORMATS, TEXT_FIELD, canEditPicture, capabilityOptions, consumersOf, editsOf, nodeName, nodeWords, outputKind, replaceTargets, retryPatch, sceneTitle, soundLabel, useStudio,
} from "./studio";
import { removeSelected, splitAtPlayhead } from "./Timeline";
import { Takes } from "./Takes";
import { EditPictureButton } from "./EditImage";

export function Inspector() {
  const s = useStudio();
  const sel = s.selection;
  let body: React.ReactNode = <p className="hint">Select a node or something on the timeline to change its settings.</p>;
  if (sel?.kind === "node") {
    const node = s.project.nodes.find((n) => n.id === sel.id);
    if (node) body = <NodeInspector key={node.id} node={node} />;
  } else if (sel?.kind === "clip") body = <ClipInspector key={sel.id} id={sel.id} />;
  else if (sel?.kind === "overlay") body = <OverlayInspector key={sel.id} id={sel.id} />;
  else if (sel?.kind === "text") body = <TextInspector key={`t${sel.index}`} index={sel.index} />;
  else if (sel?.kind === "sound") body = <SoundInspector key={sel.id} id={sel.id} />;
  else if (sel?.kind === "music") body = <MusicInspector />;
  else if (sel?.kind === "look") body = <LookInspector />;
  return <section className="inspector" aria-label="Settings">{body}</section>;
}

// ------------------------------------------------------------ small fields

/** Number input that commits on blur / Enter (not per keystroke). Empty = unset (null). */
export function NumberField(props: { label: string; value: unknown; onCommit(v: number | null): void; step?: number; min?: number; max?: number; suffix?: string }) {
  const [v, setV] = useState(props.value === undefined || props.value === null ? "" : String(props.value));
  useEffect(() => setV(props.value === undefined || props.value === null ? "" : String(props.value)), [props.value]);
  const commit = () => {
    const next = v.trim() === "" ? null : Number(v);
    if (next !== null && Number.isNaN(next)) return;
    if (next !== (props.value ?? null)) props.onCommit(next);
  };
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      <span className="field-input-wrap">
        <input type="number" inputMode="decimal" value={v} step={props.step ?? "any"} min={props.min} max={props.max}
          onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
        {props.suffix && <span className="suffix">{props.suffix}</span>}
      </span>
    </label>
  );
}

export function SelectField(props: {
  label: string; value: unknown; options: (string | number)[]; labels?: Record<string, string>; onChange(v: string | null): void;
  /** Label of the "nothing chosen" option; false = no such option. */
  none?: string | false; wide?: boolean;
}) {
  const value = props.value === undefined || props.value === null ? "" : String(props.value);
  const opts = props.options.map(String);
  if (value && !opts.includes(value)) opts.unshift(value);
  return (
    <label className={props.wide ? "field wide" : "field"}>
      <span className="field-label">{props.label}</span>
      <select value={value} onChange={(e) => props.onChange(e.target.value === "" ? null : e.target.value)}>
        {props.none !== false && <option value="">{props.none ?? "Default"}</option>}
        {opts.map((o) => <option key={o} value={o}>{props.labels?.[o] ?? o}</option>)}
      </select>
    </label>
  );
}

function TextAreaField(props: { label: string; value: unknown; onCommit(v: string): void; rows?: number; placeholder?: string }) {
  const [v, setV] = useState(String(props.value ?? ""));
  useEffect(() => setV(String(props.value ?? "")), [props.value]);
  return (
    <label className="field wide">
      <span className="field-label">{props.label}</span>
      <textarea rows={props.rows ?? 4} value={v} placeholder={props.placeholder}
        onChange={(e) => setV(e.target.value)} onBlur={() => v !== String(props.value ?? "") && props.onCommit(v)} />
    </label>
  );
}

function Slider(props: { label: string; value: number; min: number; max: number; step: number; show: string; onCommit(v: number): void; wide?: boolean }) {
  return (
    <label className={props.wide ? "field wide" : "field"}>
      <span className="field-label">{props.label} <span className="num">{props.show}</span></span>
      <input type="range" min={props.min} max={props.max} step={props.step} defaultValue={props.value} key={props.value}
        onPointerUp={(e) => props.onCommit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => props.onCommit(Number((e.target as HTMLInputElement).value))} />
    </label>
  );
}

/** Settings by the name a person would use. */
const LABELS: Record<string, string> = {
  aspect_ratio: "Shape", duration: "Length", resolution: "Quality", generate_audio: "Make sound and speech too (costs more)",
  motion_prompt: "Body language", instructions: "How to say it", speed: "Speaking speed", voice: "Voice", mode: "Fill or fit",
  anchor: "Keep which part", background: "Background color", brightness: "Brightness", contrast: "Contrast",
  saturation: "Color strength", gamma: "Midtones", curves: "Look", at: "Which frame", time: "At second",
  fit_frames: "Crop the start image to the clip's shape", width: "Width", height: "Height", seed: "Seed", take: "Version",
  warmth: "Warmth", tint: "Tint", lut_strength: "LUT strength", preset: "Style", bars: "Black bars",
  strength: "Strength", save_as: "Save the look as", what: "What to describe",
  texture: "Paint it with the pictures' colors", pbr: "Material maps for realistic light (metal, roughness, bumps)", detail: "Shape detail",
  pose: "Pose (for characters you will animate)", polycount: "About this many faces", texture_prompt: "Paint the surface from words instead", view: "Side",
  ...Object.fromEntries(FILM_CONTROLS.map((k) => [k, FILM_CONTROL_INFO[k].label])),
};
export const VALUE_LABELS: Record<string, Record<string, string>> = {
  mode: { cover: "Fill the frame (crops)", contain: "Fit inside (adds bars)" },
  at: { last: "The last frame", first: "The first frame", time: "A moment I pick" },
  duration: {},
  preset: Object.fromEntries(Object.entries(FILM_PRESETS).map(([id, p]) => [id, p.title])),
  what: DESCRIBE_WHAT,
  detail: { standard: "Standard", "2k": "Ultra 2K (+5 credits)", "4k": "Ultra 4K (+5 credits)" },
  pose: { "a-pose": "A pose (arms down at an angle)", "t-pose": "T pose (arms out)" },
  view: { front: "Front", right: "Right", back: "Back", left: "Left" },
  bars: { none: "None", "1.85:1": "1.85:1 (wide film)", "2.39:1": "2.39:1 (scope)", "4:3": "4:3 (old TV, bars at the sides)" },
};
const signed = (v: number) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2));
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Pick a color look file (LUT): the built-in ones and yours, or upload a .cube. */
function LutField({ value, onChange }: { value: unknown; onChange(v: string | null): void }) {
  const s = useStudio();
  const [luts, setLuts] = useState<Lut[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let alive = true;
    api.luts().then((l) => alive && setLuts(l)).catch(() => {});
    return () => { alive = false; };
  }, []);
  const upload = async (files: FileList | null) => {
    const file = files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    const saved = await s.act(() => api.uploadLut(file));
    if (!saved) return;
    setLuts(await api.luts().catch(() => luts));
    onChange(saved.path);
  };
  return (
    <>
      <SelectField wide label="Look file (LUT)" value={value} none="No LUT" options={luts.map((l) => l.path)}
        labels={Object.fromEntries(luts.map((l) => [l.path, l.builtIn ? l.name : `${l.name} (yours)`]))} onChange={onChange} />
      <div className="field wide">
        <button type="button" className="btn ghost small" onClick={() => fileRef.current?.click()}>Upload a .cube LUT</button>
        <input ref={fileRef} type="file" hidden accept=".cube,.3dl" onChange={(e) => void upload(e.target.files)} />
      </div>
    </>
  );
}
export const label = (key: string) => LABELS[key] ?? (key.charAt(0).toUpperCase() + key.slice(1)).replace(/_/g, " ");

/**
 * The settings of Adjust colors, Film & VHS and Match colors that have their own controls
 * (sliders, the LUT picker, style presets), shared by those nodes and the look of the whole
 * video. undefined: the setting uses the plain field.
 */
export function lookField(
  type: string, key: string, schema: JsonSchema, draft: Record<string, unknown>,
  set: (patch: Record<string, unknown>) => void, node?: ProjectNode,
): React.ReactNode | undefined {
  const value = draft[key];
  if (type === "media.adjust") {
    if (key === "lut") return <LutField key={key} value={value} onChange={(v) => set({ lut: v, ...(v ? {} : { lut_strength: null }) })} />;
    if (key === "warmth" || key === "tint") {
      const v = Number(value ?? 0);
      return <Slider key={key} label={label(key)} show={signed(v)} value={v} min={-1} max={1} step={0.05} onCommit={(x) => set({ [key]: x === 0 ? null : x })} />;
    }
    if (key === "lut_strength") {
      const v = Number(value ?? 1);
      return <Slider key={key} label={label(key)} show={pct(v)} value={v} min={0} max={1} step={0.05} onCommit={(x) => set({ [key]: x === 1 ? null : x })} />;
    }
  }
  if (type === "media.film") {
    if (key === "preset") {
      // a new style starts from its own values: drop the tweaks made to the old one
      return <SelectField key={key} label={label(key)} value={value ?? "35mm"} none={false} options={schema.enum ?? []} labels={VALUE_LABELS.preset}
        onChange={(v) => set({ preset: v, ...Object.fromEntries(FILM_CONTROLS.map((k) => [k, null])) })} />;
    }
    if ((FILM_CONTROLS as readonly string[]).includes(key)) {
      const v = resolveFilm(draft as { preset?: FilmPreset })[key as FilmControl];
      const own = draft[key] !== undefined && draft[key] !== null;
      return <Slider key={key} label={label(key)} show={`${pct(v)}${own ? "" : " (style)"}`} value={v} min={0} max={1} step={0.05} onCommit={(x) => set({ [key]: x })} />;
    }
    if (key === "bars") return <SelectField key={key} label={label(key)} value={value ?? "none"} none={false} options={[...FILM_BARS]} labels={VALUE_LABELS.bars} onChange={(v) => set({ bars: v === "none" ? null : v })} />;
  }
  if (type === "media.match") {
    if (key === "strength") {
      const v = Number(value ?? 1);
      return <Slider key={key} wide label={label(key)} show={pct(v)} value={v} min={0} max={1} step={0.05} onCommit={(x) => set({ strength: x === 1 ? null : x })} />;
    }
    if (key === "save_as") return <SaveAsField key={key} label={label(key)} value={value} onCommit={(v) => set({ save_as: v })} node={node} />;
  }
  return undefined;
}

// ------------------------------------------------------------ node

function NodeInspector({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const def = s.types[node.type];
  const form = useNodeDraft(node);
  const { draft, set } = form;
  const projectName = s.project.name;

  if (!def) return <p className="hint">Unknown node type {node.type}.</p>;
  const props = def.params.properties ?? {};
  const vm = node.type === "video.generate" ? s.videoModels.find((m) => m.id === draft.model) : undefined;
  const im = node.type === "image.generate" ? s.imageModels.find((m) => m.id === draft.model) : undefined;
  const textKey = TEXT_FIELD[node.type]?.key;
  const isTextNode = node.type === "media.text";

  const advanced = new Set(["seed", "take", "size", "voice_id", "fit_frames", "crop", "gamma", "anchor", "background", "strokeWidth", "maxWidth", "y", "polycount", "texture_prompt", "pbr"]);
  const hidden = new Set(["model", "expects", "label", "path", "size", ...(textKey ? [textKey] : [])]);
  if (isTextNode) for (const k of Object.keys(props)) hidden.add(k);
  if (node.type === "media.fit") { hidden.add("width"); hidden.add("height"); }
  if (node.type === "video.generate" && vm && !vm.audio) hidden.add("generate_audio");
  if (node.type === "image.generate" && im && !im.seed) hidden.add("seed");
  if (node.type === "video.frame" && draft.at !== "time") hidden.add("time");
  if (node.type === "media.adjust" && !draft.lut) hidden.add("lut_strength");
  // no menu of chat models: the id is typed, and left empty for the default
  if (node.type === "image.describe") { hidden.delete("model"); advanced.add("model"); }

  const field = (key: string, schema: JsonSchema) => {
    const value = draft[key];
    const opts = capabilityOptions(s, node, draft, key);
    const numeric = schema.type === "number" || schema.type === "integer";
    const look = lookField(node.type, key, schema, draft, set, node);
    if (look) return look;
    if (opts) {
      const labels = key === "duration" ? Object.fromEntries(opts.map((o) => [String(o), `${o} seconds`])) : undefined;
      return <SelectField key={key} label={label(key)} value={value} options={opts} labels={labels} onChange={(v) => set({ [key]: v === null ? null : numeric ? Number(v) : v })} />;
    }
    if (schema.enum) return <SelectField key={key} label={label(key)} value={value} options={schema.enum} labels={VALUE_LABELS[key] ?? Object.fromEntries(schema.enum.map((o) => [o, o.replace(/_/g, " ")]))} onChange={(v) => set({ [key]: v })} />;
    if (numeric) {
      return <NumberField key={key} label={label(key)} value={value} min={schema.minimum} max={schema.maximum} step={schema.type === "integer" ? 1 : 0.1} onCommit={(v) => set({ [key]: v })} />;
    }
    if (schema.type === "boolean") {
      return (
        <label key={key} className="field check wide">
          <input type="checkbox" checked={key === "fit_frames" ? value !== false : !!value} onChange={(e) => set({ [key]: e.target.checked })} />
          <span>{label(key)}</span>
        </label>
      );
    }
    if (schema.type === "object" && key === "crop") {
      const c = (value ?? {}) as Record<string, number>;
      return (
        <fieldset key={key} className="field wide crop">
          <legend className="field-label">Cut out a region first (pixels of the original)</legend>
          {([["x", "Left"], ["y", "Top"], ["w", "Width"], ["h", "Height"]] as const).map(([k, name]) => (
            <NumberField key={k} label={name} value={c[k]} step={1} min={0} onCommit={(v) => {
              const next = { ...c, [k]: v ?? 0 };
              set({ crop: next.w && next.h ? next : null });
            }} />
          ))}
          {value ? <button type="button" className="btn ghost small" onClick={() => set({ crop: null })}>Remove</button> : null}
        </fieldset>
      );
    }
    return (
      <label key={key} className={key === "motion_prompt" || key === "instructions" ? "field wide" : "field"}>
        <span className="field-label">{label(key)}</span>
        <input type="text" value={String(value ?? "")} onChange={(e) => set({ [key]: e.target.value || null }, 600)} onBlur={() => void form.flush()} />
      </label>
    );
  };

  const out = node.output;
  const others = s.project.nodes.filter((n) => n.id !== node.id);
  const main = Object.entries(props).filter(([k]) => !hidden.has(k) && !advanced.has(k));
  const extra = Object.entries(props).filter(([k]) => !hidden.has(k) && advanced.has(k));
  const imageAssets = s.assets;

  return (
    <div className="node-inspector">
      <header className={`insp-head k-${node.kind ?? "none"}`}>
        <h2>{node.type === "media.load" ? String(node.params.label ?? def.title) : node.title}</h2>
        <span className="insp-id" title="This node's id, as your AI agent sees it">{node.id}</span>
      </header>
      <p className="hint">{def.hint}{node.scene ? ` On the canvas of ${sceneTitle(s.project, node.scene)}.` : " Shared: any clip can use it."}</p>
      <Signature takes={node.takes} gives={node.gives} />

      {out && (
        <dl className="facts">
          <div><dt>Result</dt><dd className="num">{out.kind === "text" ? `${(out.text ?? "").split(/\s+/).filter(Boolean).length} words` : out.kind === "audio" ? `${secs(out.duration ?? 0)} of sound` : out.kind === "model" ? "3D model (.glb)" : `${out.width}×${out.height}${out.duration ? `, ${secs(out.duration)}` : ""}${out.audio ? ", with sound" : ""}`}</dd></div>
          {out.stats?.cost ? <div><dt>Cost</dt><dd className="num cost">{money(out.stats.cost)}</dd></div> : null}
          {out.stats?.seconds && def.paid ? <div><dt>Took</dt><dd className="num">{secs(out.stats.seconds)}</dd></div> : null}
          <div><dt>File</dt><dd>{out.kind === "model"
            ? <a href={mediaUrl(out.file)} download={`${node.id}.glb`} title="For Blender, Unity, Unreal, a game engine or a web page">Download .glb</a>
            : <a href={mediaUrl(out.file)} target="_blank" rel="noreferrer">Open</a>}</dd></div>
        </dl>
      )}

      {node.kind === "text" && <Words node={node} />}

      {!out && node.previous && <StaleNote node={node} />}

      {(node.type !== "media.load" || editsOf(node.params).length > 0) && (
        <div className="run-row">
          {node.status === "ready" ? (
            <>
              <span className="up-to-date">Up to date</span>
              {(def.paid || editsOf(node.params).length > 0) && (
                <button type="button" className="btn ghost small" onClick={() => set(retryPatch(draft))}
                  title={editsOf(node.params).length ? "The last edit again, a new try" : "Same settings, a new try"}>Try again</button>
              )}
            </>
          ) : <RunButton node={node} />}
        </div>
      )}

      {node.kind === "image" && (
        <div className="edit-row">
          <EditPictureButton node={node} />
          <span className="hint" hidden={!canEditPicture(node)}>
            {editsOf(node.params).length
              ? `Edited ${editsOf(node.params).length === 1 ? "once" : `${editsOf(node.params).length} times`}. Every version is kept.`
              : "Mark parts of it and say what to change."}
          </span>
        </div>
      )}

      {def.paid && node.kind !== "text" && <Takes node={node} />}

      <UsedBy node={node} />
      <SaveAsCharacter node={node} />

      <div className="fields">
        {"model" in props && hidden.has("model") && (
          <label className="field wide">
            <span className="field-label">Model</span>
            <ModelSelect node={node} form={form} />
          </label>
        )}
        {textKey && <div className="field wide"><PromptBox node={node} form={form} rows={isTextNode ? 3 : 6} labelled /></div>}
        {textKey && <FullPrompt text={String(draft[textKey] ?? "")} />}
        {Object.entries(def.inputs).filter(([name, spec]) => spec.into && node.inputs[name]).map(([name]) => {
          const from = s.project.nodes.find((n) => n.id === node.inputs[name]);
          const words = from && nodeWords(from);
          return (
            <p key={name} className="hint field wide added-words">
              Added to the end when it runs, from <button type="button" className="link-btn" onClick={() => from && s.select({ kind: "node", id: from.id })}>{from ? nodeName(from) : node.inputs[name]}</button>
              {words ? <>: <span className="added-words-text">{words}</span></> : " (not written yet: it is made first)."}
            </p>
          );
        })}
        {isTextNode && <TextStyleFields t={draft as Partial<TextItem>} update={(patch) => set(patch)} />}
        {node.type === "media.load" && (
          <SelectField wide label="File" value={draft.path || null} none="Choose a file" options={imageAssets.filter((a) => !draft.expects || a.kind === draft.expects).map((a) => a.path)}
            labels={Object.fromEntries(imageAssets.map((a) => [a.path, a.path.replace("assets/", "")]))} onChange={(v) => set({ path: v ?? "" })} />
        )}
        {node.type === "media.fit" && (
          <div className="field wide">
            <span className="field-label">Shape</span>
            <div className="preset-row">
              {FORMATS.map((f) => (
                <button key={f.id} type="button" className={`btn small ${draft.width === f.width && draft.height === f.height ? "active" : "ghost"}`}
                  onClick={() => set({ width: f.width, height: f.height })} title={`${f.width}×${f.height}`}>{f.label} {f.id}</button>
              ))}
            </div>
            <div className="fields inner">
              <NumberField label="Width" suffix="px" value={draft.width} step={2} min={2} onCommit={(v) => v && set({ width: Math.round(v / 2) * 2 })} />
              <NumberField label="Height" suffix="px" value={draft.height} step={2} min={2} onCommit={(v) => v && set({ height: Math.round(v / 2) * 2 })} />
            </div>
          </div>
        )}
        {main.map(([k, sch]) => field(k, sch))}
        {extra.length > 0 && (
          <details className="advanced">
            <summary>More settings</summary>
            {extra.map(([k, sch]) => field(k, sch))}
          </details>
        )}
      </div>

      {Object.keys(def.inputs).length > 0 && (
        <div className="fields">
          <h3 className="side-heading">Connected to</h3>
          {Object.entries(def.inputs).map(([name, spec]) => {
            const want = Array.isArray(spec.kind) ? spec.kind : [spec.kind];
            const candidates = others.filter((o) => { const k = outputKind(s.project, o.id); return !k || want.includes(k); });
            return (
              <SelectField key={name} label={spec.label} value={node.inputs[name]} none="Nothing"
                options={candidates.map((c) => c.id)}
                onChange={(v) => void s.act(() => api.updateNode(projectName, node.id, { inputs: { [name]: v } })).then(s.refresh)} />
            );
          })}
          <ReplaceOffers node={node} />
        </div>
      )}

      <div className="danger-row">
        <button type="button" className="btn ghost small danger" onClick={async () => {
          if (await s.act(() => api.removeNode(projectName, node.id))) { s.select(null); s.refresh(); }
        }}>Delete node</button>
      </div>
    </div>
  );
}

/** The words a text node made: read them, copy them, or keep them as a style for other projects. */
function Words({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const [naming, setNaming] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const words = nodeWords(node);
  if (!words) return <p className="hint">Nothing written yet. Connect a picture and press Generate.</p>;
  const copy = () => void navigator.clipboard.writeText(words).then(() => s.notify("Copied."), () => s.notify("Couldn't copy. Select the text and copy it by hand.", "error"));
  const save = async () => {
    if (!title.trim()) return;
    setBusy(true);
    const item = await s.act(() => api.saveLibrary({ kind: "style", title: title.trim(), text: words }));
    setBusy(false);
    if (!item) return;
    libraryChanged();
    setNaming(false);
    setTitle("");
    s.notify(`Saved “${item.title}” to your library. Write ${item.token} in any prompt to use it.`);
  };
  return (
    <div className="words">
      <p className={node.output ? "words-text" : "words-text is-stale"}>{words}</p>
      {naming ? (
        <div className="words-save">
          <input type="text" value={title} placeholder="Name the style" aria-label="Name the style" autoFocus maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void save(); if (e.key === "Escape") setNaming(false); }} />
          <button type="button" className="btn small primary" disabled={busy || !title.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
          <button type="button" className="btn small ghost" onClick={() => setNaming(false)}>Cancel</button>
        </div>
      ) : (
        <div className="words-tools">
          <button type="button" className="link-btn" onClick={copy}>Copy</button>
          <button type="button" className="link-btn" onClick={() => setNaming(true)}
            title="Keeps these words in your library, to use in any prompt of any project">Save as a style</button>
        </div>
      )}
      <p className="hint">Connect this node to the “Text to add” input of an image or video node: these words go at the end of that prompt.</p>
    </div>
  );
}

/** Puts node `to` wherever node `from` is used, in every clip, and says what happened. */
function useReplaceEverywhere() {
  const s = useStudio();
  return async (from: string, to: string) => {
    const r = await s.act(() => api.replaceEverywhere(s.project.name, from, to));
    if (!r) return;
    const n = r.rewired.length + r.shown.length;
    s.notify(`Replaced in ${n} ${n === 1 ? "place" : "places"}. What is made from it is out of date now: generate it again to see the change. Undo with ⌘Z.`);
    s.refresh();
  };
}

/** Which nodes, on which clips, take this node: the reach of a change to it. */
function UsedBy({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const replace = useReplaceEverywhere();
  const takers = consumersOf(s.project, node.id);
  const shownBy = [...s.project.timeline.clips, ...(s.project.timeline.overlays ?? [])].filter((c) => c.node === node.id);
  if (!takers.length) return null;
  const where = (n: ProjectNode) => (n.scene ? sceneTitle(s.project, n.scene) : "shared");
  const canvases = new Set(takers.map((t) => t.node.scene ?? ""));
  // nodes that could stand in for this one: the same kind, and something would actually be rewired
  const stand = s.project.nodes.filter((n) => n.id !== node.id && n.kind === node.kind && replaceTargets(s.project, node.id, n.id).length > 0);
  return (
    <div className="used-by">
      <h3 className="side-heading">Used by</h3>
      <ul>
        {takers.map(({ node: t, input }) => (
          <li key={`${t.id}.${input}`}>
            <button type="button" className="link-btn" onClick={() => s.select({ kind: "node", id: t.id })}>{nodeName(t)}</button>
            <span className="muted"> on {where(t)}</span>
          </li>
        ))}
      </ul>
      {(canvases.size > 1 || shownBy.length > 0) && (
        <p className="hint">
          A change here reaches all of them: they go out of date together and can be updated in one go from the top bar.
          To change it for one clip only, add a node after it on that clip's canvas instead.
        </p>
      )}
      {stand.length > 0 && (
        <SelectField wide label="Replace it everywhere with" value={null} none="Choose a node" options={stand.map((n) => n.id)}
          labels={Object.fromEntries(stand.map((n) => [n.id, `${nodeName(n)} (${n.id}, ${where(n)})`]))}
          onChange={(v) => v && void replace(node.id, v)} />
      )}
    </div>
  );
}

/** For a node made from something that other nodes also use: put this node in its place for them too. */
function ReplaceOffers({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const replace = useReplaceEverywhere();
  const offers = [...new Set(Object.values(node.inputs))].flatMap((src) => {
    const from = s.project.nodes.find((n) => n.id === src);
    if (!from || !node.kind || from.kind !== node.kind) return [];
    const others = replaceTargets(s.project, src, node.id);
    return others.length ? [{ from, others }] : [];
  });
  if (!offers.length) return null;
  return (
    <>
      {offers.map(({ from, others }) => (
        <p key={from.id} className="hint field wide replace-offer">
          {from.type === "media.load" ? nodeName(from) : `${from.title} “${from.id}”`} also feeds{" "}
          {others.length === 1 ? "another node" : `${others.length} other nodes`}, on{" "}
          {[...new Set(others.map((o) => (o.scene ? sceneTitle(s.project, o.scene) : "shared nodes")))].join(", ")}.{" "}
          <button type="button" className="link-btn" onClick={() => void replace(from.id, node.id)}
            title={`Every node that takes ${nodeName(from)} takes this node instead. One step to undo.`}>
            Use this node there instead
          </button>
        </p>
      ))}
    </>
  );
}

// ------------------------------------------------------------ timeline items

function useTimelineSave() {
  const s = useStudio();
  return (patch: Parameters<typeof api.setTimeline>[1]) =>
    s.act(() => api.setTimeline(s.project.name, patch)).then((r) => { s.refresh(); return r; });
}

const TRANSITION_NAMES: Record<string, string> = {
  crossfade: "Crossfade", "fade-black": "Dip to black", "fade-white": "Dip to white", "slide-left": "Slide in from the right",
  "slide-up": "Slide up", "wipe-left": "Wipe", zoom: "Zoom in", blur: "Blur",
};
const MOTION_NAMES: Record<string, string> = {
  "zoom-in": "Slow zoom in", "zoom-out": "Slow zoom out", "pan-left": "Drift left", "pan-right": "Drift right", "pan-up": "Drift up", "pan-down": "Drift down",
};

function ClipInspector({ id }: { id: string }) {
  const s = useStudio();
  const save = useTimelineSave();
  const clips = s.project.timeline.clips;
  const index = clips.findIndex((c) => c.id === id);
  const clip = clips[index];
  if (!clip) return <p className="hint">That clip is no longer on the timeline.</p>;
  const l = s.project.layout.clips.find((c) => c.id === id);
  const node = clip.node ? s.project.nodes.find((n) => n.id === clip.node) : undefined;
  const isVideo = l?.kind === "video";
  const full = l?.full;
  const update = (patch: Partial<Record<keyof Clip, unknown>>) => {
    const next: Record<string, unknown> = { ...clip };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined || v === "") delete next[k]; else next[k] = v; }
    return save({ clips: clips.map((c, i) => (i === index ? (next as unknown as Clip) : c)) });
  };
  const move = (dir: -1 | 1) => {
    const next = clips.slice();
    const [c] = next.splice(index, 1);
    next.splice(index + dir, 0, c!);
    void save({ clips: next.map((x, k) => (k === 0 && x.transition ? { ...x, transition: undefined } : x)) });
  };
  const speed = clip.speed ?? 1;
  return (
    <div className="node-inspector">
      <header className="insp-head k-clip">
        <h2>{clip.title || `Clip ${index + 1}`}</h2>
        <span className="insp-id num">{index + 1} of {clips.length}{l ? `, ${secs(l.len)}` : ""}</span>
      </header>
      {!clip.node && <p className="hint">This clip is empty. Its canvas is open above: pick what it should show there.</p>}
      {node && <p className="hint">Shows the result of <button type="button" className="link-btn" onClick={() => s.select({ kind: "node", id: node.id })}>{node.title} ({node.id})</button>.</p>}
      {node && isVideo && (
        <p className="hint">
          {node.gives.includes("audio") || node.output?.audio
            ? "It plays its own sound, which moves with it. To show something else while it keeps talking, add that on the Overlay lane instead of cutting this clip."
            : "This video is silent. Add a voiceover on the Sound lane, or music."}
        </p>
      )}
      <div className="fields">
        <label className="field wide">
          <span className="field-label">Name</span>
          <input type="text" defaultValue={clip.title ?? ""} key={clip.title ?? ""} placeholder={`Clip ${index + 1}`}
            onBlur={(e) => e.target.value !== (clip.title ?? "") && void update({ title: e.target.value.trim() || null })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
        </label>
        {isVideo ? (
          <>
            <NumberField label="Start at" suffix="s" value={clip.in ?? 0} min={0} max={full} step={0.1} onCommit={(v) => void update({ in: v || null })} />
            <NumberField label="End at" suffix="s" value={clip.out ?? (full ? Number(full.toFixed(2)) : undefined)} min={0} max={full} step={0.1}
              onCommit={(v) => void update({ out: v === null || (full && v >= full) ? null : v })} />
            <Slider wide label="Speed" show={`${speed}×`} value={speed} min={0.25} max={4} step={0.25} onCommit={(v) => void update({ speed: v === 1 ? null : v })} />
            {node && (node.gives.includes("audio") || node.output?.audio) && (
              <Slider wide label="Its own sound" show={`${Math.round((clip.volume ?? 1) * 100)}%`} value={clip.volume ?? 1} min={0} max={2} step={0.05} onCommit={(v) => void update({ volume: v === 1 ? null : v })} />
            )}
          </>
        ) : (
          <>
            <NumberField label="Show for" suffix="s" value={clip.duration ?? 3} min={0.3} step={0.1} onCommit={(v) => void update({ duration: v })} />
            {l?.kind === "image" && <SelectField label="Camera move" value={clip.motion} none="Still" options={[...MOTIONS]} labels={MOTION_NAMES} onChange={(v) => void update({ motion: v })} />}
          </>
        )}
        {index > 0 && (
          <>
            <SelectField label="Comes in with" value={clip.transition?.type} none="A hard cut" options={[...TRANSITIONS]} labels={TRANSITION_NAMES}
              onChange={(v) => void update({ transition: v ? { type: v, duration: clip.transition?.duration } : null })} />
            {clip.transition && <NumberField label="Over" suffix="s" value={clip.transition.duration ?? 0.5} min={0.1} max={2} step={0.1}
              onCommit={(v) => void update({ transition: { type: clip.transition!.type, ...(v ? { duration: v } : {}) } })} />}
          </>
        )}
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small" disabled={index === 0} onClick={() => move(-1)}>Move earlier</button>
        <button type="button" className="btn ghost small" disabled={index === clips.length - 1} onClick={() => move(1)}>Move later</button>
        <button type="button" className="btn ghost small" onClick={() => void splitAtPlayhead(s)} title="Cut it in two at the playhead (S)">Split at playhead</button>
        <button type="button" className="btn ghost small danger" onClick={() => void removeSelected(s)}>Delete clip</button>
      </div>
    </div>
  );
}

function OverlayInspector({ id }: { id: string }) {
  const s = useStudio();
  const save = useTimelineSave();
  const list = s.project.timeline.overlays ?? [];
  const index = list.findIndex((o) => o.id === id);
  const o = list[index];
  if (!o) return <p className="hint">That overlay is no longer on the timeline.</p>;
  const l = s.project.layout.overlays.find((x) => x.id === id);
  const node = o.node ? s.project.nodes.find((n) => n.id === o.node) : undefined;
  const isVideo = l?.kind === "video";
  const full = l?.full;
  const update = (patch: Partial<Record<keyof Overlay, unknown>>) => {
    const next: Record<string, unknown> = { ...o };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined || v === "") delete next[k]; else next[k] = v; }
    return save({ overlays: list.map((x, i) => (i === index ? (next as unknown as Overlay) : x)) });
  };
  const speed = o.speed ?? 1;
  const hasSound = !!node && (node.gives.includes("audio") || !!node.output?.audio);
  return (
    <div className="node-inspector">
      <header className="insp-head k-clip">
        <h2>{o.title || `Overlay ${index + 1}`}</h2>
        <span className="insp-id num">{l ? secs(l.len) : ""}</span>
      </header>
      <p className="hint">
        Covers the main video from {secs(o.start)}{l ? ` to ${secs(o.start + l.len)}` : ""}. The main video's sound keeps playing under it.
        {node ? <> Shows <button type="button" className="link-btn" onClick={() => s.select({ kind: "node", id: node.id })}>{node.title} ({node.id})</button>.</> : " It is empty: pick what it shows on its canvas above."}
      </p>
      <div className="fields">
        <label className="field wide">
          <span className="field-label">Name</span>
          <input type="text" defaultValue={o.title ?? ""} key={o.title ?? ""} placeholder={`Overlay ${index + 1}`}
            onBlur={(e) => e.target.value !== (o.title ?? "") && void update({ title: e.target.value.trim() || null })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
        </label>
        <NumberField label="Appears at" suffix="s" value={o.start} min={0} step={0.1} onCommit={(v) => void update({ start: v ?? 0 })} />
        {isVideo ? (
          <>
            <NumberField label="From second" suffix="s" value={o.in ?? 0} min={0} max={full} step={0.1} onCommit={(v) => void update({ in: v || null })} />
            <NumberField label="To second" suffix="s" value={o.out ?? (full ? Number(full.toFixed(2)) : undefined)} min={0} max={full} step={0.1}
              onCommit={(v) => void update({ out: v === null || (full && v >= full) ? null : v })} />
            <Slider label="Speed" show={`${speed}×`} value={speed} min={0.25} max={4} step={0.25} onCommit={(v) => void update({ speed: v === 1 ? null : v })} />
            {hasSound && <Slider wide label="Its own sound (off by default)" show={`${Math.round((o.volume ?? 0) * 100)}%`} value={o.volume ?? 0} min={0} max={2} step={0.05} onCommit={(v) => void update({ volume: v || null })} />}
          </>
        ) : (
          <>
            <NumberField label="Show for" suffix="s" value={o.duration ?? 3} min={0.3} step={0.1} onCommit={(v) => void update({ duration: v })} />
            {l?.kind === "image" && <SelectField label="Camera move" value={o.motion} none="Still" options={[...MOTIONS]} labels={MOTION_NAMES} onChange={(v) => void update({ motion: v })} />}
          </>
        )}
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small danger" onClick={() => void removeSelected(s)}>Delete overlay</button>
      </div>
    </div>
  );
}

const FONTS = ["Avenir Next", "Helvetica Neue", "SF Pro", "Arial Black", "Impact", "Futura", "Georgia", "Didot"];

/** Look of a piece of text: shared by timeline texts and the "Add text" node. null clears a setting. */
function TextStyleFields({ t, update }: { t: Partial<TextItem>; update(patch: Partial<Record<keyof TextItem, unknown>>): void }) {
  return (
    <>
      <SelectField label="Where" value={t.position} none={false} options={["top", "center", "bottom"]} labels={{ top: "Top", center: "Middle", bottom: "Bottom" }} onChange={(v) => update({ position: v })} />
      <NumberField label="Size" value={t.size ?? 76} min={8} step={2} onCommit={(v) => update({ size: v })} />
      <SelectField label="Font" value={t.font} none="Avenir Next" options={FONTS.slice(1)} onChange={(v) => update({ font: v })} />
      <SelectField label="Weight" value={t.weight} none="Extra bold" options={[400, 500, 600, 700, 900]} labels={{ 400: "Regular", 500: "Medium", 600: "Semibold", 700: "Bold", 900: "Black" }} onChange={(v) => update({ weight: v === null ? null : Number(v) })} />
      <SelectField label="Align" value={t.align} none="Centered" options={["left", "right"]} labels={{ left: "Left", right: "Right" }} onChange={(v) => update({ align: v })} />
      <label className="field"><span className="field-label">Color</span><input type="color" value={t.color ?? "#ffffff"} onChange={(e) => update({ color: e.target.value })} /></label>
      <label className="field check"><input type="checkbox" checked={t.stroke !== "none"} onChange={(e) => update({ stroke: e.target.checked ? null : "none" })} /><span>Outline</span></label>
      <label className="field check"><input type="checkbox" checked={!!t.box} onChange={(e) => update({ box: e.target.checked ? "#000000b3" : null, stroke: e.target.checked ? "none" : null })} /><span>Dark box behind</span></label>
    </>
  );
}

function TextInspector({ index }: { index: number }) {
  const s = useStudio();
  const save = useTimelineSave();
  const texts = s.project.timeline.texts;
  const t = texts[index];
  if (!t) return <p className="hint">That text is no longer on the timeline.</p>;
  const update = (patch: Partial<Record<keyof TextItem, unknown>>) => {
    const next: Record<string, unknown> = { ...t };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined || v === "") delete next[k]; else next[k] = v; }
    return save({ texts: texts.map((x, i) => (i === index ? (next as unknown as TextItem) : x)) });
  };
  return (
    <div className="node-inspector">
      <header className="insp-head k-text"><h2>Text on screen</h2><span className="insp-id num">{secs(t.end - t.start)}</span></header>
      <div className="fields">
        <TextAreaField label="Text" value={t.text} rows={3} onCommit={(v) => v.trim() && void update({ text: v })} />
        <NumberField label="Appears at" suffix="s" value={t.start} min={0} step={0.1} onCommit={(v) => void update({ start: v ?? 0 })} />
        <NumberField label="Gone at" suffix="s" value={t.end} min={0.1} step={0.1} onCommit={(v) => v !== null && void update({ end: v })} />
        <TextStyleFields t={t} update={(patch) => void update(patch)} />
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small danger" onClick={() => void removeSelected(s)}>Delete text</button>
      </div>
    </div>
  );
}

function SoundInspector({ id }: { id: string }) {
  const s = useStudio();
  const save = useTimelineSave();
  const sounds = s.project.timeline.audio ?? [];
  const sound = sounds.find((a) => a.id === id);
  if (!sound) return <p className="hint">That sound is no longer on the timeline.</p>;
  const node = s.project.nodes.find((n) => n.id === sound.node);
  const full = node?.output?.duration;
  const update = (patch: Partial<Record<keyof Sound, number | null>>) => {
    const next: Record<string, unknown> = { ...sound };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) delete next[k]; else next[k] = v; }
    return save({ audio: sounds.map((x) => (x.id === id ? (next as unknown as Sound) : x)) });
  };
  return (
    <div className="node-inspector">
      <header className="insp-head k-audio"><h2>{soundLabel(s.project, sound)}</h2>
        <button type="button" className="insp-id link" onClick={() => s.select({ kind: "node", id: sound.node })}>{node?.title ?? sound.node}</button>
      </header>
      <p className="hint">
        A separate sound. It starts at {secs(sound.start)} and plays whatever picture is on screen; moving clips does not move it.
      </p>
      {(() => {
        const twin = s.project.timeline.clips.find((c) => c.node === sound.node && (c.volume ?? 1) > 0);
        return twin ? (
          <p className="field-error">
            {twin.title ?? "A clip"} on the Video lane shows the same node and already plays this sound. You will hear it twice: delete this, or turn that clip's own sound off.
          </p>
        ) : null;
      })()}
      <div className="fields">
        <NumberField label="Starts at" suffix="s" value={sound.start} min={0} step={0.1} onCommit={(v) => void update({ start: v ?? 0 })} />
        <Slider label="Volume" show={`${Math.round((sound.volume ?? 1) * 100)}%`} value={sound.volume ?? 1} min={0} max={2} step={0.05} onCommit={(v) => void update({ volume: v })} />
        <NumberField label="Skip the first" suffix="s" value={sound.in} min={0} max={full} step={0.1} onCommit={(v) => void update({ in: v || null })} />
        <NumberField label="Stop at" suffix="s" value={sound.out ?? (full ? Number(full.toFixed(2)) : undefined)} min={0} max={full} step={0.1}
          onCommit={(v) => void update({ out: v === null || (full && v >= full) ? null : v })} />
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small danger" onClick={() => void removeSelected(s)}>Delete sound</button>
      </div>
    </div>
  );
}

function MusicInspector() {
  const s = useStudio();
  const save = useTimelineSave();
  const m = s.project.timeline.music;
  const files = s.assets.filter((a) => a.kind === "audio");
  const nodes = s.project.nodes.filter((n) => n.kind === "audio" && n.type !== "media.load");
  // one list for both sources: generated music nodes first, then uploaded files
  const options = [...nodes.map((n) => `node:${n.id}`), ...files.map((a) => `file:${a.path}`)];
  const labels = Object.fromEntries([
    ...nodes.map((n) => [`node:${n.id}`, `${n.title} (${n.id}${n.status === "ready" ? "" : ", not made yet"})`]),
    ...files.map((a) => [`file:${a.path}`, a.path.replace("assets/", "")]),
  ]);
  const current = m?.node ? `node:${m.node}` : m?.path ? `file:${m.path}` : undefined;
  const update = (patch: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...(m ?? {}) };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) delete next[k]; else next[k] = v; }
    return save({ music: next.path || next.node ? (next as never) : null });
  };
  return (
    <div className="node-inspector">
      <header className="insp-head k-audio"><h2>Music</h2>
        {m?.node && <button type="button" className="insp-id link" onClick={() => s.select({ kind: "node", id: m.node! })}>{m.node}</button>}
      </header>
      <div className="fields">
        <SelectField wide label="Track" value={current} none="Choose a track" options={options} labels={labels}
          onChange={(v) => v && void update(v.startsWith("node:") ? { node: v.slice(5), path: null } : { path: v.slice(5), node: null })} />
        {m && (
          <>
            <Slider wide label="Volume" show={`${Math.round((m.volume ?? 0.8) * 100)}%`} value={m.volume ?? 0.8} min={0} max={2} step={0.05} onCommit={(v) => void update({ volume: v })} />
            <label className="field check wide">
              <input type="checkbox" checked={m.duck ?? true} onChange={(e) => void update({ duck: e.target.checked ? null : false })} />
              <span>Turn the music down while someone is talking (a clip's own sound, or the Sound lane)</span>
            </label>
            <NumberField label="Start the song at" suffix="s" value={m.offset} min={0} step={0.5} onCommit={(v) => void update({ offset: v })} />
            <NumberField label="Fade in" suffix="s" value={m.fadeIn ?? 0.3} min={0} step={0.1} onCommit={(v) => void update({ fadeIn: v })} />
            <NumberField label="Fade out" suffix="s" value={m.fadeOut ?? 1} min={0} step={0.1} onCommit={(v) => void update({ fadeOut: v })} />
          </>
        )}
      </div>
      {m && (
        <div className="button-row">
          <button type="button" className="btn ghost small danger" onClick={() => void removeSelected(s)}>Remove music</button>
        </div>
      )}
    </div>
  );
}
