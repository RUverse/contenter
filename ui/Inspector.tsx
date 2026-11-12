import { useCallback, useEffect, useRef, useState } from "react";
import {
  api, mediaUrl, money, secs, type Clip, type Estimate, type ImageModel, type JsonSchema, type ProjectNode, type Sound,
  type SpeechModel, type TextItem, type VideoModel,
} from "./api";
import { ConfirmSpend } from "./ConfirmSpend";
import { Signature } from "./Sig";
import { outputKind, useStudio } from "./studio";

export function Inspector() {
  const s = useStudio();
  const sel = s.selection;
  let body: React.ReactNode = <p className="hint">Select a node or a timeline item to edit it.</p>;
  if (sel?.kind === "node") {
    const node = s.project.nodes.find((n) => n.id === sel.id);
    if (node) body = <NodeInspector key={node.id} node={node} />;
  } else if (sel?.kind === "clip") body = <ClipInspector key={`c${sel.index}`} index={sel.index} />;
  else if (sel?.kind === "text") body = <TextInspector key={`t${sel.index}`} index={sel.index} />;
  else if (sel?.kind === "sound") body = <SoundInspector key={`s${sel.index}`} index={sel.index} />;
  else if (sel?.kind === "music") body = <MusicInspector />;
  return <section className="inspector" aria-label="Settings">{body}</section>;
}

// ------------------------------------------------------------ small fields

