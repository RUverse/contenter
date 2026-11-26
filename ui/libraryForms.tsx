import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { libraryTokens } from "../src/core/library-tokens";
import { api, type LibraryItem, type ProjectNode } from "./api";
import type { NodeDraft } from "./nodeform";
import { useStudio } from "./studio";

// ------------------------------------------------------------ library changes

let version = 0;
const versionListeners = new Set<() => void>();
/** Something in the library changed (here, by the agent, or by hand): lists and full prompts fetch again. */
export function libraryChanged() {
  version++;
  for (const fn of versionListeners) fn();
}
export const useLibraryVersion = () => useSyncExternalStore((fn) => { versionListeners.add(fn); return () => { versionListeners.delete(fn); }; }, () => version);

// ------------------------------------------------------------ the prompt being edited

/** The prompt box the library's Insert puts a token into: the one last clicked into. */
export interface PromptTarget { nodeId: string; insert(token: string): Promise<void> }

let active: PromptTarget | null = null;
const activeListeners = new Set<() => void>();
const setActive = (t: PromptTarget | null) => {
  active = t;
  for (const fn of activeListeners) fn();
};
export const useActivePrompt = () => useSyncExternalStore((fn) => { activeListeners.add(fn); return () => { activeListeners.delete(fn); }; }, () => active);

/** `token` where the cursor is (in place of a selection), with a space either side where the words need one. */
export function spliceToken(value: string, start: number, end: number, token: string): { text: string; caret: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^[\s,.;:!?)]/.test(after) ? " " : "";
  return { text: `${before}${lead}${token}${trail}${after}`, caret: (before + lead + token).length };
}

/** Makes a prompt box the library's insert target while it is the last one clicked into. Returns its onFocus. */
export function usePromptTarget(node: ProjectNode, form: NodeDraft, key: string | undefined, ref: RefObject<HTMLTextAreaElement | null>) {
  const formRef = useRef(form);
  formRef.current = form;
  const keyRef = useRef(key);
  keyRef.current = key;
  const target = useRef<PromptTarget>({
    nodeId: node.id,
    async insert(token) {
      const f = formRef.current;
      const k = keyRef.current;
      if (!k) return;
      const value = String(f.draft[k] ?? "");
      const el = ref.current;
      const { text, caret } = spliceToken(value, el?.selectionStart ?? value.length, el?.selectionEnd ?? value.length, token);
      f.set({ [k]: text });
      await f.flush();
      requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(caret, caret); });
    },
  });
  useEffect(() => () => { if (active === target.current) setActive(null); }, []);
  return () => setActive(target.current);
}

// ------------------------------------------------------------ save words from a prompt

