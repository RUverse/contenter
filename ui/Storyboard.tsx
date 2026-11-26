import { useState } from "react";
import { api, mediaUrl, secs, thumbUrl, type ItemView, type ShotView, type Stage, type StepView, type Storyboard as SB } from "./api";
import { AutopilotPanel } from "./Autopilot";
import { CopyVideo } from "./CopyVideo";
import { outputKind, useStudio } from "./studio";
import { FailureNote } from "./Failure";

/**
 * The plan your agent wrote, and where it stands. You approve or ask for changes here, item by
 * item; the agent reads that over MCP before it spends. Every verdict sticks to exactly what you
 * looked at: when the agent changes something, it comes back to you.
 */
export function StoryboardView() {
  const s = useStudio();
  const sb = s.project.storyboard;
  const [copying, setCopying] = useState(false);
  if (!sb && copying) return <div className="board"><CopyVideo onClose={() => setCopying(false)} /></div>;
  if (!sb) {
    return (
      <div className="board board-empty">
        <div>
          <h2>No storyboard yet</h2>
          <p className="muted">
            Ask your agent for what you want to make, for example “a 10 second reel of the character in a café,
            hook text Monday mornings be like”. It writes the plan here first: the idea, the script and the shots.
            You approve it or ask for changes, then it makes one image per shot for you to check, and only then the video.
          </p>
          <p className="hint">Nothing that costs money runs for your agent until you approve the plan.</p>
          <p>Or start from a video you like: <button type="button" className="btn small" onClick={() => setCopying(true)}>Copy a video you like</button></p>
          <AutopilotPanel />
        </div>
      </div>
    );
  }
  const still = sb.kind === "still";
  return (
    <div className="board">
      <Stepper sb={sb} />
      <TurnLine sb={sb} />
      <AutopilotPanel />
      {copying && <CopyVideo onClose={() => setCopying(false)} />}

      <section className="board-plan" aria-labelledby="plan-h">
        <div className="board-section-head">
          <h2 id="plan-h">Plan</h2>
          <span className="muted">{still ? `${sb.shots.length} ${sb.shots.length === 1 ? "image" : "images"}` : planLength(sb)}</span>
          {!copying && <button type="button" className="link-btn copy-open" onClick={() => setCopying(true)}>Copy a video you like</button>}
        </div>
        <p className="brief">{sb.brief}</p>
        {sb.script && <blockquote className="script">{sb.script}</blockquote>}
        <Verdict target="plan" item={sb.plan} approveLabel="Approve plan" />
      </section>

      <section aria-labelledby="shots-h">
        <div className="board-section-head"><h2 id="shots-h">{still ? "Images" : "Shots"}</h2></div>
        <ol className="shots">
          {sb.shots.map((shot, i) => <ShotCard key={shot.id} shot={shot} n={i + 1} sb={sb} />)}
        </ol>
      </section>

      {sb.final && (
        <section className="board-final" aria-labelledby="final-h">
          <div className="board-section-head"><h2 id="final-h">Final cut</h2></div>
          <div className="final-row">
            {sb.final.file ? (
              <button type="button" className="final-thumb" onClick={() => s.setPreviewMode("export")} aria-label="Play the exported video in the preview">
                <img src={`${thumbUrl(sb.final.file, 200)}&v=${s.reelVersion}`} alt="" />
              </button>
            ) : <div className="final-thumb placeholder" aria-hidden="true" />}
            <div className="final-body">
              <p className="muted">{sb.final.file ? "The exported video. Play it in the preview on the right." : "Your agent exports the video once every clip is approved."}</p>
              {sb.stage === "edit" || sb.stage === "done" ? <Verdict target="final" item={sb.final} approveLabel="Approve the cut" /> : null}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function planLength(sb: SB) {
  const total = sb.shots.reduce((t, x) => t + (x.seconds ?? 0), 0);
  return `${sb.shots.length} ${sb.shots.length === 1 ? "shot" : "shots"}${total ? `, about ${secs(total)}` : ""}`;
}

// ------------------------------------------------------------ progress

const STEPS: Record<SB["kind"], { stage: Stage; label: string }[]> = {
  video: [
    { stage: "plan", label: "Plan" }, { stage: "stills", label: "Stills" }, { stage: "motion", label: "Motion" },
    { stage: "edit", label: "Sound & edit" }, { stage: "done", label: "Done" },
  ],
  still: [{ stage: "plan", label: "Plan" }, { stage: "stills", label: "Images" }, { stage: "done", label: "Done" }],
};

function Stepper({ sb }: { sb: SB }) {
  const steps = STEPS[sb.kind];
  const at = steps.findIndex((x) => x.stage === sb.stage);
  return (
    <ol className="stepper" aria-label="Progress">
      {steps.map((x, i) => (
        <li key={x.stage} className={i < at || sb.stage === "done" ? "done" : i === at ? "current" : ""} aria-current={i === at ? "step" : undefined}>
          <span className="step-dot" aria-hidden="true">{i < at || sb.stage === "done" ? "✓" : i + 1}</span>
          {x.label}
        </li>
      ))}
    </ol>
  );
}

/** Whose move it is, in plain words. */
function TurnLine({ sb }: { sb: SB }) {
  // shots are only up for review once the plan is approved
  const items = sb.plan.state !== "approved" ? [sb.plan] : [
    sb.plan,
    ...sb.shots.flatMap((x) => [x.still, ...(x.clip ? [x.clip] : [])]),
    ...(sb.final && (sb.stage === "edit" || sb.stage === "done") ? [sb.final] : []),
  ];
  const auto = new Set(sb.autopilot?.approve ?? []);
  const onAutopilot = (x: ItemView) => x === sb.plan ? auto.has("plan")
    : sb.shots.some((y) => y.still === x) ? auto.has("stills") : sb.shots.some((y) => y.clip === x) && auto.has("clips");
  const agentChecks = items.filter((x) => x.state === "waiting" && onAutopilot(x)).length;
  const yours = items.filter((x) => x.state === "waiting" && !onAutopilot(x)).length;
  const asked = items.filter((x) => x.state === "changes").length;
  let text: string;
  if (sb.stage === "done") text = sb.kind === "still" ? "Done: every image is approved." : "Done: the cut is approved.";
  else if (yours) text = `Your turn: ${yours} ${yours === 1 ? "thing" : "things"} to review.${asked ? ` Your agent is working on ${asked} change ${asked === 1 ? "request" : "requests"}.` : ""}`;
  else if (asked) text = `Your agent is working on ${asked} change ${asked === 1 ? "request" : "requests"}.`;
  else if (agentChecks) text = `On autopilot: your agent is checking ${agentChecks} ${agentChecks === 1 ? "thing" : "things"} itself. You can still review ${agentChecks === 1 ? "it" : "them"}.`;
  else text = sb.stage === "plan" ? "Your agent is writing the plan." : "Your agent is working on the next step.";
  return <p className={`turn ${yours ? "yours" : ""}`} role="status">{text}</p>;
}

// ------------------------------------------------------------ shots

function ShotCard({ shot, n, sb }: { shot: ShotView; n: number; sb: SB }) {
  const s = useStudio();
  // show the furthest step that has something to look at
  const [tab, setTab] = useState<"still" | "clip" | null>(null);
  const hasClip = !!shot.clip?.file;
  const show: "still" | "clip" = tab ?? (hasClip ? "clip" : "still");
  const step = show === "clip" ? shot.clip! : shot.still;
  const still = sb.kind === "still";
  const planned = sb.plan.state === "approved";

  return (
    <li className="shot">
      <header className="shot-head">
        <span className="shot-n num">{n}</span>
        <span className="shot-id">{shot.id}</span>
        {shot.stillOnly && sb.kind === "video" ? <span className="muted">still</span> : null}
        {shot.seconds ? <span className="muted num">{secs(shot.seconds)}</span> : null}
      </header>

      {shot.clip?.node ? (
        <div className="seg shot-tabs" role="tablist" aria-label={`Shot ${n} view`}>
          <button type="button" role="tab" aria-selected={show === "still"} className={show === "still" ? "active" : ""} onClick={() => setTab("still")}>Still</button>
          <button type="button" role="tab" aria-selected={show === "clip"} className={show === "clip" ? "active" : ""} onClick={() => setTab("clip")}>Clip</button>
        </div>
      ) : null}

      <ShotMedia step={step} label={`Shot ${n} ${show}`} aspect={`${s.project.format.width} / ${s.project.format.height}`} />
      {([["Still", shot.still], ["Clip", shot.clip]] as const).map(([what, st]) => st?.failure
        ? <FailureNote key={what} node={st.failure.node} failure={st.failure} what={still ? "Image" : what} />
        : null)}

      <dl className="shot-text">
        <div><dt>Seen</dt><dd>{shot.seen}</dd></div>
        {shot.said && <div><dt>Said</dt><dd>“{shot.said}”</dd></div>}
        {shot.onScreen && <div><dt>On screen</dt><dd className="on-screen">{shot.onScreen}</dd></div>}
      </dl>

      {planned && (
        <div className="shot-steps">
          <Step label={still ? "Image" : "Still"} target={`${shot.id}.still`} step={shot.still} shot={shot.id} field="still" />
          {shot.clip && <Step label="Clip" target={`${shot.id}.clip`} step={shot.clip} shot={shot.id} field="clip" />}
        </div>
      )}
    </li>
  );
}

function ShotMedia({ step, label, aspect }: { step: StepView; label: string; aspect: string }) {
  const s = useStudio();
  const selected = s.selection?.kind === "node" && s.selection.id === step.node;
  if (!step.node || !step.file) {
    return (
      <div className="shot-media empty" style={{ aspectRatio: aspect }}>
        <span>{step.failure ? "Didn't work" : step.node ? "Not generated yet" : "No image yet"}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`shot-media ${selected ? "is-selected" : ""}`}
      style={{ aspectRatio: aspect }}
      onClick={() => s.select({ kind: "node", id: step.node! })}
      aria-label={`${label}: show ${step.node} in the preview and settings`}
      title="Show it in the preview, with its settings"
    >
      {step.kind === "video"
        ? <video src={mediaUrl(step.file)} muted loop playsInline preload="metadata" onMouseEnter={(e) => void e.currentTarget.play().catch(() => {})} onMouseLeave={(e) => e.currentTarget.pause()} />
        : <img src={thumbUrl(step.file, 360)} alt="" loading="lazy" />}
      {step.kind === "video" && <span className="shot-play" aria-hidden="true">▶</span>}
    </button>
  );
}

function Step({ label, target, step, shot, field }: { label: string; target: string; step: StepView; shot: string; field: "still" | "clip" }) {
  const s = useStudio();
  const want = field === "still" ? "image" : "video";
  if (!step.node) {
    // the agent usually links nodes; you can link one yourself
    const candidates = s.project.nodes.filter((x) => outputKind(s.project, x.id) === want);
    return (
      <div className="step">
        <span className="step-label">{label}</span>
        {candidates.length ? (
          <select className="link-select" value="" aria-label={`Link a node as shot ${shot}'s ${label.toLowerCase()}`}
            onChange={(e) => e.target.value && void s.act(() => api.linkShot(s.project.name, shot, { [field]: e.target.value })).then(s.refresh)}>
            <option value="">Link a node…</option>
            {candidates.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}
          </select>
        ) : <span className="muted">Your agent makes this next</span>}
      </div>
    );
  }
  return (
    <div className="step">
      <span className="step-label">{label}</span>
      {step.state === "todo"
        ? <span className="muted">{step.failure ? "Didn't work" : step.lastNote ? "Being redone" : "Not generated yet"} <span className="step-node">{step.node}</span></span>
        : <Verdict target={target} item={step} compact />}
    </div>
  );
}

// ------------------------------------------------------------ verdicts

/** Approve / ask for changes on one item, or what you decided (with a way to take it back). */
function Verdict({ target, item, approveLabel = "Approve", compact }: { target: string; item: ItemView; approveLabel?: string; compact?: boolean }) {
  const s = useStudio();
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (verdict: "approved" | "changes" | "clear", text?: string) => {
    setBusy(true);
    const ok = await s.act(() => api.review(s.project.name, target, verdict, text));
    setBusy(false);
    if (ok) { setAsking(false); setNote(""); s.refresh(); }
  };

  if (item.state === "todo") return <span className="muted">Nothing to review yet</span>;

  if (item.state === "approved" || item.state === "changes") {
    return (
      <div className={`verdict ${compact ? "compact" : ""}`}>
        <span className={`pill ${item.state} ${item.by === "autopilot" ? "auto" : ""}`}
          title={item.by === "autopilot" ? "Your agent approved this itself, on the autopilot you allowed. Undo it to review it yourself." : undefined}>
          {item.by === "autopilot" ? <><span aria-hidden="true">✓</span> Agent approved</>
            : item.state === "approved" ? <><span aria-hidden="true">✓</span> Approved</> : <><span aria-hidden="true">↺</span> Changes asked</>}
          {item.by === "agent" && <span className="pill-by"> via your agent</span>}
          {item.by === "autopilot" && <span className="pill-by"> on autopilot</span>}
        </span>
        <button type="button" className="link-btn" disabled={busy} onClick={() => void send("clear")}>Undo</button>
        {item.state === "changes" && item.note && <p className="note">“{item.note}”</p>}
      </div>
    );
  }

  // waiting for you
  return (
    <div className={`verdict waiting ${compact ? "compact" : ""}`}>
      {item.lastNote && <p className="note earlier">You asked: “{item.lastNote}”. Here is the new version.</p>}
      {asking ? (
        <form className="ask" onSubmit={(e) => { e.preventDefault(); if (note.trim()) void send("changes", note); }}>
          <label className="sr-only" htmlFor={`note-${target}`}>What should change?</label>
          <textarea id={`note-${target}`} autoFocus rows={compact ? 2 : 3} value={note} placeholder="What should change? Your agent reads this."
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && note.trim()) void send("changes", note); if (e.key === "Escape") setAsking(false); }} />
          <div className="button-row">
            <button type="submit" className="btn small" disabled={!note.trim() || busy}>Send to agent</button>
            <button type="button" className="btn ghost small" onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="button-row">
          <button type="button" className="btn small approve" disabled={busy} onClick={() => void send("approved")}>{approveLabel}</button>
          <button type="button" className="btn ghost small" disabled={busy} onClick={() => setAsking(true)}>Ask for changes</button>
        </div>
      )}
    </div>
  );
}
