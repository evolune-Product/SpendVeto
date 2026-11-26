// Governed fiat payouts — agents paying people and vendors in real money,
// not just crypto.
//
// Finance agents are the next agents to touch money: paying vendor bills,
// issuing refunds, paying contractors and marketplace sellers. Every one of
// those is an outbound push payment on a fiat rail, and every one is the kind
// of spend a business wants decided before it leaves the account. This module
// is that decision, then the execution, on four real providers:
//
//   stripe          Stripe Connect transfers (POST /v1/transfers) — to a connected account
//   razorpayx       RazorpayX payouts (POST /v1/payouts) — UPI, IMPS, NEFT, RTGS in India
//   paypal          PayPal Payouts (POST /v1/payments/payouts) — to an email, phone or PayPal ID
//   moderntreasury  Modern Treasury payment orders (POST /api/payment_orders) — US ACH, RTP, wire
//
// Each request formats come from the provider's own reference (checked
// 2026-10-18): idempotency headers (Stripe `Idempotency-Key`, RazorpayX
// `X-Payout-Idempotency`, PayPal `PayPal-Request-Id`, Modern Treasury
// `Idempotency-Key`), amounts in minor units (paise for INR), PayPal amounts
// as decimal strings. A provider with no credentials configured refuses
// honestly — a declared slot, never a pretend payout.
//
// The decision before any money moves: kill switch, per-payout cap, rolling
// daily budget, hourly velocity, purpose allowlist, delegation caps for an
// agent bound to a delegated wallet — and a NEW PAYEE (not on the operator's
// allowlist) always waits for a human, because "paid a stranger" is the
// failure mode that matters most for outbound money. Payouts above
// requireApprovalAboveUSD wait too. Waiting is asynchronous: the request
// returns 202, the payout executes the moment a human approves it in the
// Console (or never, if they deny it).
//
// Money in a currency with caps of its own (policy.payouts.currencyCaps —
// INR has defaults) is governed in that currency: a rupee payout is checked
// against rupee limits, with no conversion. It also counts against the USD
// budgets when the OPERATOR declared a rate (policy.payouts.fxRates); a
// currency with neither is refused. SpendVeto never guesses an exchange rate
// for money leaving a business.
//
// RazorpayX can pay a UPI ID directly: the agent names the VPA and who it
// thinks owns it, and SpendVeto creates the RazorpayX contact and fund
// account, asks RazorpayX whose account it is when account validation is set
// up, and shows the registered name to the human who approves the first
// payout. A name that doesn't match always waits for a human, even for an
// allowlisted payee; a VPA RazorpayX reports invalid is refused.
//
// RazorpayX status webhooks (POST /api/payouts/webhooks/razorpayx, signed with
// RAZORPAYX_WEBHOOK_SECRET) record what happened after RazorpayX accepted a
// payout — processed with its UTR, or reversed / failed, which is booked to
// the ledger and alerted. Other providers' later statuses come in through
// POST /api/payouts/:id/status from your own webhook glue.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "./store.js";
import { maskVpa } from "./upi.js";

export const PAYOUT_DEFAULTS = {
  maxPerPayoutUSD: 1000,
  dailyBudgetUSD: 5000, // rolling 24h, per identity
  maxPayoutsPerHour: 20,
  requireApprovalAboveUSD: 500,
  allowedPayees: [], // payee ids/emails/UPI IDs that skip the new-payee approval
  allowedPurposes: null, // null = any
  fxRates: {}, // { INR: 0.012 } — USD per unit, operator-declared
  // Limits in a payout's own currency, in major units, rolling 24h per identity.
  currencyCaps: { INR: { maxPerPayout: 50000, dailyBudget: 200000, requireApprovalAbove: 25000 } },
  approvalTimeoutSeconds: 24 * 3600, // an unanswered approval expires (fails closed)
  // Money leaving the business always has an accountable identity: a
  // registered agent's tg_ token. Set false only for a single-operator setup.
  requireAgentToken: true,
};

export function payoutSettings(policy) {
  const p = policy?.payouts || {};
  const currencyCaps = { ...PAYOUT_DEFAULTS.currencyCaps };
  // Currency codes only: a "__proto__" key in a policy file must not become
  // the caps of every currency.
  for (const [ccy, caps] of Object.entries(p.currencyCaps || {})) if (/^[A-Z]{3}$/.test(ccy) && caps && typeof caps === "object") currencyCaps[ccy] = { ...(currencyCaps[ccy] || {}), ...caps };
  return { ...PAYOUT_DEFAULTS, ...p, fxRates: { ...(p.fxRates || {}) }, currencyCaps, allowedPayees: Array.isArray(p.allowedPayees) ? p.allowedPayees : [] };
}

export const formatAmount = (amount, currency) =>
  currency === "INR" ? `₹${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${Number(amount).toFixed(2)} ${currency}`;

