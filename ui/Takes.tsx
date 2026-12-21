import { useCallback, useEffect, useRef, useState } from "react";
import {
  api, mediaUrl, money, thumbUrl, waveUrl, type OutputInfo, type ProjectNode, type Take, type TakesEstimate, type TakesList, type TakesRequest,
} from "./api";
import { ModelView } from "./ModelView";
import { saveEdits } from "./nodeform";
import { coerceForModel, editsOf, modelName, modelOptions, useStudio } from "./studio";

/** How many new tries "more tries" makes. */
const TRIES = 2;
/** Most models tried in one go. */
const MAX_MODELS = 4;

/** Why a take can't be used now, in plain words. */
const WHY_NOT: Record<NonNullable<Take["why_not"]>, string> = {
  inputs: "Made from an earlier version of what feeds it, so it can't be used now.",
  version: "Made by an older version of this step, so it can't be used now.",
};

/** Setting names as people say them, for "different from now: prompt, shape". */
const SETTING: Record<string, string> = {
  model: "model", prompt: "prompt", aspect_ratio: "shape", duration: "length", resolution: "resolution", generate_audio: "sound",
  seed: "seed", voice: "voice", text: "words", script: "script", size: "size",
};
const settingName = (k: string) => SETTING[k] ?? k.replace(/_/g, " ");

/** "just now", "5 min ago", "3 h ago", "2 days ago" */
function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

const priceText = (e: TakesEstimate) =>
  e.unknown_cost_nodes?.length ? (e.estimated_cost_usd ? `~${money(e.estimated_cost_usd)} or more` : "an unknown amount") : `~${money(e.estimated_cost_usd)}`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^\[[^\]]+\]\s*/, "");

/** A take's picture: a thumbnail (a video plays while the pointer is on it), or the full thing to compare. */
function TakePicture({ output, big }: { output: OutputInfo; big?: boolean }) {
  if (output.kind === "model") return big ? <ModelView file={output.file} label="3D model" /> : <img src={thumbUrl(output.file, 240)} alt="" loading="lazy" draggable={false} />;
  if (output.kind === "audio") {
    return big
      ? <div className="take-audio"><img src={waveUrl(output.file, 640)} alt="" /><audio controls src={mediaUrl(output.file)} /></div>
      : <img src={waveUrl(output.file, 240)} alt="" loading="lazy" />;
  }
  if (output.kind === "video") {
    return big
      ? <video src={mediaUrl(output.file)} poster={thumbUrl(output.file, 640)} controls autoPlay muted loop playsInline />
      : (
        <video src={mediaUrl(output.file)} poster={thumbUrl(output.file, 240)} muted loop playsInline preload="none"
          onMouseEnter={(e) => void e.currentTarget.play().catch(() => {})} onMouseLeave={(e) => e.currentTarget.pause()} />
      );
  }
  return <img src={big ? mediaUrl(output.file) : thumbUrl(output.file, 240)} alt="" loading="lazy" draggable={false} />;
}

/**
 * Makes takes. Shows the price up front; nothing paid runs on one click: the click works out the
 * price again (with any edit just made), the second click spends.
 */
function TryButton({ node, req, label, title, onStarted }: {
  node: ProjectNode; req: TakesRequest; label: string; title?: string; onStarted(): void;
}) {
  const s = useStudio();
  const [price, setPrice] = useState<TakesEstimate | null>(null);
  const [confirm, setConfirm] = useState<TakesEstimate | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const reqKey = JSON.stringify(req);
  const key = JSON.stringify([node.params, node.inputs, node.take_count, reqKey]);
  useEffect(() => {
    setConfirm(null);
    setProblem(null);
    let alive = true;
    const t = setTimeout(() => {
      api.estimateTakes(s.project.name, node.id, req).then((e) => { if (alive) setPrice(e); }).catch(() => { if (alive) setPrice(null); });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [key]);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(null), 8000);
    return () => clearTimeout(t);
  }, [confirm]);

  const start = async (est: TakesEstimate) => {
    setBusy(true);
    const r = await s.act(() => api.runTakes(s.project.name, node.id, {
      ...req, maxCostUsd: est.estimated_cost_usd * 1.25 + 0.01, allowUnknownCost: !!est.unknown_cost_nodes?.length,
    }));
    setBusy(false);
    if (r) onStarted();
  };
  const check = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await saveEdits(node.id);
      const est = await api.estimateTakes(s.project.name, node.id, req);
      setBusy(false);
      if (!est.estimated_cost_usd && !est.unknown_cost_nodes?.length) await start(est);
      else setConfirm(est);
    } catch (e) {
      setBusy(false);
      setProblem(message(e));
    }
  };

  if (confirm) {
    return (
      <span className="run-confirm">
        <button type="button" className="btn small spend" onClick={() => { const e = confirm; setConfirm(null); void start(e); }}>Spend {priceText(confirm)}</button>
        <button type="button" className="btn small ghost" onClick={() => setConfirm(null)}>Cancel</button>
      </span>
    );
  }
  return (
    <span className="run-idle">
      <button type="button" className="btn small generate" disabled={busy || node.status === "running"} onClick={() => void check()} title={title}>
        {label}
        {price && (price.estimated_cost_usd > 0 || price.unknown_cost_nodes?.length) ? <span className="price num">{priceText(price)}</span> : null}
      </button>
      {problem && <span className="field-error" role="alert">{problem}</span>}
    </span>
  );
}

