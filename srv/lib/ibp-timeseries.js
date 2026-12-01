'use strict';
/**
 * Time-series supply planning runs from IBP (e.g. planning area SBPDEMO): the S&OP operator runs configured in
 * cds.requires.ibp.timeSeries.runs (infinite heuristic, finite heuristic, optimizer) plan in a scenario. Each run is
 * read through the planning data API at three levels and stored like an order-based run:
 *   demand coverage   product × customer × week   -> DemandCoverage, CoverageGaps (per product / customer)
 *   supply and stock  product × location × week   -> ComponentShortages (projected vs safety stock)
 *   capacity          resource × location × week  -> CapacityLoad (hours: SBPDEMO capacity is kept in seconds, load = usage / supply)
 *                                                    + CapacityDrivers: products produced on resources at full load
 * plus Scenarios (plan_type TS) and ScenarioKPIs (demand coverage).
 *
 * Planning unit: a run plans only the planning unit in its job parameter S_PL_UNT (e.g. SUB_PoC). PLUNITID is a
 * location-product attribute, so the unit's products and locations come from the stock level (PLUNITID filter);
 * demand is kept for those products, capacity for resources at those locations. Off with timeSeries.filterByPlanningUnit = false.
 *
 * Scenario access: the planning data API reads a scenario by the run's simulation ID (job parameter S_SIMUL), and only
 * when the scenario is shared with the business user of the communication arrangement (SAP_COM_0720).
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');
const { internal: { cfg, get, localDay, JOBS, lit, v2date, paramMap, insertInBatches, sameRun, deleteRun, dbRead } } = require('./ibp-connector');
const { monday, weekOf } = require('./ibp-pegging');
const { excludedProduct } = require('./products');
const memlog = require('./memlog');

const ts = () => cfg().timeSeries || {};
const esc = (v) => String(v).replace(/'/g, "''");
const round = (x) => Math.round(x * 100) / 100;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const KF = {
  demand: 'CONSENSUSDEMAND', covered: 'CONSTRAINEDDEMAND', production: 'PRODUCTION', receipts: 'TOTALRECEIPT',
  dependentDemand: 'DEPENDENTDEMAND', projectedStock: 'PROJECTEDINVENTORY', safetyStock: 'SAFETYSTOCK',
  capacity: 'CAPASUPPLY', capacityUsage: 'PCAPAUSAGE',
  forecastAlgorithm: 'ZFCSTALG', timeSeriesProperty: 'TIMESERIESPROPERTY', forecastError: 'FORECASTMAPE',
};

/** planning data API query for one planning area, version and (optional) scenario / simulation, over [from, to) */
function query(pa, select, { version, simulation, from, to, top, filter }) {
  const c = cfg();
  const t = ts();
  const period = t.period || 'PERIODID4_TSTAMP';
  const f = `${period} ge datetime'${from}T00:00:00' and ${period} lt datetime'${to}T00:00:00' and UOMTOID eq '${esc(t.uom || 'EA')}'` +
    ` and VERSIONID eq '${esc(version)}'${simulation ? ` and SCENARIOID eq '${esc(simulation)}'` : ''}${filter ? ` and ${filter}` : ''}`;
  return `${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}?$select=${select},${period}&$filter=${encodeURIComponent(f)}` +
    `${top ? `&$top=${top}` : ''}&$format=json`;
}

/** can the API user read this version / scenario? (a scenario must be shared with the arrangement's business user) */
async function readable(pa, version, simulation) {
  const from = monday(new Date().toISOString().slice(0, 10));
  try {
    await get(query(pa, 'PRDID,' + (ts().keyFigures?.demand || KF.demand), { version, simulation, from, to: addDays(from, 7), top: 1 }));
    return true;
  } catch {
    return false;
  }
}

/** the Scenario API scenario of a run's simulation ID: same ID except one character */
function scenarioFor(scenarios, sim) {
  if (!sim) return null;
  return scenarios.find((s) => {
    const id = String(s.IBPScenarioID).replace(/-/g, '').toUpperCase();
    if (id.length !== sim.length) return false;
    let diff = 0;
    for (let i = 0; i < id.length; i++) if (id[i] !== sim[i] && ++diff > 1) return false;
    return true;
  }) || null;
}

/**
 * Latest readable run of each configured operator (job text, e.g. "S&OP Operator - 106"): newest finished job first,
 * skipping runs whose scenario the API user cannot read. Returns { runs, scenarios } (scenarios: the planning area's
 * IBP scenarios, null when the Scenario API could not be read).
 */
