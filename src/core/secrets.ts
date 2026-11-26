import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./env.ts";

/**
 * API keys live in .env in the project folder (never in git, never sent to the editor in full).
 * They are read from the file each time it changes, so a key saved in the editor's settings
 * works at once in every process: the editor, the CLI and an MCP server that is already running.
 */

const file = () => join(ROOT, ".env");
const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
const unquote = (v: string) => v.replace(/^(["'])(.*)\1$/, "$2");

let cache: { stamp: number; values: Record<string, string> } | null = null;

function fromFile(): Record<string, string> {
  const path = file();
  if (!existsSync(path)) return {};
  const stamp = statSync(path).mtimeMs;
  if (cache?.stamp === stamp) return cache.values;
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = LINE.exec(line);
    if (m && !line.trimStart().startsWith("#")) values[m[1]!] = unquote(m[2]!);
  }
  cache = { stamp, values };
  return values;
}

/** The value of a key, or undefined when it isn't set. The .env file wins over the environment. */
export function getSecret(name: string): string | undefined {
  return fromFile()[name] || process.env[name] || undefined;
}

/** Saves a key to .env (keeping every other line), or takes it out with null. */
export function setSecret(name: string, value: string | null): void {
  const path = file();
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const kept = lines.filter((l) => LINE.exec(l)?.[1] !== name || l.trimStart().startsWith("#"));
  while (kept.length && !kept.at(-1)!.trim()) kept.pop();
  if (value !== null) kept.push(`${name}=${value.trim()}`);
  writeFileSync(path, kept.join("\n") + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  cache = null;
  if (value === null) delete process.env[name];
  else process.env[name] = value.trim();
}

/** Enough of a key to recognise it, never the key itself. */
export function secretHint(name: string): string | null {
  const v = getSecret(name);
  return v ? `…${v.slice(-4)}` : null;
}
