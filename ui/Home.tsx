import { useCallback, useEffect, useRef, useState } from "react";
import { api, money, thumbUrl, type Asset, type Home as HomeData, type ProjectCard, type WorkflowCard } from "./api";
import { openProject, type Notify } from "./App";
import { BalanceStrip } from "./Balances";
import { FORMATS } from "./studio";

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  const d = Math.round(m / 1440);
  return d === 1 ? "yesterday" : d < 30 ? `${d} days ago` : new Date(ms).toLocaleDateString();
};
const shape = (f: { width: number; height: number }) =>
  FORMATS.find((x) => x.width === f.width && x.height === f.height)?.id ?? `${f.width}×${f.height}`;

/** Every project, and the workflows a new one can start from. */
export function Home({ notify, openSettings, providersVersion }: { notify: Notify; openSettings(): void; providersVersion: number }) {
  const [home, setHome] = useState<HomeData | null>(null);
  const [creating, setCreating] = useState<{ workflow?: WorkflowCard } | null>(null);
  const load = useCallback(() => { api.home().then(setHome).catch((e) => notify(String(e.message ?? e), "error")); }, [notify]);
  useEffect(load, [load, providersVersion]);

  return (
    <div className="home">
      <header className="home-top">
        <span className="wordmark">Contenter</span>
        <span className="home-top-right">
          {home && (
            <span className="home-budget num" title={home.budget.limit_enabled ? "Your daily limit; change it or switch it off in Settings" : "There is no daily limit; set one in Settings"}>
              {money(home.budget.spent_today_usd)}{home.budget.limit_enabled ? ` of ${money(home.budget.daily_budget_usd)}` : ""} spent today
            </span>
          )}
          <BalanceStrip onOpen={openSettings} version={providersVersion} />
          <button type="button" className="btn ghost" onClick={openSettings}>Settings</button>
        </span>
      </header>

      {home && !home.connected && (
        <div className="callout" role="status">
          <p><strong>Connect a provider to start generating.</strong> Contenter runs AI models through OpenRouter, where you pay only for what you use. Paste your key and you are set.</p>
          <button type="button" className="btn primary" onClick={openSettings}>Open Settings</button>
        </div>
      )}

      <section className="home-hero">
        <h1>What are we making?</h1>
        <p>Lay out clips on a timeline. Each clip has its own small canvas where you describe an image, bring it to life, and see what it costs before anything runs.</p>
        <button type="button" className="btn primary big" onClick={() => setCreating({})}>New project</button>
      </section>

      {home && home.workflows.length > 0 && (
        <section className="home-section" aria-labelledby="wf-h">
          <h2 id="wf-h">Start from a workflow</h2>
          <ul className="workflow-list">
            {home.workflows.map((w) => (
              <li key={w.id}>
                <button type="button" className="workflow" onClick={() => setCreating({ workflow: w })}>
                  <span className="workflow-title">{w.title}</span>
                  <span className="workflow-desc">{w.description}</span>
                  <span className="workflow-meta num">
                    {w.clips} {w.clips === 1 ? "clip" : "clips"}, {shape(w.format)}{w.cost ? <>, <span className="cost">{w.cost} to generate</span></> : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="home-section" aria-labelledby="pr-h">
        <h2 id="pr-h">Your projects</h2>
        {!home ? <p className="muted">Loading…</p> : home.projects.length ? (
          <ul className="project-grid">
            {home.projects.map((p) => <ProjectTile key={p.name} p={p} notify={notify} reload={load} />)}
          </ul>
        ) : <p className="muted">Nothing here yet. Your first project shows up as soon as you create it.</p>}
      </section>

      {creating && home && <NewProject workflow={creating.workflow} onClose={() => setCreating(null)} notify={notify} />}
    </div>
  );
}

function ProjectTile({ p, notify, reload }: { p: ProjectCard; notify: Notify; reload(): void }) {
  const [confirm, setConfirm] = useState(false);
  const run = (fn: () => Promise<unknown>) => fn().then(reload).catch((e) => notify(String(e.message ?? e), "error"));
  return (
    <li className="project-tile">
      <button type="button" className="project-open" onClick={() => openProject(p.name)}>
        <span className="project-thumb">
          {p.thumb ? <img src={`${thumbUrl(p.thumb, 320)}&v=${Math.round(p.updated)}`} alt="" loading="lazy" /> : <span className="project-blank" aria-hidden="true" />}
        </span>
        <span className="project-name">{p.title}</span>
        <span className="project-meta num">{p.clips} {p.clips === 1 ? "clip" : "clips"}, {shape(p.format)}, {ago(p.updated)}</span>
      </button>
      <span className="project-actions">
        {confirm ? (
          <>
            <button type="button" className="link-btn danger" onClick={() => void run(() => api.deleteProject(p.name))}>Delete it</button>
            <button type="button" className="link-btn" onClick={() => setConfirm(false)}>Keep</button>
          </>
        ) : (
          <>
            <button type="button" className="link-btn" onClick={() => void run(() => api.duplicateProject(p.name))}>Duplicate</button>
            <button type="button" className="link-btn" onClick={() => setConfirm(true)}>Delete</button>
          </>
        )}
      </span>
    </li>
  );
}

function NewProject({ workflow, onClose, notify }: { workflow?: WorkflowCard; onClose(): void; notify: Notify }) {
  const [title, setTitle] = useState(workflow?.title ?? "");
  const [format, setFormat] = useState(FORMATS[0]!.id);
  const [fields, setFields] = useState<Record<string, string>>(() => Object.fromEntries((workflow?.fields ?? []).map((f) => [f.id, f.default])));
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [assets, setAssets] = useState<Asset[]>([]);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => { if (workflow?.inputs.length) api.assets().then(setAssets).catch(() => {}); }, [workflow]);

  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const f = FORMATS.find((x) => x.id === format)!;
      const p = await api.createProject(workflow
        ? { title, workflow: workflow.id, fields, inputs }
        : { title, format: { width: f.width, height: f.height } });
      openProject(p.name);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
      setBusy(false);
    }
  };
  const upload = async (slot: string, files: FileList | null) => {
    if (!files?.length) return;
    try {
      const [a] = await api.upload([files[0]!]);
      if (a) { setAssets((list) => [a, ...list]); setInputs((i) => ({ ...i, [slot]: a.path })); }
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    }
  };

  return (
    <dialog ref={dialog} className="dialog" onClose={onClose} onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <form onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <h2>{workflow ? workflow.title : "New project"}</h2>
        {workflow && <p className="muted">{workflow.description}</p>}
        <label className="field">
          <span className="field-label">Name</span>
          <input type="text" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Umbrella man" />
        </label>

        {!workflow && (
          <fieldset className="shapes">
            <legend className="field-label">Shape</legend>
            {FORMATS.map((f) => (
              <label key={f.id} className={`shape ${format === f.id ? "active" : ""}`}>
                <input type="radio" name="shape" value={f.id} checked={format === f.id} onChange={() => setFormat(f.id)} />
                <span className="shape-box" aria-hidden="true"><span style={{ aspectRatio: `${f.width} / ${f.height}` }} /></span>
                <span className="shape-name">{f.label} <span className="num muted">{f.id}</span></span>
                <span className="shape-where">{f.where}</span>
              </label>
            ))}
          </fieldset>
        )}

        {workflow?.inputs.map((slot) => {
          const options = assets.filter((a) => a.kind === slot.kind);
          return (
            <div key={slot.id} className="field">
              <span className="field-label">{slot.label}</span>
              {slot.hint && <span className="hint">{slot.hint}</span>}
              <div className="slot-pick">
                {options.map((a) => (
                  <button key={a.path} type="button" className={`slot-option ${inputs[slot.id] === a.path ? "active" : ""}`}
                    onClick={() => setInputs((i) => ({ ...i, [slot.id]: i[slot.id] === a.path ? "" : a.path }))} title={a.path}>
                    <img src={thumbUrl(a.path, 120)} alt={a.path.replace("assets/", "")} />
                  </button>
                ))}
                <label className="slot-upload">
                  <input type="file" hidden accept={slot.kind === "model" ? ".glb,model/gltf-binary" : `${slot.kind}/*`} onChange={(e) => void upload(slot.id, e.target.files)} />
                  <span>Upload</span>
                </label>
              </div>
              {!inputs[slot.id] && <span className="hint">You can also leave this empty and add it in the editor.</span>}
            </div>
          );
        })}

        {workflow?.fields.map((f) => (
          <label key={f.id} className="field">
            <span className="field-label">{f.label}</span>
            {f.multiline
              ? <textarea rows={3} value={fields[f.id] ?? ""} onChange={(e) => setFields((x) => ({ ...x, [f.id]: e.target.value }))} />
              : <input type="text" value={fields[f.id] ?? ""} onChange={(e) => setFields((x) => ({ ...x, [f.id]: e.target.value }))} />}
            {f.hint && <span className="hint">{f.hint}</span>}
          </label>
        ))}

        {workflow?.cost && <p className="hint">Creating the project is free. Generating everything in it costs {workflow.cost}, and you confirm each spend.</p>}
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!title.trim() || busy}>Create project</button>
        </div>
      </form>
    </dialog>
  );
}