// A UPI ID as RazorpayX accepts one: 3–100 characters, letters, digits, dots
// and hyphens (underscores too — handles issue them), exactly one @.
const VPA = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+$/;
export const isVpa = (s) => typeof s === "string" && s.length >= 3 && s.length <= 100 && VPA.test(s);
// The name the agent says owns the UPI ID — RazorpayX needs 3–50 characters
// for a contact; letters in any script, digits, spaces and . ' & -.
const PAYEE_NAME = /^[\p{L}\p{M}0-9 .'&-]{3,50}$/u;

// The agent's name for the payee against the name RazorpayX reports for the
// account. Initials and punctuation don't count; word order doesn't matter.
// Combining marks (\p{M}) are part of the word: in Devanagari, Tamil and other
// Indic scripts the vowel signs are marks, and "रमेश" must stay one word.
const nameWords = (s) => String(s || "").toUpperCase().normalize("NFC").replace(/[^\p{L}\p{M}0-9 ]/gu, " ").split(/\s+/).filter((w) => [...w].length > 1);
export function compareNames(given, registered) {
  const a = nameWords(given);
  const b = nameWords(registered);
  if (!a.length || !b.length) return "unknown";
  if ([...a].sort().join(" ") === [...b].sort().join(" ")) return "match";
  return a.some((w) => b.includes(w)) ? "partial" : "no_match";
}

// ISO 4217 currencies with no minor unit (Stripe's zero-decimal list).
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
export const toMinor = (amount, currency) => Math.round(Number(amount) * (ZERO_DECIMAL.has(String(currency).toUpperCase()) ? 1 : 100));
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

// Provider adapters: validate the payee for that rail, report whether the
// provider is configured, and execute. `base` URLs are overridable so a
// sandbox — or the verify suite's local mock — can stand in.
export const PROVIDERS = {
  stripe: {
    label: "Stripe Connect transfer",
    configured: () => Boolean(process.env.STRIPE_SECRET_KEY),
    needs: "STRIPE_SECRET_KEY",
    validate: ({ payee, currency }) => (/^acct_[A-Za-z0-9]+$/.test(payee || "") ? null : `Stripe payee must be a connected account id (acct_…), got "${payee}"`) || (/^[A-Z]{3}$/.test(currency) ? null : "currency must be a 3-letter ISO code"),
    async execute({ id, amount, currency, payee, purpose, idempotencyKey, description }) {
      const base = process.env.STRIPE_API_BASE || "https://api.stripe.com";
      const form = new URLSearchParams({ amount: String(toMinor(amount, currency)), currency: currency.toLowerCase(), destination: payee, description: (description || purpose || "SpendVeto payout").slice(0, 200), "metadata[spendveto_payout]": id, ...(purpose ? { "metadata[purpose]": purpose } : {}) });
      const r = await fetch(`${base}/v1/transfers`, { method: "POST", headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": idempotencyKey }, body: form.toString() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: body.error?.message || `Stripe returned ${r.status}` };
      return { ok: true, providerId: body.id, providerStatus: body.reversed ? "reversed" : "paid" };
    },
  },
  razorpayx: {
    label: "RazorpayX payout (UPI / IMPS / NEFT / RTGS)",
    configured: () => Boolean(process.env.RAZORPAYX_KEY_ID && process.env.RAZORPAYX_KEY_SECRET && process.env.RAZORPAYX_ACCOUNT_NUMBER),
    needs: "RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER",
    validate: ({ payee, currency, method, purpose }) =>
      (/^fa_[A-Za-z0-9]+$/.test(payee || "") || isVpa(payee) ? null : `RazorpayX payee must be a UPI ID (name@bank) or a fund account id (fa_…), got "${payee}"`) ||
      (currency === "INR" ? null : "RazorpayX pays out in INR only") ||
      (isVpa(payee) && method !== "UPI" ? 'a UPI ID is paid with method "UPI"' : null) ||
      (["UPI", "IMPS", "NEFT", "RTGS"].includes(method) ? null : 'method must be "UPI", "IMPS", "NEFT" or "RTGS" (case-sensitive, as RazorpayX requires)') ||
      (purpose ? null : 'RazorpayX requires a purpose ("vendor bill", "refund", "payout", "salary", "cashback", "utility bill" or a custom one)'),
    async execute({ id, amount, payee, method, purpose, idempotencyKey, reference }) {
      const base = process.env.RAZORPAY_API_BASE || "https://api.razorpay.com";
      const body = {
        account_number: process.env.RAZORPAYX_ACCOUNT_NUMBER,
        fund_account_id: payee,
        amount: toMinor(amount, "INR"),
        currency: "INR",
        mode: method,
        purpose,
        queue_if_low_balance: false,
        reference_id: String(reference || id).slice(0, 40),
        narration: "SpendVeto payout",
        notes: { spendveto_payout: id },
      };
      const r = await fetch(`${base}/v1/payouts`, { method: "POST", headers: { Authorization: basic(process.env.RAZORPAYX_KEY_ID, process.env.RAZORPAYX_KEY_SECRET), "Content-Type": "application/json", "X-Payout-Idempotency": idempotencyKey }, body: JSON.stringify(body) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: out.error?.description || `RazorpayX returned ${r.status}` };
      const failed = ["rejected", "cancelled", "failed", "reversed"].includes(out.status);
      return failed ? { ok: false, providerId: out.id, error: `RazorpayX status ${out.status}`, providerStatus: out.status } : { ok: true, providerId: out.id, providerStatus: out.status };
    },
  },
  paypal: {
    label: "PayPal Payouts",
    configured: () => Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET),
    needs: "PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET",
    validate: ({ payee, currency, method }) =>
      (["EMAIL", "PHONE", "PAYPAL_ID"].includes(method || "EMAIL") ? null : 'method must be "EMAIL", "PHONE" or "PAYPAL_ID"') ||
      ((method || "EMAIL") !== "EMAIL" || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(payee || "") ? null : `PayPal EMAIL payee must be an email address, got "${payee}"`) ||
      (/^[A-Z]{3}$/.test(currency) ? null : "currency must be a 3-letter ISO code"),
    async execute({ id, amount, currency, payee, method, purpose, idempotencyKey }) {
      const base = process.env.PAYPAL_API_BASE || "https://api-m.paypal.com";
      const tok = await fetch(`${base}/v1/oauth2/token`, { method: "POST", headers: { Authorization: basic(process.env.PAYPAL_CLIENT_ID, process.env.PAYPAL_CLIENT_SECRET), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
      const token = await tok.json().catch(() => ({}));
      if (!tok.ok || !token.access_token) return { ok: false, error: `PayPal OAuth failed (${tok.status})` };
      const value = ZERO_DECIMAL.has(currency) ? String(Math.round(amount)) : Number(amount).toFixed(2);
      const r = await fetch(`${base}/v1/payments/payouts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": "application/json", "PayPal-Request-Id": idempotencyKey },
        body: JSON.stringify({
          sender_batch_header: { sender_batch_id: id, email_subject: "You have a payment", email_message: (purpose || "Payment").slice(0, 120) },
          items: [{ recipient_type: method || "EMAIL", amount: { value, currency }, receiver: payee, note: (purpose || "Payment").slice(0, 120), sender_item_id: id }],
        }),
      });
      const out = await r.json().catch(() => ({}));
      const status = out.batch_header?.batch_status;
      if (!r.ok) return { ok: false, error: out.message || `PayPal returned ${r.status}` };
      if (["DENIED", "CANCELED"].includes(status)) return { ok: false, providerId: out.batch_header?.payout_batch_id, error: `PayPal batch ${status}`, providerStatus: status };
      return { ok: true, providerId: out.batch_header?.payout_batch_id, providerStatus: status };
    },
  },
  moderntreasury: {
    label: "Modern Treasury payment order (ACH / RTP / wire)",
    configured: () => Boolean(process.env.MODERN_TREASURY_ORG_ID && process.env.MODERN_TREASURY_API_KEY && process.env.MODERN_TREASURY_ORIGINATING_ACCOUNT_ID),
    needs: "MODERN_TREASURY_ORG_ID, MODERN_TREASURY_API_KEY, MODERN_TREASURY_ORIGINATING_ACCOUNT_ID",
    validate: ({ payee, method, currency }) =>
      (/^[0-9a-f-]{36}$/i.test(payee || "") ? null : `Modern Treasury payee must be a receiving account id (UUID), got "${payee}"`) ||
      (["ach", "rtp", "wire", "book"].includes(method) ? null : 'method must be "ach", "rtp", "wire" or "book"') ||
      (/^[A-Z]{3}$/.test(currency) ? null : "currency must be a 3-letter ISO code"),
    async execute({ id, amount, currency, payee, method, purpose, idempotencyKey }) {
      const base = process.env.MODERN_TREASURY_API_BASE || "https://app.moderntreasury.com";
      const r = await fetch(`${base}/api/payment_orders`, {
        method: "POST",
        headers: { Authorization: basic(process.env.MODERN_TREASURY_ORG_ID, process.env.MODERN_TREASURY_API_KEY), "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ type: method, amount: toMinor(amount, currency), direction: "credit", currency, originating_account_id: process.env.MODERN_TREASURY_ORIGINATING_ACCOUNT_ID, receiving_account_id: payee, description: (purpose || "SpendVeto payout").slice(0, 200), metadata: { spendveto_payout: id } }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: out.errors?.message || `Modern Treasury returned ${r.status}` };
      return { ok: true, providerId: out.id, providerStatus: out.status };
    },
  },
};

export function createPayouts(deps) {
  const { dataPath, loadPolicy, checkPolicy, policyHash, appendLedgerEntry, getLedger, findActiveFreeze, listDelegations, createApproval, getApproval, readAgents, childAddress, pseudoAddress, reputationCheck, sendAlert } = deps;
  const PATH = dataPath("payouts.json");
  const PAYEES = dataPath("payees.json");
  const readJson = (path) => {
    try {
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
    } catch {
      return [];
    }
  };
  const read = () => readJson(PATH);
  const save = (rows) => writeFileSync(PATH, JSON.stringify(rows, null, 2));
  const update = (id, patch) => {
    const rows = read();
    const row = rows.find((r) => r.id === id);
    if (row) Object.assign(row, patch, { updatedAt: new Date().toISOString() });
    save(rows);
    return row;
  };
  const alert = (type, p, extra = {}) => {
    try {
      sendAlert?.(type, { payoutId: p.id, provider: p.provider, agent: p.agent, amount: p.amount, currency: p.currency, payee: p.payeeVpa || p.payee, ...extra });
    } catch {}
  };

  // Who is paying: an agent token (team agents, possibly bound to a delegated
  // wallet), an explicit agent label, or the local operator.
  function identityFor(req, body) {
    const auth = req.get("authorization") || "";
    const bearer = (auth.match(/^Bearer\s+(.+)$/i) || [])[1] || req.get("x-api-key") || null;
    const agent = bearer ? readAgents().find((a) => a.token === bearer) : null;
    if (agent) return { address: ((agent.child && childAddress(agent.child)) || pseudoAddress(`agent:${agent.id}`)).toLowerCase(), label: agent.label, agent: true };
    const label = String(body.agent || req.get("x-spendveto-agent") || "local").replace(/[^\w .:@-]/g, "").slice(0, 64) || "local";
    return { address: pseudoAddress(label === "local" ? "local" : `label:${label}`), label, agent: false };
  }

  function spentDayUSD(address) {
    const cutoff = Date.now() - 24 * 3600e3;
    return getLedger().filter((e) => e.category === "payout" && e.status === "paid" && String(e.address).toLowerCase() === address && Date.parse(e.ts) >= cutoff).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  }
  // The same rolling day in the payout's own currency. A payout that RazorpayX
  // later reversed still counts — the cap is on what the agent sent.
  function spentDayNative(address, currency) {
    const cutoff = Date.now() - 24 * 3600e3;
    return read()
      .filter((p) => p.address === address && p.currency === currency && ["executed", "executing", "reversed"].includes(p.status) && Date.parse(p.executedAt || p.createdAt) >= cutoff)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  }
  function countHour(address) {
    const cutoff = Date.now() - 3600e3;
    return read().filter((p) => p.address === address && Date.parse(p.createdAt) >= cutoff && ["executed", "awaiting_approval", "executing", "reversed"].includes(p.status)).length;
  }

  function book(p, status, extra = {}) {
    try {
      appendLedgerEntry({
        address: p.address,
        agent: p.agent,
        resource: `payout:${p.provider}:${p.payee}`.slice(0, 120),
        amount: status === "paid" ? p.amountUSD ?? 0 : extra.amountOverride ?? p.amountUSD ?? 0,
        chain: "fiat",
        category: "payout",
        status,
        mode: `payout-${p.provider}`,
        payoutId: p.id,
        provider: p.provider,
        currency: p.currency,
        originalAmount: p.amount,
        ...(p.amountUSD == null ? { usdUnpriced: true } : {}),
        ...(p.fx ? { fx: p.fx } : {}),
        ...(p.tags ? { tags: p.tags } : {}),
        payTo: p.payee,
        ...extra,
        policyHash: policyHash(),
      });
    } catch {}
  }

  async function execute(p) {
    const provider = PROVIDERS[p.provider];
    update(p.id, { status: "executing" });
    let result;
    try {
      result = await provider.execute(p);
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    // A fast UPI payout can fail and its webhook arrive before RazorpayX's
    // answer to the API call does: the webhook wins, nothing is booked as paid.
    const failedMeanwhile = result.ok ? read().find((r) => r.id === p.id)?.webhookFailure : null;
    if (failedMeanwhile) result = { ok: false, providerId: result.providerId, providerStatus: failedMeanwhile.status, error: `RazorpayX ${failedMeanwhile.status}${failedMeanwhile.reason ? `: ${failedMeanwhile.reason}` : ""}` };
    if (result.ok) {
      const row = update(p.id, { status: "executed", providerId: result.providerId, providerStatus: result.providerStatus, executedAt: new Date().toISOString() });
      book(row, "paid", { providerId: result.providerId, providerStatus: result.providerStatus });
      return row;
    }
    const row = update(p.id, { status: "failed", providerId: result.providerId || null, providerStatus: result.providerStatus || null, error: result.error });
    book(row, "failed", { amountOverride: 0, reason: result.error, providerStatus: result.providerStatus });
    alert("payout_failed", row, { reason: result.error });
    return row;
  }

  // Human-in-the-loop: the approval Console decides; this runs the payout the
  // moment it's approved, or closes it if it's denied or expires.
  async function onApprovalDecided(approvalId, status) {
    const p = read().find((r) => r.approvalId === approvalId && r.status === "awaiting_approval");
    if (!p) return null;
    if (status === "approved") return execute(p);
    if (status === "denied") {
      const row = update(p.id, { status: "denied" });
      book(row, "blocked", { reason: "denied by a human approver", code: "payout_denied" });
      return row;
    }
    return null;
  }

  // ---- RazorpayX: paying a UPI ID ----
  // RazorpayX pays a fund account, so a UPI ID becomes a contact plus a VPA
  // fund account first (RazorpayX returns the existing ones for the same
  // details). Payees are remembered by a digest of the UPI ID, never the ID
  // itself: the masked form is all the Console needs to show (DPDP Act).
  const vpaKey = (vpa) => createHash("sha256").update(`spendveto-vpa:${vpa.toLowerCase()}`).digest("hex");
  async function rzx(path, body) {
    const base = process.env.RAZORPAY_API_BASE || "https://api.razorpay.com";
    const r = await fetch(`${base}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: basic(process.env.RAZORPAYX_KEY_ID, process.env.RAZORPAYX_KEY_SECRET), "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error?.description || `RazorpayX returned ${r.status}`);
    return out;
  }

  // Whose account is this UPI ID? RazorpayX answers through Fund Account
  // Validation, which it offers on RazorpayX Lite, in live mode only, from the
  // account named in RAZORPAYX_VALIDATION_ACCOUNT. Without it the check is
  // "unverified" — said so to the approver, never treated as a match.
  async function validateVpa(vpa, name) {
    const source = process.env.RAZORPAYX_VALIDATION_ACCOUNT;
    if (!source) return { status: "unverified", reason: "RazorpayX account validation isn't set up (RAZORPAYX_VALIDATION_ACCOUNT)", checkedAt: new Date().toISOString() };
    try {
      let v = await rzx("/v1/fund_accounts/validations", {
        source_account_number: source,
        validation_type: "pennydrop",
        fund_account: { account_type: "vpa", vpa: { address: vpa }, contact: { name, type: "vendor" } },
        notes: { source: "spendveto" },
      });
      for (let i = 0; v.status === "created" && v.id && i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        v = await rzx(`/v1/fund_accounts/validations/${encodeURIComponent(v.id)}`);
      }
      const result = v.validation_results || v.results || {};
      if (v.status !== "completed") return { status: "unverified", validationId: v.id || null, reason: v.status === "failed" ? v.status_details?.description || "RazorpayX couldn't validate it" : "RazorpayX hasn't finished validating it", checkedAt: new Date().toISOString() };
      return { status: result.account_status === "active" ? "active" : "invalid", registeredName: result.registered_name || null, validationId: v.id || null, checkedAt: new Date().toISOString() };
    } catch (err) {
      return { status: "unverified", reason: `RazorpayX validation call failed: ${err.message}`, checkedAt: new Date().toISOString() };
    }
  }

  async function resolveVpa(vpa, name) {
    const key = vpaKey(vpa);
    const payees = readJson(PAYEES);
    const known = payees.find((x) => x.provider === "razorpayx" && x.vpaKey === key);
    // An invalid answer is re-asked after a day (a UPI ID can be activated);
    // every other answer stands — each validation costs the business money.
    const stale = known?.nameCheck?.status === "invalid" && Date.now() - Date.parse(known.nameCheck.checkedAt) > 24 * 3600e3;
    if (known && !stale) return known;
    const contactId = known?.contactId || (await rzx("/v1/contacts", { name, type: "vendor", notes: { source: "spendveto" } })).id;
    const fundAccountId = known?.fundAccountId || (await rzx("/v1/fund_accounts", { account_type: "vpa", contact_id: contactId, vpa: { address: vpa } })).id;
    if (!/^fa_[A-Za-z0-9]+$/.test(fundAccountId || "")) throw new Error("RazorpayX didn't return a fund account id");
    const row = { provider: "razorpayx", vpaKey: key, vpaMasked: maskVpa(vpa), name, contactId, fundAccountId, nameCheck: await validateVpa(vpa, name), createdAt: known?.createdAt || new Date().toISOString() };
    const all = readJson(PAYEES).filter((x) => !(x.provider === "razorpayx" && x.vpaKey === key));
    all.push(row);
    writeFileSync(PAYEES, JSON.stringify(all, null, 2));
    return row;
  }

  // One payout decision at a time per paying identity. Deciding waits on the
  // network (a delegation check, setting up a UPI ID in RazorpayX) before the
  // payout is saved, so without this two concurrent payouts could both pass
  // the same daily cap, and an agent's quick retry could slip past the
  // idempotency check and be booked twice. Same shape as withWalletLock in
  // client/pay.js; per process, which is one server.
  const locks = new Map();
  function create(req, body) {
    const key = identityFor(req, body || {}).address;
    const run = (locks.get(key) || Promise.resolve()).then(() => createUnlocked(req, body || {}));
    const tail = run.then(() => {}, () => {});
    locks.set(key, tail);
    tail.then(() => locks.get(key) === tail && locks.delete(key));
    return run;
  }

  async function createUnlocked(req, body) {
    const policy = loadPolicy();
    const s = payoutSettings(policy);
    const providerId = String(body.provider || "");
    const provider = PROVIDERS[providerId];
    if (!provider) return { status: 400, json: { error: `unknown provider "${providerId}" — one of ${Object.keys(PROVIDERS).join(", ")}` } };
    if (!provider.configured()) return { status: 503, json: { decision: "deny", code: "payout_provider_not_configured", reason: `${provider.label} isn't configured on this server`, suggestion: `set ${provider.needs}` } };
    const amount = Number(body.amount);
    const currency = String(body.currency || "USD").toUpperCase();
    let payee = String(body.payee || "").trim();
    const vpa = providerId === "razorpayx" && isVpa(payee) ? payee : null;
    const method = body.method != null ? String(body.method) : vpa ? "UPI" : undefined;
    const purpose = body.purpose != null ? String(body.purpose).slice(0, 60) : undefined;
    if (!(amount > 0) || Math.round(amount * 100) / 100 !== amount) return { status: 400, json: { error: "amount must be a positive number in major units with at most 2 decimals (e.g. 25.50)" } };
    const invalid = provider.validate({ payee, currency, method, purpose });
    if (invalid) return { status: 400, json: { error: invalid } };
    const payeeName = body.payeeName != null ? String(body.payeeName).trim().replace(/\s+/g, " ") : null;
    if (vpa && !PAYEE_NAME.test(payeeName || "")) return { status: 400, json: { error: "paying a UPI ID needs payeeName — who you expect owns it, 3–50 letters (RazorpayX checks it against the account's registered name where it can)" } };

    const identity = identityFor(req, body);
    const deny = (code, reason, suggestion, status = 403) => ({ status, json: { decision: "deny", code, reason, suggestion } });
    if (s.requireAgentToken && !identity.agent) return deny("agent_token_required", "payouts require a registered agent's tg_ token", "register the agent (Console → Agents) and send its token as Authorization: Bearer tg_…, or set policy.payouts.requireAgentToken to false for a single-operator setup", 401);

    // Idempotency first: an agent retrying the same payout gets the same
    // payout back — never a second transfer.
    const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 120) : null;
    if (idempotencyKey) {
      const prior = read().find((r) => r.idempotencyKey === idempotencyKey && r.address === identity.address && Date.parse(r.createdAt) >= Date.now() - 24 * 3600e3);
      if (prior) return { status: 200, json: { decision: "replayed", idempotent: true, payout: prior } };
    }

    // The payout's own currency first (its caps, if it has any), USD at an
    // operator-declared rate when there is one — and one or the other always.
    const native = currency !== "USD" ? s.currencyCaps[currency] || null : null;
    const rate = currency === "USD" ? 1 : Number(s.fxRates[currency]);
    const amountUSD = rate > 0 ? round6(amount * rate) : null;
    const fx = currency !== "USD" && rate > 0 ? { rate, source: "policy.payouts.fxRates (operator-declared)" } : null;
    if (amountUSD == null && !native) return deny("payout_fx_rate_missing", `no operator-declared USD rate for ${currency} in policy.payouts.fxRates, and no ${currency} limits in policy.payouts.currencyCaps`, `declare one or the other (e.g. "fxRates": { "${currency}": 0.012 }) — SpendVeto never guesses an exchange rate for money leaving the business`);
    const label = formatAmount(amount, currency);

    if (findActiveFreeze(identity.address)) return deny("frozen", `"${identity.label}" is frozen`, "a human must unfreeze it in the Console before it can pay anyone");
    // Federated reputation (server/reputation.js) on the provider's payee id
    // and, when the agent names it, the counterparty's portable identity — a
    // UPI VPA, IBAN, email or domain other organizations can recognize too.
    const counterparty = body.counterparty ? String(body.counterparty).trim().slice(0, 120) : null;
    const rep = reputationCheck ? reputationCheck([payee, counterparty].filter(Boolean)) : null;
    if (rep?.verdict === "block") return deny("payee_reputation_block", `this payee is on a reputation block list (${rep.summary})`, "do not pay this counterparty; if the report looks wrong, a human can review it in the Console");
    if (Array.isArray(s.allowedPurposes) && s.allowedPurposes.length && !s.allowedPurposes.includes(purpose)) return deny("payout_purpose_not_allowed", `purpose "${purpose}" is not in policy.payouts.allowedPurposes`, `use one of: ${s.allowedPurposes.join(", ")}`);
    if (native?.maxPerPayout != null && amount > native.maxPerPayout) return deny("payout_cap", `${label} exceeds the ${currency} per-payout cap of ${formatAmount(native.maxPerPayout, currency)}`, `split it only if a human agrees, or have a human raise policy.payouts.currencyCaps.${currency}.maxPerPayout`);
    if (amountUSD != null && amountUSD > s.maxPerPayoutUSD) return deny("payout_cap", `$${amountUSD.toFixed(2)} exceeds maxPerPayoutUSD $${s.maxPerPayoutUSD}`, "split it only if a human agrees, or have a human raise policy.payouts.maxPerPayoutUSD");
    if (countHour(identity.address) >= s.maxPayoutsPerHour) return deny("payout_velocity", `more than ${s.maxPayoutsPerHour} payouts in the last hour`, "slow down; a burst of payouts is the shape of a compromised agent");
    if (native?.dailyBudget != null) {
      const dayNative = spentDayNative(identity.address, currency);
      if (dayNative + amount > native.dailyBudget) return deny("payout_daily_budget", `would exceed the ${currency} daily payout budget of ${formatAmount(native.dailyBudget, currency)} (${formatAmount(dayNative, currency)} paid out in the last 24h)`, `wait for the rolling window, or have a human raise policy.payouts.currencyCaps.${currency}.dailyBudget`);
    }
    if (amountUSD != null) {
      const day = spentDayUSD(identity.address);
      if (day + amountUSD > s.dailyBudgetUSD) return deny("payout_daily_budget", `would exceed the daily payout budget $${s.dailyBudgetUSD} ($${day.toFixed(2)} paid out in the last 24h)`, "wait for the rolling window, or have a human raise policy.payouts.dailyBudgetUSD");
    }
    const delegated = listDelegations().some((d) => String(d.childAddress).toLowerCase() === identity.address && !d.revoked);
    if (delegated || policy.categoryCapsUSD?.payout != null || policy.allowedHoursUTC) {
      // A delegation's cap and a category cap are in USD: they need the rate.
      if (amountUSD == null && (delegated || policy.categoryCapsUSD?.payout != null)) return deny("payout_fx_rate_missing", `this agent's ${delegated ? "delegated budget" : "payout category cap"} is in USD, and there's no operator-declared rate for ${currency}`, `declare one in policy.payouts.fxRates (e.g. "${currency}": 0.012)`);
      const override = { ...policy, maxPerCallUSD: Infinity, maxPerHourUSD: Infinity, maxCallsPerHour: Infinity, requireApprovalAboveUSD: Infinity };
      const verdict = await checkPolicy(identity.address, amountUSD ?? 0, `payout:${providerId}`, undefined, "payout", undefined, override);
      if (!verdict.allowed) return deny(verdict.code || "policy", verdict.reason, verdict.suggestion);
    }

    // A UPI ID becomes a RazorpayX fund account — only now, once every limit
    // has passed, because creating one is a call on the business's account.
    let payeeInfo = null;
    if (vpa) {
      try {
        payeeInfo = await resolveVpa(vpa, payeeName);
      } catch (err) {
        return { status: 502, json: { decision: "failed", code: "payout_payee_setup_failed", reason: `RazorpayX couldn't set up this UPI ID as a payee: ${err.message}`, suggestion: "check the UPI ID, and that this server's IP is allowlisted in RazorpayX (live mode)" } };
      }
      if (payeeInfo.nameCheck?.status === "invalid") return deny("payout_payee_invalid", `RazorpayX reports ${payeeInfo.vpaMasked} is not an active UPI ID`, "ask for the right UPI ID — nothing was sent");
      payee = payeeInfo.fundAccountId;
    }
    const registeredName = payeeInfo?.nameCheck?.registeredName || null;
    const nameMatch = payeeInfo ? (registeredName ? compareNames(payeeName, registeredName) : "unverified") : null;

    const id = `po_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    // Provider ids match exactly; a UPI ID in any case (handles are case-insensitive).
    const newPayee = !s.allowedPayees.includes(payee) && !(vpa && s.allowedPayees.some((x) => String(x).toLowerCase() === vpa.toLowerCase()));
    const overThreshold = (amountUSD != null && amountUSD > s.requireApprovalAboveUSD) || (native?.requireApprovalAbove != null && amount > native.requireApprovalAbove);
    const flagged = rep?.verdict === "review";
    const nameMismatch = nameMatch === "no_match";
    const tags = body.tags && typeof body.tags === "object" ? Object.fromEntries(Object.entries(body.tags).slice(0, 10).map(([k, v]) => [String(k).slice(0, 32), String(v).slice(0, 64)])) : null;
    const record = {
      id, provider: providerId, payee, amount, currency, amountUSD, fx, method, purpose, reference: body.reference ? String(body.reference).slice(0, 40) : null,
      description: body.description ? String(body.description).slice(0, 200) : null, tags,
      ...(counterparty ? { counterparty } : {}),
      ...(payeeInfo ? { payeeVpa: payeeInfo.vpaMasked, payeeName, nameCheck: { status: payeeInfo.nameCheck?.status, registeredName, match: nameMatch, ...(payeeInfo.nameCheck?.reason ? { reason: payeeInfo.nameCheck.reason } : {}) } } : {}),
      address: identity.address, agent: identity.label, idempotencyKey: idempotencyKey || id,
      status: "pending", createdAt: new Date().toISOString(),
    };

    if (newPayee || overThreshold || flagged || nameMismatch) {
      const reasons = [
        newPayee ? "a payee not on policy.payouts.allowedPayees" : null,
        overThreshold ? `above the approval threshold (${native?.requireApprovalAbove != null && amount > native.requireApprovalAbove ? formatAmount(native.requireApprovalAbove, currency) : `$${s.requireApprovalAboveUSD}`})` : null,
        flagged ? `a payee flagged for review (${rep.summary})` : null,
        nameMismatch ? `the UPI ID is registered to "${registeredName}", not "${payeeName}"` : null,
      ].filter(Boolean).join(" and ");
      const approval = createApproval({
        address: identity.address,
        resource: `payout:${providerId}:${payee}`,
        price: amountUSD,
        details: {
          kind: "payout", amountLabel: label, currency, provider: providerId, method: method || null, purpose: purpose || null, reason: reasons,
          payee: payeeInfo?.vpaMasked || payee,
          ...(payeeInfo ? { payeeName, registeredName, nameCheck: nameMatch, ...(payeeInfo.nameCheck?.reason ? { nameCheckNote: payeeInfo.nameCheck.reason } : {}) } : {}),
        },
      });
      record.status = "awaiting_approval";
      record.approvalId = approval.id;
      record.approvalReason = reasons;
      record.approvalExpiresAt = new Date(Date.now() + s.approvalTimeoutSeconds * 1000).toISOString();
      const rows = read();
      rows.push(record);
      save(rows);
      return { status: 202, json: { decision: "requires_approval", code: "payout_requires_approval", reason: `this payout needs a human: ${reasons}`, suggestion: "approve it in the SpendVeto Console (Approvals) — it executes the moment it's approved", payout: record, approvalId: approval.id } };
    }

    const rows = read();
    rows.push(record);
    save(rows);
    const done = await execute(record);
    return done.status === "executed"
      ? { status: 201, json: { decision: "paid", payout: done } }
      : { status: 502, json: { decision: "failed", code: "payout_provider_error", reason: done.error, payout: done } };
  }

  // ---- RazorpayX status webhooks ----
  // Signed: HMAC-SHA256 of the exact body with the webhook's own secret (not
  // the API secret), hex, in X-Razorpay-Signature. Each delivery carries
  // x-razorpay-event-id, so a retried delivery is recorded once. Deliveries
  // can arrive out of order: once a payout is reversed or failed, a later
  // "processed" doesn't bring it back.
  const RZX_FAILED = ["reversed", "failed", "rejected", "cancelled"];
  function razorpayxWebhook(raw, signature, eventId) {
    const secret = process.env.RAZORPAYX_WEBHOOK_SECRET;
    if (!secret) return { status: 503, json: { error: "razorpayx_webhook_not_configured", reason: "set RAZORPAYX_WEBHOOK_SECRET to the secret this webhook was given in RazorpayX" } };
    const want = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"));
    const got = Buffer.from(String(signature || ""));
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { status: 401, json: { error: "invalid_signature" } };
    let event;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      return { status: 400, json: { error: "body is not JSON" } };
    }
    const e = event?.payload?.payout?.entity;
    if (!e?.id) return { status: 200, json: { ignored: "not a payout event" } };
    const row = read().find((r) => r.provider === "razorpayx" && (r.providerId === e.id || (e.notes?.spendveto_payout && r.id === e.notes.spendveto_payout)));
    if (!row) return { status: 200, json: { ignored: "not a payout this server made" } };
    const event_id = eventId ? String(eventId).slice(0, 80) : null;
    if (event_id && (row.webhookEvents || []).includes(event_id)) return { status: 200, json: { duplicate: true, payout: row.id } };

    const status = String(e.status || event.event?.split(".")[1] || "").toLowerCase().slice(0, 40);
    const reason = e.status_details?.description || e.failure_reason || null;
    const patch = { providerId: row.providerId || e.id, webhookEvents: [...(row.webhookEvents || []), event_id].filter(Boolean).slice(-20), ...(e.utr ? { utr: String(e.utr).slice(0, 40) } : {}) };
    const settled = ["failed", "denied", "expired", "reversed"].includes(row.status);
    if (RZX_FAILED.includes(status) && !settled) {
      if (row.status === "executed") {
        const now = new Date().toISOString();
        const done = update(row.id, { ...patch, status: "reversed", providerStatus: status, statusNote: reason, reversedAt: now });
        book(done, "reversed", { amountOverride: 0, providerId: done.providerId, providerStatus: status, code: "payout_reversed", reason: `RazorpayX ${status}${reason ? `: ${reason}` : ""}` });
        alert("payout_reversed", done, { providerStatus: status, reason });
        return { status: 200, json: { ok: true, payout: row.id, status: "reversed" } };
      }
      // Still waiting on the API call (execute() books it), or never sent.
      update(row.id, { ...patch, providerStatus: status, webhookFailure: { status, reason } });
      return { status: 200, json: { ok: true, payout: row.id, status: row.status } };
    }
    // An earlier step (queued, processing…) delivered after "processed" doesn't move it back.
    const behind = row.providerStatus === "processed" && status !== "processed";
    update(row.id, { ...patch, ...(settled || behind ? {} : { providerStatus: status, ...(status === "processed" ? { processedAt: new Date().toISOString() } : {}) }) });
    return { status: 200, json: { ok: true, payout: row.id, status: settled ? row.status : behind ? "processed" : status } };
  }

  function summary() {
    const rows = read();
    const executedNative = {};
    for (const r of rows) if (r.status === "executed" && r.currency !== "USD") executedNative[r.currency] = round6((executedNative[r.currency] || 0) + r.amount);
    return {
      providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, configured: p.configured(), needs: p.needs })),
      settings: payoutSettings(loadPolicy()),
      webhooks: { razorpayx: Boolean(process.env.RAZORPAYX_WEBHOOK_SECRET) },
      payouts: rows.slice(-100).reverse(),
      payees: readJson(PAYEES).map(({ vpaKey, ...p }) => p),
      totals: {
        executedUSD: round6(rows.filter((r) => r.status === "executed").reduce((s, r) => s + (r.amountUSD || 0), 0)),
        executedNative,
        awaitingApproval: rows.filter((r) => r.status === "awaiting_approval").length,
        failed: rows.filter((r) => r.status === "failed").length,
        reversed: rows.filter((r) => r.status === "reversed").length,
        denied: rows.filter((r) => r.status === "denied").length,
      },
    };
  }

  // Expire unanswered approvals (fails closed) — lazily, on reads.
  function sweep() {
    const rows = read();
    let changed = false;
    for (const r of rows) {
      if (r.status === "awaiting_approval" && r.approvalExpiresAt && Date.parse(r.approvalExpiresAt) <= Date.now()) {
        r.status = "expired";
        changed = true;
        book(r, "blocked", { reason: "approval expired — failed closed", code: "payout_approval_expired" });
      }
    }
    if (changed) save(rows);
  }

  function recordStatus(id, status, note) {
    const row = read().find((r) => r.id === id);
    if (!row) return null;
    return update(id, { providerStatus: String(status).slice(0, 40), statusNote: note ? String(note).slice(0, 200) : undefined });
  }

  return { create, onApprovalDecided, razorpayxWebhook, summary: () => (sweep(), summary()), list: () => (sweep(), read()), recordStatus, getApproval };
}
