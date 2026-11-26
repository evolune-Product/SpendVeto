import { short, when } from "../format.js";
import { EmptyRow } from "../ui.jsx";

const NAME_CHECK = { match: "name matches", partial: "name partly matches", no_match: "name does NOT match", unverified: "name not verified", unknown: "name not verified" };

// A payout's approval carries what the human needs to decide: the amount in
// its own currency, the payee, and whose account RazorpayX says it is.
function PayoutDetails({ d }) {
  return (
    <span className="what">
      <b>{d.amountLabel}</b> to <b>{d.payee}</b>{d.method ? ` by ${d.method}` : ""}{d.purpose ? ` for ${d.purpose}` : ""}
      {d.payeeName && (
        <span className={`hint${d.nameCheck === "no_match" ? " status-blocked" : ""}`}>
          {" "}· agent says {d.payeeName}
          {d.registeredName ? <> · registered to <b>{d.registeredName}</b></> : null} · {NAME_CHECK[d.nameCheck] || d.nameCheck}
        </span>
      )}
      {d.reason && <span className="hint"> · {d.reason}</span>}
    </span>
  );
}

export default function Approvals({ data, actions }) {
  const pending = data ? data.approvals.filter((a) => a.status === "pending") : [];
  const history = data ? data.approvals.filter((a) => a.status !== "pending").slice(0, 20) : [];
  const amount = (a) => a.details?.amountLabel || `$${a.price}`;
  return (
    <>
      <header><h1>Approvals</h1><p>Spends above the policy threshold pause here, and new payees wait for a human. An agent's call fails closed if nobody decides in time.</p></header>
      <div className="card"><h2>Pending</h2><div>
        {data && (pending.length ? pending.map((a) => (
          <div className="appr" key={a.id}>
            {a.details?.kind === "payout"
              ? <PayoutDetails d={a.details} />
              : <span className="what"><b>{short(a.address)}</b> wants {a.resource} for <b>{amount(a)}</b></span>}
            <span className="acts"><button className="btn go mini" onClick={() => actions.decide(a.id, "approved")}>Approve</button><button className="btn deny mini" onClick={() => actions.decide(a.id, "denied")}>Deny</button></span>
          </div>
        )) : <p className="empty">Nothing pending. Trigger one: <code>npm run call -- summarize</code></p>)}
      </div></div>
      <div className="card"><h2>History</h2><table className="tbl"><thead><tr><th>when</th><th>wallet</th><th>resource</th><th>amount</th><th>outcome</th></tr></thead><tbody>
        {data && (history.length ? history.map((a) => (
          <tr key={a.id}><td>{when(a.decidedAt || a.ts)}</td><td className="addr">{short(a.address)}</td><td>{a.details?.payee ? `payout to ${a.details.payee}` : a.resource}</td><td className="num">{amount(a)}</td><td className={a.status === "approved" ? "status-paid" : "status-blocked"}>{a.status}</td></tr>
        )) : <EmptyRow cols={5}>No decisions yet.</EmptyRow>)}
      </tbody></table></div>
    </>
  );
}
