import { useEffect, useMemo, useState } from "react";
import { usesEntry } from "../src/core/library-tokens";
import { VIEW_LABELS, api, thumbUrl, type LibraryItem, type LibraryKind, type ProjectNode } from "./api";
import { libraryChanged, spliceToken, useActivePrompt, useLibraryVersion } from "./libraryForms";
import { TEXT_FIELD, modelName, nodeName, sceneResult, useStudio, type StudioCtx } from "./studio";

const KINDS: { id: LibraryKind; label: string; empty: string }[] = [
  { id: "style", label: "Styles", empty: "Select the words that describe a look in any prompt and choose Save to library." },
  { id: "prompt", label: "Snippets", empty: "Camera moves, sound recipes, anything you type again: select it in a prompt and choose Save to library." },
  { id: "character", label: "Characters", empty: "Open a picture's settings and choose Save as character, to keep a person's photos and description for the next video." },
];

/** Where Insert puts a token: the prompt last clicked into, or the selected node's text. */
interface InsertTarget { node: ProjectNode; insert(token: string): Promise<void> }

function useInsertTarget(): InsertTarget | null {
  const s = useStudio();
  const active = useActivePrompt();
  const sel = s.selection?.kind === "node" ? s.project.nodes.find((n) => n.id === (s.selection as { id: string }).id) : undefined;
  const selText = sel && TEXT_FIELD[sel.type] ? sel : undefined;
  const activeNode = active ? s.project.nodes.find((n) => n.id === active.nodeId) : undefined;
  if (active && activeNode && (!selText || selText.id === activeNode.id)) return { node: activeNode, insert: active.insert };
  if (selText) {
    return {
      node: selText,
      insert: async (token) => {
        const key = TEXT_FIELD[selText.type]!.key;
        const value = String(selText.params[key] ?? "");
        await s.act(() => api.updateNode(s.project.name, selText.id, { params: { [key]: spliceToken(value, value.length, value.length, token).text } }));
        s.refresh();
      },
    };
  }
  return null;
}

/** The nodes of the open project that use an entry: by its token, or (a character) by showing its pictures. */
function usersOf(nodes: ProjectNode[], item: LibraryItem): ProjectNode[] {
  return nodes.filter((n) => usesEntry(n.params, item.kind, item.id)
    || (item.kind === "character" && n.type === "media.load" && !!item.paths?.includes(String(n.params.path ?? ""))));
}

