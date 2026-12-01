'use strict';
/**
 * Integration with SAP IBP.
 *
 * Two patterns are supported:
 *  A) PULL  - syncFromIBP: read time-series key figures from the IBP planning-data OData API
 *             through a BTP destination ("IBP", Basic or OAuth2 communication user from the
 *             IBP communication arrangement for planning data).
 *  B) PUSH  - ingestPlanRun: an SAP Integration Suite iFlow (or CI-DS task) posts results of an
 *             OBP / TS planning run (orders, pegging, constraints) as JSON after the job finishes.
 *
 * Attribute and key-figure IDs differ per planning area and release, so they are
 * configured in package.json -> cds.requires.ibp.mapping. Verify them against your
 * planning area configuration before connecting.
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');
const { buildPegging, balanceSeries, weekOf, monday } = require('./ibp-pegging');
const { excludedProduct } = require('./products');
const { detailedPeggingFromIBP, fromIbpPegging } = require('./ibp-detailed-pegging');
const noZerosOf = (v) => String(v ?? '').replace(/^0+/, '');
const memlog = require('./memlog');

function cfg() {
  return cds.env.requires.ibp || {};
}

const PAGE_SIZE = 1000; // IBP's OData V4 APIs return 100 rows per page unless $top asks for more
// pages of one collection read at the same time (cds.requires.ibp.parallelPages): 2 keeps the memory of a load low
// on BTP (4 crashed the app there together with other loads); 1 = one after another
const PARALLEL_PAGES = () => Math.max(1, Number(cfg().parallelPages) || 2);

/**
 * GET all rows of an OData V2 or V4 collection. OData V4 (IBP order APIs): pages of PAGE_SIZE rows via $top/$skip,
 * PARALLEL_PAGES at a time (one request per 100 rows, one after another, made a load take minutes). The pages must
 * add up to IBP's $count without duplicates, else the collection is read again page by page.
 * OData V2 and paths with their own $top: following server-side paging (d.__next / @odata.nextLink).
 */
async function get(path, destinationName = cfg().destination || 'IBPExternal') {
  if (path.includes('/odata4/') && !/[?&]\$(top|skip)=/.test(path)) {
    const rows = await getPaged(path, destinationName);
    if (rows) return rows;
  }
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const rows = [];
  for (let url = path; url; ) {
    const res = await executeHttpRequest(
      { destinationName },
      { method: 'get', url, headers: { Accept: 'application/json' } }
    );
    rows.push(...(res.data?.d?.results || res.data?.value || []));
    // V4: @odata.nextLink relative to the collection URL; V2: d.__next absolute
    const next = res.data?.['@odata.nextLink'] || res.data?.d?.__next;
    const u = next && new URL(next, 'http://ibp' + url);
    url = u && u.pathname + u.search;
  }
  return rows;
}

async function getPaged(path, destinationName) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const read = async (url) => (await executeHttpRequest({ destinationName }, { method: 'get', url, headers: { Accept: 'application/json' } })).data || {};
  const sep = path.includes('?') ? '&' : '?';
  // rows with expanded items (e.g. sales orders with schedule lines and confirmations) are heavy: smaller pages
  const want = /[?&]\$expand=/.test(path) ? PAGE_SIZE / 4 : PAGE_SIZE;
  const first = await read(`${path}${sep}$count=true&$top=${want}&$skip=0`);
  const total = Number(first['@odata.count']);
  const firstRows = first.value || [];
  if (!Number.isFinite(total)) return null; // no count: read page by page
  // the server may return fewer rows per page than asked for: then page by that size
  const size = firstRows.length < want && firstRows.length < total ? firstRows.length : want;
  if (!size) return firstRows;
  const skips = [];
  for (let s = size; s < total; s += size) skips.push(s);
  const pages = new Array(skips.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL_PAGES(), skips.length) }, async () => {
    while (next < skips.length) {
      const n = next++;
      pages[n] = (await read(`${path}${sep}$top=${size}&$skip=${skips[n]}`)).value || [];
    }
  }));
  const rows = firstRows.concat(...pages);
  if (rows.length !== total || new Set(rows.map((r) => JSON.stringify(r))).size !== rows.length) {
    LOG.warn(`paged read of ${path.split('?')[0].split('/').pop()} gave ${rows.length} rows for a count of ${total}; reading it again page by page`);
    return null;
  }
  return rows;
}

/** Week index relative to plan start (Monday) */
function weekIndex(ts, start) {
  const t = typeof ts === 'string' && ts.startsWith('/Date(') ? Number(ts.slice(6, -2)) : Date.parse(ts);
  return Math.floor((t - Date.parse(start)) / (7 * 864e5));
}

async function syncFromIBP({ scenario, planningArea, versionId }) {
  const c = cfg();
  const m = c.mapping || {};
  const pa = planningArea || c.planningArea;
  const base = c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV';
  const entitySet = m.entitySet || pa;
  const start = c.planStart || '2026-10-12';
  const vFilter = versionId ? ` and ${m.version || 'VERSIONID'} eq '${versionId}'` : '';
  const { ComponentShortages, CapacityLoad, PlanRuns } = cds.entities('hx.ibp.explain');

  // 1) Component projected balance (product-location-week)
  const kfC = m.component || {};
  const selC = [m.product, m.location, m.period, kfC.requirement, kfC.supply, kfC.projectedStock].join(',');
  const comp = await get(`${base}/${entitySet}?$select=${selC}&$filter=${m.period} ge datetime'${start}T00:00:00'${vFilter}&$format=json`);
  const compRows = comp.map((r) => ({
    scenario, product: r[m.product], location: r[m.location], week: weekIndex(r[m.period], start),
    requirement_qty: Number(r[kfC.requirement] || 0), supply_qty: Number(r[kfC.supply] || 0),
    projected_balance: Number(r[kfC.projectedStock] || 0), shortage_flag: Number(r[kfC.projectedStock] || 0) < 0,
  }));

  // 2) Resource capacity supply vs consumption (resource-location-week)
  const kfR = m.resource || {};
  const selR = [m.resourceId, m.location, m.period, kfR.capacity, kfR.load, kfR.unconstrainedLoad].join(',');
  const res = await get(`${base}/${entitySet}?$select=${selR}&$filter=${m.period} ge datetime'${start}T00:00:00'${vFilter}&$format=json`);
  const capRows = res.map((r) => {
    const avail = Number(r[kfR.capacity] || 0), load = Number(r[kfR.load] || 0), unc = Number(r[kfR.unconstrainedLoad] || load);
    return {
      scenario, resource: r[m.resourceId], location: r[m.location], week: weekIndex(r[m.period], start),
      available_hours: avail, constrained_load_hours: load, unconstrained_load_hours: unc,
      utilization_pct: avail ? Math.round((1000 * load) / avail) / 10 : 0, overload_hours: Math.max(0, unc - avail),
    };
  });

  await cds.tx(async (tx) => {
    await tx.run(DELETE.from(ComponentShortages).where({ scenario }));
    await tx.run(DELETE.from(CapacityLoad).where({ scenario }));
    if (compRows.length) await tx.run(INSERT.into(ComponentShortages).entries(withCumulatives(compRows)));
    if (capRows.length) await tx.run(INSERT.into(CapacityLoad).entries(capRows));
    await tx.run(INSERT.into(PlanRuns).entries({
      scenario, planning_area: pa, run_type: 'TS', source: 'IBP', status: 'SYNCED',
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      note: `${compRows.length} component rows, ${capRows.length} resource rows`,
    }));
  });
  LOG.info(`synced ${scenario}: ${compRows.length} component / ${capRows.length} capacity rows`);
  return `Synced ${compRows.length} component and ${capRows.length} capacity rows for ${scenario}`;
}

function withCumulatives(rows) {
  const g = {};
  rows.sort((a, b) => a.week - b.week).forEach((r) => (g[`${r.product}|${r.location}`] ||= []).push(r));
  for (const list of Object.values(g)) {
    let cr = 0, cs = 0;
    for (const r of list) {
      cr += r.requirement_qty; cs += r.supply_qty;
      Object.assign(r, { cum_requirement: cr, cum_supply: cs });
    }
  }
  return rows;
}

/**
 * Payload contract for pushed OBP / TS results (JSON string):
 * { orders:[OrderFulfillment], events:[ConstraintEvents], pegging:[Pegging],
 *   shortages:[ComponentShortages], capacity:[CapacityLoad], changes:[ScenarioChanges], kpis:{ScenarioKPIs} }
 * Field names = entity element names in db/schema.cds. Missing arrays are left untouched.
 */
async function ingestPlanRun({ run, payload }) {
  const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const scenario = run.scenario;
  const E = cds.entities('hx.ibp.explain');
  const sets = [
    ['orders', E.OrderFulfillment], ['events', E.ConstraintEvents], ['pegging', E.Pegging],
    ['shortages', E.ComponentShortages], ['capacity', E.CapacityLoad], ['changes', E.ScenarioChanges],
  ];
  const counts = {};
  await cds.tx(async (tx) => {
    for (const [key, entity] of sets) {
      if (!Array.isArray(data[key])) continue;
      await tx.run(DELETE.from(entity).where({ scenario }));
      if (data[key].length) await tx.run(INSERT.into(entity).entries(data[key].map((r) => ({ ...r, scenario }))));
      counts[key] = data[key].length;
    }
    if (data.kpis) {
      await tx.run(DELETE.from(E.ScenarioKPIs).where({ scenario }));
      await tx.run(INSERT.into(E.ScenarioKPIs).entries({ ...data.kpis, scenario }));
    }
    if (!(await tx.run(SELECT.one.from(E.Scenarios).where({ ID: scenario })))) {
      await tx.run(INSERT.into(E.Scenarios).entries({
        ID: scenario, name: scenario, description: 'Ingested planning run', planning_area: run.planningArea,
      }));
    }
    await tx.run(INSERT.into(E.PlanRuns).entries({
      scenario, planning_area: run.planningArea, run_type: run.runType, source: 'CPI', status: 'INGESTED',
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(), note: JSON.stringify(counts),
    }));
  });
  return `Ingested ${scenario}: ${JSON.stringify(counts)}`;
}

/** Scenarios defined in IBP (OData V4 API_SCENARIO), optionally for one planning area */
async function ibpScenarios({ planningArea } = {}) {
  const base = cfg().scenarioPath || '/sap/opu/odata4/ibp/api_scenario/srvd_a2x/ibp/api_scenario/0001';
  const select = 'IBPScenarioID,IBPScenarioName,IBPScenarioDescription,PlanningAreaID,ScenarioState,OwnerUserID,LastModifiedOn';
  const filter = planningArea ? `&$filter=PlanningAreaID eq '${String(planningArea).replace(/'/g, "''")}'` : '';
  const rows = await get(`${base}/Scenario?$select=${select}${filter}&$orderby=IBPScenarioName`);
  return rows.map((r) => ({
    ID: r.IBPScenarioID, name: r.IBPScenarioName, description: r.IBPScenarioDescription,
    planningArea: r.PlanningAreaID, state: r.ScenarioState, owner: r.OwnerUserID, lastModifiedOn: r.LastModifiedOn,
  }));
}

const day = (ts) => String(ts).slice(0, 10);
/**
 * IBP returns timestamps in UTC; a date at the plant is midnight in its time zone, e.g. 2026-02-19T23:00:00Z = 20 Feb in
 * Europe/Berlin. Dates are taken in the planning time zone (cds.requires.ibp.timeZone) so they match IBP and S/4.
 */
// one formatter per time zone, reused: a new Intl.DateTimeFormat per date (~100,000 per load) held ~1 GB of native
// (ICU) memory and crashed the app on BTP (out of memory)
const dayFormats = new Map();
const dayFormat = (tz) => {
  if (!dayFormats.has(tz)) dayFormats.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz })); // YYYY-MM-DD
  return dayFormats.get(tz);
};
const localDay = (ts) => {
  if (!ts) return null;
  const d = new Date(typeof ts === 'string' && ts.startsWith('/Date(') ? Number(/-?\d+/.exec(ts)[0]) : ts);
  if (Number.isNaN(d.getTime())) return day(ts);
  return dayFormat(cfg().timeZone || 'Europe/Berlin').format(d);
};
const delayWeeks = (from, to) => Math.max(0, Math.ceil((Date.parse(day(to)) - Date.parse(day(from))) / (7 * 864e5)));

