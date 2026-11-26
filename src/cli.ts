import { Studio } from "./app.ts";
import { ROOT, setupEnv } from "./core/env.ts";

await setupEnv();
const studio = new Studio(ROOT);

const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.match(/^--(aspect)$/));
const flagValue = (name: string) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};

const USAGE = `usage:
  bun run gen <project> [node ...] [--dry-run]   generate nodes (default: timeline clips)
  bun run render <project> [--dry-run]           generate missing clips + render output/<project>/reel.mp4
  bun run models [--image|--speech|--music] [--aspect 9:16]   list models with prices
  bun run cli projects                           list projects
  bun run mcp                                    start the MCP server (stdio)`;

async function runOrRender(render: boolean) {
  const [project, ...nodes] = positional;
  if (!project) throw new Error(USAGE);
  const est = await studio.estimate(project, render ? undefined : nodes);
  console.log(`plan: run [${est.will_run.join(", ")}], cached [${est.cached.join(", ")}], est. $${est.estimated_cost_usd}` +
    (est.unknown_cost_nodes ? ` + unknown (${est.unknown_cost_nodes.join(", ")})` : ""));
  if (flags.has("--dry-run")) return;
  const run = await studio.startRun(project, {
    render, nodes: est.targets, guard: "unlimited", log: (m) => console.log(m),
  });
  await run.promise;
  for (const [id, o] of Object.entries(run.outputs)) console.log(`→ ${id}: ${o.file}`);
  if (run.reel) console.log(`→ reel (${run.reel.duration}s${run.reel.cached ? ", unchanged" : ""}): ${run.reel.file}`);
  for (const [id, f] of Object.entries(run.failures)) {
    console.log(`✗ ${id}: ${f.title}${f.hint ? ` ${f.hint}` : ""}${f.fixes.length ? ` (fixes: ${f.fixes.map((x) => x.label).join("; ")})` : ""}`);
  }
  if (run.status !== "done") process.exitCode = 1;
}

function table(rows: Record<string, unknown>[]) {
  const cols = Object.keys(rows[0] ?? {});
  const cell = (v: unknown) => (Array.isArray(v) ? v.join(" ") : v && typeof v === "object"
    ? Object.entries(v).map(([k, x]) => `${k} $${Number(x).toFixed(3)}`).join("  ") : String(v ?? "-"));
  const data = rows.map((r) => cols.map((c) => cell(r[c])));
  const widths = cols.map((c, i) => Math.max(c.length, ...data.map((r) => r[i]!.length)));
  for (const r of [cols, ...data]) console.log(r.map((c, i) => c.padEnd(widths[i]!)).join("  "));
}

try {
  if (cmd === "run") await runOrRender(false);
  else if (cmd === "render") await runOrRender(true);
  else if (cmd === "models") {
    const kind = flags.has("--image") ? "image" : flags.has("--speech") ? "speech" : flags.has("--music") ? "music" : "video";
    const rows = (await studio.models(kind, { aspectRatio: flagValue("--aspect"), limit: 60 })) as ({ id: string; notes?: string[] } & Record<string, unknown>)[];
    table(rows.map(({ notes: _, ...r }) => r));
    // what is known to make a model refuse a request, once per note
    const noted = new Map<string, string[]>();
    for (const r of rows) for (const n of r.notes ?? []) noted.set(n, [...(noted.get(n) ?? []), r.id]);
    for (const [n, ids] of noted) console.log(`\nnote (${ids.join(", ")}): ${n}`);
  } else if (cmd === "projects") console.log((await studio.listProjects()).join("\n"));
  else console.log(USAGE);
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
