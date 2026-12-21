import { useCallback, useEffect, useState } from "react";
import { api, money, type Balance, type BalanceReport } from "./api";

/** Below this many dollars a balance is shown as running low. */
const LOW_USD = 2;

/** "$24.78", "970 credits", "1,200 units". */
export function amountText(b: Balance): string {
  if (b.unit === "usd") return money(b.amount);
  return `${b.amount.toLocaleString("en-US")} ${b.unit === "credits" ? "credits" : "units"}`;
}

/** Nearly used up: under a couple of dollars, or nothing at all left. */
export function isLow(b: Balance): boolean {
  if (b.amount <= 0) return true;
  const usd = b.usd ?? (b.unit === "usd" ? b.amount : undefined);
  return usd !== undefined && usd < LOW_USD;
}

/** Every connected provider's balance, read once and again on `reload(true)`. */
export function useBalances(version = 0) {
  const [reports, setReports] = useState<BalanceReport[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const reload = useCallback((fresh = false) => {
    setBusy(true);
    api.balances(fresh)
      .then((r) => { setReports(r.providers); setCheckedAt(r.checked_at); })
      .catch(() => setReports((prev) => prev ?? []))
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => reload(version > 0), [reload, version]);
  return { reports, busy, checkedAt, reload };
}

/** One provider's balance in a line: the amount, roughly in dollars, and what lapses when. */
export function BalanceLine({ report }: { report: BalanceReport }) {
  const b = report.balance;
  if (!b) {
    return <p className={report.missing?.why === "error" ? "balance-line field-error" : "balance-line muted"}>{report.missing?.message ?? "No balance yet."}</p>;
  }
  return (
    <p className={`balance-line ${isLow(b) ? "low" : ""}`}>
      <strong className="num">{amountText(b)}</strong>
      {b.unit !== "usd" && b.usd !== undefined && <span className="muted num"> about {money(b.usd)}</span>}
      {b.note && <span className="muted"> · {b.note}</span>}
      {isLow(b) && <span className="balance-low"> · {b.amount <= 0 ? "used up" : "running low"}</span>}
      {report.billing_url && <> · <a href={report.billing_url} target="_blank" rel="noreferrer">Top up</a></>}
    </p>
  );
}

/** What is left with every connected provider, at the top of Settings → Providers. */
export function BalanceSummary({ balances }: { balances: ReturnType<typeof useBalances> }) {
  const { reports, busy, checkedAt, reload } = balances;
  const connected = reports?.filter((r) => r.connected) ?? [];
  const off = reports?.filter((r) => !r.connected) ?? [];
  return (
    <section className="balances" aria-labelledby="bal-h">
      <header className="balances-head">
        <h4 id="bal-h">What's left</h4>
        <button type="button" className="link-btn" disabled={busy} onClick={() => reload(true)}>{busy ? "Checking…" : "Check again"}</button>
      </header>
      {!reports ? <p className="muted">Asking each provider…</p> : !connected.length ? (
        <p className="muted">Connect a provider below and its balance shows here.</p>
      ) : (
        <ul className="balance-grid">
          {connected.map((r) => (
            <li key={r.id} className={r.balance && isLow(r.balance) ? "balance-card low" : "balance-card"}>
              <span className="balance-name">{r.name}</span>
              <span className="balance-amount num">{r.balance ? amountText(r.balance) : "—"}</span>
              <span className="balance-sub">
                {r.balance
                  ? (r.balance.unit !== "usd" && r.balance.usd !== undefined ? `about ${money(r.balance.usd)}` : r.balance.unit === "usd" ? "credit" : "")
                  : r.missing?.why === "hidden" ? "this key can't read it" : r.missing?.why === "unsupported" ? "not reported" : "couldn't check"}
                {r.billing_url && <> · <a href={r.billing_url} target="_blank" rel="noreferrer">Top up</a></>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="hint">
        Read from each provider just now, for free{checkedAt ? ` (${new Date(checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})` : ""}.
        {off.length > 0 && ` Not connected: ${off.map((r) => r.name).join(", ")}.`}
      </p>
    </section>
  );
}

/** A small line of balances for the home screen; opens Settings. */
export function BalanceStrip({ onOpen, version }: { onOpen(): void; version: number }) {
  const { reports } = useBalances(version);
  const shown = (reports ?? []).filter((r) => r.connected && r.balance);
  if (!shown.length) return null;
  const low = shown.some((r) => isLow(r.balance!));
  return (
    <button type="button" className={`home-balances num ${low ? "low" : ""}`} onClick={onOpen} title="What is left with each provider. Opens Settings.">
      {shown.map((r, i) => (
        <span key={r.id} className={isLow(r.balance!) ? "low" : ""}>{i > 0 && <span className="sep" aria-hidden="true"> · </span>}{r.name} {amountText(r.balance!)}</span>
      ))}
    </button>
  );
}