/**
 * Lateness of one sales order item: confirmations are allocated in date order (FIFO) to the requested
 * schedule lines; a confirmation on or before the requested date is on time, after it late.
 */
function fulfil(demand, supply) {
  const need = demand.map((d) => ({ ...d, open: d.qty })).sort((a, b) => a.date.localeCompare(b.date));
  let onTime = 0, late = 0, maxDelay = 0;
  for (const s of [...supply].sort((a, b) => a.date.localeCompare(b.date))) {
    let left = s.qty;
    for (const d of need) {
      if (left <= 0) break;
      const q = Math.min(left, d.open);
      if (q <= 0) continue;
      d.open -= q; left -= q;
      if (day(s.date) <= day(d.date)) onTime += q;
      else { late += q; maxDelay = Math.max(maxDelay, delayWeeks(d.date, s.date)); }
    }
  }
  const total = need.reduce((t, d) => t + d.qty, 0);
  return { total, onTime, late, unconfirmed: Math.max(0, total - onTime - late), maxDelay };
}

/**
 * Pull order-based planning sales orders from IBP (API_SALES) into the app as one planning run:
 * OrderFulfillment rows with lateness + ScenarioKPIs. Confirmations come from IBP (IBPSlsDocConf); while the
 * OBP run has not produced any, the S/4 confirmations on the schedule lines (IBPSlsExtConfirmedQuantity) are used.
 */
/** load an order-based version; with MEMORY_LOG=true, memory per load step goes to the log (memlog.js) */
/**
 * a read in its own short transaction: a read in the request's transaction keeps a database connection until the request
 * ends, and the load's write transaction (cds.tx) then waits for it forever where there is only one (SQLite locally)
 */
const dbRead = (q) => cds.tx((tx) => tx.run(q));

/**
 * Version of what an order-based load stores: a stored run from an older version is loaded again once, even without a
 * new planning run (2: capacity drivers per order and component, with the order units they cover; 3: per sales order
 * and production order, with its goods receipt and ordered quantity; 4: with the time per unit; 5: with the exact rest
 * of each sales order per component; 6: status NOTPLANNED for sales orders not planned by IBP yet; 7: capacity trace
 * pegged like IBP's own pegging; 8: loads with a failed or empty read are marked incomplete (load_version 0) and loaded
 * again on the next open)
 */
const OBP_LOAD_VERSION = 13; // 9: planning start of the run (reference day); 10: capacity trace from IBP's detailed pegging; 11: pegging trace and gating factors from it; 12: "planned order" in stored cause texts, order attributes (delivery priority, sold-to, sales org, …); 13: supplier capacity trace (purchases per sales order), forecast fulfilment and forecast elements (stored sales orders are kept: lockToRun)

/** the app's run ID of an order-based version, e.g. OBP7F_BASELINE */
const obpScenarioId = (pa, version) => `${pa}_${String(version).replace(/^_+/, '')}`.slice(0, 30);

/** same IBP planning run as the stored one: same job text and finish time (and, when given, the same simulation) */
function sameRun(stored, jobText, finishedAt, simulation) {
  if (!stored || !jobText || !finishedAt) return false;
  return stored.run_job === jobText && Date.parse(stored.run_finished_at) === Date.parse(finishedAt) &&
    (simulation === undefined || String(stored.simulation ?? '') === String(simulation ?? ''));
}

/**
 * The planning run as IBP planned it: S/4 changes that reach IBP after the run (requested date, quantity, new or deleted
 * orders) show only after the next planning run.
 * - Reload of the same run (stored by an older app version, incomplete load): sales orders already stored keep their stored
 *   values, also when S/4 changed or deleted them since; only orders not stored yet come from IBP.
 * - Sales orders whose data changed in IBP after the run finished (IBPSlsStateRefDateTime) and that are not stored from
 *   this run are set aside (not in lists, KPIs or traces), like orders not planned yet. Their demand in the pegging is
 *   what the run confirmed for them, not their changed dates.
 * - The updatedWithinDays cutoff counts from the newest change up to the run, so later S/4 updates do not move it.
 * live: orders as read from IBP ({order_id, updated_at, not_planned, lines, conf, …}); storedRows: OrderFulfillment
 * rows of the same run, or null. Returns { all, orders, notPlanned, changed, excluded, cutoff } (all: every order the
 * pegging sees, orders: the ones shown).
 */
const ATTRIBUTE_FIELDS = ['sold_to', 'customer_group', 'sales_org', 'distr_channel', 'order_type', 'net_value', 'currency'];
const STORED_FIELDS = ['item', 'customer', 'priority', 'product', 'location', 'req_date', 'order_qty', 'uom', 'confirmed_on_time',
  'confirmed_late', 'unconfirmed', 'max_delay_weeks', 'status', 'schedule_lines', 'revenue_at_risk_usd', ...ATTRIBUTE_FIELDS];
/** IBP sales order field catalog → the order attributes the app stores (delivery priority as a number; empty = null) */
function orderAttributes(fc = {}) {
  const v = (x) => (x == null || x === '' ? null : String(x));
  return { priority: fc?.IBPSlsDeliveryPriority ? Number(fc.IBPSlsDeliveryPriority) || null : null,
    sold_to: v(fc?.IBPSlsSoldToParty), customer_group: v(fc?.IBPSlsCustomerGroup), sales_org: v(fc?.IBPSlsSalesOrg),
    distr_channel: v(fc?.IBPSlsDistributionChannel), order_type: v(fc?.IBPSlsDocumentTypeExt),
    net_value: fc?.IBPSlsNetValueAmount != null ? Number(fc.IBPSlsNetValueAmount) : null, currency: v(fc?.IBPSlsDocumentCurrency) };
}
function lockToRun(live, { runFinishedAt = null, storedRows = null, withinDays = 0 } = {}) {
  const runAt = runFinishedAt ? Date.parse(runFinishedAt) : null;
  const after = (o) => runAt != null && o.updated_at && Date.parse(o.updated_at) > runAt;
  const stored = new Map((storedRows || []).map((r) => [r.order_id, r]));
  const all = live.map((o) => {
    const s = stored.get(o.order_id);
    if (!s) return o;
    const same = s.req_date === o.req_date && Number(s.order_qty) === Number(o.order_qty);
    const kept = Object.fromEntries(STORED_FIELDS.map((k) => [k, s[k] ?? o[k] ?? null])); // not stored by an older load: from IBP
    return { ...o, ...kept, order_qty: Number(s.order_qty), confirmed_on_time: Number(s.confirmed_on_time), confirmed_late: Number(s.confirmed_late),
      unconfirmed: Number(s.unconfirmed), not_planned: false, kept: true,
      lines: same ? o.lines : s.req_date ? [{ date: s.req_date, qty: Number(s.order_qty), n: 1 }] : [] };
  });
  // stored from this run but no longer in IBP (deleted in S/4 since): kept as stored, without pegging
  const seen = new Set(live.map((o) => o.order_id));
  for (const s of storedRows || []) {
    if (seen.has(s.order_id)) continue;
    all.push({ scenario: s.scenario, order_id: s.order_id, ...Object.fromEntries(STORED_FIELDS.map((k) => [k, s[k] ?? null])),
      order_qty: Number(s.order_qty), confirmed_on_time: Number(s.confirmed_on_time), confirmed_late: Number(s.confirmed_late),
      unconfirmed: Number(s.unconfirmed), not_planned: false, kept: true, lines: [], updated_at: null });
  }
  // orders changed after the run: the run's confirmations stand for their demand in the pegging
  for (const o of all) if (!o.kept && after(o) && o.conf?.length) o.lines = o.conf.map((c, n) => ({ date: c.date, qty: c.qty, n: n + 1 }));
  const newest = all.map((o) => o.updated_at).filter((t) => t && !after({ updated_at: t })).sort().at(-1);
  const cutoff = withinDays && newest ? new Date(Date.parse(newest) - withinDays * 864e5).toISOString().slice(0, 10) : null;
  const inScope = (o) => o.kept || !cutoff || !o.updated_at || o.updated_at.slice(0, 10) >= cutoff;
  const excluded = all.filter((o) => !inScope(o)).length;
  const notPlanned = [], changed = [], orders = [];
  for (const o of all.filter(inScope)) {
    if (o.kept) orders.push(o);
    else if (o.not_planned) notPlanned.push(o.order_id.replace(/^0+/, ''));
    else if (after(o)) changed.push(o.order_id.replace(/^0+/, ''));
    else orders.push(o);
  }
  return { all, orders, notPlanned, changed, excluded, cutoff };
}

/**
 * What to do with a stored order-based version on open / refresh / reload:
 * - nothing stored → load;  version no longer in IBP (no sales orders, or no planning data: see hasPlanningData) → remove
 * - same planning run (job text + finish time, same simulation version) → keep the stored data
 * - no run job found for the version, or the job check failed → keep the stored data (nothing changes without a run)
 * - another run → load (replaces the stored data)
 * groups = [{ SimulationVersionID }] IBP returns for the version; job = its latest run (null = none found, undefined = check failed);
 * planningData = hasPlanningData (false = none, null = not checked: nothing removed)
 */
function obpDecision(stored, groups, job, planningData = true) {
  if (!stored) return { action: 'load' };
  if (!groups.length || planningData === false) return { action: 'remove' };
  if (groups.length > 1) return { action: 'load' }; // the load reports the conflict
  if (Number(stored.simulation_version) !== Number(groups[0].SimulationVersionID)) return { action: 'load' };
  if (job === undefined) return { action: 'keep', reason: 'job-check-failed' };
  if (job === null) return { action: 'keep', reason: 'no-run-job' };
  return sameRun(stored, job.text, job.finishedAt) ? { action: 'keep', reason: 'same-run' } : { action: 'load', job };
}

/**
 * Does the version still have planning data? Sales orders (key figure, cds.requires.ibp.versionCheck.keyFigure, default
 * SALESORDERREQUEST) in the planning data API from a month back to six months ahead. A version deleted in IBP can keep
 * its order-based sales orders (API_SALES) while the planning data is gone, e.g. the old Test Version PV0003.
 * true / false; null when the check failed (then nothing is removed).
 */
async function hasPlanningData(pa, version) {
  const c = cfg();
  const vc = c.versionCheck || {};
  const period = c.mapping?.period || 'PERIODID3_TSTAMP';
  const kf = vc.keyFigure || 'SALESORDERREQUEST';
  const day = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  const now = Date.now();
  const f = `${period} ge ${day(now - (vc.daysBack ?? 31) * 864e5)} and ${period} lt ${day(now + (vc.daysAhead ?? 183) * 864e5)} and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  try {
    const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.mapping?.entitySet || pa}?$select=VERSIONID,${kf}&$filter=${encodeURIComponent(f)}&$top=1&$format=json`);
    return rows.length > 0;
  } catch (e) {
    LOG.warn(`${pa} / ${version}: planning data not checked (${e.cause?.response?.status ?? e.message}); version kept`);
    return null;
  }
}

/** deletes everything stored for one run: rows of every entity with a scenario element, and the run itself */
async function deleteRun(scenario) {
  const E = cds.entities('hx.ibp.explain');
  await cds.tx(async (tx) => {
    for (const e of Object.values(E)) if (!e.query && e.elements?.scenario) await tx.run(DELETE.from(e).where({ scenario }));
    await tx.run(DELETE.from(E.Scenarios).where({ ID: scenario }));
  });
  LOG.info(`removed run ${scenario} from the app (no longer in IBP)`);
}

