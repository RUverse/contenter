import { useState } from "react";
import { api, money, type Autopilot, type AutopilotStage, type ProjectSpending } from "./api";
import { useStudio } from "./studio";

/**
 * Autopilot: which steps your agent may approve on its own, and the most this project may spend.
 * It is off until you turn it on here, or until you tell your agent in chat; then your words are
 * shown here so you can see what it is going on. The final cut always comes back to you.
 */
export function AutopilotPanel() {
  const s = useStudio();
  const sb = s.project.storyboard;
  const spending = s.project.spending;
  const auto = sb?.autopilot ?? null;
  const [editing, setEditing] = useState<"autopilot" | "cap" | null>(null);

  // a project without a storyboard can still have a spending cap
  if (!sb) {
    return (
      <section className="autopilot" aria-labelledby="cap-h">
        <div className="autopilot-head"><h2 id="cap-h">Spending cap</h2></div>
        {editing === "cap"
          ? <CapForm spending={spending} onDone={() => setEditing(null)} />
          : <CapLine spending={spending} onChange={() => setEditing("cap")} />}
      </section>
    );
  }
  const still = sb.kind === "still";
  const names: Record<AutopilotStage, string> = { plan: "the plan", stills: still ? "images" : "stills", clips: "clips" };
  const stages = (auto?.approve ?? []).filter((x) => !(still && x === "clips"));

  return (
    <section className={`autopilot ${auto ? "on" : ""}`} aria-labelledby="autopilot-h">
      <div className="autopilot-head">
        <h2 id="autopilot-h">Autopilot</h2>
        <span className={`pill ${auto ? "auto-on" : ""}`}>{auto ? "On" : "Off"}</span>
      </div>

      {editing === "autopilot" ? (
        <AutopilotForm auto={auto} still={still} spending={spending} onDone={() => setEditing(null)} />
      ) : auto ? (
        <>
          <p>
            Your agent approves {list(stages.map((x) => names[x]))} on its own, and goes on without waiting for you.
            {still ? "" : " The final cut always comes back to you."} You can still check anything yourself.
          </p>
          <Said auto={auto} />
          {editing === "cap" ? <CapForm spending={spending} onDone={() => setEditing(null)} /> : <CapLine spending={spending} />}
          <div className="button-row">
            <button type="button" className="btn small" onClick={() => setEditing("autopilot")}>Change</button>
            <button type="button" className="btn ghost small" onClick={() => void s.act(() => api.setAutopilot(s.project.name, { approve: [] })).then((r) => {
              if (r) { s.notify("Autopilot is off. Your agent waits for you at every step again."); s.refresh(); }
            })}>Turn off</button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">Your agent waits for you to approve each step. Turn autopilot on to let it approve some steps itself, within a spending cap.</p>
          {editing === "cap"
            ? <CapForm spending={spending} onDone={() => setEditing(null)} />
            : <CapLine spending={spending} onChange={() => setEditing("cap")} />}
          <div className="button-row">
            <button type="button" className="btn small" onClick={() => setEditing("autopilot")}>Turn on…</button>
          </div>
        </>
      )}
    </section>
  );
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Where autopilot came from: your own click here, or your words in the chat. */
function Said({ auto }: { auto: Autopilot }) {
  if (auto.set_in === "editor") return <p className="autopilot-said muted">You turned it on here, {when(auto.set_at)}.</p>;
  return (
    <figure className="autopilot-said">
      <blockquote>“{auto.user_said}”</blockquote>
      <figcaption className="muted">What you told your agent. It turned autopilot on from this, {when(auto.set_at)}.</figcaption>
    </figure>
  );
}

/** Spent so far, against the cap. */
function CapLine({ spending, onChange }: { spending: ProjectSpending; onChange?(): void }) {
  const s = useStudio();
  const cap = spending.cap_usd;
  const used = cap ? Math.min(1, (spending.spent_usd + spending.in_flight_usd) / cap) : 0;
  return (
    <div className="cap-line">
      {cap !== null ? (
        <>
          <span>
            <span className="num">{money(spending.spent_usd)}</span> spent of a <span className="num">{money(cap)}</span> cap
            {spending.in_flight_usd ? <span className="muted"> (+<span className="num">{money(spending.in_flight_usd)}</span> generating)</span> : null}
          </span>
          <span className={`meter ${used >= 1 ? "full" : ""}`} aria-hidden="true"><span style={{ width: `${used * 100}%` }} /></span>
          {used >= 1 && <span className="hint">The cap is used up: paid steps are refused until you raise it.</span>}
        </>
      ) : (
        <span><span className="num">{money(spending.spent_usd)}</span> spent on this project. <span className="muted">No cap.</span></span>
      )}
      {onChange && (
        <span className="cap-actions">
          <button type="button" className="link-btn" onClick={onChange}>{cap === null ? "Set a cap" : "Change cap"}</button>
          {cap !== null && !s.project.storyboard?.autopilot && (
            <button type="button" className="link-btn" onClick={() => void s.act(() => api.setProjectCap(s.project.name, null)).then((r) => r && s.refresh())}>Remove cap</button>
          )}
        </span>
      )}
    </div>
  );
}

function CapForm({ spending, onDone }: { spending: ProjectSpending; onDone(): void }) {
  const s = useStudio();
  const [value, setValue] = useState(spending.cap_usd !== null ? String(spending.cap_usd) : "");
  const usd = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(usd) && usd >= 0;
  const save = async () => {
    if (!valid) return;
    const r = await s.act(() => api.setProjectCap(s.project.name, usd));
    if (r) { s.notify(`This project may spend ${money(usd)} in all.`); s.refresh(); onDone(); }
  };
  return (
    <form className="cap-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <CapInput value={value} onChange={setValue} spent={spending.spent_usd} />
      <div className="button-row">
        <button type="submit" className="btn small" disabled={!valid}>Save cap</button>
        <button type="button" className="btn ghost small" onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

function CapInput({ value, onChange, spent }: { value: string; onChange(v: string): void; spent: number }) {
  return (
    <label className="field cap-field">
      <span className="field-label">Most this project may spend, in all</span>
      <span className="field-input-wrap money">
        <span className="prefix">$</span>
        <input type="number" min={0} step={1} inputMode="decimal" value={value} autoFocus onChange={(e) => onChange(e.target.value)} />
      </span>
      <span className="hint">Counts the <span className="num">{money(spent)}</span> already spent. A step that would go over it is refused, for you and your agent.</span>
    </label>
  );
}

function AutopilotForm({ auto, still, spending, onDone }: { auto: Autopilot | null; still: boolean; spending: ProjectSpending; onDone(): void }) {
  const s = useStudio();
  const all: AutopilotStage[] = still ? ["plan", "stills"] : ["plan", "stills", "clips"];
  const [stages, setStages] = useState<AutopilotStage[]>(auto?.approve.filter((x) => all.includes(x)) ?? all);
  const [cap, setCap] = useState(spending.cap_usd ? String(spending.cap_usd) : "");
  const usd = Number(cap);
  const valid = stages.length > 0 && cap.trim() !== "" && Number.isFinite(usd) && usd > 0;
  const labels: Record<AutopilotStage, { name: string; what: string }> = {
    plan: { name: "The plan", what: "the idea, script and shot list" },
    stills: { name: still ? "Images" : "Stills", what: still ? "each finished image" : "one image per shot, before it is animated" },
    clips: { name: "Clips", what: "each shot's video, the most expensive step" },
  };
  const save = async () => {
    if (!valid) return;
    const r = await s.act(() => api.setAutopilot(s.project.name, { approve: stages, cap_usd: usd }));
    if (r) { s.notify(auto ? "Autopilot updated." : `Autopilot is on, with a ${money(usd)} cap.`); s.refresh(); onDone(); }
  };
  return (
    <form className="autopilot-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset className="field">
        <legend className="field-label">Your agent may approve on its own</legend>
        {all.map((x) => (
          <label key={x} className="field check">
            <input type="checkbox" checked={stages.includes(x)}
              onChange={(e) => setStages((cur) => (e.target.checked ? [...cur, x] : cur.filter((y) => y !== x)))} />
            <span>{labels[x].name} <span className="muted">· {labels[x].what}</span></span>
          </label>
        ))}
        {!still && <span className="hint">The final cut always comes back to you.</span>}
      </fieldset>
      <CapInput value={cap} onChange={setCap} spent={spending.spent_usd} />
      <div className="button-row">
        <button type="submit" className="btn small approve" disabled={!valid}>{auto ? "Save" : "Turn on autopilot"}</button>
        <button type="button" className="btn ghost small" onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

/** Spent against the project's cap, for the top bar. Nothing when the project has no cap. */
export function CapMeter() {
  const { project } = useStudio();
  const sp = project.spending;
  if (sp.cap_usd === null) return null;
  const used = Math.min(1, (sp.spent_usd + sp.in_flight_usd) / Math.max(0.01, sp.cap_usd));
  return (
    <div className={`budget cap ${used >= 1 ? "full" : ""}`} title="Spent on this project, of its cap. Change it in the Storyboard tab, under Autopilot.">
      <span><span className="num">{money(sp.spent_usd)}</span> of <span className="num">{money(sp.cap_usd)}</span> cap</span>
      <span className="meter" aria-hidden="true"><span style={{ width: `${used * 100}%` }} /></span>
    </div>
  );
}