/** A name to start from: the first few words of the text. */
const suggestName = (text: string) => {
  const words = text.replace(/\{\{[^}]*\}\}/g, "").replace(/[^\p{L}\p{N}\s'-]+/gu, " ").trim().split(/\s+/).slice(0, 4).join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
};

/**
 * "Save to library" under a prompt: keeps the selected words (or the whole prompt) as a style or a
 * snippet, and by default puts its token in their place so this prompt uses the saved words too.
 */
export function SaveToLibrary({ form, fieldKey, textarea }: { form: NodeDraft; fieldKey: string; textarea: RefObject<HTMLTextAreaElement | null> }) {
  const s = useStudio();
  const [open, setOpen] = useState<{ start: number; end: number; text: string } | null>(null);
  const [kind, setKind] = useState<"style" | "prompt">("style");
  const [title, setTitle] = useState("");
  const [useHere, setUseHere] = useState(true);
  const [busy, setBusy] = useState(false);
  const value = String(form.draft[fieldKey] ?? "");

  const begin = () => {
    const el = textarea.current;
    let a = el?.selectionStart ?? 0;
    let b = el?.selectionEnd ?? 0;
    if (a === b || !value.slice(a, b).trim()) { a = 0; b = value.length; }
    // the words themselves, without the spaces around them
    while (a < b && /\s/.test(value[a]!)) a++;
    while (b > a && /\s/.test(value[b - 1]!)) b--;
    const text = value.slice(a, b);
    setOpen({ start: a, end: b, text });
    setTitle(suggestName(text));
    setUseHere(true);
  };

  const save = async () => {
    if (!open || !title.trim()) return;
    setBusy(true);
    const item = await s.act(() => api.saveLibrary({ kind, title: title.trim(), text: open.text }));
    setBusy(false);
    if (!item) return;
    libraryChanged();
    // only when the words are still where they were
    const replace = useHere && value.slice(open.start, open.end) === open.text;
    if (replace) {
      form.set({ [fieldKey]: value.slice(0, open.start) + item.token + value.slice(open.end) });
      await form.flush();
    }
    s.notify(`Saved “${item.title}” to your library${replace ? `. This prompt now uses it as ${item.token}` : ""}.`);
    setOpen(null);
  };

  if (!open) {
    return value.trim() ? (
      <button type="button" className="link-btn nodrag lib-save-link" onClick={begin}
        title="Keep these words to reuse in other prompts and projects. Select part of the prompt to save just that.">
        Save to library
      </button>
    ) : null;
  }
  return (
    <div className="lib-save nodrag nowheel" role="group" aria-label="Save to library"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(null); } }}>
      <div className="lib-seg" role="radiogroup" aria-label="Save as">
        <button type="button" role="radio" aria-checked={kind === "style"} className={kind === "style" ? "active" : ""} onClick={() => setKind("style")}>Style</button>
        <button type="button" role="radio" aria-checked={kind === "prompt"} className={kind === "prompt" ? "active" : ""} onClick={() => setKind("prompt")}>Snippet</button>
      </div>
      <p className="hint">{kind === "style" ? "A look in words, to add to many prompts." : "Words you type again: a camera move, a sound recipe…"}</p>
      <input type="text" value={title} placeholder="Name it" aria-label="Name" autoFocus maxLength={80}
        onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
      <p className="lib-quote">{open.text}</p>
      <label className="lib-check">
        <input type="checkbox" checked={useHere} onChange={(e) => setUseHere(e.target.checked)} />
        <span>Use it here too: the prompt then follows any change you make to it</span>
      </label>
      <div className="lib-row">
        <button type="button" className="btn small primary" disabled={busy || !title.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn small ghost" onClick={() => setOpen(null)}>Cancel</button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------ the prompt as the model gets it

/** "Show full prompt": the text with every library token filled in, as the node will run with it. */
export function FullPrompt({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<{ text?: string; error?: string } | null>(null);
  const version = useLibraryVersion();
  const has = libraryTokens(text).length > 0;
  useEffect(() => {
    if (!open || !has) return;
    let alive = true;
    const t = setTimeout(() => {
      api.expandText(text).then((r) => alive && setFull({ text: r.text }), (e: Error) => alive && setFull({ error: e.message }));
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [open, has, text, version]);
  if (!has) return null;
  return (
    <details className="field wide full-prompt" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Show full prompt</summary>
      {full?.error ? <p className="field-error" role="alert">{full.error}</p> : <p className="full-prompt-text">{full?.text ?? "…"}</p>}
      <p className="hint">What the model gets. Each {"{{…}}"} is filled in from your library, so changing it there changes every prompt that uses it.</p>
    </details>
  );
}

// ------------------------------------------------------------ keep a person for the next video

/** "Save as character" for a node with a picture: copies it into the library with a name and a description. */
export function SaveAsCharacter({ node }: { node: ProjectNode }) {
  const s = useStudio();
  const [open, setOpen] = useState(false);
  const [chars, setChars] = useState<LibraryItem[]>([]);
  const [into, setInto] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const picture = node.kind === "image" && (!!node.output || (node.type === "media.load" && !!node.params.path));
  if (!picture) return null;

  const begin = () => {
    setOpen(true);
    setInto("");
    api.library().then((l) => setChars(l.filter((e) => e.kind === "character"))).catch(() => {});
  };
  const existing = chars.find((c) => c.id === into);
  const save = async () => {
    setBusy(true);
    const item = await s.act(() => api.saveLibrary({
      kind: "character", title: existing?.title ?? title.trim(), ...(text.trim() ? { text: text.trim() } : {}),
      from_node: { project: s.project.name, node: node.id }, ...(existing ? { id: existing.id, overwrite: true } : {}),
    }));
    setBusy(false);
    if (!item) return;
    libraryChanged();
    const n = item.images?.length ?? 0;
    s.notify(`${item.title} is in your library with ${n} ${n === 1 ? "picture" : "pictures"}. Add them to any project from the Library tab; ${item.token} in a prompt describes them.`);
    setOpen(false);
    setTitle("");
    setText("");
  };

  if (!open) {
    return (
      <div className="field wide">
        <button type="button" className="btn ghost small" onClick={begin}
          title="Keep this picture and a description in your library, to use the same person in other videos">Save as character</button>
      </div>
    );
  }
  return (
    <div className="field wide lib-save" role="group" aria-label="Save as character">
      {chars.length > 0 && (
        <label className="lib-field">
          <span className="field-label">Save to</span>
          <select value={into} onChange={(e) => setInto(e.target.value)}>
            <option value="">A new character</option>
            {chars.map((c) => <option key={c.id} value={c.id}>{c.title} (add this picture)</option>)}
          </select>
        </label>
      )}
      {!existing && (
        <input type="text" value={title} placeholder="Their name" aria-label="Name" autoFocus maxLength={80} onChange={(e) => setTitle(e.target.value)} />
      )}
      <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label="Description"
        placeholder={existing ? "A new description (leave empty to keep theirs)" : "How they look, to drop into prompts: age, face, hair, clothes…"} />
      <div className="lib-row">
        <button type="button" className="btn small primary" disabled={busy || (!existing && !title.trim())} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn small ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}
