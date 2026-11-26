import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dataPath } from "../shared-config.js";
import { readFileSync, writeFileSync, existsSync } from "./store.js";

// Kept in the store (data/approvals.json, or Postgres), not in memory: a
// payout can wait a day for its human, and every restart or deploy used to
// drop every pending approval — the payouts waiting on them then expired
// unpaid. Each call reads the document and each change writes it back, so a
// record survives the process that created it.
const PATH = dataPath("approvals.json");
// Decided approvals are kept a week for the Console's history; anything older
// than 30 days, decided or not, has outlived every timeout that could use it.
const KEEP_DECIDED_MS = 7 * 24 * 3600e3;
const KEEP_ANY_MS = 30 * 24 * 3600e3;

function load() {
  try {
    const doc = existsSync(PATH) ? JSON.parse(readFileSync(PATH, "utf8")) : null;
    if (doc && Array.isArray(doc.approvals)) return doc;
  } catch {}
  return { linkSecret: null, approvals: [] };
}
function save(doc) {
  const now = Date.now();
  doc.approvals = doc.approvals.filter((r) => {
    const age = now - Date.parse(r.decidedAt || r.ts);
    return age < KEEP_ANY_MS && (r.status === "pending" || (r.status === "approved" && !r.consumed) || age < KEEP_DECIDED_MS);
  });
  writeFileSync(PATH, JSON.stringify(doc));
}
// Read-modify-write in one synchronous step, so nothing interleaves.
function change(id, fn) {
  const doc = load();
  const record = doc.approvals.find((r) => r.id === id);
  if (!record) return null;
  const out = fn(record);
  if (out) save(doc);
  return out;
}

// details: what a human needs to decide that the resource string can't say —
// a payout's amount in its own currency, the payee's registered name.
export function createApproval({ address, resource, price, details }) {
  const id = randomUUID();
  const record = { id, address, resource, price, status: "pending", approvals: 0, ts: new Date().toISOString(), decidedAt: null, ...(details ? { details } : {}) };
  const doc = load();
  doc.approvals.push(record);
  save(doc);
  return record;
}

// One-click decide links (the approval alert's approveUrl/denyUrl) carry a
// token bound to the approval id AND the decision, so knowing an id is not
// enough to approve it — the id is visible to anything that can list
// approvals. The secret is stored with the approvals, so a link stays good
// for as long as its approval does, across restarts.
let linkSecret = null;
function secret() {
  if (linkSecret) return linkSecret;
  const doc = load();
  if (!doc.linkSecret) {
    doc.linkSecret = randomBytes(32).toString("base64");
    save(doc);
  }
  return (linkSecret = Buffer.from(doc.linkSecret, "base64"));
}
export function decideLinkToken(id, decision) {
  return createHmac("sha256", secret()).update(`spendveto-decide:${id}:${decision}`).digest("base64url");
}
export function verifyDecideLinkToken(id, decision, token) {
  const want = Buffer.from(decideLinkToken(id, decision));
  const got = Buffer.from(String(token || ""));
  return got.length === want.length && timingSafeEqual(got, want);
}

export function getApproval(id) {
  return load().approvals.find((r) => r.id === id) || null;
}

// requiredApprovals > 1 = the Safe-style N-approver rule: a deny is always
// final and instant, but "approved" only lands when enough humans have
// clicked — one keyholder can stop a spend, one alone can't authorize it.
export function decideApproval(id, decision, requiredApprovals = 1) {
  return change(id, (record) => {
    if (record.status !== "pending") return null;
    if (decision === "denied") {
      record.status = "denied";
      record.decidedAt = new Date().toISOString();
      return record;
    }
    record.approvals = (record.approvals || 0) + 1;
    if (record.approvals >= requiredApprovals) {
      record.status = "approved";
      record.decidedAt = new Date().toISOString();
    }
    return record;
  });
}

export function listApprovals() {
  return load().approvals.sort((a, b) => new Date(b.ts) - new Date(a.ts));
}

// Server-authoritative enforcement (issue #8): the payment gate looks up an
// approved, not-yet-consumed approval that matches the spend it's about to
// settle. This is what makes an above-threshold spend impossible to push
// through a hand-rolled client that skips the approval step — the gate itself
// demands a real approval record before it will settle. Matching is on
// (address, resource, price); the oldest matching approval is returned.
export function findApprovableFor(address, resource, price) {
  const addr = String(address).toLowerCase();
  const priceNum = Number(price);
  return (
    load()
      .approvals.filter(
        (r) =>
          r.status === "approved" &&
          !r.consumed &&
          r.address?.toLowerCase() === addr &&
          r.resource === resource &&
          Number(r.price) === priceNum
      )
      .sort((a, b) => new Date(a.ts) - new Date(b.ts))[0] || null
  );
}

// An approval is single-use: once the gate settles against it, it can never
// authorize a second settlement (replaying an old approval to pay twice is
// exactly the attack this closes).
export function consumeApproval(id) {
  return change(id, (record) => {
    if (record.status !== "approved" || record.consumed) return null;
    record.consumed = true;
    record.consumedAt = new Date().toISOString();
    return record;
  });
}