/** load result of a stored order-based version, without reading IBP's planning data */
async function storedOrders(stored, reason) {
  const k = (await dbRead(SELECT.one.from(cds.entities('hx.ibp.explain').ScenarioKPIs).where({ scenario: stored.ID }))) || {};
  const notPlanned = stored.not_planned ? stored.not_planned.split(', ') : [];
  return {
    scenario: stored.ID, orders: k.orders ?? 0, notPlanned: notPlanned.length, notPlannedOrders: stored.not_planned || null,
    changedAfterRun: stored.changed_after_run ? stored.changed_after_run.split(', ').length : 0, changedAfterRunOrders: stored.changed_after_run || null,
    order_qty: k.order_qty, on_time_qty: k.on_time_qty, late_qty: k.late_qty, unconfirmed_qty: k.unconfirmed_qty,
    on_time_fill_rate_pct: k.on_time_fill_rate_pct, orders_on_time_pct: k.orders_on_time_pct,
    fromStore: true, reason, planningRun: stored.run_job, runFinishedAt: stored.run_finished_at,
  };
}

/**
 * Load an order-based version, or keep it: the stored data is reused as long as IBP has no new planning run for the
 * version (see obpDecision), so values that change in IBP without a run (e.g. capacity) stay as they were at the
 * first load after the run. A version IBP no longer has is removed from the app.
 */
async function syncOrdersFromIBP(args = {}) {
  const pa = args.planningArea || cfg().planningArea;
  const version = args.versionId || '__BASELINE';
  const stored = await dbRead(SELECT.one.from(cds.entities('hx.ibp.explain').Scenarios).where({ ID: obpScenarioId(pa, version) }));
  let decision = { action: 'load' };
  if (stored) {
    const sales = `${cfg().salesPath || '/sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001'}/IBPSlsDocItem`;
    let f = `PlanningAreaID eq '${String(pa).replace(/'/g, "''")}' and VersionID eq '${String(version).replace(/'/g, "''")}'`;
    if (args.simulationVersionId != null) f += ` and SimulationVersionID eq ${Number(args.simulationVersionId)}`;
    let groups;
    try {
      groups = await get(`${sales}?$apply=${encodeURIComponent(`filter(${f})/groupby((SimulationVersionID))`)}`);
    } catch (e) { // IBP not reachable: keep what is stored, delete nothing
      LOG.warn(`${stored.ID}: IBP not reachable (${e.cause?.response?.status ?? e.message}); stored data kept`);
      return storedOrders(stored, 'ibp-not-reachable');
    }
    const [job, planningData] = await Promise.all([
      groups.length === 1
        ? lastPlanningRun(pa, groups[0].SimulationVersionID).catch((e) => { LOG.warn(`${stored.ID}: planning run job not read (${e.message})`); return undefined; })
        : null,
      groups.length ? hasPlanningData(pa, version) : null,
    ]);
    decision = obpDecision(stored, groups, job, planningData);
    // the detailed view asks for IBP's detailed pegging: a run stored without it (loaded by the workspaces) is loaded again
    const pegWanted = args.detailedPegging !== false && cfg().detailedPegging?.enabled !== false;
    if (decision.action === 'keep' && pegWanted && !/IBP detailed pegging/.test(stored.description || '')) decision = { action: 'load', reason: 'detailed-pegging-wanted', job: job || undefined };
    if (decision.action === 'keep' && (stored.load_version ?? 1) < OBP_LOAD_VERSION) decision = { action: 'load', reason: stored.load_version === 0 ? 'stored-incomplete' : 'stored-by-older-app', job: job || undefined };
    LOG.info(`${stored.ID}: ${decision.action}${decision.reason ? ` (${decision.reason})` : ''}`);
    if (decision.action === 'keep') return storedOrders(stored, decision.reason);
    if (decision.action === 'remove') {
      await deleteRun(stored.ID);
      return { scenario: null, orders: 0, removed: true };
    }
  }
  const mem = memlog.start(`${pa}/${version}`);
  try {
    return await loadOrders(args, mem, decision.job, stored);
  } finally {
    mem.end();
  }
}

