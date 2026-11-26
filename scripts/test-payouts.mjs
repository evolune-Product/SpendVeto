#!/usr/bin/env node
// Deep test of real-money INR payouts — functional, security and
// non-functional — against a real server and a local mock of RazorpayX's API.
//
//   npm run test:payouts
//
// Boots its own server (port 8482) on a temporary data directory with a mock
// RazorpayX (port 8481), so it never touches data/ or a real account. Covers
// what `npm run verify` asserts and the edges around it: malformed input,
// forged / replayed / oversized webhooks, leaks of raw UPI IDs, auth, races,
// concurrency, restarts, stored-state pruning and latency with a large
// approval queue. With GOVERN_TEST_DATABASE_URL or SPENDVETO_TEST_DATABASE_URL
// (in the environment or .env.local; the database name must contain "test")
// it repeats the restart checks with Postgres storage. Not part of the
// published verify count.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseEnv } from "dotenv";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = mkdtempSync(join(tmpdir(), "spendveto-payouts-"));
process.env.SPENDVETO_DATA_DIR = DATA; // before the server modules load (unit tests import them)
process.env.SPENDVETO_CORE_DATABASE_URL = "";
const MOCK_PORT = 8481;
const PORT = 8482;
const MOCK = `http://localhost:${MOCK_PORT}`;
const BASE = `http://localhost:${PORT}`;
const WEBHOOK_SECRET = "rzpx_test_payouts_webhook_secret";

// ---------- results ----------
const results = [];
let section = "";
const check = (name, ok, detail = "") => {
  results.push({ section, name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  [${section}] ${name}${detail ? ` — ${String(detail).slice(0, 300)}` : ""}`);
};
const info = (msg) => console.log(`INFO  [${section}] ${msg}`);

// ---------- mock RazorpayX + alert sink ----------
const calls = [];
const alerts = [];
const callsTo = (path) => calls.filter((c) => c.url === path);
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const b = body ? (() => { try { return JSON.parse(body); } catch { return {}; } })() : {};
    calls.push({ url: req.url, method: req.method, headers: req.headers, body: b });
    const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/alerts") { alerts.push(b); return json(200, {}); }
    if (req.url === "/v1/contacts") {
      if (b.name === "Boom Error") return json(500, { error: { description: "contact service down" } });
      return json(200, { id: `cont_${calls.length}`, entity: "contact", name: b.name, type: b.type });
    }
    if (req.url === "/v1/fund_accounts") {
      const address = String(b.vpa?.address || "");
      if (address.startsWith("slow")) await sleep(800);
      return json(200, { id: `fa_${address.replace(/[^a-z0-9]/gi, "").toLowerCase()}`, entity: "fund_account", account_type: "vpa", contact_id: b.contact_id, vpa: { address } });
    }
    if (req.url === "/v1/fund_accounts/validations") {
      const address = b.fund_account?.vpa?.address;
      const name = b.fund_account?.contact?.name || "";
      if (address === "dead@okaxis") return json(200, { id: "fav_dead", status: "completed", validation_results: { account_status: "invalid", registered_name: null } });
      if (address === "poll@ybl") return json(200, { id: "fav_poll", status: "created" });
      if (address === "evilid@ybl") return json(200, { id: "../../v1/payouts", status: "created" });
      if (address === "xss@ybl") return json(200, { id: "fav_xss", status: "completed", validation_results: { account_status: "active", registered_name: "<img src=x onerror=alert(1)>" } });
      if (address === "nameless@ybl") return json(200, { id: "fav_nameless", status: "completed", validation_results: { account_status: "active", registered_name: null } });
      if (address === "ramesh@okicici") return json(200, { id: "fav_ramesh", status: "completed", validation_results: { account_status: "active", registered_name: "RAMESH KUMAR" } });
      return json(200, { id: `fav_${calls.length}`, status: "completed", validation_results: { account_status: "active", registered_name: name.toUpperCase() } });
    }
    if (req.url === "/v1/fund_accounts/validations/fav_poll") return json(200, { id: "fav_poll", status: "completed", validation_results: { account_status: "active", registered_name: "POLL PERSON" } });
    if (req.url.startsWith("/v1/fund_accounts/validations/")) return json(200, { id: "x", status: "completed", validation_results: { account_status: "active", registered_name: "EVIL ID" } });
    if (req.url === "/v1/payouts") {
      if (String(b.fund_account_id).startsWith("fa_fail")) return json(400, { error: { description: "Your account does not have enough balance" } });
      if (String(b.fund_account_id).startsWith("fa_slow")) await sleep(1500);
      return json(200, { id: `pout_${calls.length}`, entity: "payout", amount: b.amount, currency: b.currency, status: "processing", mode: b.mode, notes: b.notes });
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, r));

// ---------- the server under test ----------
let serverOutput = "";
let proc = null;
const SERVER_ENV = {
  PORT: String(PORT),
  SPENDVETO_MODE: "simulate",
  SPENDVETO_DATA_DIR: DATA,
  SPENDVETO_ANTHROPIC_UPSTREAM: "http://localhost:9",
  SPENDVETO_OPENAI_UPSTREAM: "http://localhost:9",
  SPENDVETO_CORE_DATABASE_URL: "",
  SPENDVETO_REQUIRE_AUTH: "",
  SPENDVETO_MAIL_PROVIDER: "",
  RAZORPAYX_KEY_ID: "rzp_test_payouts",
  RAZORPAYX_KEY_SECRET: "rzp_test_payouts_secret",
  RAZORPAYX_ACCOUNT_NUMBER: "2323230000000000",
  RAZORPAY_API_BASE: MOCK,
  RAZORPAYX_WEBHOOK_SECRET: WEBHOOK_SECRET,
  RAZORPAYX_VALIDATION_ACCOUNT: "2323230000000000",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  STRIPE_SECRET_KEY: "",
  PAYPAL_CLIENT_ID: "",
  MODERN_TREASURY_API_KEY: "",
};
async function boot(extra = {}, dataDir = DATA) {
  proc = spawn(process.execPath, ["server/index.js"], { cwd: ROOT, env: { ...process.env, ...SERVER_ENV, SPENDVETO_DATA_DIR: dataDir, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (d) => (serverOutput += d));
  proc.stderr.on("data", (d) => (serverOutput += d));
  for (let i = 0; i < 75; i++) {
    await sleep(200);
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch {}
  }
  throw new Error(`server didn't start:\n${serverOutput.slice(-2000)}`);
}
async function stop(signal = "SIGTERM") {
  if (!proc) return;
  const exited = new Promise((r) => proc.once("exit", r));
  proc.kill(signal);
  await Promise.race([exited, sleep(4000)]);
  proc = null;
  await sleep(300);
}

const BASE_POLICY = {
  alertWebhookUrl: `${MOCK}/alerts`,
  payouts: { requireAgentToken: false, allowedPayees: ["fa_00000000000001", "fa_failx", "fa_slow1", "ramesh@okicici"], approvalTimeoutSeconds: 3600 },
};
const setPolicy = (p, dir = DATA) => writeFileSync(join(dir, "policy.json"), JSON.stringify(p, null, 2));
const withPayouts = (patch) => ({ ...BASE_POLICY, payouts: { ...BASE_POLICY.payouts, ...patch } });

const req = (method, path, body, headers = {}) =>
  fetch(`${BASE}${path}`, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, text: await r.text() }))
    .then((r) => { try { return { ...r, body: JSON.parse(r.text) }; } catch { return { ...r, body: {} }; } });
