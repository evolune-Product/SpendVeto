import { money, when } from "../format.js";
import { EmptyRow, StatRow, Tag } from "../ui.jsx";

const statusClass = (s) => (s === "executed" ? "paid" : s === "failed" || s === "denied" || s === "reversed" || s === "expired" ? "blocked" : "pending");
const native = (amount, currency) => (currency === "INR" ? `₹${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${amount} ${currency}`);

export default function Payouts({ data }) {
  const p = data?.payouts;
  const live = Boolean(p && p.providers);
  const inr = live ? p.totals.executedNative?.INR : null;
  const stats = live && [
    inr ? ["Paid out (INR)", native(inr, "INR"), "green"] : ["Paid out", money(p.totals.executedUSD), "green"],
    ["Awaiting approval", p.totals.awaitingApproval, p.totals.awaitingApproval ? "copper" : ""],
    ["Failed / reversed", (p.totals.failed || 0) + (p.totals.reversed || 0), p.totals.failed || p.totals.reversed ? "rust" : ""],
    ["Denied", p.totals.denied, ""],
  ];
  return (
    <>
      <header><h1>Payouts</h1><p>Agents paying people and vendors in real money — Stripe, RazorpayX (UPI / IMPS / NEFT / RTGS), PayPal, Modern Treasury (ACH / RTP / wire). New payees and large amounts wait in Approvals.</p></header>
      <StatRow stats={stats} />
      <div className="card"><h2>Providers</h2><table className="tbl"><thead><tr><th>provider</th><th>status</th><th>needs</th></tr></thead><tbody>
        {live && p.providers.map((x) => (
          <tr key={x.label}>
            <td>{x.label}</td>
            <td>{x.configured ? <Tag c="green">configured</Tag> : <Tag>not configured</Tag>}{x.id === "razorpayx" && x.configured && (p.webhooks?.razorpayx ? <> <Tag c="green">status webhook</Tag></> : <> <Tag>no status webhook</Tag></>)}</td>
            <td className="hint">{x.id === "razorpayx" && x.configured && !p.webhooks?.razorpayx ? "RAZORPAYX_WEBHOOK_SECRET — without it a reversed payout still shows as paid" : x.needs}</td>
          </tr>
        ))}
      </tbody></table></div>
      <div className="card"><h2>Recent payouts</h2><table className="tbl"><thead><tr><th>when</th><th>agent</th><th>provider</th><th>payee</th><th>amount</th><th>USD</th><th>status</th><th>provider ref</th></tr></thead><tbody>
        {live && (p.payouts?.length ? p.payouts.map((x, n) => (
          <tr key={x.id || n}>
            <td>{when(x.createdAt)}</td><td>{x.agent}</td><td>{x.provider}</td>
            <td className="addr">{x.payeeVpa ? <>{x.payeeVpa}{x.nameCheck?.registeredName && <span className="hint"> {x.nameCheck.registeredName}</span>}</> : x.payee}</td>
            <td className="num">{native(x.amount, x.currency)}</td><td className="num">{x.amountUSD == null ? <span className="hint">—</span> : money(x.amountUSD)}</td>
            <td className={`status-${statusClass(x.status)}`}>{x.status}{x.providerStatus && <> <span className="hint">{x.providerStatus}</span></>}</td>
            <td className="hint">{x.utr ? `UTR ${x.utr}` : x.providerId || x.approvalReason || ""}</td>
          </tr>
        )) : <EmptyRow cols={8}>No payouts yet.</EmptyRow>)}
      </tbody></table></div>
    </>
  );
}