async function findRuns(pa) {
  const c = cfg();
  const t = ts();
  const dest = c.jobDestination || c.destination;
  const to = new Date();
  const from = new Date(to.getTime() - (t.lookbackDays ?? 30) * 864e5);
  const dt = (d) => encodeURIComponent(`datetime'${d.toISOString().slice(0, 19)}'`);
  const scenarios = await get(`${c.scenarioPath}/Scenario?$filter=${encodeURIComponent(`PlanningAreaID eq '${esc(pa)}'`)}`).catch(() => null);
  // the configured runs are looked up at the same time (each: its latest jobs, newest first)
  const runs = await Promise.all((t.runs || []).map(async (run) => {
    const jobs = (await get(`${JOBS}/JobListGet?JobText=${lit(run.jobText)}&CreationTimeFrom=${dt(from)}&CreationTimeTo=${dt(to)}` +
      `&TemplateName=${lit('')}&JobCreator=${lit('')}&Report=${lit('')}&Variant=${lit('')}&JobName=${lit('')}&$format=json`, dest))
      .filter((j) => j.JobStatus === 'F')
      .sort((a, b) => (v2date(b.JobEndDateTime) || '').localeCompare(v2date(a.JobEndDateTime) || ''));
    let found = null;
    const tried = new Set();
    for (const j of jobs.slice(0, 15)) {
      const p = paramMap(await get(`${JOBS}/JobParamValuesStructGet?JobName=${lit(j.JobName)}&JobCount=${lit(j.JobRunCount)}&$format=json`, dest));
      if (p.P_AREA && p.P_AREA !== pa) continue;
      const simulation = p.S_SIMUL || null;
      const version = p.S_VERS || '__BASELINE';
      const key = `${version}|${simulation}`;
      if (tried.has(key)) continue;
      tried.add(key);
      if (!(await readable(pa, version, simulation))) continue; // e.g. scenario not shared
      found = {
        ...run, simulation, version, finishedAt: v2date(j.JobEndDateTime), startedAt: v2date(j.JobStartDateTime || j.JobEndDateTime), planningUnit: p.S_PL_UNT || null,
        scenarioName: scenarioFor(scenarios || [], simulation)?.IBPScenarioName || null,
      };
      break;
    }
    return found || { ...run, unreadable: true, tried: tried.size };
  }));
  return { runs, scenarios };
}

/**
 * Version of what a time-series load stores: a stored run from an older version is loaded again once, even without a
 * new run (2: capacity trace with the time per unit)
 */
const TS_LOAD_VERSION = 4; // 3: test / template products (IBP…, 0000…, VEH…, SBP…) left out; 4: read from the run's planning start

/**
 * What to do with a configured run on open / refresh / reload, given what is stored for it:
 * - run found in IBP: same job text, finish time and simulation as stored → keep; otherwise load (replaces the stored run)
 * - no readable run found: stored run whose scenario IBP no longer has → remove; otherwise keep the stored data
 *   (nothing changes without a new run); nothing stored → not loaded
 * scenarios = the planning area's IBP scenarios (null = not read: nothing is removed)
 */
function tsDecision(stored, r, scenarios) {
  if (!r.unreadable) {
    if (!sameRun(stored, r.jobText, r.finishedAt, r.simulation)) return { action: 'load' };
    return (stored.load_version ?? 1) < TS_LOAD_VERSION ? { action: 'load', reason: 'stored-by-older-app' } : { action: 'keep', reason: 'same-run' };
  }
  if (!stored) return { action: 'none' };
  if (stored.simulation && scenarios && !scenarioFor(scenarios, stored.simulation)) return { action: 'remove' };
  return { action: 'keep', reason: 'no-run-job' };
}

/** first week read: the first Monday on or after timeSeries.fromDate (e.g. 2026-11-09, CW46), else this week */
function horizonStart(t) {
  if (!t.fromDate) return monday(new Date().toISOString().slice(0, 10));
  const m = monday(t.fromDate);
  return m < t.fromDate ? addDays(m, 7) : m;
}

/**
 * Statistical forecast profile per product × customer: the algorithm picked, the time-series property and the model fit
 * error (MAPE) of the forecast version (timeSeries.forecastVersion, default the Base Version). IBP keeps these in the
 * current period (the week the forecast was run for), so weeks around today are read (4 back, 2 ahead) and per product
 * × customer the newest week with values is used. The two texts are attributes: the API returns them only together with
 * a key figure (here MAPE). Returns Map "product|customer" -> { algorithm, property, mape }.
 */