/** The library tab: reusable styles, snippets and characters, to put in prompts and projects. */
export function LibraryTab() {
  const s = useStudio();
  const version = useLibraryVersion();
  const [items, setItems] = useState<LibraryItem[] | null>(null);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<LibraryKind | null>(null);
  const target = useInsertTarget();

  useEffect(() => {
    let alive = true;
    api.library().then((l) => alive && setItems(l)).catch((e: Error) => alive && s.notify(e.message, "error"));
    return () => { alive = false; };
  }, [version]);

  // the clip whose canvas is open, when it shows something a look can go after
  const clip = useMemo(() => {
    const sc = s.scene;
    if (!sc || !sceneResult(s.project, sc)) return null;
    return [...s.project.layout.clips, ...s.project.layout.overlays].find((c) => c.scene === sc)?.id ?? null;
  }, [s.project, s.scene]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (items ?? []).filter((e) => (!kind || e.kind === kind)
    && words.every((w) => `${e.title} ${e.id} ${e.text} ${e.notes ?? ""}`.toLowerCase().includes(w)));

  return (
    <section className="lib" aria-label="Library">
      <p className="hint">
        Styles, snippets and characters you use again. In a prompt they show as {"{{style:name}}"} and are filled in when it
        generates, so a change here reaches every prompt that uses them.
      </p>
      <input type="search" className="lib-search" value={q} placeholder="Search" aria-label="Search the library" onChange={(e) => setQ(e.target.value)} />
      <div className="lib-seg lib-kinds" role="radiogroup" aria-label="Show">
        <button type="button" role="radio" aria-checked={!kind} className={!kind ? "active" : ""} onClick={() => setKind(null)}>All</button>
        {KINDS.map((k) => (
          <button key={k.id} type="button" role="radio" aria-checked={kind === k.id} className={kind === k.id ? "active" : ""} onClick={() => setKind(k.id)}>{k.label}</button>
        ))}
      </div>
      <p className="hint lib-target">
        {target ? <>Insert puts it in <strong>{nodeName(target.node)}</strong>.</> : "Click into a prompt, and Insert puts an entry there."}
      </p>
      {items === null ? <p className="hint">Loading…</p> : KINDS.filter((k) => !kind || k.id === kind).map((k) => {
        const list = shown.filter((e) => e.kind === k.id);
        if (!list.length && (words.length || !kind)) return null;
        return (
          <section key={k.id} aria-label={k.label}>
            <h3 className="side-heading">{k.label}</h3>
            {list.length ? (
              <ul className="lib-list">
                {list.map((e) => <li key={`${e.kind}:${e.id}`}><Entry item={e} target={target} clip={clip} /></li>)}
              </ul>
            ) : <p className="hint">{k.empty}</p>}
          </section>
        );
      })}
      {items !== null && !shown.length && (words.length ? <p className="hint">Nothing matches “{q}”.</p> : !kind && <p className="hint">Your library is empty.</p>)}
      <p className="hint">Saved as files in library/ in this folder.</p>
    </section>
  );
}

/** Words for a style's look: "16mm film, LUT, warmer". */
function lookWords(look: NonNullable<LibraryItem["look"]>): string {
  const out: string[] = [];
  if (look.film) out.push(look.film.preset && look.film.preset !== "none" ? `${look.film.preset === "vhs" ? "VHS" : String(look.film.preset)} film look` : "film look");
  if (look.adjust) out.push(look.adjust.lut ? "a color LUT" : "color changes");
  return out.join(" and ");
}

function Entry({ item, target, clip }: { item: LibraryItem; target: InsertTarget | null; clip: string | null }) {
  const s = useStudio();
  const [more, setMore] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const used = usersOf(s.project.nodes, item);
  const long = item.text.length > 140;

  const insert = async () => {
    if (!target) return;
    await target.insert(item.token);
    s.notify(`Put ${item.token} in ${nodeName(target.node)}.`);
  };
  const copy = () => {
    navigator.clipboard.writeText(item.token).then(
      () => s.notify(`Copied ${item.token}. Paste it into any prompt.`),
      () => s.notify(`Couldn't copy. Type ${item.token} into a prompt instead.`, "error"),
    );
  };
  const addToProject = async () => {
    setBusy(true);
    try {
      const r = await s.act(() => api.useCharacter(s.project.name, item.id));
      if (!r) return;
      let wired = "";
      if (target) {
        await target.insert(r.token);
        // the first picture as a reference, when the node has a free reference input
        const t = target.node;
        const first = r.nodes[0]?.id;
        const free = Object.keys(s.types[t.type]?.inputs ?? {}).find((k) => k.startsWith("ref") && !t.inputs[k]);
        if (first && free && !Object.values(t.inputs).includes(first)) {
          if (await s.act(() => api.updateNode(s.project.name, t.id, { inputs: { [free]: first } })) !== undefined) wired = `, with ${item.title}'s picture as its reference`;
        }
      }
      s.refresh();
      const added = r.nodes.filter((n) => n.added).length;
      s.notify(`${added ? `Added ${item.title}'s ${added === 1 ? "picture" : `${added} pictures`} to the project, shared by every clip` : `${item.title} is already in the project`}.` +
        (target ? ` ${nodeName(target.node)} now says ${r.token}${wired}.` : ` Connect a picture as a reference, and put ${r.token} in the prompt.`));
    } finally {
      setBusy(false);
    }
  };
  // a character's sheet: the project where their views are made
  const sheet = item.kind === "character" ? item.source : undefined;
  const makeSheet = async () => {
    setBusy(true);
    const r = await s.act(() => api.makeSheet(item.id));
    setBusy(false);
    if (!r) return;
    libraryChanged();
    s.notify(`Made “${r.title}”. Generate its views there (Generate all missing), check them, then come back and choose Update from sheet.`);
    location.hash = `#/p/${encodeURIComponent(r.project)}`;
  };
  const updateFromSheet = async () => {
    setBusy(true);
    const r = await s.act(() => api.updateFromSheet(item.id));
    setBusy(false);
    if (!r) return;
    libraryChanged();
    s.refresh();
    const names = (vs: string[]) => vs.map((v) => VIEW_LABELS[v as keyof typeof VIEW_LABELS].toLowerCase()).join(", ");
    const missing = r.not_made_yet?.length ? ` Not made yet in the sheet: ${names(r.not_made_yet)}.` : "";
    s.notify(r.changed.length
      ? `Updated ${item.title}: new ${names(r.changed)}.${missing} Projects that use ${item.title} follow when they are generated again.`
      : `${item.title} already matches the sheet.${missing}`);
  };
  const applyLook = async () => {
    if (!clip) return;
    setBusy(true);
    const r = await s.act(() => api.applyLook(s.project.name, clip, item.id));
    setBusy(false);
    if (!r) return;
    s.refresh();
    s.select({ kind: "node", id: r.shows });
    s.notify(`Added ${r.nodes.length === 2 ? "Adjust colors and Film & VHS look" : r.nodes.length === 1 ? "the look" : ""} after this clip's picture. It's free and updates by itself.`);
  };
  const remove = async () => {
    const r = await s.act(() => api.deleteLibrary(item.kind, item.id));
    setConfirm(false);
    if (!r) return;
    libraryChanged();
    s.refresh();
    const nodes = (r.still_used_in ?? []).reduce((n, u) => n + u.nodes.length, 0);
    if (r.builtin_back) s.notify(`Back to the built-in “${item.title}”.`);
    else if (nodes) {
      s.notify(`Deleted “${item.title}”. ${nodes === 1 ? "A node" : `${nodes} nodes`} in ${r.still_used_in!.map((u) => u.project).join(", ")} still ${nodes === 1 ? "uses" : "use"} it and can't generate until you change ${nodes === 1 ? "it" : "them"}. A copy is in .cache/trash/library.`, "error");
    } else s.notify(`Deleted “${item.title}”. A copy is in .cache/trash/library if you need it back.`);
  };

  if (editing) return <EditEntry item={item} used={used.length} onDone={() => setEditing(false)} />;
  return (
    <article className="lib-entry">
      <header className="lib-head">
        <h4>{item.title}</h4>
        {item.builtin ? <span className="lib-badge">Built in</span> : item.replaces_builtin ? <span className="lib-badge">Your version</span> : null}
      </header>
      {item.kind === "character" && !!item.paths?.length && (
        <div className="lib-pics">
          {item.paths.map((p, i) => {
            const view = item.views?.[item.images?.[i] ?? ""];
            return (
              <figure key={p}>
                <img src={thumbUrl(p, 120)} alt={view ? VIEW_LABELS[view] : ""} loading="lazy" />
                {view && <figcaption>{VIEW_LABELS[view]}</figcaption>}
              </figure>
            );
          })}
        </div>
      )}
      {item.kind === "character" && !item.builtin && (
        <div className="lib-sheet">
          {sheet ? (
            <>
              <span className="hint">Made in its sheet. Adjust the face or front there; the other views follow.</span>
              <button type="button" className="btn small ghost" onClick={() => { location.hash = `#/p/${encodeURIComponent(sheet.project)}`; }}>Open sheet</button>
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void updateFromSheet()}
                title="Copies each view's current picture from the sheet. Free.">Update from sheet</button>
            </>
          ) : (
            <button type="button" className="btn small ghost" disabled={busy || (item.paths?.length ?? 0) < 2} onClick={() => void makeSheet()}
              title={(item.paths?.length ?? 0) < 2 ? "Needs a face close-up and a full-body front picture first"
                : "A project with their face, front, three-quarter, side and back views, made from the first two pictures. Nothing is generated until you say so."}>
              Make a character sheet
            </button>
          )}
        </div>
      )}
      <p className={`lib-text ${long && !more ? "clamped" : ""}`}>{item.text}</p>
      {long && <button type="button" className="link-btn" onClick={() => setMore((m) => !m)}>{more ? "Show less" : "Show all"}</button>}
      {item.models && (item.models.image || item.models.video) && (
        <p className="hint">Works well with {[item.models.image, item.models.video].filter((m): m is string => !!m).map(modelName).join(" and ")}.</p>
      )}
      {item.look && <p className="hint">Comes with a {lookWords(item.look)}.</p>}
      {item.notes && <p className="hint lib-notes">{item.notes}</p>}
      <code className="lib-token">{item.token}</code>
      <div className="lib-actions">
        <button type="button" className="btn small" disabled={!target} onClick={() => void insert()}
          title={target ? `Put ${item.token} in ${nodeName(target.node)}` : "Click into a prompt first"}>Insert</button>
        <button type="button" className="btn small ghost" onClick={copy} title={`Copy ${item.token}`}>Copy</button>
        {item.kind === "character" && (
          <button type="button" className="btn small ghost" disabled={busy || !item.paths?.length} onClick={() => void addToProject()}
            title={item.paths?.length ? "Adds their pictures to this project, shared by every clip" : "Save a picture to this character first"}>Add to project</button>
        )}
        {item.kind === "style" && item.look && (
          <button type="button" className="btn small ghost" disabled={busy || !clip} onClick={() => void applyLook()}
            title={clip ? "Adds Adjust colors and Film & VHS look after what this clip shows. Free." : "Open a clip's canvas that shows something first"}>Apply look to this clip</button>
        )}
      </div>
      <div className="lib-actions">
        <button type="button" className="link-btn" onClick={() => setEditing(true)}>Edit</button>
        {!item.builtin && (confirm ? (
          <>
            <button type="button" className="link-btn danger" onClick={() => void remove()}>{item.replaces_builtin ? "Go back to the built-in" : "Delete it"}</button>
            <button type="button" className="link-btn" onClick={() => setConfirm(false)}>Keep</button>
          </>
        ) : (
          <button type="button" className="link-btn" onClick={() => setConfirm(true)}>{item.replaces_builtin ? "Reset" : "Delete"}</button>
        ))}
      </div>
      {confirm && used.length > 0 && !item.replaces_builtin && (
        <p className="field-error">{used.length === 1 ? "A node here uses it" : `${used.length} nodes here use it`}; {used.length === 1 ? "it" : "they"} can't generate until you change {used.length === 1 ? "it" : "them"}.</p>
      )}
      {used.length > 0 && (
        <p className="lib-used">
          Used here by{" "}
          {used.map((n, i) => (
            <span key={n.id}>
              {i > 0 && ", "}
              <button type="button" className="link-btn" onClick={() => s.select({ kind: "node", id: n.id })}>{nodeName(n)}</button>
            </span>
          ))}
        </p>
      )}
    </article>
  );
}

