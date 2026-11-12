import { dirname, join, resolve } from "node:path";

/** Repo root, independent of the cwd a client launches us from. */
export const ROOT = resolve(dirname(import.meta.path), "..", "..");

/**
 * Loads .env from the repo root (Bun only auto-loads it from the cwd) and makes sure ffmpeg is
 * on PATH: GUI-launched MCP clients (e.g. Claude Desktop) start servers with a minimal PATH.
 */
export async function setupEnv(): Promise<void> {
  process.chdir(ROOT);
  const f = Bun.file(join(ROOT, ".env"));
  if (await f.exists()) {
    for (const line of (await f.text()).split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  const path = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const p of ["/opt/homebrew/bin", "/usr/local/bin"]) if (!path.includes(p)) path.push(p);
  process.env.PATH = path.join(":");
}