/** Other models that can do what the node is wired for, to try with the same settings. */
function ModelTries({ node, onStarted }: { node: ProjectNode; onStarted(): void }) {
  const s = useStudio();
  const [chosen, setChosen] = useState<string[]>([]);
  // an edited picture: other models for its last edit (ones that take pictures), leaving the picture under it as it is
  const lastEdit = editsOf(node.params).at(-1);
  const options = lastEdit
    ? s.imageModels.filter((m) => m.max_references >= 2 && m.id !== lastEdit.model).map((m) => ({
      id: m.id, label: modelName(m.id), price: typeof m.usd_per_image === "number" ? money(m.usd_per_image) : "priced by use",
    }))
    : modelOptions(s, node, node.params).filter((o) => !o.blocked && o.id !== node.params.model);
  if (!options.length) return <p className="hint">No other model can do what this node is wired for.</p>;
  const req: TakesRequest = {
    variants: chosen.map((id) => (lastEdit ? { model: id } : { model: id, params: coerceForModel(s, node.type, node.params, id) })),
  };
  const flip = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  return (
    <div className="take-models">
      <p className="hint">{lastEdit ? "Each one makes the last edit again with another model, from the same picture." : "Each one is made with this node's settings."} The node keeps its own model until you pick a take. Cheapest first.</p>
      <ul>
        {options.map((o) => {
          const on = chosen.includes(o.id);
          return (
            <li key={o.id}>
              <label className="take-model">
                <input type="checkbox" checked={on} disabled={!on && chosen.length >= MAX_MODELS} onChange={() => flip(o.id)} />
                <span className="take-model-name">{o.label}</span>
                <span className="muted num">{o.price}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {chosen.length > 0 && (
        <TryButton node={node} req={req} label={chosen.length === 1 ? `Try ${options.find((o) => o.id === chosen[0])?.label ?? "it"}` : `Try these ${chosen.length}`}
          onStarted={() => { setChosen([]); onStarted(); }} />
      )}
    </div>
  );
}

function TakeTile({ t, open, onOpen }: { t: Take; open: boolean; onOpen(): void }) {
  const old = !t.can_pick && !t.current;
  return (
    <button type="button" className={`take-tile${t.current ? " is-current" : ""}${old ? " is-old" : ""}${open ? " is-open" : ""}`} onClick={onOpen}
      title={old ? WHY_NOT[t.why_not ?? "inputs"] : t.current ? "In use: this is what the node shows. Click to see it big." : "Click to see it big"}>
      <span className="take-pic"><TakePicture output={t.output} /></span>
      {t.current && <span className="take-flag">In use</span>}
      {old && <span className="take-flag old">Earlier input</span>}
      <span className="take-meta">
        <strong>Take {t.n}</strong>{t.model ? <span className="take-model-line">{modelName(t.model)}</span> : null}
        <span className="take-when">{t.cost_usd ? <span className="num">{money(t.cost_usd)} · </span> : null}{ago(t.made_at)}</span>
      </span>
    </button>
  );
}

/** One or two takes big, side by side, each with "Use this one". */
function TakeViewer({ node, list, open, setOpen }: { node: ProjectNode; list: TakesList; open: number[]; setOpen(o: number[]): void }) {
  const s = useStudio();
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  const shown = open.map((n) => list.takes.find((t) => t.n === n)).filter((t): t is Take => !!t);
  // up to two at a time; clicking a third replaces the older of the two
  const toggle = (n: number) => setOpen(open.includes(n) ? (open.length > 1 ? open.filter((x) => x !== n) : open) : [...open.slice(-1), n]);
  const pick = async (t: Take) => {
    setBusy(true);
    const r = await s.act(() => api.pickTake(s.project.name, node.id, t.n));
    setBusy(false);
    if (!r) return;
    s.notify(`Using take ${t.n} now. What is made from it follows. Undo with ⌘Z.`);
    s.refresh();
    ref.current?.close();
  };
  return (
    <dialog ref={ref} className="dialog takes-view" onClose={() => setOpen([])}
      onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }}
      // keys pressed here are for the dialog, not the editor behind it (Delete would remove the node)
      onKeyDown={(e) => e.stopPropagation()}>
      <div className="takes-view-body">
        <header className="takes-view-head">
          <h2>Takes of {node.title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>×</button>
        </header>
        <div className="takes-compare" style={{ "--cols": shown.length } as React.CSSProperties}>
          {shown.map((t) => (
            <figure key={t.n}>
              <div className="take-big"><TakePicture output={t.output} big /></div>
              <figcaption className="take-caption">
                <span>
                  <strong>Take {t.n}</strong>
                  {t.model ? ` · ${modelName(t.model)}` : ""}
                  {t.cost_usd ? <span className="num"> · {money(t.cost_usd)}</span> : null}
                  <span className="muted"> · {ago(t.made_at)}</span>
                </span>
                {!t.current && t.differs_from_current.length > 0 && (
                  <span className="muted">Different from the node now: {t.differs_from_current.map(settingName).join(", ")}</span>
                )}
                {t.current ? <span className="up-to-date">In use</span>
                  : t.can_pick ? (
                    <button type="button" className="btn small primary" disabled={busy || node.status === "running"} onClick={() => void pick(t)}
                      title="Free: it is already made. The node gets this take's settings, and what is made from it follows.">
                      Use this one
                    </button>
                  ) : <span className="stale-note">{WHY_NOT[t.why_not ?? "inputs"]} Make a new take instead.</span>}
              </figcaption>
            </figure>
          ))}
        </div>
        {list.takes.length > 1 && (
          <>
            <div className="takes-strip" role="group" aria-label="All takes">
              {list.takes.map((t) => (
                <button key={t.n} type="button" aria-pressed={open.includes(t.n)} onClick={() => toggle(t.n)} title={`Take ${t.n}${t.current ? " (in use)" : ""}`}
                  className={!t.can_pick && !t.current ? "is-old" : undefined}>
                  <TakePicture output={t.output} />
                  <span className="num">{t.n}</span>
                </button>
              ))}
            </div>
            <p className="hint">Click takes here to show up to two side by side.</p>
          </>
        )}
      </div>
    </dialog>
  );
}

/**
 * Every version a paid node has made, newest first, the one in use marked. More tries and other
 * models are made without changing the node: it keeps showing its result until you pick a take.
 */
export function Takes({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const [list, setList] = useState<TakesList | null>(null);
  const [open, setOpen] = useState<number[]>([]);
  const [models, setModels] = useState(false);
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    api.takes(s.project.name, node.id).then((l) => { if (mine === seq.current) setList(l); }).catch(() => {});
  }, [s.project.name, node.id]);
  // every refresh of the project: a take finished, something upstream changed, a take was picked
  useEffect(load, [load, s.project]);

  const takes = list?.takes ?? [];
  const making = list?.making ?? [];
  const current = takes.find((t) => t.current);
  const compare = () => {
    const other = takes.find((t) => !t.current);
    setOpen([current?.n, other?.n].filter((n): n is number => n !== undefined));
  };

  return (
    <section className="takes" aria-label="Takes">
      <div className="takes-head">
        <h3 className="side-heading">Takes{takes.length ? <span className="muted num"> {takes.length}</span> : null}</h3>
        {takes.length > 1 && <button type="button" className="link-btn" onClick={compare}>Compare side by side</button>}
      </div>
      {!takes.length && !making.length && (
        <p className="hint">Every version you generate is kept here, so you can compare them and go back to one.</p>
      )}
      <div className="takes-actions">
        <TryButton node={node} req={{ count: TRIES }} label={takes.length ? `${TRIES} more tries` : `${TRIES} tries`}
          title="New tries with the same settings. The node keeps showing its result until you pick one." onStarted={load} />
        <button type="button" className="btn small ghost" aria-expanded={models} onClick={() => setModels((m) => !m)}>Try another model…</button>
      </div>
      {models && <ModelTries node={node} onStarted={() => { setModels(false); load(); }} />}
      {(takes.length > 0 || making.length > 0) && (
        <div className="takes-grid">
          {making.map((m) => (
            <div key={m.key} className="take-tile is-making" aria-busy="true">
              <span className="take-pic"><span className="pulse" aria-hidden="true" /></span>
              <span className="take-meta"><strong>Making…</strong>{m.model ? <span className="take-model-line">{modelName(m.model)}</span> : null}</span>
            </div>
          ))}
          {takes.map((t) => <TakeTile key={t.n} t={t} open={open.includes(t.n)} onOpen={() => setOpen([t.n])} />)}
        </div>
      )}
      {open.length > 0 && list && <TakeViewer node={node} list={list} open={open} setOpen={setOpen} />}
    </section>
  );
}
