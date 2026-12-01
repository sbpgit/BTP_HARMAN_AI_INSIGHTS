'use strict';
/**
 * History cleansing of the demand plan from the OBP agent service (its /demand/cleansing, read through the agent's BTP
 * destination, AGENT_DESTINATION or cds.requires.ibp.cleansing.destination): weeks that distort the history the
 * statistical forecast learns from, per product, customer and location, with what IBP's outlier correction already
 * does with them and the outlier marker the service proposes.
 * Shown as OUTLIER_CHECK, one item per product, customer and location: the spikes and dips outside the promotion
 * calendar (calendar promotions are the promotion checks of the forecast service), and a promotion-like pattern when
 * the service sees one. The app's own monthly outlier rule is not used. Setting the markers is a placeholder write-back
 * for now (the service itself does not set them in IBP). The weekly actuals around those weeks are read from IBP for the
 * chart. Kept for cacheSeconds (300).
 */
const cds = require('@sap/cds');
const { excludedProduct } = require('./products');

const cfg = () => ({ destination: process.env.AGENT_DESTINATION || null, path: '/demand/cleansing', cacheSeconds: 300, contextWeeks: 6,
  ...(cds.env.requires?.ibp?.cleansing || {}) });
const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const short = (id) => String(id ?? '').replace(/^0+(?=.)/, '');
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, k) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + k * 864e5));
const dayOf = (v) => iso(new Date(Number(/-?\d+/.exec(String(v))[0])));
let cache = null;

async function read() {
  const c = cfg();
  if (cache && Date.now() - cache.at < c.cacheSeconds * 1000) return cache.data;
  if (!c.destination) return null;
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const data = (await executeHttpRequest({ destinationName: c.destination }, { method: 'get', url: c.path, headers: { Accept: 'application/json' }, timeout: 120000 })).data;
  cache = { at: Date.now(), data };
  return data;
}

/** weekly actual sales of the combinations, from a few weeks before their first flagged week to the last history week */
async function weeklyActuals(pa, get, combos, from, to) {
  if (!combos.length) return new Map();
  const base = `${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const uom = cds.env.requires?.ibp?.timeSeries?.uom || 'EA', per = cds.env.requires?.ibp?.timeSeries?.period || 'PERIODID4_TSTAMP';
  const prods = [...new Set(combos.map((x) => x.prd))].map((p) => `PRDID eq '${String(p).replace(/'/g, "''")}'`).join(' or ');
  const f = encodeURIComponent(`(${prods}) and ${per} ge datetime'${from}T00:00:00' and ${per} lt datetime'${addDays(to, 7)}T00:00:00' and VERSIONID eq '__BASELINE' and UOMTOID eq '${uom}'`);
  const rows = await get(`${base}?$select=PRDID,CUSTID,LOCID,${per},ACTUALSQTY&$filter=${f}&$format=json`);
  const out = new Map();
  for (const r of rows) {
    const k = `${r.PRDID}|${r.CUSTID}|${r.LOCID}`;
    (out.get(k) || out.set(k, new Map()).get(k)).set(dayOf(r[per]), Number(r.ACTUALSQTY) || 0);
  }
  return out;
}

/**
 * the service's answer → OUTLIER_CHECK exceptions; products: the demand plan's product IDs (the service sends 2382, the
 * planning area 000000000000002382); get: IBP reads for the weekly actuals (null: no chart data)
 */