async function forecastProfiles(pa) {
  const t = ts();
  const k = { ...KF, ...(t.keyFigures || {}) };
  const thisWeek = monday(new Date().toISOString().slice(0, 10));
  const period = t.period || 'PERIODID4_TSTAMP';
  const rows = await get(query(pa, `PRDID,CUSTID,LOCID,${k.forecastAlgorithm},${k.timeSeriesProperty},${k.forecastError}`,
    { version: t.forecastVersion || '__BASELINE', from: addDays(thisWeek, -28), to: addDays(thisWeek, 14) }));
  const hasValues = (r) => { const a = String(r[k.forecastAlgorithm] || '').trim(), p = String(r[k.timeSeriesProperty] || '').trim(); return a || (p && p !== 'No data'); };
  const weekOfRow = (r) => monday(localDay(r[period]));
  const newest = new Map(); // product|customer -> newest week with values
  for (const r of rows.filter(hasValues)) {
    const key = `${r.PRDID}|${r.CUSTID || ''}`, w = weekOfRow(r);
    if (!newest.has(key) || w > newest.get(key)) newest.set(key, w);
  }
  const by = new Map();
  for (const r of rows) {
    if (!hasValues(r)) continue;
    const key = `${r.PRDID}|${r.CUSTID || ''}`;
    if (weekOfRow(r) !== newest.get(key)) continue;
    const algo = String(r[k.forecastAlgorithm] || '').trim(), prop = String(r[k.timeSeriesProperty] || '').trim();
    const p = by.get(key) || { algorithms: new Set(), properties: new Set(), mape: null };
    if (algo) p.algorithms.add(algo);
    if (prop) p.properties.add(prop);
    const mape = Number(r[k.forecastError]);
    if (Number.isFinite(mape) && (p.mape == null || mape > p.mape)) p.mape = mape; // worst location
    by.set(key, p);
  }
  return new Map([...by].map(([key, p]) => [key, {
    forecast_algorithm: [...p.algorithms].join(' / ').slice(0, 120) || null,
    ts_property: [...p.properties].join(' / ').slice(0, 160) || null,
    forecast_mape: p.mape == null ? null : round(p.mape),
  }]));
}

/**
 * Why IBP picked a forecast algorithm: the pattern of one product's weekly sales history per customer, read from IBP
 * (forecast version, default the Base Version) for the 156 weeks before this week. Per customer (summed over locations):
 * weeks since the first sale, share of weeks without sales, average gap between sales (ADI), variability of the weeks
 * with sales (CV²), trend, match with the same weeks a year earlier (52-week lag), weeks with outlier correction and the
 * ex-post forecast error recomputed by week. Only IBP data and figures computed from it.
 * Returns [{ customer, weeks, from, salesWeeks, zeroPct, adi, cv2, trendPctPerYear, yearMatch, outlierWeeks, expostMapePct, last }].
 */
