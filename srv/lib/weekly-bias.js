'use strict';
/**
 * Weekly lag-4 forecast bias per product, customer and location (time-series demand plan, Base Version, read live).
 *
 * IBP keeps no lag snapshot of the statistical forecast for these combinations (STATISTICALFORECASTQTYLAG is empty and
 * cannot be read per week), so the forecast each week had 4 weeks earlier is rebuilt from the weekly actual sales
 * (ACTUALSQTY) with the model family IBP picked for the combination (ZFCSTALG):
 *  - single exponential smoothing → level only; double / triple → level and trend (a weekly season needs two years of
 *    history, which the plan does not keep); automated / other → whichever of the two fits the history better;
 *  - smoothing factors: those with the lowest one-week-ahead error on the history known when the first checked week
 *    was forecast (up to lagWeeks before it);
 *  - a zero week in a regular series counts as missing, a week above spikeFactor (2.5) × the median as an outlier: both are
 *    left out of the model and the check, and named in the detail;
 *  - intermittent combinations (Croston picked by IBP, or zero sales in intermittentShare (30 %) of the weeks or more)
 *    are not assessed week by week.
 * Rule: over the last windowWeeks (8) complete weeks, the rebuilt lag-lagWeeks (4) forecast is off from actual sales
 * by biasPct (10 %) or more in total, in the same direction in at least minSameDirection (6) of the weeks. High at
 * 20 % or more. Proposal: change the final demand plan of that customer and location by 100 / (1 + bias) − 100 %
 * (at most ±30 %) for the next overrideMonths (6) months. Settings: cds.requires.ibp.demandPlanning.weeklyBias.
 */
const cds = require('@sap/cds');
const { excludedProduct } = require('./products');

const cfg = () => ({ lagWeeks: 4, windowWeeks: 8, minSameDirection: 6, biasPct: 10, highPct: 20, intermittentShare: 0.3, spikeFactor: 2.5,
  historyWeeks: 52, overrideMonths: 6, maxPct: 30, cacheSeconds: 600, ...(cds.env.requires?.ibp?.demandPlanning?.weeklyBias || {}) });
const iso = (d) => d.toISOString().slice(0, 10);
const dayOf = (v) => iso(new Date(Number(/-?\d+/.exec(String(v))[0])));
const mondayOf = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return iso(x); };
const addDays = (d, n) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5));
const r1 = (x) => Math.round(x * 10) / 10;
const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const cw = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7)); const j = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
  return `CW${1 + Math.round(((x - j) / 864e5 - 3 + ((j.getUTCDay() + 6) % 7)) / 7)}`; };
const cache = new Map();

/** one model run over y (null = missing): the forecast `lag` weeks ahead made after each week, and the one-week-ahead error */
function run(y, a, b, lag, fitUntil) {
  let l = null, t = 0, err = 0, n = 0;
  const ahead = [];
  for (let i = 0; i < y.length; i++) {
    const v = y[i];
    if (l != null && v != null && i < fitUntil) { err += Math.abs(l + t - v); n++; }
    if (v != null) {
      if (l == null) l = v;
      else { const lp = l; l = a * v + (1 - a) * (l + t); t = b ? b * (l - lp) + (1 - b) * t : 0; }
    }
    ahead.push(l == null ? null : Math.max(0, l + lag * t));
  }
  return { ahead, mae: n ? err / n : Infinity };
}
const ALPHAS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.7], BETAS = [0.05, 0.1, 0.2];
function rebuild(y, model, lag, fitUntil) {
  const m = String(model || '').toLowerCase();
  const families = /single/.test(m) ? ['level'] : /double|triple|holt|trend/.test(m) ? ['trend'] : ['level', 'trend'];
  let best = null;
  for (const f of families) for (const a of ALPHAS) for (const b of f === 'trend' ? BETAS : [0]) {
    const r = run(y, a, b, lag, fitUntil);
    if (!best || r.mae < best.mae) best = { ...r, family: f, a, b };
  }
  return best;
}

