/**
 * What has been learned about particular models beyond what their providers publish: things that
 * make them refuse a request. Shown in the model menus and to the agent (list_models), and checked
 * before anything is spent (warnings, in core/fixes.ts). Record only what was seen to happen.
 * A new fact is one entry: the model ids it applies to and one plain sentence.
 */

/** A rule the app can check before spending, so a note can also warn. */
export type NoteRule =
  /** Refuses a start image with a realistic face unless one of the `trusts` models made it from words alone. */
  | "face_start_image"
  /** With sound on, a prompt that asks for music can be thrown away by a copyright filter. */
  | "music_with_sound";

export interface ModelNote {
  /** Model ids it applies to. */
  match: RegExp;
  /** One plain sentence or two, for people and for the agent. */
  text: string;
  rule?: NoteRule;
  /** face_start_image: image models whose text-only pictures it takes. */
  trusts?: RegExp;
  /** face_start_image: the image model to remake a refused start image with. */
  remakeWith?: string;
}

export const MODEL_NOTES: ModelNote[] = [
  {
    match: /^bytedance\/seedance/, rule: "face_start_image",
    trusts: /^bytedance-seed\/seedream-5-(5|0-lite)$/, remakeWith: "bytedance-seed/seedream-5-5",
    text: "Refuses a start image that shows a realistic face (dolls and puppets too) unless Seedream 5.5 or Seedream 5.0 Lite " +
      "made it from words alone, without a reference image, and it is sent unmodified. A small, distant figure gets through. " +
      "A refused request costs nothing.",
  },
  {
    match: /^bytedance\/seedance/, rule: "music_with_sound",
    text: "With sound on, a prompt that asks for music (a melody, a song) can trip its copyright filter after minutes of work, " +
      "and the clip is thrown away. Ask for sound effects only.",
  },
];

export const notesFor = (modelId: string): ModelNote[] => MODEL_NOTES.filter((n) => n.match.test(modelId));

/** The notes as plain sentences, or nothing when there are none (for model lists). */
export function noteTexts(modelId: string): { notes?: string[] } {
  const notes = notesFor(modelId).map((n) => n.text);
  return notes.length ? { notes } : {};
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "bytedance/seedance-2.0" → "Seedance": the name people know a model family by. */
export function modelFamily(id: string): string {
  const name = (id.split("/").pop() ?? id).split(/[-_ .:]/)[0] ?? id;
  return cap(name);
}

/** "black-forest-labs/flux-3-image" → "Flux 3 Image", "bytedance-seed/seedream-5-5" → "Seedream 5.5" */
export function modelLabel(id: string): string {
  const rest = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  return rest.replace(/:free$/, " (free)").replace(/[-_]+/g, " ").replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/(\d) (\d)\b/g, "$1.$2");
}