async function forecastHistory(pa, product, customers = []) {
  const t = ts();
  const k = { actuals: 'ACTUALSQTY', corrected: 'ZACTUALSQTYOUTLIERCORRECTED', expost: 'STATISTICALEXPOSTFORECASTQTY', ...(t.historyKeyFigures || {}) };
  const period = t.period || 'PERIODID4_TSTAMP';
  const to = monday(new Date().toISOString().slice(0, 10)); // complete weeks only
  const from = addDays(to, -7 * 156);
  const cust = customers.filter(Boolean);
  const filter = `PRDID eq '${esc(product)}'` + (cust.length ? ` and (${cust.map((c) => `CUSTID eq '${esc(c)}'`).join(' or ')})` : '');
  const opts = { version: t.forecastVersion || '__BASELINE', from, to, filter };
  // the outlier-corrected history is a custom key figure: without it the read is repeated with the standard ones
  const rows = await get(query(pa, `CUSTID,${k.actuals},${k.corrected},${k.expost}`, opts))
    .catch(() => get(query(pa, `CUSTID,${k.actuals},${k.expost}`, opts)));
  const byCust = new Map(); // customer -> week -> { a, c, x }
  for (const r of rows) {
    const weeks = byCust.get(r.CUSTID || '') || byCust.set(r.CUSTID || '', new Map()).get(r.CUSTID || '');
    const w = monday(localDay(r[period]));
    const o = weeks.get(w) || weeks.set(w, { a: 0, c: 0, x: 0, hasC: false }).get(w);
    o.a += Number(r[k.actuals] || 0);
    o.x += Number(r[k.expost] || 0);
    if (r[k.corrected] != null && r[k.corrected] !== '') { o.c += Number(r[k.corrected]); o.hasC = true; }
  }
  const out = [];
  for (const [customer, weeks] of byCust) {
    const all = [];
    for (let w = from; w < to; w = addDays(w, 7)) all.push({ week: w, ...(weeks.get(w) || { a: 0, c: 0, x: 0, hasC: false }) });
    const first = all.findIndex((o) => o.a > 0);
    if (first < 0) { out.push({ customer, weeks: 0, salesWeeks: 0 }); continue; }
    const h = all.slice(first), a = h.map((o) => o.a), n = a.length;
    const nz = a.filter((v) => v > 0);
    const mean = a.reduce((s, v) => s + v, 0) / n;
    const nzMean = nz.reduce((s, v) => s + v, 0) / nz.length;
    const cv2 = nz.length > 1 ? nz.reduce((s, v) => s + (v - nzMean) ** 2, 0) / (nz.length - 1) / nzMean ** 2 : null;
    const xm = (n - 1) / 2;
    const slope = n > 2 ? a.reduce((s, v, i) => s + (i - xm) * (v - mean), 0) / a.reduce((s, _, i) => s + (i - xm) ** 2, 0) : 0;
    let yearMatch = null; // correlation of each week with the same week a year earlier: needs two years of history
    if (n >= 104) {
      let num = 0, d1 = 0, d2 = 0;
      for (let i = 52; i < n; i++) { num += (a[i] - mean) * (a[i - 52] - mean); d1 += (a[i] - mean) ** 2; d2 += (a[i - 52] - mean) ** 2; }
      yearMatch = d1 && d2 ? num / Math.sqrt(d1 * d2) : null;
    }
    const err = h.filter((o) => o.a > 0 && o.x > 0);
    out.push({
      customer, weeks: n, from: h[0].week, salesWeeks: nz.length,
      zeroPct: Math.round((100 * (n - nz.length)) / n),
      adi: round(n / nz.length), cv2: cv2 == null ? null : round(cv2),
      trendPctPerYear: mean ? Math.round((100 * slope * 52) / mean) : 0,
      yearMatch: yearMatch == null ? null : round(yearMatch),
      outlierWeeks: h.some((o) => o.hasC) ? h.filter((o) => o.hasC && Math.abs(o.c - o.a) > 0.5).length : null,
      expostMapePct: err.length ? Math.round((1000 * err.reduce((s, o) => s + Math.abs(o.a - o.x) / o.a, 0)) / err.length) / 10 : null,
      last: a.slice(-8).map((v) => Math.round(v)),
    });
  }
  return out.sort((x, y) => y.salesWeeks - x.salesWeeks);
}

/**
 * Which products load which resource, and by how much per unit: production resources (SBPPRODUCTIONRESOURCE: source →
 * resource, CAPACONSUMPTION per unit) joined with production sources (SBPSOURCEPRODUCTION: source → product, location).
 * Usage per week = Σ product PRODUCTION × consumption (matches PCAPAUSAGE). Returns [{ resource, product, location, perUnit }].
 */
async function productionResources(pa) {
  const base = cfg().masterDataPath || '/sap/opu/odata/IBP/MASTER_DATA_API_SRV';
  const f = encodeURIComponent(`PlanningAreaID eq '${esc(pa)}'`);
  const [res, src] = await Promise.all([
    get(`${base}/SBPPRODUCTIONRESOURCE?$select=SOURCEID,RESID,CAPACONSUMPTION&$filter=${f}&$format=json`),
    get(`${base}/SBPSOURCEPRODUCTION?$select=SOURCEID,PRDID,LOCID&$filter=${f}&$format=json`),
  ]);
  const bySource = Object.fromEntries(src.map((s) => [s.SOURCEID, s]));
  return res.filter((x) => bySource[x.SOURCEID] && Number(x.CAPACONSUMPTION) > 0)
    .map((x) => ({ resource: x.RESID, product: bySource[x.SOURCEID].PRDID, location: bySource[x.SOURCEID].LOCID, perUnit: Number(x.CAPACONSUMPTION) }));
}

/** read one run from IBP and compute it; returns commit(), which stores it as a run of the app */
/** end of the horizon (exclusive): the Monday after the week of timeSeries.toDate (2028-06-18, CW24 -> 2028-06-19), else weeksAhead weeks */
function horizonEnd(t, from) {
  return t.toDate ? addDays(monday(t.toDate), 7) : addDays(from, 7 * (t.weeksAhead ?? 26));
}

/**
 * Capacity usage per resource over the horizon in the version itself (no scenario): the load that is there anyway, from
 * planning outside the runs. A run's resources are those whose usage in its scenario differs from this.
 */
