import { useState } from "react";
import { api, money, type Failure, type Fix, type RunWarning } from "./api";
import { useStudio } from "./studio";

/**
 * A node that didn't work: why in one plain sentence, the fixes that fit as buttons, and the
 * provider's own words behind Details. A fix only changes settings (undo takes it back); generating
 * again is the node's own Generate button, with its price.
 */
export function FailureNote({ node, failure, compact, what }: {
  /** The node that failed, which the fixes change. */
  node: string;
  failure: Failure;
  /** On a node card: hint and fix notes go behind Details too. */
  compact?: boolean;
  /** What it is, e.g. "Clip": "Clip didn't work: …". */
  what?: string;
}) {
  const s = useStudio();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const apply = async (fix: Fix) => {
    setBusy(true);
    const r = await s.act(() => api.applyFix(s.project.name, node, fix.id, fix.model));
    setBusy(false);
    if (!r) return;
    const cost = r.estimate?.estimated_cost_usd;
    s.notify(`${r.message}${cost ? ` It costs about ${money(cost)} to generate.` : ""} Undo with ⌘Z.`);
    s.refresh();
  };
  const hint = `${failure.hint ?? ""}${failure.free ? " Nothing was charged." : ""}`.trim();
  return (
    <div className={`failure nodrag ${compact ? "compact" : ""}`} role="alert">
      <p className="failure-title"><strong>{what ? `${what} didn't work:` : "Didn't work:"}</strong> {failure.title}</p>
      {!compact && hint && <p className="failure-hint">{hint}</p>}
      {failure.fixes.length > 0 && (
        <ul className="failure-fixes">
          {failure.fixes.map((f) => (
            <li key={`${f.id}:${f.model ?? ""}`}>
              <button type="button" className="btn small" disabled={busy} title={f.note} onClick={() => void apply(f)}>{f.label}</button>
              {!compact && f.note ? <span className="failure-fix-note">{f.note}</span>
                : f.caution ? <span className="failure-fix-note">{f.caution}</span> : null}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? "Hide details" : "Details"}</button>
      {open && (
        <div className="failure-detail">
          {compact && hint && <p>{hint}</p>}
          {compact && failure.fixes.filter((f) => f.note).map((f) => <p key={`${f.id}:${f.model ?? ""}`}><strong>{f.label}:</strong> {f.note}</p>)}
          <p className="failure-raw">{failure.detail}</p>
        </div>
      )}
    </div>
  );
}

/** What the models will probably refuse, shown next to "Spend $x". It never blocks. */
export function SpendWarnings({ warnings, pop }: { warnings?: RunWarning[]; pop?: boolean }) {
  if (!warnings?.length) return null;
  return (
    <ul className={`spend-warnings ${pop ? "pop" : ""}`} role="note" aria-label="Before you spend">
      {warnings.map((w, i) => <li key={i}>{w.text}</li>)}
    </ul>
  );
}

/** What is known to make the chosen model refuse a request. */
export function ModelNotes({ notes }: { notes?: string[] }) {
  if (!notes?.length) return null;
  return <span className="model-notes">{notes.map((n, i) => <span key={i} className="model-note">{n}</span>)}</span>;
}