async function loadOrders({ planningArea, versionId, simulationVersionId, detailedPegging } = {}, mem, knownJob, prev = null) {
  const c = cfg();
  const pa = planningArea || c.planningArea;
  const version = versionId || '__BASELINE';
  const base = c.salesPath || '/sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001';
  const esc = (v) => String(v).replace(/'/g, "''");
  let filter = `PlanningAreaID eq '${esc(pa)}' and VersionID eq '${esc(version)}'`;
  if (simulationVersionId != null) filter += ` and SimulationVersionID eq ${Number(simulationVersionId)}`;
  // sales orders of test / template products (products.js: IBP…, 0000…, VEH…, SBP…) are left out
  const items = (await get(`${base}/IBPSlsDocItem?$filter=${encodeURIComponent(filter)}&$expand=_IBPSlsDocScheduleLine,_IBPSlsDocConfirmation,_IBPSlsDocFieldCatalog`))
    .filter((i) => !excludedProduct(i._IBPSlsDocScheduleLine?.[0]?.ProductID));
  mem.step('sales orders read', `${items.length} items`);

  // nothing to explain: do not create an empty run
  if (!items.length) return { scenario: null, orders: 0, confirmationSource: null };

  const sims = [...new Set(items.map((i) => i.SimulationVersionID))];
  if (sims.length > 1) {
    throw Object.assign(new Error(`${pa} / ${version} has several simulation versions (${sims.join(', ')}); pass simulationVersionId`), { code: 400 });
  }
  const fromIbp = items.some((i) => i._IBPSlsDocConfirmation.some((cf) => Number(cf.IBPSlsConfirmedQuantity) > 0));
  const source = fromIbp ? 'IBP confirmations' : 'S/4 confirmations (no IBP confirmations yet)';
  const scenario = obpScenarioId(pa, version);
  const tag = `${pa}-${version === '__BASELINE' ? 'B' : version}`; // short prefix for pegging / event keys
  const perDoc = items.reduce((m, i) => m.set(i.IBPSlsDocExt, (m.get(i.IBPSlsDocExt) || 0) + 1), new Map());

  let allOrders = items.map((i) => {
    const lines = i._IBPSlsDocScheduleLine;
    const demand = lines.filter((l) => Number(l.IBPSlsRequirementQuantity) > 0)
      .map((l) => ({ date: localDay(l.IBPSlsRequirementDateTime), qty: Number(l.IBPSlsRequirementQuantity) }));
    const supply = fromIbp
      ? i._IBPSlsDocConfirmation.filter((cf) => Number(cf.IBPSlsConfirmedQuantity) > 0)
        .map((cf) => ({ date: localDay(cf.IBPSlsConfirmedDateTime), qty: Number(cf.IBPSlsConfirmedQuantity) }))
      : lines.filter((l) => Number(l.IBPSlsExtConfirmedQuantity) > 0)
        .map((l) => ({ date: localDay(l.IBPSlsRequirementDateTime), qty: Number(l.IBPSlsExtConfirmedQuantity) }));
    const f = fulfil(demand, supply);
    const first = demand.map((d) => d.date).sort()[0] || localDay(lines[0]?.IBPSlsRequirementDateTime);
    return {
      scenario,
      order_id: perDoc.get(i.IBPSlsDocExt) > 1 ? `${i.IBPSlsDocExt}/${i.IBPSlsDocItem}` : i.IBPSlsDocExt,
      item: i.IBPSlsDocItem, customer: i.IBPSlsShipToParty,
      // order attributes demand prioritization rules use (IBP sales order field catalog)
      ...orderAttributes(i._IBPSlsDocFieldCatalog),
      // not planned yet: IBP has confirmations for this version, but none from a run for this item (lateness type 0 or
      // no confirmation), e.g. the order changed after the last planning run, or no run since it came into the version. Not stored.
      not_planned: fromIbp && i._IBPSlsDocConfirmation.every((cf) => Number(cf.IBPSlsConfLatenessType) === 0),
      updated_at: i.IBPSlsStateRefDateTime || null, // when the item's data last changed in IBP, e.g. S/4 update or version copy (not stored)
      product: lines[0]?.ProductID, location: lines[0]?.ShipFromLocationID, uom: lines[0]?.ProductBaseUnit || null,
      req_date: first ? day(first) : null,
      lines: demand.map((d, n) => ({ ...d, n: n + 1 })),
      conf: supply, // what the run confirmed (not stored): stands for the demand of an order changed after the run
      order_qty: f.total, confirmed_on_time: f.onTime, confirmed_late: f.late, unconfirmed: f.unconfirmed,
      max_delay_weeks: f.maxDelay,
      status: f.unconfirmed > 0 ? 'SHORT' : f.late > 0 ? 'LATE' : 'ON_TIME',
      revenue_at_risk_usd: 0, // no prices in API_SALES
      schedule_lines: supply.length ? supply.map((s) => `${day(s.date)}: ${s.qty}`).join('; ').slice(0, 200) : 'none confirmed',
    };
  });

  // orders whose data has not changed in IBP within updatedWithinDays (cds.requires.ibp) of the version's newest change
  // are not shown: e.g. orders S/4 still sends as open but has not updated for a year. IBPSlsStateRefDateTime is the
  // item's last data change (S/4 update, version copy), not a planning run: runs still plan these orders. They are not
  // in the order list, KPIs, summary, trace or constraints, but still take their supply in the pegging below, as in IBP.
  // orders IBP has not planned yet are not shown either (not late or short, just not planned): listed in the run instead.
  // First without the run's finish time (read below): nothing planned at all → no run is created
  const withinDays = Number(c.updatedWithinDays) || 0;
  mem.step('lateness calculated', `${allOrders.length} orders`);
  {
    const pre = lockToRun(allOrders, { withinDays });
    if (!pre.orders.length) return { scenario: null, orders: 0, excluded: pre.excluded, cutoff: pre.cutoff, notPlanned: pre.notPlanned.length, notPlannedOrders: pre.notPlanned.join(', ').slice(0, 500) || null, confirmationSource: null };
  }

  // everything else is read at the same time (none of these reads depends on another):
  // - which IBP planning run job produced this data (needs the application job API; optional)
  // - the version's name in IBP (e.g. "Base Version", "Test Version"), from the planning data API
  // - supply for the reconstructed pegging: sales order lines -> transfers -> production -> components -> purchases
  // - stock on hand (IBP initial stock) is supply available today: without it, requirements that IBP covers from
  //   stock would be pegged to later receipts and shown as late
  // - capacity per resource and week, and which resources a production order loads (PDS master data); both optional
  // reads that may fail without stopping the load; a failed (or empty) one marks the load incomplete, so that the run is
  // loaded again on the next open even without a new planning run (e.g. IBP was re-activating the planning area)
  const notRead = [];
  const optional = (what, p, warn) => p.catch((e) => { notRead.push(what); LOG.warn(`${warn} (${e.cause?.response?.status ?? e.message})`); return []; });
  // IBP's own detailed pegging (the app's snapshot, recalculated now) for the capacity trace; when it cannot be read the
  // rebuilt pegging is used and the load is marked incomplete (cds.requires.ibp.detailedPegging.enabled: false = off)
  // off when the caller does not need it (the planner workspaces: the rebuilt pegging is enough for them, and IBP does not
  // recalculate the snapshot on every page load); the detailed view asks for it
  const ibpPegOn = c.detailedPegging?.enabled !== false && detailedPegging !== false;
  let forecastInfo = null; // why forecast fulfilment is not available, if so (not an incomplete load: IBP's own data / setup)
  const [job, vName, supply, stock, capacity, pds, lanes, forecasts, ibpPegging, fcFulfilment] = await Promise.all([
    knownJob ? Promise.resolve(knownJob) : lastPlanningRun(pa, sims[0]).catch((e) => {
      const r = e.cause?.response ?? e.response;
      LOG.warn(`planning run job not read (${r ? `HTTP ${r.status}` : e.message}); the run keeps its default name`);
      return null;
    }),
    versionName(pa, version).catch(() => null),
    supplyFromIBP(pa, version, sims[0]),
    optional('stock', stockFromIBP(pa, version), 'initial stock not read; pegging without stock on hand'),
    optional('capacity', capacityFromIBP(pa, version), 'capacity not read'),
    optional('production data structures', pdsResourcesFromIBP(pa, version), 'PDS resources not read'),
    optional('supplier lanes', laneResourcesFromIBP(pa, version), 'supplier capacity lanes not read'),
    optional('forecast', forecastFromIBP(pa, version), 'confirmed forecast not read; production for forecast shows as not pegged'),
    !ibpPegOn ? null : detailedPeggingFromIBP(pa, version, (u) => get(u)).catch((e) => {
      notRead.push('IBP pegging');
      const r = e.cause?.response ?? e.response;
      LOG.warn(`IBP detailed pegging not read (${r ? `HTTP ${r.status} ${JSON.stringify(r.data?.error?.message || '').slice(0, 200)}` : e.message}); capacity trace from the rebuilt pegging`);
      return null;
    }),
    forecastFulfilmentFromIBP(pa, version).catch((e) => {
      const r = e.cause?.response ?? e.response;
      // IBP's reason without the database wrapper, e.g. "forecast consumption mode 102 not found"
      const msg = String(r?.data?.error?.message?.value || e.message).split('\n')[0].replace(/^.*\]\s*/, '');
      forecastInfo = `IBP could not provide the forecast fulfilment of this version (${r ? `HTTP ${r.status}: ` : ''}${msg.slice(0, 200)})`;
      LOG.warn(`${pa} / ${version}: forecast fulfilment not read: ${forecastInfo}`);
      return [];
    }),
  ]);
  if (!capacity.length && !notRead.includes('capacity')) notRead.push('capacity (empty)');
  if (!pds.length && !notRead.includes('production data structures')) notRead.push('production data structures (empty)');
  if (notRead.length) LOG.warn(`${pa} / ${version}: load incomplete (${notRead.join(', ')}); it is loaded again on the next open`);
  // the run as IBP planned it (lockToRun): a reload of the same run keeps the stored orders; orders changed after the run
  // are set aside until the next run
  const sameAsStored = prev && job && sameRun(prev, job.text, job.finishedAt) && Number(prev.simulation_version) === Number(sims[0]);
  const storedRows = sameAsStored ? await dbRead(SELECT.from(cds.entities('hx.ibp.explain').OrderFulfillment).where({ scenario })) : null;
  const lock = lockToRun(allOrders, { runFinishedAt: job?.finishedAt, storedRows, withinDays });
  allOrders = lock.all;
  const { orders, notPlanned, changed, excluded, cutoff } = lock;
  const keptCount = allOrders.filter((o) => o.kept).length;
  if (changed.length || keptCount) LOG.info(`${pa} / ${version}: ${keptCount} sales orders kept as stored from this run, ${changed.length} changed after the run set aside`);
  // other versions are compared with the Base Version run of the same planning area, when it is loaded
  // (checked inside the write transaction below: a read in the request's own transaction would hold the only
  // SQLite connection while the write transaction waits for it)
  const baseRun = `${pa}_BASELINE`.slice(0, 30);

  for (const s of stock) { // already there: no arrival date, so it is never late and the oldest requirements use it first
    supply.push({ id: 'Stock on hand', kind: 'STOCK', product: s.product, location: s.location, date: null, qty: s.qty, released: true, inputs: [] });
  }
  mem.step('documents, stock, capacity, forecast read', `${supply.length} receipts, ${capacity.length} capacity rows, ${forecasts.length} forecast rows`);
  const unitOf = { ...supply.units };
  orders.forEach((o) => { if (o.uom) unitOf[o.product] ||= o.uom; });
  const demands = allOrders.flatMap((o) => o.lines.map((l) => ({ id: `${o.order_id}/${l.n}`, orderId: o.order_id, product: o.product, location: o.location, date: l.date, qty: l.qty })));
  // forecast the run confirmed (not yet consumed by sales orders) takes what the sales orders leave: shows what supply is for
  // requirements before the run's planning start are past due for it (nothing is confirmed earlier)
  const planningStart = job?.planningStart || job?.planningDate || undefined;
  const peg = buildPegging({ demands, receipts: supply, forecasts, planningStart });
  // the capacity trace (which transfers, production orders and components serve which sales order) uses the rule that
  // matches IBP's own pegging (Analyze Supply Usage) best: just in time, same-day requirements by order number,
  // consecutive slices of shared receipts (cds.requires.ibp.capacityPegging). Lateness, the pegging trace and root
  // causes keep the date-order pegging above, which agrees with IBP's confirmations.
  const cp = c.capacityPegging ?? { strategy: 'jit', tie: 'asc', slicing: 'sequential' };
  const capPeg = cp ? buildPegging({ demands, receipts: supply, forecasts, planningStart, ...cp, traces: false }) : peg;
  mem.step('pegging built', `${peg.pegs.length} sales order links, ${(peg.forecastPegs || []).length} forecast links`);
  const dates = [...demands.map((d) => day(d.date)), ...peg.pegs.flatMap((p) => [p.need_date, p.supply_date])].filter(Boolean).sort();
  const zero = dates[0];
  const W = (d) => weekOf(d, zero);
  const byOrder = Object.fromEntries(orders.map((o) => [o.order_id, o]));
  for (const o of allOrders) { o.req_week = W(o.req_date); delete o.lines; delete o.updated_at; delete o.not_planned; delete o.conf; delete o.kept; }

  // PDS resources by product / location / production version
  const pdsBy = pds.reduce((m, r) => {
    (m[`${r.product}|${r.location}|${r.prodVersion}`] ||= []).push(r);
    (m[`${r.product}|${r.location}|*`] ||= []).push(r);
    return m;
  }, {});
  const r2 = (x) => Math.round(x * 100) / 100;

  // scope of the run: what it plans for the sales orders shown (after the filters above): their products at their
  // plants, and everything their supply uses, level by level (transfers, production components, subcontracting
  // components). Products outside it (e.g. FG126, whose only orders are left out as not updated) and weeks before the
  // run's planning date do not count: work centers lose the load of production orders outside the scope, supplier
  // capacities of components outside it are left out, and a resource is shown only when the run planned something on it.
  const pl = (p, l) => `${p}|${l}`;
  const inScope = new Set(orders.map((o) => pl(o.product, o.location)));
  const receiptsAt = supply.reduce((m, r) => ((m[pl(r.product, r.location)] ||= []).push(r), m), {});
  for (const queue = [...inScope]; queue.length;) {
    for (const r of receiptsAt[queue.pop()] || []) {
      for (const i of r.inputs || []) {
        const k = pl(i.product, i.location);
        if (i.product && i.location && !inScope.has(k)) { inScope.add(k); queue.push(k); }
      }
    }
  }
  // the run plans from its planning start (planning date moved by the reference day, e.g. next week's Monday)
  const planStart = job?.planningStart || job?.planningDate || null;
  const runWeek = planStart ? monday(planStart) : null;
  const outOfScope = (r) => !inScope.has(pl(r.product, r.location));
  const noZeros = (id) => String(id ?? '').replace(/^0+/, '');
  const pdsOf = (r) => pdsBy[`${r.product}|${r.location}|${r.prodVersion}`] || pdsBy[`${r.product}|${r.location}|*`] || [];
  const lanesOf = (r) => (r.supplier ? lanes.filter((x) => x.product === r.product && x.to === r.location && noZeros(x.from) === noZeros(r.supplier)) : []);
  // a supplier capacity belongs to one component on one lane: outside the scope means none of its load counts
  const laneOut = new Set(lanes.filter((x) => !inScope.has(pl(x.product, x.to))).map((x) => x.resource));
  const outLoad = {}; // work center|week -> load of production orders outside the run's scope (hours)
  const outProducts = new Set();
  const plannedOn = new Set(); // resources the run itself planned something on (in scope, from its planning week)
  for (const r of supply) {
    if (!r.date) continue;
    const wk = monday(r.date);
    if (outOfScope(r)) {
      outProducts.add(r.product);
      if (r.kind === 'PRODUCTION') for (const x of pdsOf(r)) outLoad[`${x.resource}|${wk}`] = (outLoad[`${x.resource}|${wk}`] || 0) + ((r.ordered || r.qty) * x.secondsPerUnit) / 3600;
      continue;
    }
    if (!r.plannedByRun || (runWeek && wk < runWeek)) continue;
    for (const x of r.kind === 'PRODUCTION' ? pdsOf(r) : lanesOf(r)) plannedOn.add(x.resource);
  }
  const capacityIn = capacity.filter((c) => !laneOut.has(c.resource) && (!runWeek || c.week_date >= runWeek)).map((c) => {
    const out = outLoad[`${c.resource}|${c.week_date}`] || 0;
    if (!out) return c;
    const load = Math.max(0, Number(c.constrained_load_hours) - out), avail = Number(c.available_hours);
    return { ...c, constrained_load_hours: r2(load), unconstrained_load_hours: r2(load), overload_hours: r2(Math.max(0, load - avail)),
      utilization_pct: avail ? Math.round((1000 * load) / avail) / 10 : 0 };
  });
  // shown: resources with load left in the run's scope that the run planned something on (e.g. not a supplier capacity
  // loaded only by fixed S/4 purchase orders)
  const withLoad = new Set(capacityIn.filter((c) => Number(c.constrained_load_hours) > 0.005 && plannedOn.has(c.resource)).map((c) => c.resource));
  const capacityScoped = capacityIn.filter((c) => withLoad.has(c.resource));
  const droppedRes = [...new Set(capacity.map((c) => c.resource))].filter((x) => !withLoad.has(x));
  if (outProducts.size || runWeek) {
    LOG.info(`${scenario}: run scope ${inScope.size} product-locations from ${runWeek || 'the start'}; products outside it: ${[...outProducts].sort().join(', ') || 'none'}; resources without load in scope: ${droppedRes.length}`);
  }
  // capacity rows by resource and week
  const capAt = Object.fromEntries(capacityScoped.map((c) => [`${c.resource}|${c.week_date}`, c]));
  const receiptById = Object.fromEntries(peg.receipts.map((r) => [r.id, r]));
  /** the time-based resource of a production receipt that is most loaded in the week of `date` */
  const busiest = (r, date) => {
    if (!r || r.kind !== 'PRODUCTION' || !date) return null;
    const res = pdsBy[`${r.product}|${r.location}|${r.prodVersion}`] || pdsBy[`${r.product}|${r.location}|*`] || [];
    const wk = monday(date);
    return res.map((x) => ({ ...x, load: capAt[`${x.resource}|${wk}`] }))
      .filter((x) => x.load?.unit === 'H')
      .sort((a, b) => b.load.utilization_pct - a.load.utilization_pct)[0] || null;
  };
  const hoursFor = (b, qty) => Math.round((qty * b.secondsPerUnit / 3600) * 100) / 100;
  // a production order that is late because its resource was full in the week it was needed: capacity constraint
  for (const e of peg.events) {
    if (e.constraint_type !== 'LEAD_TIME') continue;
    const r = receiptById[e.constraint_object];
    const b = busiest(r, e.need_date);
    if (!b || b.load.utilization_pct < 100) continue;
    const l = b.load;
    Object.assign(e, {
      constraint_type: 'CAPACITY', constraint_object: b.resource, constraint_location: l.location || e.constraint_location,
      detail: `${b.resource} at ${l.location} is fully loaded in the week of ${l.week_date}: ${l.constrained_load_hours} of ${l.available_hours} h ` +
        `(${l.utilization_pct}%). ${e.constraint_product} needs about ${hoursFor(b, e.qty)} h there; planned order ` +
        `${r.id.split(' ').pop()} arrives ${e.supply_date}, ${Math.round((Date.parse(e.supply_date) - Date.parse(e.need_date)) / 864e5)} day(s) after it is needed (${e.need_date})`,
    });
  }
  const capacityRows = capacityScoped.map((c) => ({ ...c, scenario, week: W(c.week_date) }));

  // capacity trace: which sales orders load each work center that reaches capacityTrace.minUtilizationPct (default 95)
  // in some week. A production order loads its PDS resources in the week of its receipt (ordered quantity × time per
  // unit: matches IBP's CAPACITYCONS); its load is split over the sales orders it is pegged to, the rest is unpegged.
  // Supplier capacities (transportation-lane resources, in pieces) are all traced, whatever their load: which purchases
  // load them and which sales orders those serve.
  const minPct = Number(c.capacityTrace?.minUtilizationPct ?? 95);
  const laneRes = new Set(lanes.map((x) => x.resource));
  const traced = new Set(capacityRows.filter((x) => (x.unit === 'H' && Number(x.utilization_pct) >= minPct) ||
    (laneRes.has(x.resource) && Number(x.constrained_load_hours) > 0)).map((x) => x.resource));
  const orderOf = Object.fromEntries(allOrders.map((o) => [o.order_id, o]));
  // sales orders and open forecast (order_id 'FC:<product>@<location>@<week>'), per supply element
  // shares of each receipt per sales order and forecast, over the whole pegging (not cut off for large orders)
  // which sales orders (and forecast) each production order serves: IBP's own pegging when read, else the rebuilt one
  const orderIdByDoc = new Map(allOrders.map((o) => [`${noZerosOf(String(o.order_id).split('/')[0])}|${noZerosOf(o.item)}`, o.order_id]));
  const ibpPeg = ibpPegging?.rows?.length ? fromIbpPegging(ibpPegging.rows, {
    supplyIds: supply.map((r) => r.id), monday,
    orderIdOf: (ext, item) => orderIdByDoc.get(`${noZerosOf(ext)}|${noZerosOf(item)}`) || orderIdByDoc.get(`${noZerosOf(ext)}|`) || String(ext),
    orderQty: (id) => Number(orderOf[id]?.order_qty) || 0,
  }) : null;
  const pegSource = ibpPeg ? `IBP detailed pegging (snapshot ${ibpPegging.snapshot}, calculated ${String(ibpPegging.calculatedAt).slice(0, 19).replace('T', ' ')} UTC)` : 'rebuilt pegging';
  const pegsBySupply = ibpPeg ? ibpPeg.shares : capPeg.shares();
  const drivers = new Map(), scrapHours = {};
  for (const r of supply) {
    if (!r.date || !(r.qty > 0) || outOfScope(r) || (runWeek && monday(r.date) < runWeek)) continue;
    // production: its PDS resources (hours); purchases and subcontracting: the supplier capacity of their lane (pieces,
    // capacity units per piece), booked in the week of the receipt like IBP's CAPACITYCONS
    const buy = r.kind === 'PURCHASE' || r.kind === 'SUBCONTRACT';
    if (r.kind !== 'PRODUCTION' && !buy) continue;
    const res = (buy ? lanesOf(r).map((l) => ({ resource: l.resource, perUnit: l.perUnit }))
      : pdsBy[`${r.product}|${r.location}|${r.prodVersion}`] || pdsBy[`${r.product}|${r.location}|*`] || []).filter((x) => traced.has(x.resource));
    if (!res.length) continue;
    const wk = monday(r.date), factor = buy ? 1 : (r.ordered || r.qty) / r.qty;
    const pegsOf = pegsBySupply[r.id] || [];
    const pegged = pegsOf.reduce((s, p) => s + p.pegged_qty, 0);
    // forecast of one product@location over all its weeks is one driver; its earliest week is its "requested" date
    // ou: the sales order (forecast) units this production covers for the order (see buildPegging)
    const parts = [...pegsOf.map((p) => (String(p.order_id).startsWith('FC:')
      ? { id: p.order_id.replace(/@[^@]*$/, ''), qty: p.pegged_qty, ou: p.order_units, fcWeek: p.order_id.split('@').pop() }
      : { id: p.order_id, qty: p.pegged_qty, ou: p.order_units })), ...(r.qty - pegged > 0.01 ? [{ id: `#${r.product}`, qty: r.qty - pegged }] : [])];
    for (const x of res) {
      // load in the resource's unit: hours for work centers, capacity units (pieces) for supplier capacities
      const hours = buy ? (q) => q * x.perUnit : (q) => (q * factor * x.secondsPerUnit) / 3600;
      if (!buy) scrapHours[`${x.resource}|${wk}`] = (scrapHours[`${x.resource}|${wk}`] || 0) + hours(r.qty) - (r.qty * x.secondsPerUnit) / 3600;
      // one driver per sales order (forecast, unpegged) and receipt: the capacity trace shows the sales orders and, opened,
      // the planned orders (purchases: e.g. 'PR_ITM 1438581', document type kept for the label) behind each one; their
      // load adds up to the order's and the week's load
      const po = buy ? r.id.replace(/\/[^/]*$/, '').replace(/ 0+/, ' ') : r.id.split(' ').pop().replace(/^0+/, '');
      for (const part of parts) {
        const key = `${x.resource}|${wk}|${part.id}|${po}`;
        const d = drivers.get(key) || { resource: x.resource, wk, id: part.id, product: r.product, units: 0, ordered: 0, hours: 0, orderUnits: 0,
          prod: new Set([po]), first: r.date, poQty: r.ordered || r.qty, secondsPerUnit: buy ? x.perUnit : x.secondsPerUnit, compLoc: r.location };
        d.units += part.qty; d.ordered += part.qty * factor; d.hours += hours(part.qty); d.orderUnits += part.ou || 0;
        if (r.date < d.first) d.first = r.date;
        if (part.fcWeek && (!d.fcWeek || part.fcWeek < d.fcWeek)) d.fcWeek = part.fcWeek;
        drivers.set(key, d);
      }
    }
  }
  mem.step('capacity trace built', `${drivers.size} drivers`);
  const compLocOf = new WeakMap(); // driver row -> plant of its component (not stored)
  // sales orders IBP has not planned yet (changed after the run): status NOTPLANNED instead of their (unconfirmed) SHORT
  const notPlannedIds = new Set(notPlanned);
  // sales orders changed in S/4 after the run (set aside until the next run): status CHANGED, without their changed date
  const changedIds = new Set(changed);
  const driverRows = [...drivers.values()].map((d) => {
    if (d.id.startsWith('FC:')) { // open forecast of a finished product at a location
      const [product, location] = d.id.slice(3).split('@');
      return {
        scenario, resource: d.resource, week: W(d.wk), week_date: d.wk, driver_id: `${d.id}|${[...d.prod][0]}`.slice(0, 60), kind: 'FORECAST',
        receipt_date: d.first, po_qty: r2(d.poQty), seconds_per_unit: r2(d.secondsPerUnit),
        order_id: null, customer: null, product, location, req_date: d.fcWeek || null, status: null, component: d.product, order_units: r2(d.orderUnits),
        slack_days: d.fcWeek ? Math.round((Date.parse(d.fcWeek) - Date.parse(d.first)) / 864e5) : null,
        units: r2(d.units), ordered_units: r2(d.ordered), hours: r2(d.hours), production_orders: [...d.prod].join(', ').slice(0, 500),
      };
    }
    const o = d.id.startsWith('#') ? null : orderOf[d.id] || {};
    const row = {
      scenario, resource: d.resource, week: W(d.wk), week_date: d.wk, driver_id: `${d.id}|${[...d.prod][0]}`.slice(0, 60), kind: o ? 'ORDER' : 'UNPEGGED',
      receipt_date: d.first, po_qty: r2(d.poQty), seconds_per_unit: r2(d.secondsPerUnit),
      component: d.product, order_units: o ? r2(d.orderUnits) : null,
      order_id: o ? d.id : null, customer: o?.customer || null, product: o?.product || d.product, location: o?.location || null,
      req_date: o && changedIds.has(noZeros(d.id)) ? null : o?.req_date || null,
      status: o && notPlannedIds.has(noZeros(d.id)) ? 'NOTPLANNED' : o && changedIds.has(noZeros(d.id)) ? 'CHANGED' : o?.status || null, order_qty: o?.order_qty ?? null,
      slack_days: o?.req_date && !changedIds.has(noZeros(d.id)) ? Math.round((Date.parse(o.req_date) - Date.parse(d.first)) / 864e5) : null,
      units: r2(d.units), ordered_units: r2(d.ordered), hours: r2(d.hours), production_orders: [...d.prod].join(', ').slice(0, 500),
    };
    compLocOf.set(row, d.compLoc);
    return row;
  });
  // the exact rest of each sales order per component on a traced resource: how its units are covered apart from this
  // resource's production (produced before the run's first week, on another resource, from stock, bought, not
  // covered …), from the rebuilt pegging, in sales order units; stored with each of its rows (JSON)
  const restOf = new Map();
  const supplyById = new Map(supply.map((r) => [r.id, r]));
  for (const dr of driverRows) {
    if (dr.kind !== 'ORDER') continue;
    const key = `${dr.order_id}|${dr.component}|${dr.resource}`;
    if (!restOf.has(key)) {
      const o = orderOf[dr.order_id] || {};
      // supplier capacity: a purchase of the component on this lane is "on" the resource; other purchases stay "bought"
      const onSupplier = laneRes.has(dr.resource);
      const cov = (ibpPeg || capPeg).coverage(dr.order_id, dr.component, compLocOf.get(dr), (x) => {
        const r = typeof x === 'string' ? supplyById.get(x) : x; // IBP pegging passes the supply ID
        if (r && r.kind !== 'PRODUCTION') { // only asked with allKinds (supplier capacities); null = its own kind
          if (!r.date || !lanesOf(r).some((l) => l.resource === dr.resource)) return null;
          return runWeek && monday(r.date) < runWeek ? 'BEFORE_RUN' : 'ON';
        }
        if (!r?.date) return 'OTHER_RESOURCE';
        if (runWeek && monday(r.date) < runWeek) return 'BEFORE_RUN';
        if (outOfScope(r)) return 'OUT_OF_SCOPE';
        return pdsOf(r).some((x) => x.resource === dr.resource) ? 'ON' : 'OTHER_RESOURCE';
      }, onSupplier);
      restOf.set(key, JSON.stringify({ np: notPlannedIds.has(noZeros(dr.order_id)) ? 1 : 0, ch: changedIds.has(noZeros(dr.order_id)) ? 1 : 0, runWeek, r: cov.reasons.map((x) => [x.why, x.product, x.location, x.units]) }).slice(0, 1000));
    }
    dr.rest_of_order = restOf.get(key);
  }
  for (let i = driverRows.length - 1; i >= 0; i--) if (!(driverRows[i].hours > 0)) driverRows.splice(i, 1); // rounding leftovers (0.00 h)
  for (const cr of capacityRows) { const s = scrapHours[`${cr.resource}|${cr.week_date}`]; if (s) cr.scrap_hours = r2(s); }

  // pegging is stored only for orders not on time (late or short): the ones the app lists and traces. With IBP's
  // detailed pegging, an order's trace and root causes (IBP's gating factors) come from it; an order IBP has no pegging
  // for keeps the rebuilt trace (the full rebuilt pegging is built above: one order's trace depends on all orders).
  const ibpTraced = new Map();
  if (ibpPeg) {
    for (const o of orders.filter((x) => x.status !== 'ON_TIME')) {
      const t = ibpPeg.trace(o.order_id, { reqDate: o.req_date, qty: Number(o.order_qty) || 0, planFrom: planStart, localDay });
      if (t) ibpTraced.set(o.order_id, t);
    }
  }
  const tracePegs = [...peg.pegs.filter((p) => !ibpTraced.has(p.order_id)), ...[...ibpTraced.values()].flatMap((t) => t.pegs)];
  const traceEvents = [...peg.events.filter((e) => !ibpTraced.has(e.order_id)), ...[...ibpTraced.values()].flatMap((t) => t.events)];
  const pegRows = tracePegs.filter((p) => byOrder[p.order_id] && byOrder[p.order_id].status !== 'ON_TIME').map((p) => ({
    peg_id: `${tag}-${p.peg_id}`.slice(0, 40), scenario, parent_peg_id: p.parent_peg_id ? `${tag}-${p.parent_peg_id}`.slice(0, 40) : null,
    order_id: p.order_id, customer: byOrder[p.order_id].customer, fg_product: byOrder[p.order_id].product,
    peg_depth: p.peg_depth, bom_level: p.bom_level, product: p.product, location: p.location,
    need_date: p.need_date, need_week: W(p.need_date), supply_type: p.supply_type, supply_element: p.supply_element,
    supply_date: p.supply_date, supply_week: W(p.supply_date), pegged_qty: p.pegged_qty,
    order_req_week: byOrder[p.order_id].req_week, backlog_recovery: false, supplier: p.supplier,
    is_cause: Boolean(p.is_cause),
    uom: unitOf[p.product] || null,
    ...((b) => (b ? { resource: b.resource, resource_hours: hoursFor(b, p.pegged_qty) } : {}))(busiest(receiptById[p.supply_element], p.supply_date)),
  }));
  // forecast elements (IBP's forecast orders) of the products and locations with forecast not on time, with their
  // pegging traces (Pegging, order_id 'FC#<element>'): from IBP's pegging only (the rebuilt pegging has no elements)
  const fcIssue = new Set(fcFulfilment.filter((x) => x.late_qty + x.uncovered_qty >= 1).map((x) => `${x.product}|${x.location}`));
  const fcElements = ibpPeg ? ibpPeg.forecastElements(localDay).filter((e) => fcIssue.has(`${e.product}|${e.location}`) && e.date) : [];
  const fcElementRows = fcElements.map((e) => ({ scenario, element_id: e.element_id, product: e.product, location: e.location, pegged_date: e.date,
    week_date: monday(e.date), week: W(e.date), qty: e.qty, supply: e.supply }));
  for (const e of fcElements) {
    for (const p of ibpPeg.trace(e.order_id, { reqDate: e.date, qty: e.qty, planFrom: planStart, localDay })?.pegs || []) {
      pegRows.push({
        peg_id: `${tag}-${p.peg_id}`.slice(0, 40), scenario, parent_peg_id: p.parent_peg_id ? `${tag}-${p.parent_peg_id}`.slice(0, 40) : null,
        order_id: e.order_id, customer: null, fg_product: e.product, peg_depth: p.peg_depth, bom_level: p.bom_level, product: p.product, location: p.location,
        need_date: p.need_date, need_week: W(p.need_date), supply_type: p.supply_type, supply_element: p.supply_element,
        supply_date: p.supply_date, supply_week: W(p.supply_date), pegged_qty: p.pegged_qty, order_req_week: W(e.date), backlog_recovery: false,
        supplier: p.supplier, is_cause: Boolean(p.is_cause), uom: unitOf[p.product] || null,
        ...((b) => (b ? { resource: b.resource, resource_hours: hoursFor(b, p.pegged_qty) } : {}))(busiest(receiptById[p.supply_element], p.supply_date)),
      });
    }
  }
  // constraints only for orders that are not on time; the biggest one is primary
  const eventRows = traceEvents.filter((e) => byOrder[e.order_id] && byOrder[e.order_id].status !== 'ON_TIME').map((e, i) => {
    const o = byOrder[e.order_id];
    return {
      event_id: `${tag}-${e.order_id}-${i}`.slice(0, 60), scenario, order_id: e.order_id, customer: o.customer,
      fg_product: o.product, fg_location: o.location, req_week: o.req_week, is_primary: e.is_primary,
      fg_shortfall_qty: Number(o.confirmed_late) + Number(o.unconfirmed),
      constraint_type: e.constraint_type, constraint_object: e.constraint_object, constraint_product: e.constraint_product,
      constraint_location: e.constraint_location, constraint_week: W(e.need_date), bom_level: e.bom_level,
      component_shortfall_qty: e.qty, supplier: e.supplier, root_cause_path: e.root_cause_path.slice(0, 1000),
      detail: e.detail.slice(0, 500),
    };
  });
  for (const e of eventRows.filter((x) => x.is_primary)) {
    Object.assign(byOrder[e.order_id], { primary_constraint_type: e.constraint_type, primary_constraint_object: e.constraint_object });
  }
  const shortageRows = [...new Map(eventRows.filter((e) => e.constraint_type === 'MATERIAL')
    .map((e) => [`${e.constraint_product}@${e.constraint_location}`, e])).values()]
    .flatMap((e) => balanceSeries(peg, e.constraint_product, e.constraint_location).map((b) => ({
      scenario, product: e.constraint_product, location: e.constraint_location, week: W(b.week_date),
      bom_level: e.bom_level, supplier: e.supplier, ...b,
    })));

  const sumOf = (k) => orders.reduce((t, o) => t + o[k], 0);
  const qty = sumOf('order_qty');
  const kpis = {
    scenario, orders: orders.length, order_qty: qty, on_time_qty: sumOf('confirmed_on_time'),
    late_qty: sumOf('confirmed_late'), unconfirmed_qty: sumOf('unconfirmed'), revenue_at_risk_usd: 0,
    on_time_fill_rate_pct: qty ? Math.round((10000 * sumOf('confirmed_on_time')) / qty) / 100 : 0,
    orders_on_time_pct: orders.length ? Math.round((10000 * orders.filter((o) => o.status === 'ON_TIME').length) / orders.length) / 100 : 0,
  };

  const { OrderFulfillment, ScenarioKPIs, Scenarios, PlanRuns, Pegging, ConstraintEvents, ComponentShortages, CapacityLoad, CapacityDrivers, ForecastFulfillment, ForecastElements } = cds.entities('hx.ibp.explain');
  const fcRows = fcFulfilment.map((x) => ({ ...x, scenario, week: W(x.week_date) }));
  mem.step('writing to the database', `${orders.length} orders, ${pegRows.length} pegging, ${capacityRows.length} capacity, ${driverRows.length} drivers`);
  await cds.tx(async (tx) => {
    await tx.run(DELETE.from(OrderFulfillment).where({ scenario }));
    await insertInBatches(tx, OrderFulfillment, orders);
    for (const [entity, rows] of [[Pegging, pegRows], [ConstraintEvents, eventRows], [ComponentShortages, shortageRows], [CapacityLoad, capacityRows], [CapacityDrivers, driverRows], [ForecastFulfillment, fcRows], [ForecastElements, fcElementRows]]) {
      await tx.run(DELETE.from(entity).where({ scenario }));
      await insertInBatches(tx, entity, rows);
    }
    await tx.run(DELETE.from(ScenarioKPIs).where({ scenario }));
    await tx.run(INSERT.into(ScenarioKPIs).entries(kpis));
    const baseline = version === '__BASELINE' || !(await tx.run(SELECT.one.from(Scenarios).columns('ID').where({ ID: baseRun })))
      ? scenario : baseRun;
    await tx.run(DELETE.from(Scenarios).where({ ID: scenario }));
    await tx.run(INSERT.into(Scenarios).entries({
      ID: scenario, name: vName || `${pa} ${version === '__BASELINE' ? 'baseline' : version}`, baseline, planning_area: pa,
      run_job: job?.text ?? null, run_finished_at: job?.finishedAt ?? null, load_version: notRead.length ? 0 : OBP_LOAD_VERSION, // 0: incomplete
      planning_start: planStart, reference_day: job?.referenceDay ?? null,
      version_id: version, version_name: vName, simulation_version: sims[0],
      not_planned: notPlanned.length ? notPlanned.join(', ').slice(0, 500) : null,
      changed_after_run: changed.length ? changed.join(', ') : null,
      forecast_info: forecastInfo,
      description: (`Version ${version}${vName ? ` (${vName})` : ''}. ` + (job ? `Planning run ${job.text}: ${job.summary}. ` : '') + `Sales orders from IBP ${pa} / ${version}. Capacity trace${ibpPeg ? ', pegging trace and root causes (gating factors)' : ''} from ${pegSource}.${ibpPeg ? '' : ` Pegging of late orders reconstructed from IBP orders (date order, stock on hand = IBP initial stock${stock.length ? '' : ' (not available)'}, OBP priority rules not replayed).`}` +
        ` Week W00 starts ${zero}.` +
        (notPlanned.length ? ` ${notPlanned.length} not planned by IBP yet (no confirmation from a planning run) and left out: ${notPlanned.join(', ')}.` : '') +
        (changed.length ? ` ${changed.length} changed in S/4 after the planning run and left out until the next run.` : '')).slice(0, 1000),
    }));
    await tx.run(INSERT.into(PlanRuns).entries({
      scenario, planning_area: pa, run_type: 'OBP_PRIORITY', source: 'IBP', status: notRead.length ? 'INCOMPLETE' : 'SYNCED',
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      note: (`${orders.length} sales order items, ${supply.length} receipts, ${pegRows.length} pegging rows, ${eventRows.length} constraints; lateness from ${source}; capacity trace from ${pegSource}` +
        (notRead.length ? `; not read: ${notRead.join(', ')}` : '')).slice(0, 500),
    }));
  });
  mem.step('written');
  LOG.info(`synced ${scenario}: ${orders.length} sales order items, ${pegRows.length} pegging rows, ${eventRows.length} constraints, lateness from ${source}`);
  return { scenario, orders: orders.length, excluded, cutoff, notPlanned: notPlanned.length, notPlannedOrders: notPlanned.join(', ').slice(0, 500) || null,
    changedAfterRun: changed.length, changedAfterRunOrders: changed.join(', ') || null, keptFromStore: keptCount, capacity: capacityRows.length, confirmationSource: source, pegging: pegRows.length, constraints: eventRows.length, planningRun: job?.text ?? null, ...kpis };
}

