import { useCallback, useEffect, useRef, useState } from "react";
import { api, money, thumbUrl, usually, type Estimate, type Kind, type ProjectNode } from "./api";
import { SaveToLibrary, usePromptTarget } from "./libraryForms";
import { TEXT_FIELD, coerceForModel, modelOptions, useStudio } from "./studio";
import { FailureNote, ModelNotes, SpendWarnings } from "./Failure";

/** Unsaved edits per node, so Generate can wait for them: what runs is always what is on screen. */
const unsaved = new Map<string, Set<() => Promise<void>>>();
export async function saveEdits(nodeId: string): Promise<void> {
  await Promise.all([...(unsaved.get(nodeId) ?? [])].map((flush) => flush()));
}

/** What changed since a node's last result was made, in plain words. */
export const STALE_WHY: Record<"settings" | "inputs" | "upstream" | "library", string> = {
  settings: "You changed its settings after this was made.",
  inputs: "You changed what is connected to it after this was made.",
  upstream: "Something that feeds it changed after this was made.",
  library: "A library entry its words use changed after this was made.",
};

/**
 * A node's settings while they are being edited: changes show at once and are saved a moment
 * later, so typing a prompt doesn't send a request per keystroke. Used by the card on the canvas
 * and by the settings panel; whichever saves, the other follows.
 */
export function useNodeDraft(node: ProjectNode) {
  const s = useStudio();
  const [draft, setDraft] = useState<Record<string, unknown>>(node.params);
  const pending = useRef<Record<string, unknown>>({});
  const timer = useRef<Timer | undefined>(undefined);
  const paramsKey = JSON.stringify(node.params);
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
  useEffect(() => {
    const mine = () => flushRef.current();
    const set = unsaved.get(node.id) ?? new Set();
    unsaved.set(node.id, set.add(mine));
    return () => { set.delete(mine); };
  }, [node.id]);
  const running = node.status === "running";
  const runningRef = useRef(running);
  runningRef.current = running;

  /** null removes a setting. */
  const set = useCallback((patch: Record<string, unknown>, delay = 0) => {
    // a change now would make the result that is being paid for out of date the moment it arrives
    if (runningRef.current) return s.notify("It is generating. Change it once it has finished.");
    setDraft((d) => {
      const next = { ...d };
      for (const [k, v] of Object.entries(patch)) { if (v === null) delete next[k]; else next[k] = v; }
      return next;
    });
    Object.assign(pending.current, patch);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flushRef.current(), delay);
  }, [s.notify]);

  return { draft, set, flush, locked: running };
}

export type NodeDraft = ReturnType<typeof useNodeDraft>;

/**
 * Runs a node. Nothing paid runs on one click: the first click works out what it costs
 * (including anything it needs that isn't made yet), the second one spends.
 */