function EditEntry({ item, used, onDone }: { item: LibraryItem; used: number; onDone(): void }) {
  const s: StudioCtx = useStudio();
  const [title, setTitle] = useState(item.title);
  const [text, setText] = useState(item.text);
  const [busy, setBusy] = useState(false);
  const changed = title.trim() !== item.title || text.trim() !== item.text;
  const save = async () => {
    setBusy(true);
    const r = await s.act(() => api.updateLibrary(item.kind, item.id, { title: title.trim(), text: text.trim() }));
    setBusy(false);
    if (!r) return;
    libraryChanged();
    s.refresh();
    const words = text.trim() !== item.text;
    s.notify(words && used ? `Saved. ${used === 1 ? "A node here uses it and is" : `${used} nodes here use it and are`} out of date now: generate again to see the new words.` : "Saved.");
    onDone();
  };
  return (
    <article className="lib-entry lib-edit" aria-label={`Edit ${item.title}`}>
      <label className="lib-field">
        <span className="field-label">Name</span>
        <input type="text" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="lib-field">
        <span className="field-label">{item.kind === "character" ? "Description" : "Words"}</span>
        <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {item.builtin && <p className="hint">This one is built in: your changes are saved as your own version, and resetting that brings this one back.</p>}
      <div className="lib-row">
        <button type="button" className="btn small primary" disabled={busy || !changed || !title.trim() || (item.kind !== "character" && !text.trim())} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn small ghost" onClick={onDone}>Cancel</button>
      </div>
    </article>
  );
}
