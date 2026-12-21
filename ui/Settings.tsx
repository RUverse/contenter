import { useCallback, useEffect, useRef, useState } from "react";
import { api, money, type BalanceReport, type ProviderStatus, type Settings as SettingsData } from "./api";
import type { Notify } from "./App";
import { BalanceLine, BalanceSummary, useBalances } from "./Balances";

type Section = "providers" | "agent" | "spending";

/** Providers and their keys, how to connect an AI agent, and the daily spending limit. Opens over whatever you were doing. */
export function Settings({ onClose, notify, start = "providers" }: { onClose(): void; notify: Notify; start?: Section }) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [section, setSection] = useState<Section>(start);
  const dialog = useRef<HTMLDialogElement>(null);
  const load = useCallback(() => { api.settings().then(setData).catch((e) => notify(String(e.message ?? e), "error")); }, [notify]);
  useEffect(() => { dialog.current?.showModal(); load(); }, [load]);

  const tab = (id: Section, label: string) => (
    <button type="button" role="tab" aria-selected={section === id} className={section === id ? "settings-tab active" : "settings-tab"} onClick={() => setSection(id)}>{label}</button>
  );

  return (
    <dialog ref={dialog} className="dialog settings" onClose={onClose} onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <div className="settings-frame">
        <nav className="settings-nav" role="tablist" aria-label="Settings">
          <h2>Settings</h2>
          {tab("providers", "Providers")}
          {tab("agent", "Connect your agent")}
          {tab("spending", "Spending")}
          <button type="button" className="btn ghost settings-close" onClick={onClose}>Done</button>
        </nav>
        <div className="settings-body">
          {!data ? <p className="muted">Loading…</p>
            : section === "providers" ? <Providers data={data} reload={load} />
            : section === "agent" ? <Agent data={data} notify={notify} />
            : <Spending data={data} reload={load} notify={notify} />}
        </div>
      </div>
    </dialog>
  );
}

// ------------------------------------------------------------ providers

function Providers({ data, reload }: { data: SettingsData; reload(): void }) {
  // read again after a key is saved, checked or removed
  const [version, setVersion] = useState(0);
  const balances = useBalances(version);
  const changed = () => { reload(); setVersion((v) => v + 1); };
  // connected first, in the order they are listed
  const providers = [...data.providers].sort((a, b) => Number(b.connected) - Number(a.connected));
  const cheapestDirect = data.video_prices.filter((p) => p.via !== "OpenRouter").sort((a, b) => a.usd_per_second - b.usd_per_second)[0];
  const cheapest = data.video_prices[0];
  return (
    <>
      <h3>Providers</h3>
      <p className="muted">
        A provider is a service that runs the AI models. Connect the ones you use and Contenter uses each where it fits, and shows what is left
        on each. You pay each one directly, for what you use. Keys are saved in the <code>.env</code> file in this project's folder on your
        computer and are only ever sent to the provider they belong to.
      </p>
      <BalanceSummary balances={balances} />
      {providers.map((p) => (
        <ProviderCard key={p.id} p={p} reload={changed} balance={balances.reports?.find((r) => r.id === p.id)} />
      ))}

      <h4>What a second of 720p video costs</h4>
      <table className="price-table">
        <thead><tr><th>Model</th><th>Through</th><th className="num">Per second</th><th>Sound</th></tr></thead>
        <tbody>
          {data.video_prices.map((r) => (
            <tr key={`${r.via}-${r.name}`} className={r.via === "OpenRouter" ? "" : "direct"}>
              <td>{r.name}</td><td>{r.via}</td><td className="num">{money(r.usd_per_second)}</td><td>{r.sound ? (r.via === "OpenRouter" ? "optional, costs more" : r.name.includes("Flash") ? "always" : r.via === "fal.ai" ? "optional, free" : "yes") : "no"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {cheapestDirect && cheapest && (
        <p className="hint">
          The cheapest models through OpenRouter, and the models reached directly (Kling, fal.ai), cheapest first.
          {cheapestDirect.usd_per_second <= cheapest.usd_per_second ? " A direct route is currently the cheapest." : " Going direct is not cheaper today: it adds models OpenRouter doesn't carry."}
          {" "}Prices change; OpenRouter's are read live, Kling's and fal's are their list prices (with fal's offers while they last).
        </p>
      )}
    </>
  );
}

function ProviderCard({ p, reload, balance }: { p: ProviderStatus; reload(): void; balance?: BalanceReport }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const run = async (fn: () => Promise<{ message: string }>) => {
    setBusy(true);
    setResult(null);
    try {
      setResult({ ok: true, message: (await fn()).message });
      setKey("");
      reload();
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={`provider ${p.connected ? "connected" : ""}`} aria-label={p.name}>
      <header className="provider-head">
        <h4>{p.name}</h4>
        <span className="provider-powers">{p.powers.map((w) => <span key={w} className="tag">{w}</span>)}</span>
        <span className={p.connected ? "pill approved" : "pill"}>{p.connected ? `Connected, key ending ${p.key_hint?.replace("…", "")}` : "Not connected"}</span>
      </header>
      {p.connected && balance?.connected && <BalanceLine report={balance} />}
      <p>{p.about}</p>
      <p className="muted">{p.billing}</p>
      <form className="provider-form" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void run(() => api.saveProviderKey(p.id, key)); }}>
        <label className="sr-only" htmlFor={`key-${p.id}`}>{p.name} API key</label>
        <input id={`key-${p.id}`} type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)}
          placeholder={p.connected ? "Paste a new key to replace the saved one" : "Paste your API key"} />
        <button type="submit" className="btn primary" disabled={!key.trim() || busy}>{busy && key ? "Checking…" : "Save and check"}</button>
      </form>
      <div className="provider-actions">
        <a href={p.keyUrl} target="_blank" rel="noreferrer">Get a key</a>
        {p.pricingUrl && <a href={p.pricingUrl} target="_blank" rel="noreferrer">Prices</a>}
        {p.connected && <button type="button" className="link-btn" disabled={busy} onClick={() => void run(() => api.testProvider(p.id))}>Check the connection</button>}
        {p.connected && <button type="button" className="link-btn danger" disabled={busy} onClick={() => void run(() => api.removeProviderKey(p.id))}>Disconnect</button>}
      </div>
      {result && <p className={result.ok ? "provider-result" : "provider-result field-error"} role="status">{result.message}</p>}
    </section>
  );
}

