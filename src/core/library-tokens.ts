/**
 * Library tokens: {{style:<id>}}, {{prompt:<id>}} and {{character:<id>}} in any text a node reads.
 * Pure (no Bun or node imports) so the editor can find them too. Workflow fields are {{word}}
 * with no colon, so the two never meet.
 */

export const LIBRARY_KINDS = ["style", "prompt", "character"] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export const tokenOf = (kind: LibraryKind, id: string) => `{{${kind}:${id}}}`;

/** {{kind:id}}, spaces allowed inside the braces. */
export const TOKEN = /\{\{\s*([A-Za-z]+)\s*:\s*([^{}\s]*)\s*\}\}/g;

/** The library tokens in a piece of text: as written, and what they point at. */
export function libraryTokens(text: string): { token: string; kind: string; id: string }[] {
  return [...text.matchAll(TOKEN)].map((m) => ({ token: m[0], kind: m[1]!.toLowerCase(), id: m[2]! }));
}

/** Whether any string in a JSON value (a node's params) uses the entry. */
export function usesEntry(value: unknown, kind: LibraryKind, id: string): boolean {
  if (typeof value === "string") return libraryTokens(value).some((t) => t.kind === kind && t.id === id);
  if (Array.isArray(value)) return value.some((v) => usesEntry(v, kind, id));
  if (value && typeof value === "object") return Object.values(value).some((v) => usesEntry(v, kind, id));
  return false;
}
