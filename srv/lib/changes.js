'use strict';
/**
 * What changed since the last run, per workspace (scope) and run (marker: a run's finish time, or the day for the
 * demand plan, which is read live): the issues now against those of the run before. New: not there before; worse: high
 * now but medium before, or impact up by worsePct (20 %) or more; resolved: there before, not now. The first run of a
 * scope has nothing to compare with. Kept in ItemSnapshots (current and previous run); only unfiltered views count
 * (a product or location filter shows a part of the issues, not what changed).
 */
const cds = require('@sap/cds');

const cfg = () => ({ worsePct: 20, ...(cds.env.requires?.ibp?.changes || {}) });
const n = (x) => Number(x) || 0;

async function trackChanges(scope, marker, items) {
  const E = cds.entities('hx.ibp.explain');
  if (!E.ItemSnapshots || !marker) return null;
  const now = new Date().toISOString();
  const rowsOf = (gen) => items.map((x) => ({ scope, gen, ekey: String(x.key).slice(0, 200), run: String(marker).slice(0, 60), title: String(x.title || '').slice(0, 300),
    severity: x.severity || null, impact: Math.round(n(x.impact) * 100) / 100, seen_at: now }));
  return cds.tx(async (tx) => {
    const stored = await tx.run(SELECT.from(E.ItemSnapshots).where({ scope }));
    const cur = stored.filter((r) => r.gen === 'current');
    let prev = stored.filter((r) => r.gen === 'previous');
    if (!cur.length) { // first time: nothing to compare with
      if (items.length) await tx.run(INSERT.into(E.ItemSnapshots).entries(uniq(rowsOf('current'))));
      return { first: true };
    }
    if (cur[0].run !== String(marker).slice(0, 60)) { // a new run: what was current becomes the run before
      await tx.run(DELETE.from(E.ItemSnapshots).where({ scope }));
      prev = cur.map((r) => ({ ...r, gen: 'previous' }));
      const rows = [...prev, ...uniq(rowsOf('current'))];
      if (rows.length) await tx.run(INSERT.into(E.ItemSnapshots).entries(rows));
    }
    if (!prev.length) return { first: true };
    const before = new Map(prev.map((r) => [r.ekey, r])), now2 = new Set(items.map((x) => String(x.key).slice(0, 200)));
    const isNew = new Set(), worse = new Set();
    for (const x of items) {
      const p = before.get(String(x.key).slice(0, 200));
      if (!p) { isNew.add(x.key); continue; }
      if ((x.severity === 'high' && p.severity !== 'high') || (n(p.impact) > 0 && n(x.impact) >= n(p.impact) * (1 + cfg().worsePct / 100))) worse.add(x.key);
    }
    const gone = prev.filter((r) => !now2.has(r.ekey)).map((r) => ({ key: r.ekey, title: r.title, severity: r.severity }));
    return { since: prev[0].run, isNew, worse, gone };
  });
}
const uniq = (rows) => [...new Map(rows.map((r) => [r.ekey, r])).values()];

module.exports = { trackChanges };