async function baseCapacityUsage(pa) {
  const t = ts();
  const k = { ...KF, ...(t.keyFigures || {}) };
  const from = horizonStart(t);
  const rows = await get(query(pa, `RESID,LOCID,${k.capacity},${k.capacityUsage}`, { version: '__BASELINE', from, to: horizonEnd(t, from) }));
  const by = new Map();
  for (const x of rows) by.set(x.RESID, (by.get(x.RESID) || 0) + Number(x[k.capacityUsage] || 0));
  return by;
}

async function loadRun(pa, r, forecast = new Map(), baseUsage = null, prodRes = [], incomplete = false) {
  const t = ts();
  const k = { ...KF, ...(t.keyFigures || {}) };
  const period = t.period || 'PERIODID4_TSTAMP';
  const scenario = `${pa}_${r.code}`.slice(0, 30);
  // read from the run's planning start (the week the job ran in), not before: weeks already over when it ran cannot get
  // supply from it, so their demand would count as not covered even in the infinite run
  const runWeek = r.startedAt || r.finishedAt ? monday(localDay(r.startedAt || r.finishedAt)) : null;
  const from = runWeek && runWeek > horizonStart(t) ? runWeek : horizonStart(t);
  const to = horizonEnd(t, from);
  const opt = { version: r.version, simulation: r.simulation, from, to };
  const unit = t.filterByPlanningUnit !== false ? r.planningUnit : null;
  const [demRead, stockRead, capAll] = await Promise.all([
    get(query(pa, `PRDID,CUSTID,${k.demand},${k.covered}`, opt)),
    get(query(pa, `PRDID,LOCID,${k.production},${k.receipts},${k.dependentDemand},${k.projectedStock},${k.safetyStock}`,
      { ...opt, filter: unit && `PLUNITID eq '${esc(unit)}'` })),
    get(query(pa, `RESID,LOCID,${k.capacity},${k.capacityUsage}`, opt)),
  ]);
  // test / template products (products.js: IBP…, 0000…, VEH…, SBP…) are left out of demand, stock and the capacity trace
  const demAll = demRead.filter((x) => !excludedProduct(x.PRDID)), stock = stockRead.filter((x) => !excludedProduct(x.PRDID));
  // only what the run planned: products and locations of its planning unit
  const products = new Set(stock.map((x) => x.PRDID));
  const locations = new Set(stock.map((x) => x.LOCID));
  const dem = unit ? demAll.filter((x) => products.has(x.PRDID)) : demAll;
  // capacity: resources at the planning unit's locations whose usage the run changed (same usage as in the version
  // without the scenario = loaded by planning outside the run, e.g. RE01/RE02 at 2000 in SBPDEMO)
  const runUsage = new Map();
  for (const x of capAll) runUsage.set(x.RESID, (runUsage.get(x.RESID) || 0) + Number(x[k.capacityUsage] || 0));
  const changedByRun = (res) => !baseUsage || Math.abs((runUsage.get(res) || 0) - (baseUsage.get(res) || 0)) > 1e-6;
  const cap = capAll.filter((x) => (!unit || locations.has(x.LOCID)) && changedByRun(x.RESID));
  if (unit) LOG.info(`${scenario}: planning unit ${unit}: ${products.size} products at ${locations.size} locations; demand of ${new Set(demAll.map((x) => x.PRDID)).size - new Set(dem.map((x) => x.PRDID)).size} other products left out`);
  const W = (d) => weekOf(d, from);
  const week = (row) => monday(localDay(row[period]));
  const num = (x) => Number(x || 0);

  // demand coverage per product × customer × week, and per product × customer over the horizon
  const coverage = dem.filter((x) => num(x[k.demand]) || num(x[k.covered])).map((x) => {
    const demand = num(x[k.demand]), covered = Math.min(num(x[k.covered]), demand || num(x[k.covered]));
    return { scenario, product: x.PRDID, customer: x.CUSTID || '', week_date: week(x), week: W(week(x)),
      demand_qty: round(demand), covered_qty: round(covered), uncovered_qty: round(Math.max(0, demand - covered)) };
  });
  const gapMap = new Map();
  for (const c of coverage) {
    const g = gapMap.get(`${c.product}|${c.customer}`) || { scenario, product: c.product, customer: c.customer, demand_qty: 0, covered_qty: 0, uncovered_qty: 0, weeks_short: 0, first_short_week_date: null };
    g.demand_qty += c.demand_qty; g.covered_qty += c.covered_qty; g.uncovered_qty += c.uncovered_qty;
    if (c.uncovered_qty > 0) {
      g.weeks_short += 1;
      if (!g.first_short_week_date || c.week_date < g.first_short_week_date) g.first_short_week_date = c.week_date;
    }
    gapMap.set(`${c.product}|${c.customer}`, g);
  }
  const gaps = [...gapMap.values()].map((g) => ({ ...g, demand_qty: round(g.demand_qty), covered_qty: round(g.covered_qty), uncovered_qty: round(g.uncovered_qty),
    coverage_pct: g.demand_qty ? Math.round((1000 * g.covered_qty) / g.demand_qty) / 10 : 100,
    ...(forecast.get(`${g.product}|${g.customer}`) || {}) }));

  // supply and stock per product × location × week (projected stock against safety stock)
  const stockRows = [];
  const byPl = {};
  stock.filter((x) => [k.production, k.receipts, k.dependentDemand, k.projectedStock, k.safetyStock].some((f) => num(x[f])))
    .forEach((x) => (byPl[`${x.PRDID}|${x.LOCID}`] ||= []).push(x));
  for (const rows of Object.values(byPl)) {
    let cr = 0, cs = 0;
    for (const x of rows.sort((a, b) => week(a).localeCompare(week(b)))) {
      const req = num(x[k.dependentDemand]), sup = num(x[k.receipts]) || num(x[k.production]);
      cr += req; cs += sup;
      const projected = num(x[k.projectedStock]), safety = num(x[k.safetyStock]);
      stockRows.push({ scenario, product: x.PRDID, location: x.LOCID || '', week_date: week(x), week: W(week(x)), bom_level: null, supplier: null,
        requirement_qty: round(req), supply_qty: round(sup), cum_requirement: round(cr), cum_supply: round(cs),
        projected_balance: round(projected), safety_stock: round(safety), shortage_flag: projected < 0 || (safety > 0 && projected < safety) });
    }
  }

  // capacity per resource × week, load = usage / supply; SBPDEMO keeps capacity in seconds (timeSeries.capacitySecondsPerUnit,
  // 1 = seconds): stored as hours like the order-based work centers; 0 keeps IBP's capacity units (unit CAP)
  const secs = Number(t.capacitySecondsPerUnit ?? 1);
  const toH = (v) => (secs ? (v * secs) / 3600 : v);
  const capMap = new Map();
  for (const x of cap) {
    const key = `${x.RESID}|${week(x)}`;
    const c = capMap.get(key) || { scenario, resource: x.RESID, location: x.LOCID || null, week_date: week(x), week: W(week(x)), a: 0, u: 0 };
    c.a += num(x[k.capacity]); c.u += num(x[k.capacityUsage]);
    capMap.set(key, c);
  }
  const capacityRows = [...capMap.values()].filter((c) => c.a || c.u).map(({ a, u, ...c }) => ({
    ...c, unit: secs ? 'H' : 'CAP', available_hours: round(toH(a)), constrained_load_hours: round(toH(u)), unconstrained_load_hours: round(toH(u)),
    utilization_pct: a ? Math.round((1000 * u) / a) / 10 : 0, overload_hours: round(toH(Math.max(0, u - a))),
  }));

  // capacity trace: products produced on each resource that reaches capacityTrace.minUtilizationPct in some week
  const minPct = Number(cfg().capacityTrace?.minUtilizationPct ?? 95);
  const tracedRes = new Set(capacityRows.filter((x) => x.utilization_pct >= minPct).map((x) => x.resource));
  const producedAt = new Map(); // product|location|week -> production
  for (const x of stock) { const q = num(x[k.production]); if (q) producedAt.set(`${x.PRDID}|${x.LOCID}|${week(x)}`, (producedAt.get(`${x.PRDID}|${x.LOCID}|${week(x)}`) || 0) + q); }
  const driverRows = [];
  for (const cr of capacityRows.filter((x) => tracedRes.has(x.resource))) {
    for (const pr of prodRes.filter((p) => p.resource === cr.resource)) {
      const q = producedAt.get(`${pr.product}|${pr.location}|${cr.week_date}`) || 0;
      if (!q) continue;
      driverRows.push({ scenario, resource: cr.resource, week: cr.week, week_date: cr.week_date, driver_id: pr.product, kind: 'PRODUCT',
        product: pr.product, location: pr.location, units: round(q), hours: round(toH(q * pr.perUnit)),
        seconds_per_unit: secs ? round(pr.perUnit * secs) : null }); // time per unit on the resource (as the order-based trace)
    }
  }

  const demand = gaps.reduce((s, g) => s + g.demand_qty, 0), covered = gaps.reduce((s, g) => s + g.covered_qty, 0);
  const withDemand = gaps.filter((g) => g.demand_qty > 0);
  const kpis = {
    scenario, orders: withDemand.length, order_qty: round(demand), on_time_qty: round(covered), late_qty: 0,
    unconfirmed_qty: round(demand - covered), revenue_at_risk_usd: 0,
    on_time_fill_rate_pct: demand ? Math.round((10000 * covered) / demand) / 100 : 0,
    orders_on_time_pct: withDemand.length ? Math.round((10000 * withDemand.filter((g) => g.uncovered_qty <= 0).length) / withDemand.length) / 100 : 0,
  };

  const E = cds.entities('hx.ibp.explain');
  const ref = (t.runs || []).find((x) => x.reference);
  const refId = ref ? `${pa}_${ref.code}`.slice(0, 30) : null;
  // reading and computing ends here; the caller writes the runs one after another, the reference run first, so the
  // others find it as their baseline
  return async function commit() {
  await cds.tx(async (tx) => {
    for (const [entity, rows] of [[E.DemandCoverage, coverage], [E.CoverageGaps, gaps], [E.ComponentShortages, stockRows], [E.CapacityLoad, capacityRows], [E.CapacityDrivers, driverRows]]) {
      await tx.run(DELETE.from(entity).where({ scenario }));
      await insertInBatches(tx, entity, rows);
    }
    for (const entity of [E.OrderFulfillment, E.Pegging, E.ConstraintEvents]) await tx.run(DELETE.from(entity).where({ scenario }));
    await tx.run(DELETE.from(E.ScenarioKPIs).where({ scenario }));
    await tx.run(INSERT.into(E.ScenarioKPIs).entries(kpis));
    // other runs are compared with the reference run (e.g. the infinite heuristic) when it is loaded
    const baseline = !refId || refId === scenario || !(await tx.run(SELECT.one.from(E.Scenarios).columns('ID').where({ ID: refId }))) ? scenario : refId;
    await tx.run(DELETE.from(E.Scenarios).where({ ID: scenario }));
    await tx.run(INSERT.into(E.Scenarios).entries({
      // 0: incomplete (a shared read failed, or no capacity): loaded again on the next open
      ID: scenario, name: r.label, baseline, planning_area: pa, plan_type: 'TS', load_version: incomplete || !capacityRows.length ? 0 : TS_LOAD_VERSION,
      run_job: r.jobText, run_finished_at: r.finishedAt, version_id: r.version,
      version_name: r.version === '__BASELINE' ? 'Base Version' : r.version, simulation: r.simulation, scenario_name: r.scenarioName,
      description: (`Time-series supply run ${r.jobText} (${r.label}) in ${r.scenarioName ? `scenario ${r.scenarioName}` : r.simulation ? `simulation ${r.simulation}` : 'the version'} ` +
        `on ${r.version === '__BASELINE' ? 'the Base Version' : r.version}${r.planningUnit ? `, planning unit ${r.planningUnit}` : ''}, finished ${String(r.finishedAt).slice(0, 16).replace('T', ' ')} UTC. ` +
        `Weekly from ${from} to ${addDays(to, -1)} (${Math.round((Date.parse(to) - Date.parse(from)) / 6048e5)} weeks), quantities in ${t.uom || 'EA'}: consensus demand vs constrained demand per product and customer, ` +
        'projected stock vs safety stock per product and location, capacity usage vs supply per resource (hours).' +
        (unit ? ` Only planning unit ${unit}: its products and locations; other products' demand is left out.` : '')).slice(0, 1000),
    }));
    await tx.run(INSERT.into(E.PlanRuns).entries({
      scenario, planning_area: pa, run_type: `TS_${r.code}`.slice(0, 20), source: 'IBP', status: 'SYNCED',
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      note: `${coverage.length} demand rows, ${stockRows.length} stock rows, ${capacityRows.length} capacity rows`.slice(0, 500),
    }));
  });
  LOG.info(`synced ${scenario} (${r.label}): ${coverage.length} demand, ${stockRows.length} stock, ${capacityRows.length} capacity rows; coverage ${kpis.on_time_fill_rate_pct}%`);
  return { code: r.code, label: r.label, scenario, loaded: true, jobText: r.jobText, simulation: r.simulation, scenarioName: r.scenarioName,
    finishedAt: r.finishedAt, coveragePct: kpis.on_time_fill_rate_pct };
  };
}