async function cleansingChecks(pa, get, products = []) {
  const d = await read();
  if (!d?.items) return null;
  const c = cfg(), ids = new Map(products.map((p) => [short(p), p]));
  const by = new Map();
  for (const i of d.items.filter((x) => x.source !== 'promotion calendar')) { // calendar promotions: the promotion checks
    const prd = ids.get(short(i.product)) || i.product;
    if (excludedProduct(prd)) continue;
    const k = `${prd}|${i.customer}|${i.location}`;
    (by.get(k) || by.set(k, { prd, i, weeks: [] }).get(k)).weeks.push(i);
  }
  const patterns = d.patterns || [];
  const combos = [...by.values()];
  const first = combos.flatMap((x) => x.weeks.map((w) => w.week)).sort()[0];
  const actuals = get && first ? await weeklyActuals(pa, get, combos, addDays(first, -7 * c.contextWeeks), d.lastHistoryWeek || iso(new Date())).catch(() => new Map()) : new Map();
  const out = [];
  for (const [k, { prd, i, weeks }] of by) {
    weeks.sort((a, b) => a.week.localeCompare(b.week));
    const pat = patterns.find((p) => short(p.product) === short(i.product) && p.customer === i.customer && p.location === i.location) || null;
    const spikes = weeks.filter((w) => /spike/i.test(w.type) && !/dip/i.test(w.type)), dips = weeks.filter((w) => /dip/i.test(w.type));
    const notCorr = weeks.filter((w) => w.ibpStatus === 'NOT_CORRECTED').length, partly = weeks.filter((w) => w.ibpStatus === 'PARTLY_CORRECTED').length;
    const big = spikes.some((w) => Number(w.deviationPct) >= 100 && w.ibpStatus === 'NOT_CORRECTED');
    const cust = short(i.customer), prod = short(prd);
    // weekly actuals for the chart: from a few weeks before the first flagged week to the last history week
    const a = actuals.get(k), from = addDays(weeks[0].week, -7 * c.contextWeeks), to = d.lastHistoryWeek || weeks.at(-1).week;
    const series = [];
    for (let w = from; w <= to; w = addDays(w, 7)) series.push({ week: w, actual: a ? a.get(w) ?? null : null, flag: weeks.find((x) => x.week === w) || null });
    out.push({ type: 'OUTLIER_CHECK', key: `OUTLIER_CHECK|${prd}|${i.customer}|${i.location}`, object: `${prd} · ${i.customer} @ ${i.location}`,
      product: prd, customer: i.customer, location: i.location, severity: big || pat ? 'high' : 'medium', impact: weeks.length, unit: 'weeks',
      title: `${prod} for customer ${cust} at ${i.location}: ${weeks.length} week${weeks.length === 1 ? '' : 's'} to clean (${spikes.length} spike${spikes.length === 1 ? '' : 's'}${dips.length ? `, ${dips.length} dip${dips.length === 1 ? '' : 's'} after` : ''})${pat ? ', looks like an unrecognised promotion' : ''}`,
      detail: `${weeks.length} week(s) outside the promotion calendar; IBP did not correct ${notCorr}${partly ? `, partly corrected ${partly}` : ''}`,
      pattern: pat ? { text: pat.explanation, every: pat.everyWeeks, from: pat.fromWeekLabel, to: pat.toWeekLabel, spikes: pat.spikeCount } : null,
      cause: pat ? pat.explanation : `${spikes.length ? `Sales spikes of ${spikes.map((w) => `${w.deviationPct > 0 ? '+' : ''}${Math.round(w.deviationPct)}%`).join(', ')} against a normal week` : 'Dips against a normal week'}${dips.length && spikes.length ? ', each followed by a dip' : ''}, not in the promotion calendar; IBP's outlier correction ${notCorr === weeks.length ? 'did not correct them' : `left ${notCorr} uncorrected and ${partly} partly corrected`}.`,
      effect: 'The statistical forecast learns these spikes and dips as normal demand, so its next forecasts swing with them.',
      facts: [...weeks.map((w) => w.explanation), d.rules ? `Rules of the check: ${d.rules}` : null].filter(Boolean),
      weeks: weeks.map((w) => ({ week: w.week, label: w.weekLabel, role: w.type, sold: w.actual, normal: w.normalWeek, dev: w.deviationPct, verdict: w.ibpStatus?.toLowerCase(), marker: w.proposedMarker })),
      series, valueItems: [],
      actions: [{ kind: 'OUTLIER_MARK', label: `Set outlier markers on ${weeks.length} week${weeks.length === 1 ? '' : 's'}` }, { kind: 'EXPLAIN', label: 'Are these real outliers' }] });
  }
  return { list: out, summary: d.summary || null, note: d.note || null, counts: d.counts || null };
}

module.exports = { cleansingChecks, settings: cfg, _reset: () => { cache = null; }, _set: (data) => { cache = { at: Date.now(), data }; } };