// ------------------------------------------------------------ agent

function Snippet({ label, text, notify }: { label: string; text: string; notify: Notify }) {
  const copy = () => navigator.clipboard.writeText(text).then(() => notify("Copied"), () => notify("Couldn't copy. Select the text and copy it by hand.", "error"));
  return (
    <div className="snippet">
      <pre aria-label={label}><code>{text}</code></pre>
      <button type="button" className="btn small" onClick={() => void copy()}>Copy</button>
    </div>
  );
}

function Agent({ data, notify }: { data: SettingsData; notify: Notify }) {
  const { command, script } = data.agent;
  const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  const json = JSON.stringify({ mcpServers: { contenter: { command, args: [script] } } }, null, 2);
  return (
    <>
      <h3>Connect your agent</h3>
      <p className="muted">
        An AI agent such as Claude can build and edit projects here for you: it writes the plan, adds nodes and clips, and generates, while
        you watch it happen in the editor and change anything by hand. It connects through MCP, a standard way for AI apps to use tools. The
        server runs on your computer and only touches this folder.
      </p>

      <h4>Claude Code</h4>
      <p>Run this once in a terminal, then start Claude Code in any folder:</p>
      <Snippet label="Command for Claude Code" notify={notify} text={`claude mcp add contenter -- ${quote(command)} ${quote(script)}`} />

      <h4>Claude Desktop</h4>
      <p>Open Settings, then Developer, then Edit Config. Add this to the file and restart the app:</p>
      <Snippet label="Config for Claude Desktop" notify={notify} text={json} />

      <h4>Any other MCP client</h4>
      <p>Cursor, Codex and others take the same two things: the command <code>{command}</code> with the argument <code>{script}</code>. Most accept the JSON above as it is.</p>

      <h4>Then ask it for something</h4>
      <ul className="settings-list">
        <li>“Make a 12 second reel for my coffee brand from assets/bag.png: three shots, a voiceover, music. Keep it under $1.”</li>
        <li>“Start a project from the umbrella-man workflow, but set it in Tokyo at night.”</li>
        <li>“In my Glow Drops project, make the second close-up slower and add a caption at the end.”</li>
      </ul>

      <h4>What it can and can't do</h4>
      <ul className="settings-list">
        <li>It sees your projects, your media and the models with their prices, and can look at results as small pictures.</li>
        <li>For a new piece it writes a plan first. It can't spend anything until you approve the plan, and can't animate a shot until you approve its still. You approve on the Storyboard tab or by telling it.</li>
        <li>Every paid step states a maximum cost and is refused if the estimate is higher. Your daily limit covers the agent too.</li>
        <li>Whatever it changes, undo works on it.</li>
      </ul>
    </>
  );
}

// ------------------------------------------------------------ spending

function Spending({ data, reload, notify }: { data: SettingsData; reload(): void; notify: Notify }) {
  const [value, setValue] = useState(String(data.daily_budget_usd));
  const b = data.budget;
  const change = async (patch: { daily_budget_usd?: number; limit_enabled?: boolean }, done: string) => {
    try {
      await api.setSpending(patch);
      notify(done);
      reload();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    }
  };
  const saveAmount = () => {
    const usd = Number(value);
    if (!Number.isFinite(usd) || usd < 0 || usd === data.daily_budget_usd) return setValue(String(data.daily_budget_usd));
    void change({ daily_budget_usd: usd }, `Daily limit is now ${money(usd)}`);
  };
  return (
    <>
      <h3>Spending</h3>
      <p className="muted">
        Nothing paid runs without you confirming its price first. A daily limit is a second guard on top of that: once it is reached, paid
        work is refused until tomorrow, for you and for your agent.
      </p>
      <label className="field check settings-toggle">
        <input type="checkbox" checked={b.limit_enabled}
          onChange={(e) => void change({ limit_enabled: e.target.checked }, e.target.checked ? `Daily limit is on: ${money(data.daily_budget_usd)}` : "Daily limit is off")} />
        <span>Limit how much can be spent in a day</span>
      </label>
      {b.limit_enabled ? (
        <label className="field settings-field">
          <span className="field-label">Daily limit</span>
          <span className="field-input-wrap money">
            <span className="prefix">$</span>
            <input type="number" min={0} step={0.5} inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)}
              onBlur={saveAmount} onKeyDown={(e) => e.key === "Enter" && saveAmount()} />
          </span>
        </label>
      ) : (
        <p className="hint">There is no limit, and the spending meter is hidden from the editor's toolbar. Every price is still shown and confirmed before it is spent. An agent's paid steps each still carry their own maximum.</p>
      )}
      <dl className="facts settings-facts">
        <div><dt>Spent today</dt><dd className="num">{money(b.spent_today_usd)}</dd></div>
        {b.remaining_usd !== null && <div><dt>Left today</dt><dd className="num">{money(b.remaining_usd)}</dd></div>}
      </dl>
      <p className="hint">Every paid generation is written to <code>.cache/ledger.jsonl</code> with its project, node, model and cost.</p>
    </>
  );
}
