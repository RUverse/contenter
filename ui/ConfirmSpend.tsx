import { useEffect, useState } from "react";
import { money, type Estimate } from "./api";
import { SpendWarnings } from "./Failure";

/**
 * A run button that never spends on a single click: free runs go straight through, paid runs
 * turn into an explicit "Spend ~$X" confirmation first.
 */
export function ConfirmSpend(props: {
  estimate: Estimate | null;
  label: string;
  onRun(): void;
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), props.estimate?.warnings?.length ? 20000 : 6000);
    return () => clearTimeout(t);
  }, [confirming, props.estimate?.warnings?.length]);
  useEffect(() => setConfirming(false), [props.estimate?.estimated_cost_usd]);

  const est = props.estimate;
  const cost = est?.estimated_cost_usd ?? 0;
  const unknown = !!est?.unknown_cost_nodes?.length;
  const paid = cost > 0 || unknown;
  const priceText = unknown ? (cost ? `~${money(cost)} + unknown` : "cost unknown") : `~${money(cost)}`;

  if (confirming) {
    return (
      <span className="confirm-group">
        <button type="button" className="btn spend" onClick={() => { setConfirming(false); props.onRun(); }}>
          Spend {priceText}
        </button>
        <button type="button" className="btn ghost" onClick={() => setConfirming(false)}>Cancel</button>
        <SpendWarnings warnings={est?.warnings} pop />
      </span>
    );
  }
  return (
    <button
      type="button"
      className={props.className ?? "btn"}
      disabled={props.disabled}
      title={props.title}
      onClick={() => (paid ? setConfirming(true) : props.onRun())}
    >
      {props.label}
      {paid && <span className="price num">{priceText}</span>}
    </button>
  );
}