export function RunButton({ node, small }: { node: ProjectNode; small?: boolean }) {
  const s = useStudio();
  const def = s.types[node.type];
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const key = JSON.stringify([node.params, node.inputs, node.status]);
  useEffect(() => { setEstimate(null); setProblem(null); }, [key]);
  useEffect(() => {
    if (!estimate) return;
    const t = setTimeout(() => setEstimate(null), estimate.warnings?.length ? 20000 : 8000);
    return () => clearTimeout(t);
  }, [estimate]);

  if (!def || (node.type === "media.load" && !Array.isArray(node.params.edits))) return null;
  const size = small ? "btn small" : "btn";

  if (node.status === "running") {
    return (
      <span className="run-state running"><span className="pulse" aria-hidden="true" />Generating…
        {node.typical_seconds ? <span className="muted"> {usually(node.typical_seconds)}</span> : null}
      </span>
    );
  }
  if (node.status === "ready") return null;

  const check = async () => {
    setChecking(true);
    setProblem(null);
    try {
      await saveEdits(node.id);
      const est = await api.estimate(s.project.name, [node.id]);
      if (!est.estimated_cost_usd && !est.unknown_cost_nodes?.length) void s.run({ nodes: [node.id], estimate: est });
      else setEstimate(est);
    } catch (e) {
      setProblem(e instanceof Error ? e.message.replace(/^\[[^\]]+\]\s*/, "") : String(e));
    } finally {
      setChecking(false);
    }
  };

  if (estimate) {
    const unknown = !!estimate.unknown_cost_nodes?.length;
    const price = unknown ? (estimate.estimated_cost_usd ? `~${money(estimate.estimated_cost_usd)} or more` : "an unknown amount") : `~${money(estimate.estimated_cost_usd)}`;
    const others = estimate.will_run.filter((id) => id !== node.id && s.types[s.project.nodes.find((n) => n.id === id)?.type ?? ""]?.paid).length;
    return (
      <span className="run-confirm">
        <button type="button" className={`${size} spend`} onClick={() => { const e = estimate; setEstimate(null); void saveEdits(node.id).then(() => s.run({ nodes: [node.id], estimate: e })); }}>
          Spend {price}
        </button>
        <button type="button" className={`${size} ghost`} onClick={() => setEstimate(null)}>Cancel</button>
        {others > 0 && <span className="hint">includes {others} earlier {others === 1 ? "step" : "steps"}</span>}
        <SpendWarnings warnings={estimate.warnings} />
      </span>
    );
  }
  return (
    <span className="run-idle">
      <button type="button" className={`${size} ${def.paid ? "generate" : ""}`} disabled={checking} onClick={() => void check()}>
        {def.paid ? (node.previous ? "Generate again" : "Generate") : "Run"}
        {def.paid && node.cost ? <span className="price num">~{money(node.cost)}</span> : null}
      </button>
      {problem ? <span className="field-error" role="alert">{problem}</span>
        : node.failure ? <FailureNote node={node.id} failure={node.failure} compact={small} />
        : node.error ? <span className="field-error" role="alert">{node.error}</span> : null}
    </span>
  );
}

/** Pick a model by name and price. Models that can't do what the node is wired for are greyed out, with the reason. */
export function ModelSelect({ node, form, compact }: { node: ProjectNode; form: NodeDraft; compact?: boolean }) {
  const s = useStudio();
  const options = modelOptions(s, node, form.draft);
  if (!options.length) return null;
  const fits = options.filter((o) => !o.blocked);
  const rest = options.filter((o) => o.blocked);
  const label = (o: (typeof options)[number]) => (compact ? `${o.label}${o.price ? `  ${o.price}` : ""}` : `${o.label}${o.price ? `  (${o.price})` : ""}`);
  const notes = (node.type === "video.generate" ? s.videoModels : node.type === "image.generate" ? s.imageModels : [])
    .find((m) => m.id === form.draft.model)?.notes;
  const select = (
    <select
      className={compact ? "chip-select nodrag" : undefined}
      aria-label="Model" title={compact && notes ? `Model. ${notes.join(" ")}` : "Model"}
      value={String(form.draft.model ?? "")}
      onChange={(e) => form.set({ model: e.target.value, ...coerceForModel(s, node.type, form.draft, e.target.value) })}
    >
      {rest.length ? (
        <>
          <optgroup label="Cheapest first">{fits.map((o) => <option key={o.id} value={o.id}>{label(o)}</option>)}</optgroup>
          <optgroup label="Not for this setup">{rest.map((o) => <option key={o.id} value={o.id} disabled>{o.label} ({o.blocked})</option>)}</optgroup>
        </>
      ) : fits.map((o) => <option key={o.id} value={o.id}>{label(o)}</option>)}
    </select>
  );
  return compact ? select : <>{select}<ModelNotes notes={notes} /></>;
}

