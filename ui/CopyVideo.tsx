import { useEffect, useRef, useState } from "react";
import { api, mediaUrl, money, secs, thumbUrl, type Analysis, type DraftEstimate } from "./api";
import { ConfirmSpend } from "./ConfirmSpend";
import { useStudio } from "./studio";

const SOUND: Record<NonNullable<Analysis["audio"]>["kind"], string> = {
  speech: "Someone speaks",
  music: "Music or another tonal sound, no speech",
  effects: "Sound effects or noise, no speech or music",
  silent: "Silent",
};

const at = (t: number) => `${t.toFixed(2)} s`;

/**
 * "Copy a video you like": pick a video, see how it is built (free, on this machine), then have
 * a model draft the plan from it for a few cents. A take is a stretch with no cut, and each take
 * becomes one generated clip, so the fast camera moves inside a take are told apart from cuts.
 */
export function CopyVideo({ onClose }: { onClose(): void }) {
  const s = useStudio();
  const videos = s.assets.filter((a) => a.kind === "video");
  const [path, setPath] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [looking, setLooking] = useState(false);
  const [notes, setNotes] = useState("");
  const [price, setPrice] = useState<DraftEstimate | { error: string } | null>(null);
  const [pricing, setPricing] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // only the latest pick may show its result
  const picked = useRef<string | null>(null);

  const pick = async (p: string) => {
    picked.current = p;
    setPath(p);
    setAnalysis(null);
    setPrice(null);
    setLooking(true);
    const a = await s.act(() => api.analyze(p, s.project.name, notes.trim() || undefined));
    if (picked.current !== p) return;
    setLooking(false);
    if (a) {
      setAnalysis(a);
      setPrice(a.draft);
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const up = await s.act(() => api.upload([files[0]!]));
    if (!up) return;
    s.refreshAssets();
    const v = up.find((a) => a.kind === "video");
    if (v) void pick(v.path);
    else s.notify("That isn't a video. Pick a video file to copy.", "error");
  };

  // what you write changes what is sent, so the price is worked out again
  useEffect(() => {
    if (!analysis || !path) return;
    setPricing(true);
    const t = setTimeout(() => {
      api.draftEstimate(path, s.project.name, notes.trim() || undefined)
        .then(setPrice, (e: Error) => setPrice({ error: e.message }))
        .finally(() => setPricing(false));
    }, 400);
    return () => clearTimeout(t);
  }, [notes]);

  const draft = async () => {
    if (!path || !price || "error" in price) return;
    setDrafting(true);
    const r = await s.act(() => api.draftFromReference(s.project.name, {
      path, maxCostUsd: price.estimated_cost_usd, ...(notes.trim() ? { notes: notes.trim() } : {}),
    }));
    setDrafting(false);
    if (!r) return;
    s.refresh();
    s.notify(`Drafted ${r.storyboard.shots.length} ${r.storyboard.shots.length === 1 ? "shot" : "shots"} for ${money(r.cost_usd)}. Look it over, then approve the plan or ask for changes.`);
    onClose();
  };

  const estimate = price && !("error" in price)
    ? { targets: [], will_run: [], cached: [], estimated_cost_usd: price.estimated_cost_usd, budget: s.project.budget }
    : null;

  return (
    <section className="copy-video" aria-labelledby="copy-h">
      <div className="board-section-head">
        <h2 id="copy-h">Copy a video you like</h2>
        <button type="button" className="icon-btn copy-close" onClick={onClose} aria-label="Close" title="Close">×</button>
      </div>
      <p className="muted">
        Pick a video and Contenter works out how it is made: where each continuous take starts and ends (each one becomes one
        generated clip), which changes are cuts and which are fast camera moves inside a take, and what you hear. That part is free.
      </p>

      <div className="ref-pick">
        {videos.length ? (
          <ul className="ref-videos" aria-label="Your videos">
            {videos.map((v) => (
              <li key={v.path}>
                <button type="button" className={`ref-video ${path === v.path ? "active" : ""}`} aria-pressed={path === v.path} onClick={() => void pick(v.path)}>
                  <img src={thumbUrl(v.path, 240)} alt="" loading="lazy" />
                  <span className="ref-video-name">{v.path.replace("assets/", "")}</span>
                  {v.duration ? <span className="muted num">{secs(v.duration)}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="hint">No videos in Your media yet.</p>}
        <button type="button" className="btn" onClick={() => fileRef.current?.click()}>Upload a video</button>
        <input ref={fileRef} type="file" hidden accept="video/*" onChange={(e) => { void upload(e.target.files); e.target.value = ""; }} />
      </div>

      {looking && <p className="turn yours" role="status">Looking at the video…</p>}

      {analysis && (
        <>
          <div className="ref-summary">
            <p>{analysis.summary}</p>
            <TakeBar a={analysis} />
            <ul className="ref-legend" aria-hidden="true">
              {analysis.boundaries.some((b) => b.kind === "cut") && <li><span className="swatch cut" /> Cut: a new take starts</li>}
              {analysis.boundaries.some((b) => b.kind === "dissolve") && <li><span className="swatch dissolve" /> Crossfade: a new take fades in</li>}
              {analysis.boundaries.some((b) => b.kind === "fast_move") && <li><span className="swatch move" /> Fast camera move or fast action, inside a take</li>}
            </ul>
          </div>

          <ol className="ref-takes">
            {analysis.takes.map((t, i) => (
              <li key={t.start} className="ref-take">
                <div className="ref-take-head">
                  <span className="ref-take-n">Take {i + 1}</span>
                  <span className="muted num">{at(t.start)} to {at(t.end)}</span>
                  <span className="num">{secs(t.seconds)}</span>
                  {t.moves ? <span className="muted">{t.moves} fast camera {t.moves === 1 ? "move" : "moves"}</span> : null}
                </div>
                <div className="ref-frames">
                  {t.keyframes.map((k, j) => (
                    <figure key={k.file}>
                      <img src={mediaUrl(k.file)} alt={`Take ${i + 1} at ${at(k.time)}`} loading="lazy" style={{ aspectRatio: `${analysis.width} / ${analysis.height}` }} />
                      <figcaption className="num">{j === 0 ? `opens at ${at(k.time)}` : at(k.time)}</figcaption>
                    </figure>
                  ))}
                </div>
              </li>
            ))}
          </ol>

          <div className="ref-sound">
            <h3 className="side-heading">Sound</h3>
            {analysis.audio ? (
              <>
                <p>
                  {SOUND[analysis.audio.kind]} <span className="muted">(a rough guess)</span>
                  {analysis.audio.loudnessLufs !== null && <>. Loudness about <span className="num">{Math.round(analysis.audio.loudnessLufs)} LUFS</span></>}
                  {analysis.audio.hits.length ? <>. Sudden sounds at <span className="num">{analysis.audio.hits.map((h) => h.time.toFixed(1)).join(", ")} s</span></> : null}
                  {analysis.audio.silence.length ? <>. Silent {analysis.audio.silence.map((x) => `${x.start.toFixed(1)} to ${x.end.toFixed(1)} s`).join(", ")}</> : null}.
                </p>
                {analysis.spectrogram && <img className="ref-spectrogram" src={mediaUrl(analysis.spectrogram)} alt="Spectrogram: how the sound's pitches change over time" loading="lazy" />}
              </>
            ) : <p className="muted">This video has no sound.</p>}
          </div>

          <div className="ref-draft">
            <label htmlFor="ref-notes">Anything to change? <span className="muted">Optional</span></label>
            <textarea id="ref-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
              placeholder="For example: make it about my coffee brand, keep the look and the timing." />
            <p className="hint">
              A model looks at the frames above and writes your plan: one shot per take, at the take's length, with the opening
              still, the motion in that one take and its sound. Nothing is generated until you approve the plan.
              {s.project.storyboard ? " This replaces your current plan; Undo brings it back." : ""}
            </p>
            <div className="button-row">
              <ConfirmSpend
                className="btn generate"
                label={drafting ? "Drafting…" : "Draft the plan from it"}
                estimate={estimate}
                disabled={!estimate || pricing || drafting}
                title={price && "error" in price ? price.error : undefined}
                onRun={() => void draft()}
              />
            </div>
            {price && "error" in price && <p className="note">{price.error}</p>}
          </div>
        </>
      )}
    </section>
  );
}

/** The whole video as a bar: takes as segments, cuts as lines, crossfades as bands, fast moves as marks. */
function TakeBar({ a }: { a: Analysis }) {
  const pct = (t: number) => `${(t / a.duration) * 100}%`;
  return (
    <div className="take-bar" role="img" aria-label={a.summary}>
      {a.takes.map((t, i) => (
        <span key={t.start} className={`take-seg ${i % 2 ? "odd" : ""}`} style={{ left: pct(t.start), width: pct(t.end - t.start) }}>
          <span className="take-seg-n num">{i + 1}</span>
        </span>
      ))}
      {a.boundaries.map((b) => {
        const from = b.kind === "cut" ? b.time : b.start ?? b.time;
        const to = b.kind === "cut" ? b.time : b.end ?? b.time;
        const what = b.kind === "cut" ? "Cut" : b.kind === "dissolve" ? "Crossfade" : "Fast camera move";
        return (
          <span key={`${b.kind}${b.time}`} className={`mark ${b.kind}`} style={{ left: pct(from), ...(b.kind === "cut" ? {} : { width: pct(to - from) }) }}
            title={`${what} at ${at(b.time)}`} />
        );
      })}
    </div>
  );
}