/**
 * Insert many rows in batches: one INSERT with ~100,000 pegging rows makes the database client build the whole
 * statement in memory at once (well over the app's memory on BTP). Batches keep that bounded.
 */
async function insertInBatches(tx, entity, rows, size = 2000) {
  for (let i = 0; i < rows.length; i += size) await tx.run(INSERT.into(entity).entries(rows.slice(i, i + size)));
}

const JOBS = '/sap/opu/odata/sap/BC_EXT_APPJOB_MANAGEMENT;v=0002';
const lit = (v) => encodeURIComponent(`'${String(v).replace(/'/g, "''")}'`);
const v2date = (s) => (s ? new Date(Number(/-?\d+/.exec(s)[0])).toISOString() : null); // "/Date(1793368458000)/"
const RUN_TYPE = { C: 'confirmation run' };
const ALGO = { FIN_HEUR: 'finite heuristic' };

/** job parameters as { P_AREA: 'OBP7F', P_SIMVE: '-4685', ... } */
const paramMap = (rows) => Object.fromEntries(rows.map((p) => [p.JobParameterName, String(p.Low ?? '').trim()]));

/** does this planning run job belong to planning area + simulation version (P_SIMVE = SimulationVersionID of API_SALES)? */
const isRunFor = (params, pa, sim) => params.P_AREA === pa && Number(params.P_SIMVE) === Number(sim);