/** Load the configured time-series runs (all, or one by code) of a planning area from IBP; the reference run first */
async function syncTimeSeriesFromIBP(args = {}) {
  const mem = memlog.start(`${args.planningArea || ts().planningArea} time series`);
  try {
    return await loadTimeSeries(args, mem);
  } finally {
    mem.end();
  }
}

async function loadTimeSeries({ planningArea, run: only } = {}, mem) {
  const t = ts();
  const pa = planningArea || t.planningArea;
  const E = cds.entities('hx.ibp.explain');
  // which run each operator ran last, compared with what is stored: only new runs are read from IBP
  const { runs: found, scenarios } = await findRuns(pa);
  const runs = found.filter((r) => !only || r.code === only).sort((a, b) => (b.reference ? 1 : 0) - (a.reference ? 1 : 0));
  const stored = new Map((await dbRead(SELECT.from(E.Scenarios).where({ planning_area: pa, plan_type: 'TS' }))).map((s) => [s.ID, s]));
  const idOf = (r) => `${pa}_${r.code}`.slice(0, 30);
  const plan = runs.map((r) => ({ r, stored: stored.get(idOf(r)), ...tsDecision(stored.get(idOf(r)), r, scenarios) }));
  mem.step('runs checked', plan.map((p) => `${p.r.code} ${p.action}`).join(', '));
  LOG.info(`${pa} runs: ${plan.map((p) => `${p.r.code} ${p.action}${p.reason ? ` (${p.reason})` : ''}`).join(', ')}`);
  const toLoad = plan.some((p) => p.action === 'load');
  // what all runs to be loaded share, read at the same time — forecast profile (from the forecast version), capacity
  // usage outside the runs, production resources (all optional); not read when no run is new
  let incomplete = false;
  const [forecast, baseUsage, prodRes] = !toLoad ? [new Map(), null, []] : await Promise.all([
    forecastProfiles(pa).catch((e) => {
      incomplete = true;
      LOG.warn(`forecast algorithm / time-series property not read (${e.cause?.response?.status ?? e.message})`);
      return new Map();
    }),
    baseCapacityUsage(pa).catch((e) => {
      incomplete = true;
      LOG.warn(`capacity usage outside the runs not read (${e.cause?.response?.status ?? e.message}); all loaded resources kept`);
      return null;
    }),
    productionResources(pa).catch((e) => {
      incomplete = true;
      LOG.warn(`production resources not read (${e.cause?.response?.status ?? e.message}); no product breakdown of capacity`);
      return [];
    }),
  ]);
  if (toLoad) mem.step('shared data read', `${forecast.size} forecast profiles, ${prodRes.length} production resources`);
  // the new runs' scenarios are read and computed at the same time, then written one after another (reference run first)
  const commits = await Promise.all(plan.map((p) => (p.action === 'load' ? loadRun(pa, p.r, forecast, baseUsage, prodRes, incomplete) : null)));
  mem.step('scenarios read and computed');
  const results = [];
  for (const [i, { r, action, reason, stored: s }] of plan.entries()) {
    if (action === 'keep') { // same run as stored (or no run found): the stored data, nothing read from IBP
      const k = await dbRead(SELECT.one.from(E.ScenarioKPIs).columns('on_time_fill_rate_pct').where({ scenario: s.ID }));
      results.push({ code: r.code, label: r.label, scenario: s.ID, loaded: true, fromStore: true, reason, jobText: s.run_job,
        simulation: s.simulation, scenarioName: s.scenario_name, finishedAt: s.run_finished_at, coveragePct: k?.on_time_fill_rate_pct ?? null });
      continue;
    }
    if (action === 'remove') {
      await deleteRun(s.ID);
      results.push({ code: r.code, label: r.label, scenario: null, loaded: false, jobText: r.jobText, reason: 'its scenario no longer exists in IBP; removed from the app' });
      continue;
    }
    if (action === 'none') {
      results.push({ code: r.code, label: r.label, scenario: null, loaded: false, jobText: r.jobText,
        reason: r.tried ? 'its latest runs are in scenarios the API user cannot read (share them with the arrangement\'s business user)' : 'no finished run found' });
      continue;
    }
    results.push(await commits[i]());
    mem.step(`written ${r.code}`);
  }
  return { planningArea: pa, runs: results };
}

/** the horizon the time-series runs are read for: first and last day, with ISO calendar weeks (e.g. CW46 2026 – CW24 2028) */
function planningHorizon() {
  const t = ts();
  const from = horizonStart(t);
  const last = addDays(horizonEnd(t, from), -1);
  const cw = (d) => { // ISO week and its year
    const x = new Date(`${d}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7)); // Thursday of that week decides the year
    const jan4 = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
    return `CW${1 + Math.round(((x - jan4) / 864e5 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7)} ${x.getUTCFullYear()}`;
  };
  return { from, to: last, label: `${from} to ${last} (${cw(from)} – ${cw(last)})` };
}

module.exports = { syncTimeSeriesFromIBP, findRuns, scenarioFor, tsDecision, planningHorizon, forecastHistory };