const payout = (body) => req("POST", "/api/payouts", { provider: "razorpayx", currency: "INR", method: "IMPS", purpose: "vendor bill", ...body });
const vpaPayout = (body) => payout({ method: undefined, ...body });
const decide = (id, decision) => req("POST", `/api/approvals/${id}/decide`, { decision });
const payoutsView = async () => (await req("GET", "/api/payouts")).body;
const ledger = async () => (await req("GET", "/api/ledger")).body.entries || [];
const rowOf = async (id) => (await payoutsView()).payouts.find((p) => p.id === id);
const signed = (obj, { secret = WEBHOOK_SECRET, eventId = `evt_${Math.random().toString(36).slice(2)}`, raw } = {}) => {
  const body = raw ?? JSON.stringify(obj);
  return req("POST", "/api/payouts/webhooks/razorpayx", body, { "X-Razorpay-Signature": createHmac("sha256", secret).update(body).digest("hex"), "X-Razorpay-Event-Id": eventId });
};
const payoutEvent = (event, entity) => ({ entity: "event", event, contains: ["payout"], payload: { payout: { entity } }, created_at: Math.floor(Date.now() / 1000) });
const pct = (arr, p) => [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];
async function timed(fn) {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

let exitCode = 0;
try {
  // =====================================================================
  section = "unit";
  const { compareNames, isVpa, formatAmount, payoutSettings } = await import("../server/payouts.js");
  const { createDayTally } = await import("../server/day-tally.js");
  check("names match regardless of case and word order", compareNames("Ramesh Kumar", "RAMESH KUMAR") === "match" && compareNames("kumar ramesh", "RAMESH KUMAR") === "match");
  check("an initial plus surname is a partial match, a different person is no_match, an empty name is unknown", compareNames("R. Kumar", "RAMESH KUMAR") === "partial" && compareNames("Suresh Patel", "RAMESH KUMAR") === "no_match" && compareNames("", "X") === "unknown");
  check("names in Indian scripts compare too — vowel signs are part of the word", compareNames("रमेश कुमार", "रमेश कुमार") === "match" && compareNames("कुमार रमेश", "रमेश कुमार") === "match" && compareNames("रमेश", "सुरेश") === "no_match" && compareNames("முருகன்", "முருகன்") === "match", [compareNames("रमेश", "सुरेश"), compareNames("முருகன்", "முருகன்")].join(","));
  check(
    "UPI ID format: name@handle accepted; no @, two @, spaces, markup and >100 characters refused",
    isVpa("ramesh@okicici") && isVpa("r.k-1_2@ybl") && !isVpa("noatsign") && !isVpa("a@b@c") && !isVpa("ram esh@ybl") && !isVpa("<script>@x") && !isVpa(`${"x".repeat(100)}@ybl`) && !isVpa(null)
  );
  check("rupees are written the Indian way (lakh grouping, two decimals)", formatAmount(1234567.5, "INR") === "₹12,34,567.50" && formatAmount(25, "USD") === "25.00 USD", formatAmount(1234567.5, "INR"));
  const merged = payoutSettings({ payouts: { currencyCaps: { INR: { maxPerPayout: 1000 } } } }).currencyCaps.INR;
  check("an operator's INR cap overrides one default and keeps the others", merged.maxPerPayout === 1000 && merged.dailyBudget === 200000 && merged.requireApprovalAbove === 25000, JSON.stringify(merged));
  const polluted = payoutSettings(JSON.parse('{"payouts":{"currencyCaps":{"__proto__":{"maxPerPayout":1},"inr":{"maxPerPayout":1},"EUR":"nope"}}}'));
  check("a __proto__, lowercase or non-object currencyCaps entry is ignored — it can't become every currency's caps", polluted.currencyCaps.XYZ === undefined && polluted.currencyCaps.EUR === undefined && ({}).maxPerPayout === undefined && polluted.currencyCaps.INR.maxPerPayout === 50000);
  const tallyPath = join(DATA, "unit-tally.json");
  const tally = createDayTally(tallyPath);
  tally.add("upi", "0xa", "2026-11-26", 600);
  tally.add("upi", "0xa", "2026-11-26", 150.255);
  check("a day tally adds up per region and agent, rounded to paise, and another region starts at zero", tally.spent("upi", "0xa", "2026-11-26") === 750.26 && tally.spent("eu", "0xa", "2026-11-26") === 0, tally.spent("upi", "0xa", "2026-11-26"));
  tally.add("upi", "0xb", "2026-11-27", 1);
  const tallyDoc = JSON.parse(readFileSync(tallyPath, "utf8"));
  check("a new day starts at zero and the old day's totals are dropped from the file", tally.spent("upi", "0xa", "2026-11-27") === 0 && !("upi:0xa" in tallyDoc), JSON.stringify(tallyDoc));
  writeFileSync(tallyPath, "{not json");
  check("a corrupted tally file doesn't crash the evaluator (it reads as zero — see the report)", createDayTally(tallyPath).spent("upi", "0xa", "2026-11-27") === 0);
  rmSync(tallyPath);

  // Pruning, on the approvals module itself (same data dir the server will use).
  const day = 24 * 3600e3;
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  writeFileSync(join(DATA, "approvals.json"), JSON.stringify({
    linkSecret: null,
    approvals: [
      { id: "keep-pending-10d", status: "pending", ts: at(10 * day), decidedAt: null },
      { id: "drop-denied-8d", status: "denied", ts: at(8 * day), decidedAt: at(8 * day) },
      { id: "keep-approved-unconsumed-8d", status: "approved", ts: at(8 * day), decidedAt: at(8 * day) },
      { id: "drop-pending-31d", status: "pending", ts: at(31 * day), decidedAt: null },
      { id: "keep-denied-1d", status: "denied", ts: at(day), decidedAt: at(day) },
    ],
  }));
  const approvals = await import("../server/approvals.js");
  approvals.createApproval({ address: "0x1", resource: "r", price: 1 });
  const kept = approvals.listApprovals().map((a) => a.id);
  check(
    "stored approvals are pruned on write: decided ones after 7 days, anything after 30; pending and approved-but-unused ones stay",
    kept.includes("keep-pending-10d") && kept.includes("keep-approved-unconsumed-8d") && kept.includes("keep-denied-1d") && !kept.includes("drop-denied-8d") && !kept.includes("drop-pending-31d"),
    kept.join(",")
  );
  const one = approvals.createApproval({ address: "0x2", resource: "r2", price: 2 });
  approvals.decideApproval(one.id, "approved");
  const consumed1 = approvals.consumeApproval(one.id);
  const consumed2 = approvals.consumeApproval(one.id);
  check("a stored approval is still single-use: consumed once, refused the second time", consumed1?.consumed === true && consumed2 === null);
  check("the one-click link token verifies for its own approval and decision only", approvals.verifyDecideLinkToken(one.id, "approved", approvals.decideLinkToken(one.id, "approved")) && !approvals.verifyDecideLinkToken(one.id, "denied", approvals.decideLinkToken(one.id, "approved")) && !approvals.verifyDecideLinkToken("other", "approved", approvals.decideLinkToken(one.id, "approved")));
  writeFileSync(join(DATA, "approvals.json"), JSON.stringify({ linkSecret: null, approvals: [] }));

  // =====================================================================
  section = "functional";
  setPolicy(BASE_POLICY);
  await boot();
  const ok = await payout({ agent: "fn", amount: 1500, payee: "fa_00000000000001", idempotencyKey: "fn-1" });
  const okReq = callsTo("/v1/payouts").at(-1);
  check(
    "an allowlisted INR payout executes in RazorpayX's format: paise, IMPS, the business account, X-Payout-Idempotency, basic auth",
    ok.status === 201 && okReq.body.amount === 150000 && okReq.body.mode === "IMPS" && okReq.body.account_number === "2323230000000000" && okReq.headers["x-payout-idempotency"] === "fn-1" &&
      okReq.headers.authorization === `Basic ${Buffer.from("rzp_test_payouts:rzp_test_payouts_secret").toString("base64")}` && ok.body.payout?.amountUSD === null,
    `${ok.status} ${JSON.stringify(okReq?.body)}`
  );
  const bad = await Promise.all([
    payout({ agent: "fn", amount: 10.555, payee: "fa_00000000000001" }),
    payout({ agent: "fn", amount: -5, payee: "fa_00000000000001" }),
    payout({ agent: "fn", amount: 0, payee: "fa_00000000000001" }),
    payout({ agent: "fn", amount: "abc", payee: "fa_00000000000001" }),
    payout({ agent: "fn", amount: 100, payee: "fa_00000000000001", currency: "USD" }),
    payout({ agent: "fn", amount: 100, payee: "ramesh@okicici", payeeName: "Ramesh Kumar", method: "IMPS" }),
    payout({ agent: "fn", amount: 100, payee: "not a payee" }),
    payout({ agent: "fn", amount: 100, payee: "fa_00000000000001", purpose: undefined }),
    payout({ agent: "fn", amount: 100, payee: "fa_00000000000001", method: "upi" }),
  ]);
  check("malformed payouts are refused with 400 before anything is called: sub-paise, negative, zero, non-numeric, non-INR, a UPI ID by IMPS, an unknown payee, no purpose, a lowercase method", bad.every((r) => r.status === 400), bad.map((r) => r.status).join(","));
  const names = await Promise.all(["", "Al", "<script>alert(1)</script>", "Robert'); DROP TABLE x;--", "x".repeat(51)].map((n) => vpaPayout({ agent: "fn", amount: 100, payee: "anyone@ybl", payeeName: n || undefined })));
  check("a UPI ID needs a plausible payeeName: missing, too short, markup, SQL-ish punctuation and >50 characters are refused", names.every((r) => r.status === 400), names.map((r) => r.status).join(","));
  const okNames = await Promise.all([["obrien@ybl", "O'Brien & Sons"], ["hindi@ybl", "रमेश कुमार"]].map(([p, n]) => vpaPayout({ agent: "fn2", amount: 100, payee: p, payeeName: n })));
  check("real names are accepted: apostrophes and ampersands, and names in Indian scripts", okNames.every((r) => r.status === 202), okNames.map((r) => `${r.status}:${r.body.payout?.nameCheck?.match}`).join(","));

  setPolicy(withPayouts({ currencyCaps: { INR: { maxPerPayout: 1000 } } }));
  const capped = await payout({ agent: "fn3", amount: 1500, payee: "fa_00000000000001" });
  check("an operator's INR cap applies (₹1,500 over a ₹1,000 cap)", capped.status === 403 && capped.body.code === "payout_cap" && capped.body.reason.includes("₹1,000.00"), capped.body.reason);
  setPolicy(withPayouts({ fxRates: { INR: 0.012 }, maxPerPayoutUSD: 10 }));
  const both = await payout({ agent: "fn3", amount: 1000, payee: "fa_00000000000001" });
  check("with a rate declared, the USD caps apply too — the stricter one wins (₹1,000 = $12 > $10)", both.status === 403 && both.body.code === "payout_cap" && both.body.reason.includes("$12.00"), both.body.reason);
  setPolicy(withPayouts({ maxPayoutsPerHour: 3 }));
  const burst = [];
  for (let i = 0; i < 4; i++) burst.push(await payout({ agent: "fn-velocity", amount: 10, payee: "fa_00000000000001" }));
  check("hourly velocity: the 4th payout in an hour with a limit of 3 is refused", burst.slice(0, 3).every((r) => r.status === 201) && burst[3].body.code === "payout_velocity", burst.map((r) => r.status).join(","));
  setPolicy(BASE_POLICY);

  const contactsBefore = callsTo("/v1/contacts").length;
  const vpa1 = await vpaPayout({ agent: "fn4", amount: 500, payee: "ramesh@okicici", payeeName: "Ramesh Kumar", idempotencyKey: "vpa-fn-1" });
  const vpaReplay = await vpaPayout({ agent: "fn4", amount: 500, payee: "ramesh@okicici", payeeName: "Ramesh Kumar", idempotencyKey: "vpa-fn-1" });
  check(
    "an allowlisted UPI ID with a matching name pays by UPI to the fund account; a retry with the same key replays it — one contact, one payout",
    vpa1.status === 201 && vpa1.body.payout?.payee === "fa_rameshokicici" && callsTo("/v1/payouts").at(-1).body.mode === "UPI" && vpaReplay.body.decision === "replayed" && vpaReplay.body.payout?.id === vpa1.body.payout?.id &&
      callsTo("/v1/contacts").length === contactsBefore + 1,
    `${vpa1.status} ${vpaReplay.body.decision}`
  );
  const newVpa = await vpaPayout({ agent: "fn5", amount: 700, payee: "priya@okhdfc", payeeName: "Priya Sharma" });
  const listed = (await req("GET", "/api/approvals")).body.approvals.find((a) => a.id === newVpa.body.approvalId);
  const approved = await decide(newVpa.body.approvalId, "approved");
  const afterApprove = await rowOf(newVpa.body.payout.id);
  check(
    "a new UPI ID waits for a human who sees ₹700.00, the masked UPI ID and the registered name; approving it pays it",
    newVpa.status === 202 && listed?.details?.amountLabel === "₹700.00" && listed.details.payee === "pr***@okhdfc" && listed.details.registeredName === "PRIYA SHARMA" && listed.details.nameCheck === "match" &&
      approved.body.payout?.status === "executed" && afterApprove?.status === "executed",
    `${newVpa.status} ${JSON.stringify(listed?.details)}`
  );
  const denyMe = await vpaPayout({ agent: "fn5", amount: 800, payee: "amit@okhdfc", payeeName: "Amit Verma" });
  const payoutsBeforeDeny = callsTo("/v1/payouts").length;
  const denied = await decide(denyMe.body.approvalId, "denied");
  const deniedEntry = (await ledger()).find((e) => e.payoutId === denyMe.body.payout.id);
  check("a denied payout never reaches RazorpayX and is booked as blocked", denied.body.payout?.status === "denied" && callsTo("/v1/payouts").length === payoutsBeforeDeny && deniedEntry?.status === "blocked", deniedEntry?.status);
  const oneClick = await req("GET", `/api/approvals/${denyMe.body.approvalId}/decide?decision=approved&token=x`);
  check("a one-click link can't decide a payout", oneClick.status === 403);

  setPolicy(withPayouts({ approvalTimeoutSeconds: 1 }));
  const expiring = await payout({ agent: "fn6", amount: 900, payee: "fa_expiring1" });
  await sleep(1300);
  const expiredRow = await rowOf(expiring.body.payout.id);
  const payoutsBeforeLate = callsTo("/v1/payouts").length;
  await decide(expiring.body.approvalId, "approved");
  check("an approval nobody answered in time expires the payout (fails closed), and approving it afterwards pays nothing", expiredRow?.status === "expired" && callsTo("/v1/payouts").length === payoutsBeforeLate, expiredRow?.status);
  setPolicy(BASE_POLICY);

  const polled = await vpaPayout({ agent: "fn7", amount: 100, payee: "poll@ybl", payeeName: "Poll Person" });
  check("a validation RazorpayX answers 'created' is fetched until it completes", polled.body.payout?.nameCheck?.registeredName === "POLL PERSON" && callsTo("/v1/fund_accounts/validations/fav_poll").length >= 1);
  const nameless = await vpaPayout({ agent: "fn7", amount: 100, payee: "nameless@ybl", payeeName: "Some Body" });
  check("an active UPI ID with no registered name is 'unverified', never a match", nameless.status === 202 && nameless.body.payout?.nameCheck?.match === "unverified");
  const dead = await vpaPayout({ agent: "fn7", amount: 100, payee: "dead@okaxis", payeeName: "Dead Account" });
  const deadAgain = await vpaPayout({ agent: "fn7", amount: 100, payee: "dead@okaxis", payeeName: "Dead Account" });
  check("a UPI ID RazorpayX reports invalid is refused, and the answer is remembered (no second paid validation)", dead.body.code === "payout_payee_invalid" && deadAgain.body.code === "payout_payee_invalid" && calls.filter((c) => c.url === "/v1/fund_accounts/validations" && c.body.fund_account?.vpa?.address === "dead@okaxis").length === 1);
  const boom = await vpaPayout({ agent: "fn7", amount: 100, payee: "boom@ybl", payeeName: "Boom Error" });
  const boomSaved = (await payoutsView()).payouts.some((p) => p.payeeVpa === "bo***@ybl");
  check("when RazorpayX can't set the payee up, the agent gets 502 payout_payee_setup_failed with RazorpayX's reason, and nothing is saved", boom.status === 502 && boom.body.code === "payout_payee_setup_failed" && /contact service down/.test(boom.body.reason) && !boomSaved, boom.body.reason);
  const fail = await payout({ agent: "fn8", amount: 100, payee: "fa_failx" });
  await sleep(300);
  const failEntry = (await ledger()).find((e) => e.payoutId === fail.body.payout?.id);
  check("a payout RazorpayX rejects is failed, booked at ₹0 with RazorpayX's reason, and alerted", fail.status === 502 && fail.body.payout?.status === "failed" && failEntry?.status === "failed" && failEntry.amount === 0 && alerts.some((a) => a.type === "payout_failed" && /enough balance/.test(a.reason)), failEntry?.reason);

  // Webhooks
  const target = vpa1.body.payout;
  const processed = await signed(payoutEvent("payout.processed", { id: target.providerId, status: "processed", utr: "AXIS1234567890" }));
  const queuedOnProcessed = await signed(payoutEvent("payout.queued", { id: target.providerId, status: "queued" }));
  const rowProcessed = await rowOf(target.id);
  check("a processed webhook records the UTR, and an earlier step delivered late (queued) doesn't move it back", processed.status === 200 && rowProcessed.utr === "AXIS1234567890" && rowProcessed.providerStatus === "processed" && queuedOnProcessed.status === 200, rowProcessed.providerStatus);
  const failedAfterPay = await signed(payoutEvent("payout.failed", { id: target.providerId, status: "failed", status_details: { description: "beneficiary account closed" } }));
  await sleep(300);
  const rowFailed = await rowOf(target.id);
  const reversal = (await ledger()).filter((e) => e.payoutId === target.id && e.status === "reversed");
  check("a payout that fails after being paid is marked reversed, booked once with the bank's reason, and alerted", failedAfterPay.status === 200 && rowFailed.status === "reversed" && reversal.length === 1 && reversal[0].reason.includes("beneficiary account closed") && alerts.some((a) => a.type === "payout_reversed" && a.payoutId === target.id));

  // Webhook arriving before RazorpayX answers the API call.
  const slowPromise = payout({ agent: "fn9", amount: 100, payee: "fa_slow1" });
  await sleep(400);
  const executing = (await payoutsView()).payouts.find((p) => p.agent === "fn9" && p.status === "executing");
  await signed(payoutEvent("payout.failed", { id: "pout_not_yet_known", status: "failed", notes: { spendveto_payout: executing?.id }, status_details: { description: "UPI handle unreachable" } }));
  const slow = await slowPromise;
  const slowEntries = (await ledger()).filter((e) => e.payoutId === executing?.id);
  check("a failure webhook that beats RazorpayX's API answer wins: the payout ends failed and is never booked as paid", Boolean(executing) && slow.status === 502 && slow.body.payout?.status === "failed" && !slowEntries.some((e) => e.status === "paid") && /UPI handle unreachable/.test(slow.body.reason), `${slow.status} ${slow.body.reason}`);

  setPolicy(withPayouts({ currencyCaps: { INR: { dailyBudget: 3000 } } }));
  await payout({ agent: "fn10", amount: 2000, payee: "fa_00000000000001" });
  const reverseMe = (await payoutsView()).payouts.find((p) => p.agent === "fn10");
  await signed(payoutEvent("payout.reversed", { id: reverseMe.providerId, status: "reversed" }));
  const overDay = await payout({ agent: "fn10", amount: 1500, payee: "fa_00000000000001" });
  check("a reversed payout still counts against the rolling ₹ day (the cap is on what the agent sent)", overDay.body.code === "payout_daily_budget", overDay.body.reason);
  setPolicy(BASE_POLICY);
  const view = await payoutsView();
  check("the payouts view totals rupees natively, counts reversals and failures, flags the status webhook, and lists payees masked", view.totals.executedNative?.INR > 0 && view.totals.reversed >= 2 && view.totals.failed >= 2 && view.webhooks?.razorpayx === true && view.payees.every((p) => p.vpaMasked.includes("***") && !("vpaKey" in p)), JSON.stringify(view.totals));

  // Regional evaluators' daily totals
  setPolicy({ ...BASE_POLICY, upi: { maxPerDayINR: 1000 } });
  const mandate = (id, amountINR, agent = "0x5555555555555555555555555555555555555555") => req("POST", "/api/upi/evaluate", { agent, mandate: { id, payeeVpa: "netflix@okhdfc", category: "entertainment", amountINR, notifiedAt: new Date(Date.now() - 30 * 3600e3).toISOString() } });
  const u1 = await mandate("u1", 600);
  const u2 = await mandate("u2", 600);
  const u3 = await mandate("u3", 600, "0x6666666666666666666666666666666666666666");
  check("UPI daily cap: a second ₹600 for the same agent is over ₹1,000; another agent has its own day", u1.body.decision === "allow" && u2.body.code === "day_cap" && u3.body.decision === "allow");
  const n = await req("POST", "/api/approvals", { address: "0x7777777777777777777777777777777777777777", resource: "summarize", price: 0.05 });
  setPolicy({ ...BASE_POLICY, approversRequired: 2 });
  const first = await decide(n.body.id, "approved");
  const second = await decide(n.body.id, "approved");
  check("N-approver rule on stored approvals: the first approval of two leaves it pending, the second approves it", first.body.status === "pending" && first.body.approvals === 1 && second.body.status === "approved");
  setPolicy(BASE_POLICY);

  // =====================================================================
  section = "security";
  const raw = JSON.stringify(payoutEvent("payout.reversed", { id: ok.body.payout.providerId, status: "reversed" }));
  const noSig = await req("POST", "/api/payouts/webhooks/razorpayx", raw);
  const wrongSecret = await signed(null, { raw, secret: "guessed" });
  const otherBodySig = await req("POST", "/api/payouts/webhooks/razorpayx", raw, { "X-Razorpay-Signature": createHmac("sha256", WEBHOOK_SECRET).update(raw + " ").digest("hex") });
  const upperSig = await req("POST", "/api/payouts/webhooks/razorpayx", raw, { "X-Razorpay-Signature": createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex").toUpperCase() });
  const shortSig = await req("POST", "/api/payouts/webhooks/razorpayx", raw, { "X-Razorpay-Signature": "00" });
  const stillPaid = await rowOf(ok.body.payout.id);
  check("a webhook without a valid signature changes nothing: none, a guessed secret, a signature of different bytes, wrong case, wrong length → 401", [noSig, wrongSecret, otherBodySig, upperSig, shortSig].every((r) => r.status === 401) && stillPaid.status === "executed", [noSig, wrongSecret, otherBodySig, upperSig, shortSig].map((r) => r.status).join(","));
  const huge = await signed(null, { raw: JSON.stringify({ pad: "x".repeat(1_100_000) }) });
  check("an oversized webhook body (>1 MB) is refused before it's parsed", huge.status === 413, huge.status);
  const notJson = await signed(null, { raw: "not json" });
  const otherEvent = await signed({ entity: "event", event: "payment.captured", payload: { payment: { entity: { id: "pay_1" } } } });
  const stranger = await signed(payoutEvent("payout.reversed", { id: "pout_from_another_merchant", status: "reversed" }));
  check("a signed but unusable webhook is answered without effect: not JSON → 400, not a payout event or not this server's payout → ignored", notJson.status === 400 && otherEvent.body.ignored && /not a payout this server made/.test(stranger.body.ignored || ""));
  const capturedReversal = await signed(null, { raw, eventId: "evt_cap_1" });
  const replayedReversal = await signed(null, { raw, eventId: "evt_cap_2" });
  const replayedOld = await signed(payoutEvent("payout.processed", { id: ok.body.payout.providerId, status: "processed" }));
  const okRow = await rowOf(ok.body.payout.id);
  const okReversals = (await ledger()).filter((e) => e.payoutId === ok.body.payout.id && e.status === "reversed");
  check("replaying a captured, validly signed reversal under a new event id books nothing twice, and a stale 'processed' can't undo it", capturedReversal.status === 200 && replayedReversal.status === 200 && replayedOld.status === 200 && okRow.status === "reversed" && okReversals.length === 1, `${okRow.status} reversals=${okReversals.length}`);

  const evil = await vpaPayout({ agent: "sec1", amount: 100, payee: "evilid@ybl", payeeName: "Evil Id" });
  const evilFetch = calls.find((c) => c.url.startsWith("/v1/fund_accounts/validations/") && c.url.includes("v1%2Fpayouts"));
  check("a validation id from RazorpayX is URL-encoded before it's fetched — '../../v1/payouts' can't reach another endpoint", evil.status === 202 && Boolean(evilFetch) && !calls.some((c) => c.url === "/v1/payouts" && c.method === "GET"), evilFetch?.url);
  const xss = await vpaPayout({ agent: "sec1", amount: 100, payee: "xss@ybl", payeeName: "Cross Site" });
  const xssLink = await req("GET", `/api/approvals/${xss.body.approvalId}/decide?decision=approved&token=x`);
  check("a registered name carrying markup is kept as data (React escapes it in the Console) and never reaches a server-rendered page", xss.status === 202 && xss.body.payout?.nameCheck?.match === "no_match" && !xssLink.text.includes("<img"));

  await req("POST", "/api/freezes", { address: (await payoutsView()).payouts.find((p) => p.agent === "fn")?.address, reason: "test: kill switch" });
  const contactsBeforeFrozen = callsTo("/v1/contacts").length;
  const frozen = await vpaPayout({ agent: "fn", amount: 100, payee: "frozen@ybl", payeeName: "Frozen Payee" });
  check("a frozen agent is refused before SpendVeto touches RazorpayX (no contact, no fund account)", frozen.body.code === "frozen" && callsTo("/v1/contacts").length === contactsBeforeFrozen);
  const hugeAmount = await payout({ agent: "sec2", amount: 1e15, payee: "fa_00000000000001" });
  const crlfCurrency = await payout({ agent: "sec2", amount: 10, payee: "fa_00000000000001", currency: "INR\r\nX-Injected: 1" });
  check("absurd amounts hit the cap and header-injection in the currency is refused", hugeAmount.body.code === "payout_cap" && crlfCurrency.status === 400);
  const publicPoll = await req("GET", `/api/approvals/${newVpa.body.approvalId}`);
  check("the open approval-poll route returns the decision only — no payee name, no UPI ID", publicPoll.status === 200 && publicPoll.body.status && !("details" in publicPoll.body) && !publicPoll.text.includes("PRIYA") && !publicPoll.text.includes("Priya"));
  const allApprovals = (await req("GET", "/api/approvals")).text;
  check("the approvals API never returns the one-click link secret", !allApprovals.includes("linkSecret"));
  const RAW_VPAS = ["ramesh@okicici", "priya@okhdfc", "amit@okhdfc", "poll@ybl", "nameless@ybl", "obrien@ybl", "hindi@ybl"];
  const stores = ["payees.json", "payouts.json", "approvals.json", "ledger.json"].map((f) => [f, existsSync(join(DATA, f)) ? readFileSync(join(DATA, f), "utf8") : ""]);
  // The payouts view echoes the operator's own policy (settings.allowedPayees lists UPI IDs the operator typed); everything else is checked.
  const { settings: _ownPolicy, ...payoutsData } = (await req("GET", "/api/payouts")).body;
  const apiText = JSON.stringify(payoutsData) + allApprovals + (await req("GET", "/api/ledger")).text + (await req("GET", "/api/events")).text;
  const leaks = [...stores.flatMap(([f, t]) => RAW_VPAS.filter((v) => t.includes(v)).map((v) => `${f}:${v}`)), ...RAW_VPAS.filter((v) => apiText.includes(v)).map((v) => `api:${v}`), ...RAW_VPAS.filter((v) => serverOutput.includes(v)).map((v) => `log:${v}`)];
  check("no raw UPI ID anywhere SpendVeto writes or answers — data files, ledger, payouts, approvals, decision events, server logs", leaks.length === 0, leaks.join(", ") || "none");

  // =====================================================================
  section = "concurrency";
  setPolicy(withPayouts({ currencyCaps: { INR: { maxPerPayout: 1000, dailyBudget: 3000 } } }));
  const burst10 = await Promise.all(Array.from({ length: 10 }, () => payout({ agent: "conc", amount: 1000, payee: "fa_00000000000001" })));
  const paidConc = (await ledger()).filter((e) => e.agent === "conc" && e.status === "paid");
  check("10 simultaneous ₹1,000 payouts against a ₹3,000 day: exactly 3 pay, 7 are refused, 3 ledger entries", burst10.filter((r) => r.status === 201).length === 3 && burst10.filter((r) => r.body.code === "payout_daily_budget").length === 7 && paidConc.length === 3, burst10.map((r) => r.status).join(","));
  setPolicy(BASE_POLICY);
  const payoutsBeforeIdem = callsTo("/v1/payouts").length;
  const idem = await Promise.all(Array.from({ length: 5 }, () => vpaPayout({ agent: "idem", amount: 250, payee: "ramesh@okicici", payeeName: "Ramesh Kumar", idempotencyKey: "same-key-5x" })));
  const idemIds = new Set(idem.map((r) => r.body.payout?.id));
  const idemPaid = (await ledger()).filter((e) => e.agent === "idem" && e.status === "paid");
  check("5 simultaneous retries with one idempotency key: one RazorpayX payout, one ledger entry, the same payout back to all five", idemIds.size === 1 && callsTo("/v1/payouts").length === payoutsBeforeIdem + 1 && idemPaid.length === 1 && idem.filter((r) => r.body.decision === "replayed").length === 4, `ids=${idemIds.size} calls=${callsTo("/v1/payouts").length - payoutsBeforeIdem}`);
  const parallelMs = await timed(() => Promise.all([payout({ agent: "par1", amount: 10, payee: "fa_slow1" }), payout({ agent: "par2", amount: 10, payee: "fa_slow1" })]));
  check("different agents aren't queued behind each other: two 1.5 s payouts by two agents finish together", parallelMs < 2700, `${Math.round(parallelMs)} ms`);
  const sameAgentMs = await timed(() => Promise.all([payout({ agent: "ser1", amount: 10, payee: "fa_slow1" }), payout({ agent: "ser1", amount: 10, payee: "fa_slow1" })]));
  check("the same agent's payouts are decided one at a time", sameAgentMs >= 2900, `${Math.round(sameAgentMs)} ms`);

  // =====================================================================
  section = "performance";
  const seed = JSON.parse(readFileSync(join(DATA, "approvals.json"), "utf8"));
  for (let i = 0; i < 2000; i++) seed.approvals.push({ id: `seed-${i}`, address: "0x8888888888888888888888888888888888888888", resource: `tool-${i}`, price: 0.01, status: "pending", approvals: 0, ts: new Date().toISOString(), decidedAt: null });
  writeFileSync(join(DATA, "approvals.json"), JSON.stringify(seed));
  const lat = { list: [], create: [], poll: [], decide: [], payout: [] };
  for (let i = 0; i < 40; i++) lat.list.push(await timed(() => req("GET", "/api/approvals")));
  const created = [];
  for (let i = 0; i < 40; i++) lat.create.push(await timed(async () => created.push((await req("POST", "/api/approvals", { address: "0x9999999999999999999999999999999999999999", resource: `perf-${i}`, price: 0.01 })).body.id)));
  for (const id of created) lat.poll.push(await timed(() => req("GET", `/api/approvals/${id}`)));
  for (const id of created) lat.decide.push(await timed(() => decide(id, "denied")));
  for (let i = 0; i < 40; i++) lat.payout.push(await timed(() => payout({ agent: `perf-${i % 10}`, amount: 10, payee: "fa_00000000000001" })));
  const summaryLine = Object.entries(lat).map(([k, v]) => `${k} p50 ${Math.round(pct(v, 50))} / p95 ${Math.round(pct(v, 95))} ms`).join(" · ");
  info(`with ~2,050 stored approvals: ${summaryLine}`);
  check("with 2,000+ approvals stored, listing, creating, polling and deciding stay under 250 ms at p95", ["list", "create", "poll", "decide"].every((k) => pct(lat[k], 95) < 250), summaryLine);
  check("a payout decision plus the RazorpayX call stays under 300 ms at p95", pct(lat.payout, 95) < 300, `${Math.round(pct(lat.payout, 95))} ms`);

  // =====================================================================
  section = "restart";
  setPolicy({ ...BASE_POLICY, upi: { maxPerDayINR: 1000 } });
  const waitingPayout = await vpaPayout({ agent: "rs", amount: 1200, payee: "meena@okaxis", payeeName: "Meena Iyer" });
  const restartUpi = await mandate("rs1", 600, "0x1212121212121212121212121212121212121212");
  const alertCount = alerts.length;
  const plain = await req("POST", "/api/approvals", { address: "0x1313131313131313131313131313131313131313", resource: "summarize", price: 0.05 });
  await sleep(300);
  const link = alerts.slice(alertCount).find((a) => a.type === "approval_pending" && a.id === plain.body.id)?.approveUrl;
  await stop("SIGKILL");
  await boot();
  const contactsAfterRestart = callsTo("/v1/contacts").length;
  const approvedAfter = await decide(waitingPayout.body.approvalId, "approved");
  const upiAfter = await mandate("rs2", 600, "0x1212121212121212121212121212121212121212");
  const cachedPayee = await vpaPayout({ agent: "rs", amount: 50, payee: "ramesh@okicici", payeeName: "Ramesh Kumar" });
  const linkAfter = link ? await fetch(link.replace(/^http:\/\/localhost:\d+/, BASE)).then((r) => r.status) : 0;
  check("after a hard kill (SIGKILL) and restart, a payout waiting for its human can still be approved — and pays", approvedAfter.body.payout?.status === "executed", approvedAfter.body.payout?.status);
  check("after the restart the agent's UPI spend for the day still counts", restartUpi.body.decision === "allow" && upiAfter.body.code === "day_cap");
  check("after the restart a known UPI ID is reused — no new RazorpayX contact", cachedPayee.status === 201 && callsTo("/v1/contacts").length === contactsAfterRestart);
  check("a one-click link from an alert sent before the restart still works after it", linkAfter === 200, `link=${Boolean(link)} status=${linkAfter}`);
  writeFileSync(join(DATA, "approvals.json"), "{corrupted");
  const afterCorrupt = await req("POST", "/api/approvals", { address: "0x1414141414141414141414141414141414141414", resource: "summarize", price: 0.05 });
  const listAfterCorrupt = await req("GET", "/api/approvals");
  check("a corrupted approvals file doesn't take the server down: it starts a fresh queue (pending ones are lost — their payouts expire unpaid)", afterCorrupt.status === 201 && listAfterCorrupt.status === 200);

  // =====================================================================
  section = "auth";
  await stop();
  await boot({ SPENDVETO_REQUIRE_AUTH: "1" });
  const authChecks = {
    payouts: (await req("GET", "/api/payouts")).status,
    approvals: (await req("GET", "/api/approvals")).status,
    ledger: (await req("GET", "/api/ledger")).status,
    decide: (await decide(afterCorrupt.body.id, "approved")).status,
    poll: (await req("GET", `/api/approvals/${afterCorrupt.body.id}`)).status,
  };
  check("with auth on, payouts, approvals and the ledger need a key, and nobody can approve without an approver key; an agent's own poll still works", authChecks.payouts === 401 && authChecks.approvals === 401 && authChecks.ledger === 401 && authChecks.decide === 401 && authChecks.poll === 200, JSON.stringify(authChecks));
  const hookAuthOn = await signed(payoutEvent("payout.processed", { id: "pout_x", status: "processed" }));
  const hookUnsignedAuthOn = await req("POST", "/api/payouts/webhooks/razorpayx", "{}");
  check("RazorpayX reaches the webhook with auth on (its signature is the credential), and an unsigned call still can't", hookAuthOn.status === 200 && hookUnsignedAuthOn.status === 401);

  // =====================================================================
  section = "config";
  await stop();
  await boot({ RAZORPAYX_VALIDATION_ACCOUNT: "", RAZORPAYX_WEBHOOK_SECRET: "" });
  const validationsBefore = callsTo("/v1/fund_accounts/validations").length;
  const unverified = await vpaPayout({ agent: "cfg", amount: 100, payee: "fresh@ybl", payeeName: "Fresh Person" });
  const unverifiedApproval = (await req("GET", "/api/approvals")).body.approvals.find((a) => a.id === unverified.body.approvalId);
  check("without RazorpayX validation set up, a UPI ID is 'unverified' — said so to the approver, never called a match, no validation call made", unverified.status === 202 && unverified.body.payout?.nameCheck?.status === "unverified" && unverifiedApproval?.details?.nameCheck === "unverified" && /RAZORPAYX_VALIDATION_ACCOUNT/.test(unverifiedApproval.details.nameCheckNote || "") && callsTo("/v1/fund_accounts/validations").length === validationsBefore);
  const noSecret = await signed(payoutEvent("payout.reversed", { id: "pout_x", status: "reversed" }));
  check("without RAZORPAYX_WEBHOOK_SECRET the webhook refuses honestly (503), it doesn't accept unsigned events", noSecret.status === 503 && noSecret.body.error === "razorpayx_webhook_not_configured");
  setPolicy({ payouts: { requireAgentToken: true } });
  const noToken = await payout({ agent: "anyone", amount: 10, payee: "fa_00000000000001" });
  check("by default a payout needs a registered agent's token", noToken.status === 401 && noToken.body.code === "agent_token_required");
  await stop();

  // =====================================================================
  section = "postgres";
  const envLocal = existsSync(join(ROOT, ".env.local")) ? parseEnv(readFileSync(join(ROOT, ".env.local"))) : {};
  const DB = process.env.SPENDVETO_TEST_DATABASE_URL || process.env.GOVERN_TEST_DATABASE_URL || envLocal.SPENDVETO_TEST_DATABASE_URL || envLocal.GOVERN_TEST_DATABASE_URL;
  if (!DB || !/test/i.test(new URL(DB).pathname)) {
    info("skipped — no test database (GOVERN_TEST_DATABASE_URL / SPENDVETO_TEST_DATABASE_URL whose name contains \"test\")");
  } else {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: DB, max: 2 });
    await pool.query("DROP TABLE IF EXISTS sv_core_docs, sv_core_ledger CASCADE");
    const PG_DATA = mkdtempSync(join(tmpdir(), "spendveto-payouts-pg-"));
    setPolicy({ ...BASE_POLICY, upi: { maxPerDayINR: 1000 } }, PG_DATA);
    await boot({ SPENDVETO_CORE_DATABASE_URL: DB }, PG_DATA);
    const storage = (await req("GET", "/api/health")).body.storage;
    const pgWaiting = await vpaPayout({ agent: "pg", amount: 1200, payee: "kiran@okaxis", payeeName: "Kiran Rao" });
    const pgUpi1 = await mandate("pg1", 600, "0x1515151515151515151515151515151515151515");
    await stop("SIGKILL");
    await boot({ SPENDVETO_CORE_DATABASE_URL: DB }, PG_DATA);
    const pgApproved = await decide(pgWaiting.body.approvalId, "approved");
    const pgUpi2 = await mandate("pg2", 600, "0x1515151515151515151515151515151515151515");
    const docs = (await pool.query("SELECT name FROM sv_core_docs")).rows.map((r) => r.name);
    const leaked = (await pool.query("SELECT count(*)::int AS n FROM sv_core_docs WHERE body LIKE '%kiran@okaxis%'")).rows[0].n;
    check(
      "Postgres storage: approvals, payees and daily totals are rows in sv_core_docs, survive a hard kill, and hold no raw UPI ID",
      storage === "postgres" && pgWaiting.status === 202 && pgApproved.body.payout?.status === "executed" && pgUpi1.body.decision === "allow" && pgUpi2.body.code === "day_cap" &&
        ["approvals.json", "payees.json", "day-tallies.json"].every((d) => docs.includes(d)) && leaked === 0,
      `storage=${storage} approved=${pgApproved.body.payout?.status} upi=${pgUpi2.body.code} docs=${docs.filter((d) => /approvals|payees|tallies/.test(d)).join(",")}`
    );
    await stop();
    await pool.query("DROP TABLE IF EXISTS sv_core_docs, sv_core_ledger CASCADE");
    await pool.end();
    rmSync(PG_DATA, { recursive: true, force: true });
  }
} catch (err) {
  console.error(`\nABORTED in [${section}]: ${err.stack || err}`);
  exitCode = 1;
} finally {
  await stop();
  mock.close();
  rmSync(DATA, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
const bySection = {};
for (const r of results) (bySection[r.section] ||= { pass: 0, fail: 0 })[r.ok ? "pass" : "fail"]++;
console.log(`\n${Object.entries(bySection).map(([s, c]) => `${s} ${c.pass}/${c.pass + c.fail}`).join(" · ")}`);
console.log(failed.length || exitCode ? `${failed.length} FAILED` : `all ${results.length} passed`);
process.exit(failed.length || exitCode ? 1 : 0);