const REFDAY = { TOD: 'today', NWEEK: 'next week', NMONTH: 'next month' };
/**
 * First day the run plans from: its planning date (P_DATE), moved by the reference day (P_REFDAY): TOD = that day,
 * NWEEK = the start of the next week (P_WDAY, e.g. MO), NMONTH = the first of the next month. Nothing is confirmed earlier.
 */
function planningStartOf(params, planningDate) {
  if (!planningDate) return null;
  const ref = String(params.P_REFDAY || '').toUpperCase();
  const d = new Date(`${planningDate}T00:00:00Z`);
  if (ref === 'NWEEK') {
    const wd = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }[String(params.P_WDAY || 'MO').toUpperCase()] ?? 1;
    d.setUTCDate(d.getUTCDate() + (((wd - d.getUTCDay() + 7) % 7) || 7));
  } else if (ref === 'NMONTH') {
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return d.toISOString().slice(0, 10);
}

function describeRun(job, params) {
  const planningDate = /^\d{8}$/.test(params.P_DATE || '') ? `${params.P_DATE.slice(0, 4)}-${params.P_DATE.slice(4, 6)}-${params.P_DATE.slice(6, 8)}` : null;
  const planningStart = planningStartOf(params, planningDate);
  const ref = params.P_REFDAY ? String(params.P_REFDAY).toUpperCase() : null;
  const bits = [RUN_TYPE[params.P_TYPE] || 'planning run', ALGO[params.P_ALGO] || params.P_ALGO,
    params.P_PRF && `profile ${params.P_PRF}`,
    planningStart && planningStart !== planningDate && `planning from ${planningStart} (reference day: ${REFDAY[ref] || ref})`,
    `finished ${v2date(job.JobEndDateTime)?.slice(0, 16).replace('T', ' ')} UTC`,
    job.JobLogStatus === 'W' && 'with warnings', job.JobLogStatus === 'E' && 'with errors'].filter(Boolean);
  return {
    jobName: job.JobName, text: job.JobText, createdBy: job.JobCreator || null, finishedAt: v2date(job.JobEndDateTime), template: job.TemplateName, summary: bits.join(', '),
    simulationVersionId: params.P_SIMVE ? Number(params.P_SIMVE) : null, scenarioId: params.P_SIMID || null,
    planningDate, // the run's planning date (P_DATE)
    planningStart, referenceDay: ref, // the first day it plans from (reference day applied)
  };
}