/** Number input that commits on blur / Enter (not per keystroke). Empty = unset (null). */
function NumberField(props: { label: string; value: unknown; onCommit(v: number | null): void; step?: number; min?: number; max?: number; suffix?: string }) {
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

function SelectField(props: { label: string; value: unknown; options: (string | number)[]; labels?: Record<string, string>; onChange(v: string | null): void; allowDefault?: boolean }) {
  const value = props.value === undefined || props.value === null ? "" : String(props.value);
  const opts = props.options.map(String);
  if (value && !opts.includes(value)) opts.unshift(value);
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      <select value={value} onChange={(e) => props.onChange(e.target.value === "" ? null : e.target.value)}>
        {(props.allowDefault ?? true) && <option value="">Default</option>}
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

const label = (key: string) => (key.charAt(0).toUpperCase() + key.slice(1)).replace(/_/g, " ");
const closest = (list: number[], v: number) => list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
const videoPrice = (m: VideoModel) => {
  const p = m.usd_per_second_no_audio;
  if (typeof p === "string") return "token priced";
  const min = Math.min(...Object.values(p));
  return Number.isFinite(min) ? `from ${money(min)}/s` : "";
};

/** When the model changes, move dependent settings onto values the new model supports. */
function coerceForModel(type: string, params: Record<string, unknown>, vm?: VideoModel, im?: ImageModel, sm?: SpeechModel): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const fix = (key: string, allowed: (string | number)[] | null | undefined, prefer?: string | number) => {
    if (!allowed?.length || params[key] === undefined) return;
    if (allowed.map(String).includes(String(params[key]))) return;
    patch[key] = typeof params[key] === "number" && typeof allowed[0] === "number"
      ? closest(allowed as number[], params[key] as number)
      : prefer !== undefined && allowed.map(String).includes(String(prefer)) ? prefer : allowed[0];
  };
  if (type === "video.generate" && vm) {
    fix("duration", vm.durations);
    fix("resolution", vm.resolutions, "720p");
    fix("aspect_ratio", vm.aspect_ratios, "9:16");
    if (!vm.audio && params.generate_audio !== undefined) patch.generate_audio = null;
    if (params.size !== undefined) patch.size = null;
  }
  if (type === "audio.speech" && sm) {
    // voices are per model: keep the name if the new model has it, otherwise take its first voice
    if (sm.voices.length ? !sm.voices.includes(String(params.voice)) : params.voice !== undefined) patch.voice = sm.voices[0] ?? null;
  }
  if (type === "image.generate" && im) {
    fix("aspect_ratio", im.aspect_ratios, "9:16");
    fix("resolution", im.resolutions, "1K");
    if (!im.seed && params.seed !== undefined) patch.seed = null;
  }
  return patch;
}

// ------------------------------------------------------------ node

function NodeInspector({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const def = s.types[node.type];
  const [draft, setDraft] = useState<Record<string, unknown>>(node.params);
  const pending = useRef<Record<string, unknown>>({});
  const timer = useRef<Timer | undefined>(undefined);
  const paramsKey = JSON.stringify(node.params);
  const inputsKey = JSON.stringify(node.inputs);
  const projectName = s.project.name;

  useEffect(() => { if (!Object.keys(pending.current).length) setDraft(node.params); }, [paramsKey]);

  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    const patch = pending.current;
    pending.current = {};
    if (!Object.keys(patch).length) return;
    const ok = await s.act(() => api.updateNode(projectName, node.id, { params: patch }));
    if (ok === undefined) setDraft(node.params);
    s.refresh();
  }, [projectName, node.id, paramsKey, s.act, s.refresh]);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => { void flushRef.current(); }, []);

  const set = (patch: Record<string, unknown>, delay = 0) => {
    setDraft((d) => {
      const next = { ...d };
      for (const [k, v] of Object.entries(patch)) { if (v === null) delete next[k]; else next[k] = v; }
      return next;
    });
    Object.assign(pending.current, patch);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flushRef.current(), delay);
  };

  const [est, setEst] = useState<Estimate | null>(null);
  const [estError, setEstError] = useState<string | null>(null);
  useEffect(() => {
    if (node.type === "media.load") return;
    let alive = true;
    api.estimate(projectName, [node.id])
      .then((e) => { if (alive) { setEst(e); setEstError(null); } })
      .catch((e) => { if (alive) { setEst(null); setEstError(e instanceof Error ? e.message : String(e)); } });
    return () => { alive = false; };
  }, [projectName, node.id, paramsKey, inputsKey, node.status]);

  if (!def) return <p className="hint">Unknown node type {node.type}.</p>;
  const props = def.params.properties ?? {};
  const isVideoNode = node.type === "video.generate" || node.type === "video.avatar";
  const vm = isVideoNode ? s.videoModels.find((m) => m.id === draft.model) : undefined;
  const im = node.type === "image.generate" ? s.imageModels.find((m) => m.id === draft.model) : undefined;
  const sm = node.type === "audio.speech" ? s.speechModels.find((m) => m.id === draft.model) : undefined;
  const capabilityOptions = (key: string): (string | number)[] | null => {
    if (vm) {
      if (key === "duration") return vm.durations;
      if (key === "resolution") return vm.resolutions;
      if (key === "aspect_ratio") return vm.aspect_ratios;
    }
    if (sm && key === "voice" && sm.voices.length) return sm.voices;
    if (im) {
      if (key === "aspect_ratio") return im.aspect_ratios ?? null;
      if (key === "resolution") return im.resolutions ?? null;
    }
    return null;
  };

  // models offered for this node, with what each costs
  const modelOptions: { id: string; label: string }[] =
    node.type === "video.generate" ? s.videoModels.filter((m) => m.durations?.length).map((m) => ({ id: m.id, label: `${m.id}  (${videoPrice(m)})` }))
    : node.type === "video.avatar" ? s.videoModels.filter((m) => m.id.includes("avatar")).map((m) => ({ id: m.id, label: `${m.id}  (${videoPrice(m)})` }))
    : node.type === "image.generate" ? s.imageModels.map((m) => ({ id: m.id, label: `${m.id}  (${typeof m.usd_per_image === "number" ? `${money(m.usd_per_image)}/image` : "token priced"})` }))
    : node.type === "audio.speech" ? s.speechModels.map((m) => ({ id: m.id, label: `${m.id}  (${m.usd_per_1000_characters ? `${money(m.usd_per_1000_characters)} per 1,000 characters` : "free"})` }))
    : node.type === "audio.music" ? s.musicModels.map((m) => ({ id: m.id, label: `${m.id}  (${typeof m.usd_per_track === "number" ? `${money(m.usd_per_track)}/track` : "see OpenRouter"})` }))
    : [];
  if (draft.model && !modelOptions.some((m) => m.id === draft.model)) modelOptions.unshift({ id: String(draft.model), label: String(draft.model) });

  // free text gets a big box at the top; the rest of the fields follow the node's schema
  const textKey = (["prompt", "text", "script"] as const).find((k) => k in props);
  const TEXT_LABEL: Record<string, [string, string]> = {
    "video.generate": ["Prompt", "What happens: action, expression, camera…"],
    "image.generate": ["Prompt", "What to show, and how to use the reference images…"],
    "audio.music": ["Prompt", "Genre, mood, tempo, instruments… Add “instrumental, no vocals” for a background track."],
    "audio.speech": ["What to say", "The exact words to speak."],
    "video.avatar": ["Script", "The exact words the person says."],
    "media.text": ["Text", "Your headline. Press Enter for a new line."],
  };
  const isTextNode = node.type === "media.text";
  const hidden = new Set(["size", "take", "seed", "model", "prompt", "text", "script", "voice_id"]);
  if (isTextNode) for (const k of Object.keys(props)) hidden.add(k);
  if (node.type === "video.generate" && vm && !vm.audio) hidden.add("generate_audio");
  if (node.type === "image.generate" && im && !im.seed) hidden.add("seed");

  const field = (key: string, schema: JsonSchema) => {
    const value = draft[key];
    const opts = capabilityOptions(key);
    if (opts) return <SelectField key={key} label={label(key)} value={value} options={opts} onChange={(v) => set({ [key]: v === null ? null : schema.type === "number" || schema.type === "integer" ? Number(v) : v })} />;
    if (schema.enum) return <SelectField key={key} label={label(key)} value={value} options={schema.enum} onChange={(v) => set({ [key]: v })} />;
    if (schema.type === "number" || schema.type === "integer") {
      return <NumberField key={key} label={label(key)} value={value} min={schema.minimum} max={schema.maximum} step={schema.type === "integer" ? 1 : undefined} onCommit={(v) => set({ [key]: v })} />;
    }
    if (schema.type === "boolean") {
      return (
        <label key={key} className="field check">
          <input type="checkbox" checked={!!value} onChange={(e) => set({ [key]: e.target.checked })} />
          <span>{label(key)}</span>
        </label>
      );
    }
    if (schema.type === "object" && key === "crop") {
      const c = (value ?? {}) as Record<string, number>;
      return (
        <fieldset key={key} className="field wide crop">
          <legend className="field-label">Crop (source pixels)</legend>
          {(["x", "y", "w", "h"] as const).map((k) => (
            <NumberField key={k} label={k} value={c[k]} step={1} min={0} onCommit={(v) => {
              const next = { ...c, [k]: v ?? 0 };
              set({ crop: next.w && next.h ? next : null });
            }} />
          ))}
          {value ? <button type="button" className="btn ghost small" onClick={() => set({ crop: null })}>Remove crop</button> : null}
        </fieldset>
      );
    }
    return (
      <label key={key} className="field">
        <span className="field-label">{label(key)}</span>
        <input type="text" value={String(value ?? "")} onChange={(e) => set({ [key]: e.target.value || null }, 600)} onBlur={() => void flush()} />
      </label>
    );
  };

  const out = node.output;
  const others = s.project.nodes.filter((n) => n.id !== node.id);

  return (
    <div className="node-inspector">
      <header className={`insp-head cat-${def.category}`}>
        <h2>{def.title}</h2>
        <span className="insp-id">{node.id}</span>
      </header>

      <Signature takes={node.takes} gives={node.gives} />

      {out && (
        <dl className="facts">
          <div><dt>Output</dt><dd className="num">{out.kind === "audio" ? `${secs(out.duration ?? 0)} of audio` : `${out.width}×${out.height}${out.duration ? `, ${secs(out.duration)}` : ""}${out.audio ? ", with sound" : ""}`}</dd></div>
          {out.stats?.cost ? <div><dt>Cost</dt><dd className="num cost">{money(out.stats.cost)}</dd></div> : null}
          {out.stats?.seconds && def.paid ? <div><dt>Took</dt><dd className="num">{secs(out.stats.seconds)}</dd></div> : null}
          <div><dt>File</dt><dd><a href={mediaUrl(out.file)} target="_blank" rel="noreferrer">Open</a></dd></div>
        </dl>
      )}

      {node.type !== "media.load" && (
        <div className="run-row">
          {node.status === "ready" ? (
            <>
              <span className="up-to-date">Up to date</span>
              {def.paid && <button type="button" className="btn ghost small" onClick={() => set({ take: Number(draft.take ?? 0) + 1 })} title="Same settings, new variation">New take</button>}
            </>
          ) : node.status === "running" ? (
            <span className="up-to-date running"><span className="pulse" aria-hidden="true" />Generating…</span>
          ) : (
            <ConfirmSpend className="btn primary" estimate={est} disabled={!est} label={def.paid ? "Generate" : "Run"}
              onRun={() => est && s.run({ nodes: [node.id], estimate: est })} />
          )}
        </div>
      )}
      {estError && <p className="field-error" role="alert">{estError}</p>}

      <div className="fields">
        {"model" in props && (
          <label className="field wide">
            <span className="field-label">Model</span>
            <select value={String(draft.model ?? "")} onChange={(e) => {
              const id = e.target.value;
              set({
                model: id,
                ...coerceForModel(node.type, draft, isVideoNode ? s.videoModels.find((m) => m.id === id) : undefined,
                  s.imageModels.find((m) => m.id === id), s.speechModels.find((m) => m.id === id)),
              });
            }}>
              {modelOptions.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
        )}
        {textKey && (
          <TextAreaField label={TEXT_LABEL[node.type]?.[0] ?? label(textKey)} value={draft[textKey]} rows={isTextNode ? 3 : 5}
            placeholder={TEXT_LABEL[node.type]?.[1]} onCommit={(v) => set({ [textKey]: v })} />
        )}
        {isTextNode && <TextStyleFields t={draft as Partial<TextItem>} update={(patch) => set(patch)} />}
        {Object.entries(props).filter(([k]) => !hidden.has(k)).map(([k, sch]) => field(k, sch))}
        {def.paid && (
          <details className="advanced">
            <summary>Advanced</summary>
            {"seed" in props && !hidden.has("seed") && field("seed", props.seed!)}
            {"take" in props && <NumberField label="Take" value={draft.take} step={1} onCommit={(v) => set({ take: v })} />}
          </details>
        )}
      </div>

      {Object.keys(def.inputs).length > 0 && (
        <div className="fields">
          <h3 className="side-heading">Inputs</h3>
          {Object.entries(def.inputs).map(([name, spec]) => {
            const want = Array.isArray(spec.kind) ? spec.kind : [spec.kind];
            const candidates = others.filter((o) => { const k = outputKind(s.project, o.id); return !k || want.includes(k); });
            return (
              <SelectField key={name} label={`${name}${spec.optional ? "" : " (required)"}`} value={node.inputs[name]} allowDefault={false}
                options={["", ...candidates.map((c) => c.id)]} labels={{ "": "Not connected" }}
                onChange={(v) => void s.act(() => api.updateNode(projectName, node.id, { inputs: { [name]: v } })).then(s.refresh)} />
            );
          })}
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

// ------------------------------------------------------------ timeline items

function useTimelineSave() {
  const s = useStudio();
  return (patch: Parameters<typeof api.setTimeline>[1]) =>
    s.act(() => api.setTimeline(s.project.name, patch)).then((r) => { s.refresh(); return r; });
}

function ClipInspector({ index }: { index: number }) {
  const s = useStudio();
  const save = useTimelineSave();
  const clips = s.project.timeline.clips;
  const clip = clips[index];
  if (!clip) return <p className="hint">That clip is no longer on the timeline.</p>;
  const node = s.project.nodes.find((n) => n.id === clip.node);
  const isVideo = (node?.output?.kind ?? (node ? outputKind(s.project, node.id) : null)) === "video";
  const full = node?.output?.duration;
  const update = (patch: Partial<Clip>) => {
    const next = { ...clip };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) delete next[k as keyof Clip]; else (next as Record<string, unknown>)[k] = v; }
    return save({ clips: clips.map((c, i) => (i === index ? next : c)) });
  };
  const move = (dir: -1 | 1) => {
    const next = clips.slice();
    const [c] = next.splice(index, 1);
    next.splice(index + dir, 0, c!);
    void save({ clips: next }).then(() => s.select({ kind: "clip", index: index + dir }));
  };
  return (
    <div className="node-inspector">
      <header className="insp-head cat-clip"><h2>Clip {index + 1} of {clips.length}</h2>
        <button type="button" className="insp-id link" onClick={() => s.select({ kind: "node", id: clip.node })}>{clip.node}</button>
      </header>
      <div className="fields">
        {isVideo ? (
          <>
            <NumberField label="Start at" suffix="s" value={clip.in} min={0} step={0.1} onCommit={(v) => void update({ in: v ?? undefined })} />
            <NumberField label="End at" suffix="s" value={clip.out ?? (full ? Number(full.toFixed(2)) : undefined)} min={0} max={full} step={0.1}
              onCommit={(v) => void update({ out: v === null || (full && v >= full) ? undefined : v })} />
          </>
        ) : (
          <NumberField label="Show for" suffix="s" value={clip.duration ?? 3} min={0.1} step={0.1} onCommit={(v) => void update({ duration: v ?? undefined })} />
        )}
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small" disabled={index === 0} onClick={() => move(-1)}>Move earlier</button>
        <button type="button" className="btn ghost small" disabled={index === clips.length - 1} onClick={() => move(1)}>Move later</button>
        <button type="button" className="btn ghost small danger" onClick={() => void save({ clips: clips.filter((_, i) => i !== index) }).then(() => s.select(null))}>Remove from timeline</button>
      </div>
    </div>
  );
}

const FONTS = ["Avenir Next", "Helvetica Neue", "SF Pro", "Arial Black", "Impact", "Futura", "Georgia", "Didot"];

/** Look of a piece of text: shared by timeline texts and the "Add text" node. null clears a setting. */
function TextStyleFields({ t, update }: { t: Partial<TextItem>; update(patch: Partial<Record<keyof TextItem, unknown>>): void }) {
  return (
    <>
      <SelectField label="Position" value={t.position} options={["top", "center", "bottom"]} labels={{ top: "Top", center: "Center", bottom: "Bottom" }} onChange={(v) => update({ position: v })} />
      <NumberField label="Size" value={t.size ?? 76} min={8} step={2} onCommit={(v) => update({ size: v })} />
      <SelectField label="Font" value={t.font} options={FONTS} onChange={(v) => update({ font: v })} />
      <SelectField label="Weight" value={t.weight} options={[400, 500, 600, 700, 800, 900]} onChange={(v) => update({ weight: v === null ? null : Number(v) })} />
      <SelectField label="Align" value={t.align} options={["left", "center", "right"]} labels={{ left: "Left", center: "Center", right: "Right" }} onChange={(v) => update({ align: v })} />
      <label className="field"><span className="field-label">Color</span><input type="color" value={t.color ?? "#ffffff"} onChange={(e) => update({ color: e.target.value })} /></label>
      <label className="field check"><input type="checkbox" checked={t.stroke !== "none"} onChange={(e) => update({ stroke: e.target.checked ? null : "none" })} /><span>Outline</span></label>
      <label className="field check"><input type="checkbox" checked={!!t.box} onChange={(e) => update({ box: e.target.checked ? "#000000b3" : null, stroke: e.target.checked ? "none" : null })} /><span>Background box</span></label>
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
      <header className="insp-head cat-text"><h2>Text {index + 1}</h2></header>
      <div className="fields">
        <TextAreaField label="Text" value={t.text} rows={3} onCommit={(v) => v.trim() && void update({ text: v })} />
        <NumberField label="From" suffix="s" value={t.start} min={0} step={0.1} onCommit={(v) => void update({ start: v ?? 0 })} />
        <NumberField label="To" suffix="s" value={t.end} min={0.1} step={0.1} onCommit={(v) => v !== null && void update({ end: v })} />
        <TextStyleFields t={t} update={(patch) => void update(patch)} />
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small danger" onClick={() => void save({ texts: texts.filter((_, i) => i !== index) }).then(() => s.select(null))}>Remove text</button>
      </div>
    </div>
  );
}

function SoundInspector({ index }: { index: number }) {
  const s = useStudio();
  const save = useTimelineSave();
  const sounds = s.project.timeline.audio ?? [];
  const sound = sounds[index];
  if (!sound) return <p className="hint">That sound is no longer on the timeline.</p>;
  const full = s.project.nodes.find((n) => n.id === sound.node)?.output?.duration;
  const update = (patch: Partial<Record<keyof Sound, number | null>>) => {
    const next: Record<string, unknown> = { ...sound };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) delete next[k]; else next[k] = v; }
    return save({ audio: sounds.map((x, i) => (i === index ? (next as unknown as Sound) : x)) });
  };
  return (
    <div className="node-inspector">
      <header className="insp-head cat-sound"><h2>Sound {index + 1} of {sounds.length}</h2>
        <button type="button" className="insp-id link" onClick={() => s.select({ kind: "node", id: sound.node })}>{sound.node}</button>
      </header>
      <div className="fields">
        <NumberField label="Starts at" suffix="s" value={sound.start} min={0} step={0.1} onCommit={(v) => void update({ start: v ?? 0 })} />
        <label className="field">
          <span className="field-label">Volume <span className="num">{Math.round((sound.volume ?? 1) * 100)}%</span></span>
          <input type="range" min={0} max={2} step={0.05} defaultValue={sound.volume ?? 1} onPointerUp={(e) => void update({ volume: Number((e.target as HTMLInputElement).value) })} onKeyUp={(e) => void update({ volume: Number((e.target as HTMLInputElement).value) })} />
        </label>
        <NumberField label="Skip the first" suffix="s" value={sound.in} min={0} max={full} step={0.1} onCommit={(v) => void update({ in: v || null })} />
        <NumberField label="Stop at" suffix="s" value={sound.out ?? (full ? Number(full.toFixed(2)) : undefined)} min={0} max={full} step={0.1}
          onCommit={(v) => void update({ out: v === null || (full && v >= full) ? null : v })} />
      </div>
      <div className="button-row">
        <button type="button" className="btn ghost small danger" onClick={() => void save({ audio: sounds.filter((_, i) => i !== index) }).then(() => s.select(null))}>Remove from timeline</button>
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
    ...nodes.map((n) => [`node:${n.id}`, `${n.id} (${n.status === "ready" ? "generated" : "not generated yet"})`]),
    ...files.map((a) => [`file:${a.path}`, a.path.replace("assets/", "")]),
  ]);
  const current = m?.node ? `node:${m.node}` : m?.path ? `file:${m.path}` : undefined;
  const hasVoice = (s.project.timeline.audio ?? []).length > 0;
  const update = (patch: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...(m ?? {}) };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) delete next[k]; else next[k] = v; }
    return save({ music: next.path || next.node ? (next as never) : null });
  };
  return (
    <div className="node-inspector">
      <header className="insp-head cat-music"><h2>Music</h2>
        {m?.node && <button type="button" className="insp-id link" onClick={() => s.select({ kind: "node", id: m.node! })}>{m.node}</button>}
      </header>
      <div className="fields">
        <label className="field wide">
          <span className="field-label">Track</span>
          <select value={current ?? ""} onChange={(e) => {
            const v = e.target.value;
            void update(v.startsWith("node:") ? { node: v.slice(5), path: null } : { path: v.slice(5), node: null });
          }}>
            {!current && <option value="">Choose a track</option>}
            {options.map((o) => <option key={o} value={o}>{labels[o]}</option>)}
          </select>
        </label>
        {!options.length && <p className="hint field wide">Add a Generate music node, or upload an audio file in Your media.</p>}
        {m && (
          <>
            <label className="field wide">
              <span className="field-label">Volume <span className="num">{Math.round((m.volume ?? 0.8) * 100)}%</span></span>
              <input type="range" min={0} max={2} step={0.05} defaultValue={m.volume ?? 0.8} onPointerUp={(e) => void update({ volume: Number((e.target as HTMLInputElement).value) })} onKeyUp={(e) => void update({ volume: Number((e.target as HTMLInputElement).value) })} />
            </label>
            <label className="field check wide" title={hasVoice ? undefined : "Takes effect once there is a clip on the Sound track"}>
              <input type="checkbox" checked={m.duck ?? true} onChange={(e) => void update({ duck: e.target.checked ? null : false })} />
              <span>Turn the music down while the Sound track plays</span>
            </label>
            <NumberField label="Start song at" suffix="s" value={m.offset} min={0} step={0.5} onCommit={(v) => void update({ offset: v })} />
            <NumberField label="Fade in" suffix="s" value={m.fadeIn ?? 0.3} min={0} step={0.1} onCommit={(v) => void update({ fadeIn: v })} />
            <NumberField label="Fade out" suffix="s" value={m.fadeOut ?? 1} min={0} step={0.1} onCommit={(v) => void update({ fadeOut: v })} />
          </>
        )}
      </div>
      {m && (
        <div className="button-row">
          <button type="button" className="btn ghost small danger" onClick={() => void save({ music: null }).then(() => s.select(null))}>Remove music</button>
        </div>
      )}
    </div>
  );
}
