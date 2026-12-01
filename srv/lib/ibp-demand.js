'use strict';
/**
 * Demand planning of a time-series planning area (e.g. SBPDEMO), read live from IBP's planning data API for the
 * demand plan version (Base Version, no scenario): per product and month the history (actuals, outlier-corrected
 * actuals), the statistical forecast, the sales and marketing inputs, the planner's adjustments, the final demand plan,
 * the consensus demand and the demand the supply runs plan against; per product the forecast accuracy (MAPE, bias,
 * error) and the ABC/XYZ segment (product attributes ABCID / XYZID). Key figures: cds.requires.ibp.demandPlanning.
 * Only the products of the supply plan are shown (demand for supply planning in the Base Version). Results are cached
 * for a few minutes (they change only when planners or IBP's forecast jobs change them).
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');
const { excludedProduct } = require('./products');

const KF = {
  actuals: 'ACTUALSQTY', cleansed: 'ZACTUALSQTYOUTLIERCORRECTED', expost: 'STATISTICALEXPOSTFORECASTQTY',
  statistical: 'STATISTICALFORECASTQTY', sales: 'SALESFORECASTQTY', marketing: 'MARKETINGFORECASTQTY',
  adjustment: 'ADJDEMANDPLANNINGQTY', finalPlan: 'FINALDEMANDPLANNINGQTY', consensus: 'CONSENSUSDEMANDQTY', supplyInput: 'CONSENSUSDEMAND',
  expostEvent: 'EXPOSTEVENTIMPACT', // promotions in the history (ex-post event impact): for the cleansing check
  orders: 'OPENORDERSQTY', // open sales orders per month (orders vs plan)
};
const ACC = { mape: 'FORECASTMAPE', bias: 'STATISTICALFORECASTQTYBIAS', error: 'STATISTICALFORECASTQTYERROR' };
const HISTORY = ['actuals', 'cleansed', 'expost', 'expostEvent'];

const cfg = () => cds.env.requires?.ibp || {};
const dp = () => cfg().demandPlanning || {};
const esc = (v) => String(v).replace(/'/g, "''");
const iso = (d) => d.toISOString().slice(0, 10);
const monthStart = (s) => `${s.slice(0, 7)}-01`;
const addMonths = (s, n) => { const d = new Date(`${monthStart(s)}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return iso(d); };
const dayOf = (v) => { const m = /\d+/.exec(String(v)); return m ? iso(new Date(Number(m[0]))) : String(v).slice(0, 10); };
const r1 = (x) => Math.round(x * 10) / 10;

const cache = new Map();

/**
 * range: { from, to, product: [..], location: [..] } (each optional). Without dates: 24 months of history and 18 months
 * ahead from the current month. Returns { version, today, months, historyMonths, products: [...], kpis, readErrors }.
 */
async function demandPlan(pa, range = null, get) {
  const key = JSON.stringify([pa, range]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (dp().cacheSeconds ?? 600) * 1000) return hit.data;
  const data = await read(pa, range, get);
  cache.set(key, { at: Date.now(), data });
  return data;
}