/**
 * Latest finished IBP planning run (application job, template planningRunTemplate) for a planning area and
 * simulation version, via BC_EXT_APPJOB_MANAGEMENT. Needs a user with the application job communication scenario
 * (cds.requires.ibp.jobDestination). Returns null when no matching job ran in the look-back window.
 */
async function lastPlanningRun(pa, sim, match = (params) => isRunFor(params, pa, sim)) {
  const c = cfg();
  const dest = c.jobDestination || c.destination || 'IBPExternal';
  const to = new Date();
  const from = new Date(to.getTime() - (c.planningRunLookbackDays || 60) * 864e5);
  const dt = (d) => encodeURIComponent(`datetime'${d.toISOString().slice(0, 19)}'`);
  // this service expects every parameter of JobListGet in the URL, unused ones empty
  const q = `JobText=${lit('*')}&CreationTimeFrom=${dt(from)}&CreationTimeTo=${dt(to)}&TemplateName=${lit(c.planningRunTemplate || '/IBP/RM_CONFIRMATION_RUN_V2')}` +
    `&JobCreator=${lit('')}&Report=${lit('')}&Variant=${lit('')}&JobName=${lit('')}&$format=json`;
  const jobs = (await get(`${JOBS}/JobListGet?${q}`, dest))
    .filter((j) => j.JobStatus === 'F')
    .sort((a, b) => (v2date(b.JobEndDateTime) || '').localeCompare(v2date(a.JobEndDateTime) || ''));
  for (const j of jobs.slice(0, 10)) { // newest first; stop at the first one for this planning area / version
    const params = paramMap(await get(`${JOBS}/JobParamValuesStructGet?JobName=${lit(j.JobName)}&JobCount=${lit(j.JobRunCount)}&$format=json`, dest));
    if (match(params)) return describeRun(j, params);
  }
  return null;
}

/**
 * Stock on hand per product and location: IBP initial stock (key figure STOCKINIT, planning data API) of the time
 * bucket that contains today, for one version. Returns [{ product, location, qty }].
 */
async function stockFromIBP(pa, version) {
  const c = cfg();
  const m = c.mapping || {};
  const period = m.period || 'PERIODID3_TSTAMP';
  const prd = m.product || 'PRDID', loc = m.location || 'LOCID';
  const now = Date.now();
  const day = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  // buckets around today (the bucket size depends on the planning area, e.g. month)
  const f = `${period} ge ${day(now - 62 * 864e5)} and ${period} lt ${day(now + 32 * 864e5)} and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${m.entitySet || pa}?$select=${prd},${loc},${period},STOCKINIT&$filter=${encodeURIComponent(f)}&$format=json`);
  const ts = (v) => Number(/-?\d+/.exec(String(v))?.[0]);
  const best = {}; // per product@location: latest bucket starting on/before today, else the earliest after
  for (const r of rows) {
    const k = `${r[prd]}@${r[loc]}`, t = ts(r[period]), qty = Number(r.STOCKINIT || 0);
    const cur = best[k];
    const better = !cur || (t <= now && (cur.t > now || t > cur.t)) || (t > now && cur.t > now && t < cur.t);
    if (better) best[k] = { product: r[prd], location: r[loc], t, qty };
  }
  return Object.values(best).filter((s) => s.qty > 0).map(({ product, location, qty }) => ({ product, location, qty }));
}

/** hours per display unit of a capacity key figure (CAPACITYUNITDISP); null = not a time unit (e.g. EA for supplier capacity) */
const HOURS_PER = { S: 1 / 3600, SEC: 1 / 3600, MIN: 1 / 60, STD: 1, H: 1, HR: 1, HUR: 1, TAG: 24, D: 24, DAY: 24 };

/**
 * Weekly capacity per resource from the planning data API: available and consumed (CAPACITYAVAILABLE / CAPACITYCONS),
 * converted to hours by each resource's display unit (CAPACITYUNITDISP: MIN, STD = hour, …). Supplier capacities in
 * pieces (EA) keep their quantity and unit. Returns CapacityLoad rows without scenario / week index.
 */
async function capacityFromIBP(pa, version) {
  const c = cfg();
  const m = c.mapping || {};
  const cap = c.capacity || {};
  const period = cap.period || 'PERIODID4_TSTAMP';
  const res = m.resourceId || 'RESID', loc = m.location || 'LOCID';
  const avail = cap.available || 'CAPACITYAVAILABLE', cons = cap.consumption || 'CAPACITYCONS', unit = cap.unit || 'CAPACITYUNITDISP';
  const at = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  const now = Date.now();
  const f = `${period} ge ${at(now - (cap.weeksBack ?? 8) * 7 * 864e5)} and ${period} lt ${at(now + (cap.weeksAhead ?? 60) * 7 * 864e5)} and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${m.entitySet || pa}?$select=${res},${loc},${unit},${period},${avail},${cons}&$filter=${encodeURIComponent(f)}&$format=json`);
  const round = (x) => Math.round(x * 100) / 100;
  return rows.map((r) => {
    const per = HOURS_PER[String(r[unit] || '').toUpperCase()];
    const a = Number(r[avail] || 0) * (per ?? 1), k = Number(r[cons] || 0) * (per ?? 1);
    return {
      resource: r[res], location: r[loc] || null, week_date: monday(localDay(r[period])), unit: per != null ? 'H' : String(r[unit] || 'EA'),
      available_hours: round(a), constrained_load_hours: round(k), unconstrained_load_hours: round(k),
      utilization_pct: a ? Math.round((1000 * k) / a) / 10 : 0, overload_hours: round(Math.max(0, k - a)),
    };
  });
}

/**
 * Resources of the production data structure (master data, e.g. BP8PDSRES): which resource a product at a location
 * loads with which production version, and seconds per unit (CAPACONSUMPTION / CAPACITYBASEQTY, base unit seconds).
 * Version-specific rows win over the baseline's.
 */
async function pdsResourcesFromIBP(pa, version) {
  const c = cfg();
  const cap = c.capacity || {};
  const type = cap.pdsResources || 'BP8PDSRES';
  const rows = await get(`${cap.masterDataPath || '/sap/opu/odata/IBP/MASTER_DATA_API_SRV'}/${type}?$select=PlanningAreaID,VersionID,PRDID,LOCID,PRODUCTIONVERSIONID,RESID,CAPACONSUMPTION,CAPACITYBASEQTY&$filter=${encodeURIComponent(`PlanningAreaID eq '${String(pa).replace(/'/g, "''")}'`)}&$format=json`);
  const own = rows.filter((r) => r.VersionID === version);
  const use = own.length ? own : rows.filter((r) => !r.VersionID || r.VersionID === '__BASELINE');
  const perUnit = cap.consumptionSecondsPer ?? 1; // CAPACONSUMPTION is in seconds (base unit S)
  return use.map((r) => ({
    product: r.PRDID, location: r.LOCID, prodVersion: r.PRODUCTIONVERSIONID, resource: r.RESID,
    secondsPerUnit: (Number(r.CAPACONSUMPTION || 0) * perUnit) / (Number(r.CAPACITYBASEQTY) || 1),
  }));
}

/**
 * Supplier capacities: transportation-lane resources (master data BP8TLANERESOURCE, cds.requires.ibp.capacity.supplierResources):
 * a lane from a supplier (location) to a plant for a component, and the capacity a received piece uses.
 */
async function laneResourcesFromIBP(pa, version) {
  const c = cfg();
  const cap = c.capacity || {};
  const rows = await get(`${cap.masterDataPath || '/sap/opu/odata/IBP/MASTER_DATA_API_SRV'}/${cap.supplierResources || 'BP8TLANERESOURCE'}?$select=VersionID,RESID,LOCFR,LOCTO,PRDID,CAPACONSUMPTION,CAPACITYBASEQTY&$filter=${encodeURIComponent(`PlanningAreaID eq '${String(pa).replace(/'/g, "''")}'`)}&$format=json`);
  const own = rows.filter((r) => r.VersionID === version);
  return (own.length ? own : rows.filter((r) => !r.VersionID || r.VersionID === '__BASELINE')).map((r) => ({
    resource: r.RESID, from: r.LOCFR, to: r.LOCTO, product: r.PRDID,
    perUnit: (Number(r.CAPACONSUMPTION) || 1) / (Number(r.CAPACITYBASEQTY) || 1),
  }));
}

/**
 * Forecast the run planned supply for, per product, location and week (cds.requires.ibp.forecast.keyFigure, default
 * FORECASTCONSTREXT "Forecast Constrained": the part of the open forecast, i.e. not yet consumed by sales orders, that
 * the run confirmed). Open forecast the run did not confirm (e.g. TCU-5G at 1310) has no supply to show.
 */
async function forecastFromIBP(pa, version) {
  const c = cfg();
  const f = c.forecast || {};
  const period = f.period || 'PERIODID4_TSTAMP', kf = f.keyFigure || 'FORECASTCONSTREXT';
  const at = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  const now = Date.now();
  const flt = `${period} ge ${at(now - 56 * 864e5)} and ${period} lt ${at(now + 420 * 864e5)} and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.mapping?.entitySet || pa}?$select=PRDID,LOCID,${kf},${period}&$filter=${encodeURIComponent(flt)}&$format=json`);
  return rows.filter((r) => Number(r[kf]) > 0).map((r) => {
    const date = localDay(r[period]);
    return { id: `FC:${r.PRDID}@${r.LOCID}@${date}`, product: r.PRDID, location: r.LOCID, date, qty: Number(r[kf]) };
  });
}

/**
 * Forecast fulfilment of an order-based version per product, location and week of the forecast: open forecast
 * (FORECASTOPEN, not consumed by sales orders) and how the run fulfils it, summed over the forecast priority classes
 * (FORECASTCONSTRINTIME / FORECASTCONSTRLATE with suffix '', 1, 2, 3; cds.requires.ibp.forecastFulfilment): on time,
 * late, and not covered = open − on time − late. Weeks without open forecast are left out (e.g. FG126, outside the run).
 */
async function forecastFulfilmentFromIBP(pa, version) {
  const c = cfg();
  const ff = c.forecastFulfilment || {};
  const period = ff.period || 'PERIODID4_TSTAMP', classes = ff.classes || ['', '1', '2', '3'];
  const open = ff.open || 'FORECASTOPEN', inTime = ff.inTime || 'FORECASTCONSTRINTIME', late = ff.late || 'FORECASTCONSTRLATE';
  const at = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  const now = Date.now();
  const flt = `${period} ge ${at(now - 56 * 864e5)} and ${period} lt ${at(now + 420 * 864e5)} and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const kfs = [open, ...classes.flatMap((k) => [`${inTime}${k}`, `${late}${k}`])];
  const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.mapping?.entitySet || pa}?$select=PRDID,LOCID,${period},${kfs.join(',')}&$filter=${encodeURIComponent(flt)}&$format=json`);
  const n = (x) => Number(x) || 0, r2 = (x) => Math.round(x * 100) / 100;
  return rows.filter((r) => n(r[open]) > 0).map((r) => {
    const o = n(r[open]), t = classes.reduce((s, k) => s + n(r[`${inTime}${k}`]), 0), l = classes.reduce((s, k) => s + n(r[`${late}${k}`]), 0);
    return { product: r.PRDID, location: r.LOCID, week_date: monday(localDay(r[period])), open_qty: r2(o), on_time_qty: r2(t), late_qty: r2(l), uncovered_qty: r2(Math.max(0, o - t - l)) };
  });
}

