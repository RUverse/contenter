/**
 * Fill-in fields for a workflow saved from a finished project. Each field names an exact piece of
 * text in the project (a vignette description, a product name); saving puts {{field_id}} wherever
 * that text appears in the project's words, and keeps the text as the field's default. Only words
 * are touched: node settings, the storyboard's text, and the timeline's texts and titles. Ids,
 * connections, file paths, models and voices never are, so a field never breaks what a node uses.
 */

export interface FieldSpec {
  label: string;
  /** Exactly as it appears in the project. */
  text: string;
  multiline?: boolean;
  hint?: string;
}

export interface WorkflowField {
  id: string;
  label: string;
  default: string;
  hint?: string;
  multiline?: boolean;
}

/** The parts of a project that can hold field text. */
interface Body {
  graph: { nodes: Record<string, { params?: Record<string, unknown> }> };
  timeline: { texts: { text: string }[]; clips: { title?: string }[]; overlays?: { title?: string }[] };
  storyboard?: { brief: string; script?: string; shots: { seen: string; said?: string; onScreen?: string }[] };
}

/** A field id from its label: lowercase words joined by _, starting with a letter, not taken yet. */
export function fieldId(label: string, taken: Set<string>): string {
  let base = label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "field";
  if (!/^[a-z]/.test(base)) base = `field_${base}`;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}_${i}`;
  taken.add(id);
  return id;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Node settings that name a file, a model or a voice rather than hold words. */
const NOT_WORDS = new Set(["path", "lut", "model", "voice", "voice_id", "font"]);

/** Calls `edit` on every string inside a JSON value (not on keys or NOT_WORDS settings), keeping what it returns. */
function mapStrings(value: unknown, edit: (s: string) => string): unknown {
  if (typeof value === "string") return edit(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, edit));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, NOT_WORDS.has(k) ? v : mapStrings(v, edit)]));
  }
  return value;
}

/**
 * Turns each spec into a field and puts {{id}} in place of its text throughout `body` (changed in
 * place). Longer texts win where two overlap. Throws when a text isn't in the project.
 * places: how many times each field's text was replaced.
 */
export function makeFields(body: Body, specs: FieldSpec[]): { fields: WorkflowField[]; places: Record<string, number> } {
  if (!specs.length) return { fields: [], places: {} };
  const taken = new Set<string>();
  const byText = new Map<string, WorkflowField>();
  const fields = specs.map((spec, i) => {
    const label = spec.label.trim();
    const text = spec.text.trim();
    if (!label) throw new Error(`Field ${i + 1} needs a name.`);
    if (text.length < 2) throw new Error(`“${label}”: pick the words it should replace.`);
    if (text.includes("{{")) throw new Error(`“${label}”: the text can't contain {{ }}.`);
    if (byText.has(text)) throw new Error(`“${label}” and “${byText.get(text)!.label}” replace the same words; keep one.`);
    const field: WorkflowField = {
      id: fieldId(label, taken), label, default: text,
      ...(spec.hint?.trim() ? { hint: spec.hint.trim() } : {}),
      ...((spec.multiline ?? text.includes("\n")) ? { multiline: true } : {}),
    };
    byText.set(text, field);
    return field;
  });

  // one pass with the longest texts first, so a shorter field never cuts into a longer one's words
  const pattern = new RegExp([...byText.keys()].sort((a, b) => b.length - a.length).map(escape).join("|"), "g");
  const places: Record<string, number> = Object.fromEntries(fields.map((f) => [f.id, 0]));
  const edit = (s: string) => s.replace(pattern, (hit) => {
    const f = byText.get(hit)!;
    places[f.id]!++;
    return `{{${f.id}}}`;
  });

  for (const node of Object.values(body.graph.nodes)) {
    if (node.params) node.params = mapStrings(node.params, edit) as Record<string, unknown>;
  }
  const sb = body.storyboard;
  if (sb) {
    sb.brief = edit(sb.brief);
    if (sb.script) sb.script = edit(sb.script);
    for (const shot of sb.shots) {
      shot.seen = edit(shot.seen);
      if (shot.said) shot.said = edit(shot.said);
      if (shot.onScreen) shot.onScreen = edit(shot.onScreen);
    }
  }
  for (const t of body.timeline.texts) t.text = edit(t.text);
  for (const c of [...body.timeline.clips, ...(body.timeline.overlays ?? [])]) if (c.title) c.title = edit(c.title);

  const missing = fields.filter((f) => !places[f.id]);
  if (missing.length) {
    throw new Error(missing.map((f) => `“${f.label}”: “${short(f.default)}” isn't in the project's prompts, storyboard or texts.`).join("\n") +
      "\nCopy the words exactly as they appear.");
  }
  return { fields, places };
}

const short = (s: string) => (s.length > 60 ? `${s.slice(0, 57)}…` : s);