async function read(pa, range, get) {
  const k = { ...KF, ...(dp().keyFigures || {}) }, acc = { ...ACC, ...(dp().accuracy || {}) };
  const version = dp().version || '__BASELINE', uom = cfg().timeSeries?.uom || 'EA';
  const today = iso(new Date()), thisMonth = monthStart(today);
  const from = range?.from ? monthStart(range.from) : addMonths(thisMonth, -24);
  const to = range?.to ? addMonths(range.to, 1) : addMonths(thisMonth, 18); // exclusive
  const path = `${cfg().servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const anyOf = (col, vals) => (vals?.length ? ` and (${vals.map((v) => `${col} eq '${esc(v)}'`).join(' or ')})` : '');
  const base = (a, b) => `PERIODID3_TSTAMP ge datetime'${a}T00:00:00' and PERIODID3_TSTAMP lt datetime'${b}T00:00:00' and UOMTOID eq '${esc(uom)}' and VERSIONID eq '${esc(version)}'` +
    anyOf('PRDID', range?.product);
  const readErrors = [];
  // one key figure per request (they sit on different planning levels); a location filter where the key figure has one
  const q = async (select, a, b) => {
    const url = (loc) => `${path}?$select=${select}&$filter=${encodeURIComponent(base(a, b) + (loc ? anyOf('LOCID', range?.location) : ''))}&$format=json`;
    try { return await get(url(true)); } catch (e) {
      if (range?.location?.length) { try { return await get(url(false)); } catch { /* reported below */ } }
      readErrors.push(select.split(',').pop());
      LOG.warn(`demand plan: ${select} not read (${e.cause?.response?.status ?? e.message})`);
      return [];
    }
  };
  const histTo = today < to ? addMonths(today, 1) : to; // history up to the current month
  const [series, accRows, seg] = await Promise.all([
    Promise.all(Object.entries(k).map(async ([name, kf]) => [name, await q(`PRDID,PERIODID3_TSTAMP,${kf}`, from, HISTORY.includes(name) ? histTo : to)])),
    Promise.all(Object.entries(acc).map(async ([name, kf]) => [name, await q(`PRDID,PERIODID3_TSTAMP,${kf}`, addMonths(thisMonth, -12), addMonths(thisMonth, 18))])),
    q(`PRDID,${dp().abc || 'ABCID'},${dp().xyz || 'XYZID'},${k.statistical}`, thisMonth, addMonths(thisMonth, 18)),
  ]);
  const months = [];
  for (let m = from; m < to; m = addMonths(m, 1)) months.push(m);
  const products = new Map();
  const prod = (id) => products.get(id) || products.set(id, { product: id, abc: null, xyz: null, monthly: {}, mape: null, bias: null, error: null }).get(id);
  for (const [name, rows] of series) {
    const kf = k[name];
    for (const r of rows) {
      const v = Number(r[kf]) || 0;
      if (!v) continue;
      const p = prod(r.PRDID), m = monthStart(dayOf(r.PERIODID3_TSTAMP));
      ((p.monthly[name] ||= {})[m] = ((p.monthly[name] || {})[m] || 0) + v);
    }
  }
  for (const [name, rows] of accRows) { // average of the non-zero monthly values per product
    const by = {};
    for (const r of rows) { const v = Number(r[acc[name]]); if (v) (by[r.PRDID] ||= []).push(v); }
    for (const [id, vs] of Object.entries(by)) if (products.has(id)) prod(id)[name] = r1(vs.reduce((s, v) => s + v, 0) / vs.length);
  }
  const counts = {};
  for (const r of seg) { // the most frequent non-empty code per product
    const c = `${r[dp().abc || 'ABCID'] || ''}|${r[dp().xyz || 'XYZID'] || ''}`;
    if (c !== '|') ((counts[r.PRDID] ||= {})[c] = (counts[r.PRDID]?.[c] || 0) + 1);
  }
  for (const [id, c] of Object.entries(counts)) {
    if (!products.has(id)) continue;
    const [abc, xyz] = Object.entries(c).sort((a, b) => b[1] - a[1])[0][0].split('|');
    Object.assign(prod(id), { abc: abc || null, xyz: xyz || null });
  }
  // totals: history up to today, the plan from the current month on (both within the range)
  const sumOf = (p, name, inPlan) => Object.entries(p.monthly[name] || {}).filter(([m]) => (inPlan ? m >= thisMonth : m < thisMonth)).reduce((s, [, v]) => s + v, 0);
  const all = [...products.values()].map((p) => {
    const t = {};
    for (const name of Object.keys(k)) t[name] = Math.round(sumOf(p, name, !HISTORY.includes(name)));
    t.actualsPast = Math.round(sumOf(p, 'actuals', false));
    return { ...p, totals: t, consensusVsStatisticalPct: t.statistical ? r1((100 * (t.consensus - t.statistical)) / t.statistical) : null };
  }).filter((p) => Object.values(p.totals).some(Boolean) && !excludedProduct(p.product));
  // consensus ahead that is not passed to supply planning (no demand for supply planning in those months)
  const unreleased = all.filter((p) => !dp().allProducts && !Object.values(p.monthly.supplyInput || {}).some(Boolean) && p.totals.consensus > 0);
  const list = all
    // only the products of the supply plan: those with demand for supply planning (CONSENSUSDEMAND) in the Base Version
    // (cds.requires.ibp.demandPlanning.allProducts: true shows every product of the demand plan)
    .filter((p) => dp().allProducts || Object.values(p.monthly.supplyInput || {}).some(Boolean))
    .filter((p) => !excludedProduct(p.product)) // test / template products (products.js)
    .sort((a, b) => b.totals.consensus - a.totals.consensus || String(a.product).localeCompare(String(b.product)));
  const tot = (name) => list.reduce((s, p) => s + p.totals[name], 0);
  const withMape = list.filter((p) => p.mape != null);
  const kpis = {
    products: list.length, consensus: tot('consensus'), statistical: tot('statistical'), finalPlan: tot('finalPlan'), adjustment: tot('adjustment'),
    supplyInput: tot('supplyInput'), actualsPast: tot('actualsPast'),
    avgMape: withMape.length ? r1(withMape.reduce((s, p) => s + p.mape, 0) / withMape.length) : null,
    biased: list.filter((p) => p.bias != null && Math.abs(p.bias) >= (dp().biasThreshold ?? 10)).length,
    segments: list.reduce((m, p) => { const s = `${p.abc || '-'}${p.xyz || '-'}`; m[s] = (m[s] || 0) + 1; return m; }, {}),
  };
  return { planningArea: pa, version, today, thisMonth, months, from, to: addMonths(to, -1), products: list, unreleased, kpis, readErrors };
}

/**
 * The demand plan per customer and location (the cells behind each product), for where an exception comes from
 * (exceptions.js whereOf): actual sales and ex-post forecast over the last 18 months, statistical forecast and
 * consensus demand ahead (18 months). Cached like the plan; the filters apply. Returns Map product → [{ customer,
 * location, monthly: { actuals, expost, consensus, statistical } }], or null when none of it could be read.
 */
async function demandDetail(pa, range = null, get) {
  const key = JSON.stringify(['detail', pa, range]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (dp().cacheSeconds ?? 600) * 1000) return hit.data;
  const k = { ...KF, ...(dp().keyFigures || {}) };
  const version = dp().version || '__BASELINE', uom = cfg().timeSeries?.uom || 'EA';
  const thisMonth = monthStart(iso(new Date())), from = addMonths(thisMonth, -18), to = addMonths(thisMonth, 18);
  const path = `${cfg().servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
  const anyOf = (col, vals) => (vals?.length ? ` and (${vals.map((v) => `${col} eq '${esc(v)}'`).join(' or ')})` : '');
  const filter = `PERIODID3_TSTAMP ge datetime'${from}T00:00:00' and PERIODID3_TSTAMP lt datetime'${to}T00:00:00' and UOMTOID eq '${esc(uom)}' and VERSIONID eq '${esc(version)}'` +
    anyOf('PRDID', range?.product) + anyOf('LOCID', range?.location);
  const names = ['actuals', 'expost', 'consensus', 'statistical'];
  const reads = await Promise.all(names.map(async (name) => [name, await get(`${path}?$select=PRDID,CUSTID,LOCID,PERIODID3_TSTAMP,${k[name]}&$filter=${encodeURIComponent(filter)}&$format=json`)
    .catch((e) => { LOG.warn(`demand plan per customer and location: ${k[name]} not read (${e.cause?.response?.status ?? e.message})`); return null; })]));
  let data = null;
  if (reads.some(([, rows]) => rows)) {
    const cells = new Map();
    for (const [name, rows] of reads) {
      for (const r of rows || []) {
        const v = Number(r[k[name]]) || 0;
        if (!v || excludedProduct(r.PRDID)) continue;
        const id = `${r.PRDID}|${r.CUSTID || ''}|${r.LOCID || ''}`;
        const c = cells.get(id) || cells.set(id, { product: r.PRDID, customer: r.CUSTID || null, location: r.LOCID || null, monthly: {} }).get(id);
        const m = monthStart(dayOf(r.PERIODID3_TSTAMP));
        (c.monthly[name] ||= {})[m] = (c.monthly[name][m] || 0) + v;
      }
    }
    data = new Map();
    for (const c of cells.values()) (data.get(c.product) || data.set(c.product, []).get(c.product)).push(c);
  }
  cache.set(key, { at: Date.now(), data });
  return data;
}

/**
 * The explanation of a demand plan (one product or all), in the app's Explanation shape: headline, facts for the agent.
 * The narrative comes from the agent (narrator), like the other explanations.
 */
function explainDemand(plan, product = null) {
  const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
  const pct = (a, b) => (b ? r1((100 * (a - b)) / b) : null);
  const signed = (x) => (x == null ? 'n/a' : `${x > 0 ? '+' : ''}${x}%`);
  if (product) {
    const p = plan.products.find((x) => x.product === product);
    if (!p) throw Object.assign(new Error(`No demand plan for ${product} in ${plan.planningArea}`), { code: 404 });
    const t = p.totals, seg = p.abc || p.xyz ? `${p.abc || '-'}${p.xyz || '-'}` : 'no segment';
    const monthsAhead = plan.months.filter((m) => m >= plan.thisMonth);
    const series = (name) => monthsAhead.map((m) => Math.round(p.monthly[name]?.[m] || 0));
    const outlier = t.actualsPast && p.totals.cleansed ? pct(Object.values(p.monthly.cleansed || {}).reduce((s, v) => s + v, 0), t.actualsPast) : null;
    return {
      subjectType: 'DEMAND', subjectId: product, scenario: `${plan.planningArea} demand plan`,
      headline: `${product} (${seg}): consensus demand ${fmt(t.consensus)} from ${plan.thisMonth.slice(0, 7)}, ${signed(p.consensusVsStatisticalPct)} vs the statistical forecast (${fmt(t.statistical)})` +
        `${p.mape != null ? `; MAPE ${p.mape}%` : ''}${p.bias != null ? `, bias ${p.bias}` : ''}.`,
      rootCauses: [], recommendations: [],
      facts: {
        product, abcXyz: seg, version: plan.version, from: plan.thisMonth, to: plan.to, totals: t,
        consensusVsStatisticalPct: p.consensusVsStatisticalPct, salesVsStatisticalPct: pct(t.sales, t.statistical), marketingVsStatisticalPct: pct(t.marketing, t.statistical),
        plannerAdjustment: t.adjustment, supplyInputVsConsensusPct: pct(t.supplyInput, t.consensus), outlierCorrectionVsActualsPct: outlier,
        accuracy: { mapePct: p.mape, bias: p.bias, error: p.error },
        monthly: { months: monthsAhead, statistical: series('statistical'), sales: series('sales'), marketing: series('marketing'), finalPlan: series('finalPlan'), consensus: series('consensus') },
      },
    };
  }
  const kp = plan.kpis;
  const topGap = [...plan.products].filter((p) => p.consensusVsStatisticalPct != null).sort((a, b) => Math.abs(b.consensusVsStatisticalPct) - Math.abs(a.consensusVsStatisticalPct)).slice(0, 5);
  const worst = [...plan.products].filter((p) => p.mape != null).sort((a, b) => b.mape - a.mape).slice(0, 5);
  return {
    subjectType: 'DEMAND', subjectId: 'all products', scenario: `${plan.planningArea} demand plan`,
    headline: `${plan.planningArea} demand plan: ${kp.products} products, consensus demand ${fmt(kp.consensus)} from ${plan.thisMonth.slice(0, 7)} ` +
      `(${signed(pct(kp.consensus, kp.statistical))} vs the statistical forecast)${kp.avgMape != null ? `; average MAPE ${kp.avgMape}%` : ''}; ${kp.biased} product(s) with a notable bias.`,
    rootCauses: [], recommendations: [],
    facts: {
      version: plan.version, from: plan.thisMonth, to: plan.to, kpis: kp,
      largestConsensusVsStatistical: topGap.map((p) => ({ product: p.product, abcXyz: `${p.abc || '-'}${p.xyz || '-'}`, consensus: p.totals.consensus, statistical: p.totals.statistical, pct: p.consensusVsStatisticalPct })),
      highestMape: worst.map((p) => ({ product: p.product, abcXyz: `${p.abc || '-'}${p.xyz || '-'}`, mapePct: p.mape, bias: p.bias })),
    },
  };
}

module.exports = { demandPlan, demandDetail, explainDemand, KF, ACC, clearCache: () => cache.clear() };