/** The node's words: a prompt, a script or a headline. Prompts can be polished by a text model for a fraction of a cent. */
export function PromptBox({ node, form, rows = 4, labelled }: { node: ProjectNode; form: NodeDraft; rows?: number; labelled?: boolean }) {
  const s = useStudio();
  const field = TEXT_FIELD[node.type];
  const [busy, setBusy] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const onFocus = usePromptTarget(node, form, field?.key, textRef);
  if (!field) return null;
  const value = String(form.draft[field.key] ?? "");

  const improve = async () => {
    setBusy(true);
    await form.flush();
    const r = await s.act(() => api.improvePrompt(s.project.name, node.id, value));
    setBusy(false);
    if (!r) return;
    setBefore(value);
    form.set({ [field.key]: r.text });
  };

  return (
    <div className="prompt-box">
      {labelled && <label className="field-label" htmlFor={`text-${node.id}`}>{field.label}</label>}
      <textarea
        id={labelled ? `text-${node.id}` : undefined} ref={textRef} onFocus={onFocus}
        className="nodrag nowheel nopan" readOnly={form.locked}
        rows={rows} value={value} placeholder={field.placeholder} aria-label={field.label}
        onChange={(e) => { setBefore(null); form.set({ [field.key]: e.target.value }, 700); }}
        onBlur={() => void form.flush()}
      />
      <div className="prompt-tools">
        <SaveToLibrary form={form} fieldKey={field.key} textarea={textRef} />
        {field.improve && (before !== null
            ? <button type="button" className="link-btn nodrag" onClick={() => { form.set({ [field.key]: before }); setBefore(null); }}>Put mine back</button>
            : <button type="button" className="link-btn nodrag" disabled={busy || !value.trim()} onClick={() => void improve()}
                title="A text model rewrites your idea into a fuller prompt. Costs well under a cent.">
                {busy ? "Improving…" : "Improve prompt"}
              </button>)}
      </div>
    </div>
  );
}

/** An empty media slot: pick one of your files or upload a new one. */
export function MediaSlot({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const expects = node.params.expects as Kind | undefined;
  const options = s.assets.filter((a) => !expects || a.kind === expects);
  const fill = (path: string) => void s.act(() => api.updateNode(s.project.name, node.id, { params: { path } })).then(s.refresh);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const up = await s.act(() => api.upload([files[0]!]));
    if (!up?.[0]) return;
    s.refreshAssets();
    fill(up[0].path);
  };
  return (
    <div className="media-slot nodrag">
      <p>{String(node.params.label ?? "Your media")} goes here</p>
      {options.length > 0 && (
        <div className="slot-pick">
          {options.slice(0, 8).map((a) => (
            <button key={a.path} type="button" className="slot-option" onClick={() => fill(a.path)} title={a.path.replace("assets/", "")}>
              {a.kind === "audio" ? <span className="slot-audio">♪</span> : a.kind === "model" ? <span className="slot-audio k-model">3D</span> : <img src={thumbUrl(a.path, 96)} alt={a.path.replace("assets/", "")} />}
            </button>
          ))}
        </div>
      )}
      <label className="btn small">
        <input type="file" hidden accept={expects === "model" ? ".glb,model/gltf-binary" : expects ? `${expects}/*` : "image/*,video/*,audio/*"} onChange={(e) => void upload(e.target.files)} />
        Upload {expects === "image" ? "a photo" : expects === "video" ? "a video" : expects === "audio" ? "a sound" : expects === "model" ? "a 3D model (.glb)" : "a file"}
      </label>
    </div>
  );
}

/** Shown under a result that no longer matches the node's settings: what changed, and the way back. */
export function StaleNote({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const prev = node.previous;
  if (!prev || node.status === "running") return null;
  return (
    <p className="stale-note">
      <strong>Out of date.</strong> {STALE_WHY[prev.why]} Generate again for a new one
      {prev.restorable ? (
        <>, or <button type="button" className="link-btn nodrag" title="Puts the settings and connections back to the ones that made this result. Free."
          onClick={() => void s.act(() => api.restoreNode(s.project.name, node.id)).then(s.refresh)}>go back to this one</button>.</>
      ) : "."}
    </p>
  );
}
