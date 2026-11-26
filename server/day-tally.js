import { readFileSync, writeFileSync, existsSync } from "./store.js";

// Each regional evaluator's per-agent total for the day (UPI, EU, UK, Brazil,
// US), in the agent's own currency. Kept in the store, not in memory: a
// restart used to start every agent's day over at zero, which quietly lifted
// the daily cap for the rest of that day. One document for all of them, keyed
// "<region>:<agent>"; another day's totals are dropped on the next write.
export function createDayTally(path) {
  const read = () => {
    try {
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    } catch {
      return {};
    }
  };
  return {
    spent(region, agent, day) {
      const t = read()[`${region}:${agent}`];
      return t && t.day === day ? t.total : 0;
    },
    add(region, agent, day, amount) {
      const all = read();
      const key = `${region}:${agent}`;
      const prev = all[key]?.day === day ? all[key].total : 0;
      for (const [k, v] of Object.entries(all)) if (v.day !== day) delete all[k];
      all[key] = { day, total: Math.round((prev + amount) * 100) / 100 };
      writeFileSync(path, JSON.stringify(all));
      return all[key].total;
    },
  };
}
