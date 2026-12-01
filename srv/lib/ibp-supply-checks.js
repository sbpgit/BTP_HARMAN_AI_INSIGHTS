'use strict';
/**
 * Supply checks of a time-series planning area (e.g. SBPDEMO), read live from IBP's planning data of the Base Version:
 *  - EXCESS: projected inventory above the maximum inventory (MAXINVENTORY, when set) or above excessFactor (2) × the
 *    inventory target (INVENTORYTARGET) in at least excessMonths (2) of the next months (horizonMonths 6);
 *  - LEAD_TIME: products made at a location (the production in the stored supply run) without a production lead
 *    time in IBP (PLEADTIME empty or 0): the supply plan then assumes production without lead time.
 * The minimum production lot size (PMINLOTSIZE) goes with each EXCESS (one of the causes the supply agent checks).
 * Settings: cds.requires.ibp.supplyChecks { horizonMonths, excessFactor, excessMonths }.
 */
const cds = require('@sap/cds');
const { excludedProduct } = require('./products');

const cfg = () => ({ horizonMonths: 6, excessFactor: 2, excessMonths: 2, cacheSeconds: 600, ...(cds.env.requires?.ibp?.supplyChecks || {}) });
const iso = (d) => d.toISOString().slice(0, 10);
const monthOf = (v) => iso(new Date(Number(/-?\d+/.exec(String(v))[0]))).slice(0, 7) + '-01';
const addMonths = (m, k) => { const d = new Date(`${m}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + k); return iso(d); };
const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const label = (m) => new Date(`${m}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const cache = new Map();

async function read(pa, get) {
  const c = cfg(), from = `${iso(new Date()).slice(0, 7)}-01`, to = addMonths(from, c.horizonMonths), key = `${pa}|${from}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < c.cacheSeconds * 1000) return hit.data;
  const base = `${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const uom = cds.env.requires?.ibp?.timeSeries?.uom || 'EA';
  const f = (a, b, withUom) => encodeURIComponent(`PERIODID3_TSTAMP ge datetime'${a}T00:00:00' and PERIODID3_TSTAMP lt datetime'${b}T00:00:00' and VERSIONID eq '__BASELINE'${withUom ? ` and UOMTOID eq '${uom}'` : ''}`);
  const [inv, lt, lot] = await Promise.all([
    get(`${base}?$select=PRDID,LOCID,PERIODID3_TSTAMP,PROJECTEDINVENTORY,INVENTORYTARGET,MAXINVENTORY&$filter=${f(from, to, true)}&$format=json`).catch(() => null),
    get(`${base}?$select=PRDID,LOCID,PLEADTIME&$filter=${f(from, addMonths(from, 1), false)}&$format=json`).catch(() => null),
    // minimum production lot size (why stock is in excess); a quantity: read in the unit of measure
    get(`${base}?$select=PRDID,LOCID,PMINLOTSIZE&$filter=${f(from, addMonths(from, 1), true)}&$format=json`).catch(() => null),
  ]);
  const data = { from, inventory: inv, leadTimes: lt, lotSizes: lot };
  cache.set(key, { at: Date.now(), data });
  return data;
}

/** range: product / location filters; made: [{ product, location }] produced in the stored supply run */
async function supplyChecks(pa, get, range = null, made = []) {
  const c = cfg(), { inventory, leadTimes, lotSizes } = await read(pa, get);
  const minLot = new Map();
  for (const r of lotSizes || []) { const k = `${r.PRDID}|${r.LOCID}`; minLot.set(k, Math.max(minLot.get(k) || 0, Number(r.PMINLOTSIZE) || 0)); }
  const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
  const keep = (p, l) => !excludedProduct(p) && (!prods || prods.includes(p)) && (!locs || !l || locs.includes(l));
  const out = [];
  const byPl = new Map();
  for (const r of inventory || []) {
    if (!keep(r.PRDID, r.LOCID)) continue;
    const k = `${r.PRDID}|${r.LOCID}`;
    (byPl.get(k) || byPl.set(k, []).get(k)).push({ month: monthOf(r.PERIODID3_TSTAMP), stock: Number(r.PROJECTEDINVENTORY) || 0, target: Number(r.INVENTORYTARGET) || 0, max: Number(r.MAXINVENTORY) || 0 });
  }
  for (const [k, rows] of byPl) {
    const [product, location] = k.split('|');
    const over = rows.map((x) => ({ ...x, limit: x.max > 0 ? x.max : x.target > 0 ? x.target * c.excessFactor : 0 }))
      .filter((x) => x.limit > 0 && x.stock > x.limit).sort((a, b) => a.month.localeCompare(b.month));
    if (over.length < c.excessMonths) continue;
    const worst = over.reduce((a, b) => (b.stock - b.limit > a.stock - a.limit ? b : a));
    out.push({ type: 'EXCESS', key: `EXCESS|${product}@${location}`, object: `${product} @ ${location}`, product, location,
      severity: over.length >= 3 && worst.stock > 3 * (worst.target || worst.limit) ? 'high' : 'medium', impact: Math.round(worst.stock - worst.limit), unit: 'units',
      title: `${product} at ${location}: excess stock in ${over.length} month${over.length === 1 ? '' : 's'}`,
      detail: `projected ${fmt(worst.stock)} in ${label(worst.month)} vs ${worst.max > 0 ? `maximum ${fmt(worst.max)}` : `target ${fmt(worst.target)} (limit ${c.excessFactor} × target)`}; months: ${over.map((x) => label(x.month)).join(', ')}`,
      valueItems: [{ product, qty: worst.stock - worst.limit }], months: over.map((x) => x.month), minLotSize: minLot.get(k) || null,
      actions: [{ kind: 'EXPLAIN', label: 'Why it is planned, what to reduce' }] });
  }
  if (leadTimes) {
    const lt = new Map(leadTimes.map((r) => [`${r.PRDID}|${r.LOCID}`, Number(r.PLEADTIME) || 0]));
    for (const { product, location } of made) {
      if (!keep(product, location) || (lt.get(`${product}|${location}`) || 0) > 0) continue;
      out.push({ type: 'LEAD_TIME', key: `LEAD_TIME|${product}@${location}`, object: `${product} @ ${location}`, product, location, severity: 'medium', impact: 1, unit: '',
        title: `${product} at ${location}: no production lead time in IBP`,
        detail: `${product} is produced at ${location} in the supply plan, but its production lead time (PLEADTIME) is ${lt.has(`${product}|${location}`) ? '0' : 'not maintained'}: the plan assumes production without lead time`,
        actions: [{ kind: 'REVIEW', label: 'Mark as fixed in master data' }, { kind: 'EXPLAIN', label: 'What it changes in the plan' }] });
    }
  }
  return out;
}

/**
 * IBP's own alerts of a time-series planning run: the alert key figures IBP calculates in the run's scenario
 * (SCENARIOID = the run's simulation), per object and week (cds.requires.ibp.timeSeries.period). Default for the
 * S&OP sample model: capacity overload per resource (ALRTCAPACITYOVERLOAD) and the safety stock alerts per product and
 * location (ALRTSAFETYSTOCKDELTA, ALRTRECOMMENDEDSAFETYSTOCK). Settings: cds.requires.ibp.alerts.<planning area> =
 * [{ keyFigure, label, level: [attributes], object: attribute }]. One exception per alert and object (type IBP_ALERT).
 * The key figures are read at the same time and kept for supplyChecks.cacheSeconds (600), per run and date range.
 */
const DEFAULT_ALERTS = [
  { keyFigure: 'ALRTCAPACITYOVERLOAD', label: 'capacity overload', level: ['RESID', 'LOCID'], object: 'RESID' },
  { keyFigure: 'ALRTSAFETYSTOCKDELTA', label: 'safety stock delta', level: ['PRDID', 'LOCID'], object: 'PRDID' },
  { keyFigure: 'ALRTRECOMMENDEDSAFETYSTOCK', label: 'recommended safety stock', level: ['PRDID', 'LOCID'], object: 'PRDID' },
];
async function runAlerts(pa, simulation, get, range = null, weeks = 26) {
  const defs = cds.env.requires?.ibp?.alerts?.[pa] ?? (pa === (cds.env.requires?.ibp?.timeSeries?.planningArea) ? DEFAULT_ALERTS : []);
  if (!defs.length) return [];
  const period = cds.env.requires?.ibp?.timeSeries?.period || 'PERIODID4_TSTAMP';
  const from = range?.from || iso(new Date()), to = range?.to ? iso(new Date(Date.parse(`${range.to}T00:00:00Z`) + 864e5)) : iso(new Date(Date.now() + weeks * 7 * 864e5));
  const base = `${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const f = encodeURIComponent(`${period} ge datetime'${from}T00:00:00' and ${period} lt datetime'${to}T00:00:00' and VERSIONID eq '__BASELINE'` +
    `${simulation ? ` and SCENARIOID eq '${String(simulation).replace(/'/g, "''")}'` : ''}`);
  const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
  // the alert key figures read at the same time, kept like the supply checks (a run's alerts change only with a new run)
  const key = `alerts|${pa}|${simulation}|${from}|${to}`, hit = cache.get(key);
  const reads = hit && Date.now() - hit.at < cfg().cacheSeconds * 1000 ? hit.data
    : await Promise.all(defs.map((d) => get(`${base}?$select=${[...d.level, period, d.keyFigure].join(',')}&$filter=${f}&$format=json`)));
  if (reads !== hit?.data) cache.set(key, { at: Date.now(), data: reads });
  const out = [];
  for (const [i, d] of defs.entries()) {
    const rows = reads[i];
    const by = new Map();
    for (const r of rows) {
      if (!Number(r[d.keyFigure])) continue;
      if (r.PRDID && (excludedProduct(r.PRDID) || (prods && !prods.includes(r.PRDID)))) continue;
      if (locs && r.LOCID && !locs.includes(r.LOCID)) continue;
      const k = d.level.map((a) => r[a]).join('|');
      (by.get(k) || by.set(k, { r, weeks: [] }).get(k)).weeks.push(iso(new Date(Number(/-?\d+/.exec(String(r[period]))[0]))));
    }
    for (const { r, weeks: w } of by.values()) {
      w.sort();
      const obj = r[d.object], loc = r.LOCID || null;
      out.push({ type: 'IBP_ALERT', key: `IBP_ALERT|${d.keyFigure}|${d.level.map((a) => r[a]).join('@')}`, object: loc && d.object !== 'LOCID' ? `${obj} @ ${loc}` : obj,
        product: r.PRDID || null, location: loc, resource: r.RESID || null, alert: d.keyFigure,
        severity: w.length >= 4 ? 'high' : 'medium', impact: w.length, unit: 'weeks',
        title: `IBP alert: ${d.label} on ${obj}${loc && d.object !== 'LOCID' ? ` at ${loc}` : ''} in ${w.length} week${w.length === 1 ? '' : 's'}`,
        weeks: w, detail: `IBP's alert key figure ${d.keyFigure} is set in this run for the weeks of ${w.slice(0, 6).join(', ')}${w.length > 6 ? ', …' : ''}`,
        actions: [{ kind: 'EXPLAIN', label: 'Why IBP raises it, what can be done' }] });
    }
  }
  return out;
}

module.exports = { supplyChecks, runAlerts, DEFAULT_ALERTS, settings: cfg, _reset: () => cache.clear() };