/** IBP rows (weekly actuals, model) → the combinations with a lag bias; preview(product, months, customer, location) gives the plan per month */
async function weeklyBias(pa, get, { today = iso(new Date()), preview = null } = {}) {
  const c = cfg(), thisWeek = mondayOf(today), from = addDays(thisWeek, -7 * c.historyWeeks);
  const key = `${pa}|${thisWeek}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < c.cacheSeconds * 1000) return hit.data;
  const base = `${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const uom = cds.env.requires?.ibp?.timeSeries?.uom || 'EA', per = cds.env.requires?.ibp?.timeSeries?.period || 'PERIODID4_TSTAMP';
  const f = (a, b) => encodeURIComponent(`${per} ge datetime'${a}T00:00:00' and ${per} lt datetime'${b}T00:00:00' and VERSIONID eq '__BASELINE' and UOMTOID eq '${uom}'`);
  const [act, alg] = await Promise.all([
    get(`${base}?$select=PRDID,CUSTID,LOCID,${per},ACTUALSQTY&$filter=${f(from, thisWeek)}&$format=json`),
    get(`${base}?$select=PRDID,CUSTID,LOCID,ZFCSTALG,${per},STATISTICALFORECASTQTY&$filter=${f(thisWeek, addDays(thisWeek, 28))}&$format=json`).catch(() => []),
  ]);
  const model = new Map(alg.filter((r) => r.ZFCSTALG).map((r) => [`${r.PRDID}|${r.CUSTID}|${r.LOCID}`, r.ZFCSTALG]));
  const by = new Map();
  for (const r of act) {
    if (excludedProduct(r.PRDID)) continue;
    const k = `${r.PRDID}|${r.CUSTID}|${r.LOCID}`;
    (by.get(k) || by.set(k, new Map()).get(k)).set(dayOf(r[per]), Number(r.ACTUALSQTY) || 0);
  }
  const weeks = Array.from({ length: c.historyWeeks }, (_, i) => addDays(from, 7 * i));
  // smoothing factors fitted only on the weeks known when the first checked week was forecast (lag weeks before it):
  // the forecast 4 weeks earlier could not know the later weeks
  const win = weeks.slice(-c.windowWeeks), fitUntil = weeks.length - c.windowWeeks - c.lagWeeks;
  const out = [], skipped = [];
  for (const [k, m] of by) {
    const [product, customer, location] = k.split('|');
    const first = weeks.findIndex((w) => (m.get(w) || 0) > 0);
    if (first < 0) continue;
    const raw = weeks.map((w, i) => (i < first ? null : m.get(w) ?? 0));
    const seen = raw.filter((v) => v != null), zeros = seen.filter((v) => v === 0).length;
    const ibpModel = model.get(k) || null;
    if (/croston/i.test(ibpModel || '') || zeros / seen.length >= c.intermittentShare) { skipped.push({ product, customer, location, reason: 'intermittent', zeros, weeks: seen.length, model: ibpModel }); continue; }
    if (seen.length < c.windowWeeks + c.lagWeeks + 8) { skipped.push({ product, customer, location, reason: 'too little history', weeks: seen.length }); continue; }
    const pos = seen.filter((v) => v > 0).sort((a, b) => a - b), med = pos[pos.length >> 1];
    const left = [];
    const y = raw.map((v, i) => { if (v == null) return null; if (v === 0 || v > c.spikeFactor * med) { left.push({ week: weeks[i], value: v }); return null; } return v; });
    const fit = rebuild(y, ibpModel, c.lagWeeks, fitUntil);
    const pairs = win.map((w) => { const i = weeks.indexOf(w); return { week: w, actual: y[i], forecast: fit.ahead[i - c.lagWeeks] }; }).filter((p) => p.actual != null && p.forecast != null);
    if (pairs.length < c.minSameDirection) continue;
    const fs = pairs.reduce((t, p) => t + p.forecast, 0), as = pairs.reduce((t, p) => t + p.actual, 0);
    if (!as) continue;
    const pct = r1((100 * (fs - as)) / as), over = pairs.filter((p) => p.forecast > p.actual).length, under = pairs.length - over;
    const same = pct > 0 ? over : under;
    if (Math.abs(pct) < c.biasPct || same < c.minSameDirection) continue;
    const prop = Math.max(-c.maxPct, Math.min(c.maxPct, r1(100 / (1 + pct / 100) - 100)));
    const prev = weeks.slice(-2 * c.windowWeeks, -c.windowWeeks).map((w) => y[weeks.indexOf(w)]).filter((v) => v != null);
    const lvNow = as / pairs.length, lvBefore = prev.length ? prev.reduce((t, v) => t + v, 0) / prev.length : null;
    const how = fit.family === 'level' ? `level only, alpha ${fit.a}` : `level and trend, alpha ${fit.a}, beta ${fit.b}`;
    const custTxt = String(customer).replace(/^0+/, ''), prodTxt = String(product).replace(/^0+(?=.)/, '');
    // the final demand plan of this customer and location for the next months, and the proposal on it
    let proposal = null;
    if (preview) {
      const months = Array.from({ length: c.overrideMonths }, (_, i) => { const d = new Date(`${thisWeek.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + i); return iso(d); });
      const p = await preview(product, months, customer, location).catch(() => null);
      proposal = p ? p.filter((x) => x.final > 0).map((x) => ({ ...x, proposed: Math.round(x.final * (1 + prop / 100)) })) : null;
    }
    out.push({ type: 'WEEKLY_BIAS', key: `WEEKLY_BIAS|${product}|${customer}|${location}`, object: `${product} · ${customer} @ ${location}`, product, customer, location,
      severity: Math.abs(pct) >= c.highPct ? 'high' : 'medium', impact: Math.abs(pct), unit: '%',
      title: `${prodTxt} for customer ${custTxt} at ${location}: ${pct > 0 ? 'over' : 'under'}-forecast ${pct > 0 ? '+' : ''}${pct}% at ${c.lagWeeks} weeks ahead (${same} of ${pairs.length} weeks)`,
      detail: `the forecast made ${c.lagWeeks} weeks earlier was ${fmt(fs)} against ${fmt(as)} sold in ${cw(win[0])}–${cw(win.at(-1))}, ${pct > 0 ? 'above' : 'below'} actual sales in ${same} of ${pairs.length} weeks` +
        `${lvBefore ? `; sales averaged ${fmt(lvNow)} a week, ${Math.round((100 * (lvNow - lvBefore)) / lvBefore)}% vs the ${c.windowWeeks} weeks before (${fmt(lvBefore)})` : ''}` +
        `; IBP model ${ibpModel || 'not known'}, rebuilt as ${how} (IBP keeps no lag snapshot)` +
        `${left.length ? `; left out: ${left.map((x) => `${cw(x.week)} ${x.value === 0 ? 'no sales' : `spike ${fmt(x.value)}`}`).join(', ')}` : ''}`,
      biasPct: pct, sameWeeks: same, windowWeeks: pairs.length, proposalPct: prop, model: ibpModel, rebuilt: { family: fit.family, alpha: fit.a, beta: fit.b }, leftOut: left,
      weekly: weeks.slice(-20).map((w) => { const i = weeks.indexOf(w); return { week: w, actual: raw[i], forecast: fit.ahead[i - c.lagWeeks] == null ? null : Math.round(fit.ahead[i - c.lagWeeks]), checked: win.includes(w) }; }),
      proposal, valueItems: [{ product, qty: Math.abs(fs - as) }],
      actions: [...(proposal?.length ? [{ kind: 'OVERRIDE', label: `${prop > 0 ? 'Raise' : 'Reduce'} the plan for customer ${custTxt} at ${location} by ${Math.abs(prop)}%`, pct: prop }] : []),
        { kind: 'EXPLAIN', label: 'Why the forecast is off, and whether the model should change' }] });
  }
  const data = { list: out, skipped, window: { from: win[0], to: addDays(win.at(-1), 6) } };
  cache.set(key, { at: Date.now(), data });
  return data;
}

module.exports = { weeklyBias, rebuild, run, settings: cfg, _reset: () => cache.clear() };