/** name of a version in IBP (VERSIONNAME of the planning data API; the API needs a key figure and a period filter) */
async function versionName(pa, version) {
  const c = cfg();
  const period = c.mapping?.period || 'PERIODID3_TSTAMP';
  const day = (t) => `datetime'${new Date(t).toISOString().slice(0, 10)}T00:00:00'`;
  const ver = `VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const read = async (f) => (await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.mapping?.entitySet || pa}?$select=VERSIONID,VERSIONNAME,SALESORDERREQUEST&$filter=${encodeURIComponent(f)}&$top=1&$format=json`))[0]?.VERSIONNAME;
  // a window around today answers in ~3 s; all periods since 2000 took ~17 s (only when the window has no data)
  const now = Date.now();
  return (await read(`${period} ge ${day(now - 31 * 864e5)} and ${period} lt ${day(now + 62 * 864e5)} and ${ver}`))
    || (await read(`${period} ge datetime'2000-01-01T00:00:00' and ${ver}`)) || null;
}

/**
 * Versions of a planning area that hold order-based planning sales orders (API_SALES), with their IBP name,
 * simulation version, number of sales order items and latest confirmation run.
 */
async function ibpVersions({ planningArea } = {}) {
  const c = cfg();
  const pa = planningArea || c.planningArea;
  const sales = `${c.salesPath || '/sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001'}/IBPSlsDocItem`;
  const esc = (v) => String(v).replace(/'/g, "''");
  const groups = await get(`${sales}?$apply=${encodeURIComponent(`filter(PlanningAreaID eq '${esc(pa)}')/groupby((VersionID,SimulationVersionID))`)}`);
  const out = await Promise.all(groups.map(async (g) => {
    const [salesOrders, name, run, planningData] = await Promise.all([
      count(sales, `PlanningAreaID eq '${esc(pa)}' and SimulationVersionID eq ${Number(g.SimulationVersionID)}`),
      versionName(pa, g.VersionID).catch(() => null),
      lastPlanningRun(pa, g.SimulationVersionID).catch(() => null), // needs the job API; optional
      hasPlanningData(pa, g.VersionID),
    ]);
    return { planningArea: pa, versionId: g.VersionID, versionName: name, simulationVersionId: g.SimulationVersionID, salesOrders,
      run: run?.text ?? null, runFinishedAt: run?.finishedAt ?? null, planningData };
  }));
  // a version without planning data is treated as deleted in IBP, even when the order API still returns its sales orders
  for (const v of out) if (v.planningData === false) LOG.info(`${pa} / ${v.versionId}${v.versionName ? ` (${v.versionName})` : ''}: ${v.salesOrders} sales orders in IBP but no planning data; not offered`);
  const versions = out.filter((v) => v.salesOrders > 0 && v.planningData !== false).sort((a, b) => (a.versionId === '__BASELINE' ? -1 : b.versionId === '__BASELINE' ? 1 : a.versionId.localeCompare(b.versionId)));
  // versions stored in the app that IBP no longer has (no sales orders, or no planning data, e.g. the deleted Test
  // Version) are removed; only reached when IBP answered (a failed read throws above and removes nothing; a failed
  // planning data check keeps the version)
  const inIbp = new Set(versions.map((v) => obpScenarioId(pa, v.versionId)));
  const stored = await dbRead(SELECT.from(cds.entities('hx.ibp.explain').Scenarios).columns('ID', 'version_id', 'plan_type').where({ planning_area: pa }));
  for (const s of stored) if (s.version_id && s.plan_type !== 'TS' && !inIbp.has(s.ID)) await deleteRun(s.ID);
  return versions;
}

/** number of rows of an OData V4 collection matching a filter ($count, no rows transferred) */
async function count(path, filter) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const res = await executeHttpRequest({ destinationName: cfg().destination || 'IBPExternal' },
    { method: 'get', url: `${path}?$filter=${encodeURIComponent(filter)}&$top=0&$count=true`, headers: { Accept: 'application/json' } });
  return Number(res.data?.['@odata.count'] ?? 0);
}

/**
 * Live state of an IBP scenario for order-based planning: its latest confirmation run (job parameter P_SIMID =
 * scenario ID without dashes), the run's simulation version (P_SIMVE) and how many orders IBP's order APIs return for it.
 */
async function scenarioStatus({ planningArea, scenarioId }) {
  const c = cfg();
  const pa = planningArea || c.planningArea;
  const simId = String(scenarioId || '').replace(/-/g, '').toUpperCase();
  const run = await lastPlanningRun(pa, null, (p) => p.P_AREA === pa && p.P_SIMID === simId);
  const out = { scenarioId, planningArea: pa, run: run?.text ?? null, runSummary: run?.summary ?? null, runFinishedAt: run?.finishedAt ?? null,
    simulationVersionId: run?.simulationVersionId ?? null, salesOrders: null, productionOrders: null, purchaseItems: null };
  if (run?.simulationVersionId == null) return out;
  const f = `SimulationVersionID eq ${Number(run.simulationVersionId)}`;
  [out.salesOrders, out.productionOrders, out.purchaseItems] = await Promise.all([
    count(`${c.salesPath || '/sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001'}/IBPSlsDocItem`, f),
    count(`${c.productionPath || '/sap/opu/odata4/ibp/api_production/srvd_a2x/ibp/api_production/0001'}/IBPProductionDoc`, f),
    count(`${c.purchasingPath || '/sap/opu/odata4/ibp/api_purchasing/srvd_a2x/ibp/api_purchasing/0001'}/IBPPurgDocItem`, f),
  ]);
  return out;
}

/**
 * Planned receipts of one IBP version with their inputs, in the shape buildPegging() expects:
 * production orders (+ components), purchase / transfer / subcontracting schedule lines (+ source or components).
 */
async function supplyFromIBP(pa, version, sim) {
  const c = cfg();
  const P = c.productionPath || '/sap/opu/odata4/ibp/api_production/srvd_a2x/ibp/api_production/0001';
  const U = c.purchasingPath || '/sap/opu/odata4/ibp/api_purchasing/srvd_a2x/ibp/api_purchasing/0001';
  const esc = (v) => String(v).replace(/'/g, "''");
  const pv = encodeURIComponent(`PlanningAreaID eq '${esc(pa)}' and VersionID eq '${esc(version)}'`);
  const sv = encodeURIComponent(`SimulationVersionID eq ${Number(sim)}`);
  const [prod, prodComp, items, lines, purgComp] = await Promise.all([
    get(`${P}/IBPProductionDoc?$filter=${pv}`),
    get(`${P}/IBPProductionDocComp?$filter=${sv}`),
    get(`${U}/IBPPurgDocItem?$filter=${pv}&$select=IBPPurgDocInt,IBPPurgDocType,IBPPurgDocExt,IBPPurgDocItem,IBPPurgSOSShipFromLocationID`),
    get(`${U}/IBPPurgDocSchdLn?$filter=${sv}`),
    get(`${U}/IBPPurgDocComp?$filter=${sv}`),
  ]);
  const by = (rows, k) => rows.reduce((m, r) => ((m[k(r)] ||= []).push(r), m), {});
  const comps = by(prodComp, (x) => x.IBPProdnDocInt);
  const subComps = by(purgComp, (x) => `${x.IBPPurgDocInt}|${x.IBPPurgDocScheduleLine}`);
  const item = Object.fromEntries(items.map((i) => [i.IBPPurgDocInt, i]));
  const num = Number;
  // base unit of measure per product, from every document that mentions it
  const units = {};
  const unit = (product, uom) => { if (product && uom && !units[product]) units[product] = uom; };
  prod.forEach((p) => unit(p.IBPProdnProductID, p.IBPProdnProductBaseUnit));
  prodComp.forEach((x) => unit(x.IBPProdnCompProductID, x.IBPProdnCompProductBaseUnit));
  lines.forEach((l) => unit(l.ProductID, l.ProductBaseUnit));
  purgComp.forEach((x) => unit(x.ProductID, x.ProductBaseUnit));

  const receipts = prod.filter((p) => num(p.IBPProdnReceiptQuantity) > 0).map((p) => ({
    id: `${p.IBPProdnDocType} ${p.IBPProdnDocExt || p.IBPProdnDocInt}`, kind: 'PRODUCTION', released: Boolean(p.IBPProdnDocExt),
    product: p.IBPProdnProductID, location: p.IBPProdnLocationID,
    date: localDay(p.IBPProdnGoodsReceiptDateTime || p.IBPProdnPlannedDateTime), qty: num(p.IBPProdnReceiptQuantity),
    ordered: num(p.IBPProdnOrderedQuantity) || num(p.IBPProdnReceiptQuantity), // incl. assembly scrap: what loads the resource
    plannedByRun: p.IBPProdnDocType === 'INHPLANORD' && !p.IBPProdnDocIsFixed, // a planned order the run may create or move
    prodVersion: p.IBPPDStrucProdnVers || null, // production version: which PDS resources the order loads
    inputs: (comps[p.IBPProdnDocInt] || []).map((x) => ({
      product: x.IBPProdnCompProductID, location: x.IBPProdnCompLocationID, date: localDay(x.IBPProdnCompReqDateTime), qty: num(x.IBPProdnCompReqQuantity),
    })),
  }));
  for (const l of lines) {
    const i = item[l.IBPPurgDocInt];
    if (!i || num(l.IBPPurgReceiptQuantity) <= 0) continue; // other planning area / version, or no receipt
    const type = i.IBPPurgDocType || '';
    const kind = /^ST[OR]_/.test(type) ? 'TRANSFER' : /^SP[OR]_/.test(type) ? 'SUBCONTRACT' : 'PURCHASE';
    receipts.push({
      id: `${type} ${i.IBPPurgDocExt || i.IBPPurgDocInt}/${l.IBPPurgDocScheduleLine}`, kind, released: Boolean(i.IBPPurgDocExt),
      product: l.ProductID, location: l.ShipToLocationID,
      date: localDay(l.IBPPurgReceiptDateTime || l.IBPPurgDeliveryDateTime), qty: num(l.IBPPurgReceiptQuantity),
      supplier: kind === 'TRANSFER' ? null : l.ShipFromLocationID || i.IBPPurgSOSShipFromLocationID || null,
      plannedByRun: /^(PR|STR|SPR)_/.test(type), // requisitions are planned by the run; orders (PO, STO, SPO) come fixed from S/4
      inputs: kind === 'TRANSFER'
        ? [{ product: l.ProductID, location: l.ShipFromLocationID, date: localDay(l.IBPPurgRequirementDateTime), qty: num(l.IBPPurgRequirementQuantity) || num(l.IBPPurgReceiptQuantity) }]
        : kind === 'SUBCONTRACT'
          ? (subComps[`${l.IBPPurgDocInt}|${l.IBPPurgDocScheduleLine}`] || []).map((x) => ({
            product: x.ProductID, location: x.ShipFromLocationID, date: localDay(x.IBPPurgCompRqmtDateTime), qty: num(x.IBPPurgCompRqmtQuantity),
          }))
          : [],
    });
  }
  receipts.units = units;
  return receipts;
}

module.exports = {
  syncFromIBP, ingestPlanRun, ibpScenarios, ibpVersions, syncOrdersFromIBP, supplyFromIBP, lastPlanningRun, scenarioStatus, fulfil,
  jobs: { paramMap, isRunFor, describeRun },
  // shared with the time-series module (ibp-timeseries.js)
  internal: { cfg, get, localDay, JOBS, lit, v2date, paramMap, insertInBatches, sameRun, deleteRun, dbRead },
  runs: { obpDecision, sameRun, deleteRun, obpScenarioId, lockToRun, orderAttributes },
};
