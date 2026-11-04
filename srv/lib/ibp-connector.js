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
const { buildPegging, balanceSeries, weekOf } = require('./ibp-pegging');

function cfg() {
  return cds.env.requires.ibp || {};
}

/** GET all rows of an OData V2 or V4 collection, following server-side paging (IBP pages at 100 rows) */
async function get(path, destinationName = cfg().destination || 'IBPExternal') {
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
async function syncOrdersFromIBP({ planningArea, versionId, simulationVersionId } = {}) {
  const c = cfg();
  const pa = planningArea || c.planningArea;
  const version = versionId || '__BASELINE';
  const base = c.salesPath || '/sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001';
  const esc = (v) => String(v).replace(/'/g, "''");
  let filter = `PlanningAreaID eq '${esc(pa)}' and VersionID eq '${esc(version)}'`;
  if (simulationVersionId != null) filter += ` and SimulationVersionID eq ${Number(simulationVersionId)}`;
  const items = await get(`${base}/IBPSlsDocItem?$filter=${encodeURIComponent(filter)}&$expand=_IBPSlsDocScheduleLine,_IBPSlsDocConfirmation`);

  // nothing to explain: do not create an empty run
  if (!items.length) return { scenario: null, orders: 0, confirmationSource: null };

  const sims = [...new Set(items.map((i) => i.SimulationVersionID))];
  if (sims.length > 1) {
    throw Object.assign(new Error(`${pa} / ${version} has several simulation versions (${sims.join(', ')}); pass simulationVersionId`), { code: 400 });
  }
  const fromIbp = items.some((i) => i._IBPSlsDocConfirmation.some((cf) => Number(cf.IBPSlsConfirmedQuantity) > 0));
  const source = fromIbp ? 'IBP confirmations' : 'S/4 confirmations (no IBP confirmations yet)';
  const scenario = `${pa}_${version.replace(/^_+/, '')}`.slice(0, 30);
  const tag = `${pa}-${version === '__BASELINE' ? 'B' : version}`; // short prefix for pegging / event keys
  const perDoc = items.reduce((m, i) => m.set(i.IBPSlsDocExt, (m.get(i.IBPSlsDocExt) || 0) + 1), new Map());

  const allOrders = items.map((i) => {
    const lines = i._IBPSlsDocScheduleLine;
    const demand = lines.filter((l) => Number(l.IBPSlsRequirementQuantity) > 0)
      .map((l) => ({ date: l.IBPSlsRequirementDateTime, qty: Number(l.IBPSlsRequirementQuantity) }));
    const supply = fromIbp
      ? i._IBPSlsDocConfirmation.filter((cf) => Number(cf.IBPSlsConfirmedQuantity) > 0)
        .map((cf) => ({ date: cf.IBPSlsConfirmedDateTime, qty: Number(cf.IBPSlsConfirmedQuantity) }))
      : lines.filter((l) => Number(l.IBPSlsExtConfirmedQuantity) > 0)
        .map((l) => ({ date: l.IBPSlsRequirementDateTime, qty: Number(l.IBPSlsExtConfirmedQuantity) }));
    const f = fulfil(demand, supply);
    const first = demand.map((d) => d.date).sort()[0] || lines[0]?.IBPSlsRequirementDateTime;
    return {
      scenario,
      order_id: perDoc.get(i.IBPSlsDocExt) > 1 ? `${i.IBPSlsDocExt}/${i.IBPSlsDocItem}` : i.IBPSlsDocExt,
      item: i.IBPSlsDocItem, customer: i.IBPSlsShipToParty,
      product: lines[0]?.ProductID, location: lines[0]?.ShipFromLocationID, uom: lines[0]?.ProductBaseUnit || null,
      req_date: first ? day(first) : null,
      lines: demand.map((d, n) => ({ ...d, n: n + 1 })),
      order_qty: f.total, confirmed_on_time: f.onTime, confirmed_late: f.late, unconfirmed: f.unconfirmed,
      max_delay_weeks: f.maxDelay,
      status: f.unconfirmed > 0 ? 'SHORT' : f.late > 0 ? 'LATE' : 'ON_TIME',
      revenue_at_risk_usd: 0, // no prices in API_SALES
      schedule_lines: supply.length ? supply.map((s) => `${day(s.date)}: ${s.qty}`).join('; ').slice(0, 200) : 'none confirmed',
    };
  });

  // orders requested before the cut-off (cds.requires.ibp.orderCutoffDays) are not shown: not in the order list,
  // KPIs, summary, trace or constraints. They still take their supply in the pegging below, as in IBP's plan.
  const cutDays = Number(c.orderCutoffDays) || 0;
  const cutoff = cutDays ? new Date(Date.now() - cutDays * 864e5).toISOString().slice(0, 10) : null;
  const orders = cutoff ? allOrders.filter((o) => !o.req_date || o.req_date >= cutoff) : allOrders;
  const excluded = allOrders.length - orders.length;
  if (!orders.length) return { scenario: null, orders: 0, excluded, cutoff, confirmationSource: null };

  // which IBP planning run job produced this data (needs the application job API; optional)
  let job = null;
  try {
    job = await lastPlanningRun(pa, sims[0]);
  } catch (e) {
    const r = e.cause?.response ?? e.response;
    LOG.warn(`planning run job not read (${r ? `HTTP ${r.status}` : e.message}); the run keeps its default name`);
  }

  // the version's name in IBP (e.g. "Base Version", "Test Version"), from the planning data API
  const vName = await versionName(pa, version).catch(() => null);
  // other versions are compared with the Base Version run of the same planning area, when it is loaded
  // (checked inside the write transaction below: a read in the request's own transaction would hold the only
  // SQLite connection while the write transaction waits for it)
  const baseRun = `${pa}_BASELINE`.slice(0, 30);

  // reconstructed pegging: sales order lines -> transfers -> production -> components -> purchases
  const supply = await supplyFromIBP(pa, version, sims[0]);
  // stock on hand (IBP initial stock) is supply available today: without it, requirements that IBP covers from
  // stock would be pegged to later receipts and shown as late
  const stock = await stockFromIBP(pa, version).catch((e) => {
    LOG.warn(`initial stock not read (${e.cause?.response?.status ?? e.message}); pegging without stock on hand`);
    return [];
  });
  for (const s of stock) { // already there: no arrival date, so it is never late and the oldest requirements use it first
    supply.push({ id: 'Stock on hand', kind: 'STOCK', product: s.product, location: s.location, date: null, qty: s.qty, released: true, inputs: [] });
  }
  const unitOf = { ...supply.units };
  orders.forEach((o) => { if (o.uom) unitOf[o.product] ||= o.uom; });
  const demands = allOrders.flatMap((o) => o.lines.map((l) => ({ id: `${o.order_id}/${l.n}`, orderId: o.order_id, product: o.product, location: o.location, date: l.date, qty: l.qty })));
  const peg = buildPegging({ demands, receipts: supply });
  const dates = [...demands.map((d) => day(d.date)), ...peg.pegs.flatMap((p) => [p.need_date, p.supply_date])].filter(Boolean).sort();
  const zero = dates[0];
  const W = (d) => weekOf(d, zero);
  const byOrder = Object.fromEntries(orders.map((o) => [o.order_id, o]));
  for (const o of allOrders) { o.req_week = W(o.req_date); delete o.lines; }

  const pegRows = peg.pegs.filter((p) => byOrder[p.order_id]).map((p) => ({ // shown orders only
    peg_id: `${tag}-${p.peg_id}`.slice(0, 40), scenario, parent_peg_id: p.parent_peg_id ? `${tag}-${p.parent_peg_id}`.slice(0, 40) : null,
    order_id: p.order_id, customer: byOrder[p.order_id].customer, fg_product: byOrder[p.order_id].product,
    peg_depth: p.peg_depth, bom_level: p.bom_level, product: p.product, location: p.location,
    need_date: p.need_date, need_week: W(p.need_date), supply_type: p.supply_type, supply_element: p.supply_element,
    supply_date: p.supply_date, supply_week: W(p.supply_date), pegged_qty: p.pegged_qty,
    order_req_week: byOrder[p.order_id].req_week, backlog_recovery: false, supplier: p.supplier,
    is_cause: Boolean(p.is_cause) && byOrder[p.order_id].status !== 'ON_TIME', // same rule as the constraint events
    uom: unitOf[p.product] || null,
  }));
  // constraints only for orders that are not on time; the biggest one is primary
  const eventRows = peg.events.filter((e) => byOrder[e.order_id] && byOrder[e.order_id].status !== 'ON_TIME').map((e, i) => {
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

  const { OrderFulfillment, ScenarioKPIs, Scenarios, PlanRuns, Pegging, ConstraintEvents, ComponentShortages } = cds.entities('hx.ibp.explain');
  await cds.tx(async (tx) => {
    await tx.run(DELETE.from(OrderFulfillment).where({ scenario }));
    if (orders.length) await tx.run(INSERT.into(OrderFulfillment).entries(orders));
    for (const [entity, rows] of [[Pegging, pegRows], [ConstraintEvents, eventRows], [ComponentShortages, shortageRows]]) {
      await tx.run(DELETE.from(entity).where({ scenario }));
      if (rows.length) await tx.run(INSERT.into(entity).entries(rows));
    }
    await tx.run(DELETE.from(ScenarioKPIs).where({ scenario }));
    await tx.run(INSERT.into(ScenarioKPIs).entries(kpis));
    const baseline = version === '__BASELINE' || !(await tx.run(SELECT.one.from(Scenarios).columns('ID').where({ ID: baseRun })))
      ? scenario : baseRun;
    await tx.run(DELETE.from(Scenarios).where({ ID: scenario }));
    await tx.run(INSERT.into(Scenarios).entries({
      ID: scenario, name: vName || `${pa} ${version === '__BASELINE' ? 'baseline' : version}`, baseline, planning_area: pa,
      run_job: job?.text ?? null, run_finished_at: job?.finishedAt ?? null,
      version_id: version, version_name: vName, simulation_version: sims[0],
      description: (`Version ${version}${vName ? ` (${vName})` : ''}. ` + (job ? `Planning run ${job.text}: ${job.summary}. ` : '') + `Sales orders from IBP ${pa} / ${version}; lateness from ${source}. Pegging reconstructed from IBP orders ` +
        `(date order, stock on hand = IBP initial stock${stock.length ? '' : ' (not available)'}, OBP priority rules not replayed). Week W00 starts ${zero}.` +
        (excluded ? ` ${excluded} sales order items requested before ${cutoff} are left out.` : '')).slice(0, 1000),
    }));
    await tx.run(INSERT.into(PlanRuns).entries({
      scenario, planning_area: pa, run_type: 'OBP_PRIORITY', source: 'IBP', status: 'SYNCED',
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      note: `${orders.length} sales order items, ${supply.length} receipts, ${pegRows.length} pegging rows, ${eventRows.length} constraints; lateness from ${source}`.slice(0, 500),
    }));
  });
  LOG.info(`synced ${scenario}: ${orders.length} sales order items, ${pegRows.length} pegging rows, ${eventRows.length} constraints, lateness from ${source}`);
  return { scenario, orders: orders.length, excluded, cutoff, confirmationSource: source, pegging: pegRows.length, constraints: eventRows.length, planningRun: job?.text ?? null, ...kpis };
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

function describeRun(job, params) {
  const bits = [RUN_TYPE[params.P_TYPE] || 'planning run', ALGO[params.P_ALGO] || params.P_ALGO,
    params.P_PRF && `profile ${params.P_PRF}`, `finished ${v2date(job.JobEndDateTime)?.slice(0, 16).replace('T', ' ')} UTC`,
    job.JobLogStatus === 'W' && 'with warnings', job.JobLogStatus === 'E' && 'with errors'].filter(Boolean);
  return {
    jobName: job.JobName, text: job.JobText, finishedAt: v2date(job.JobEndDateTime), template: job.TemplateName, summary: bits.join(', '),
    simulationVersionId: params.P_SIMVE ? Number(params.P_SIMVE) : null, scenarioId: params.P_SIMID || null,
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

/** name of a version in IBP (VERSIONNAME of the planning data API; the API needs a key figure and a period filter) */
async function versionName(pa, version) {
  const c = cfg();
  const period = c.mapping?.period || 'PERIODID3_TSTAMP';
  const f = `${period} ge datetime'2000-01-01T00:00:00' and VERSIONID eq '${String(version).replace(/'/g, "''")}'`;
  const rows = await get(`${c.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.mapping?.entitySet || pa}?$select=VERSIONID,VERSIONNAME,SALESORDERREQUEST&$filter=${encodeURIComponent(f)}&$top=1&$format=json`);
  return rows[0]?.VERSIONNAME || null;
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
    const [salesOrders, name, run] = await Promise.all([
      count(sales, `PlanningAreaID eq '${esc(pa)}' and SimulationVersionID eq ${Number(g.SimulationVersionID)}`),
      versionName(pa, g.VersionID).catch(() => null),
      lastPlanningRun(pa, g.SimulationVersionID).catch(() => null), // needs the job API; optional
    ]);
    return { planningArea: pa, versionId: g.VersionID, versionName: name, simulationVersionId: g.SimulationVersionID, salesOrders,
      run: run?.text ?? null, runFinishedAt: run?.finishedAt ?? null };
  }));
  return out.filter((v) => v.salesOrders > 0).sort((a, b) => (a.versionId === '__BASELINE' ? -1 : b.versionId === '__BASELINE' ? 1 : a.versionId.localeCompare(b.versionId)));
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
    date: p.IBPProdnGoodsReceiptDateTime || p.IBPProdnPlannedDateTime, qty: num(p.IBPProdnReceiptQuantity),
    inputs: (comps[p.IBPProdnDocInt] || []).map((x) => ({
      product: x.IBPProdnCompProductID, location: x.IBPProdnCompLocationID, date: x.IBPProdnCompReqDateTime, qty: num(x.IBPProdnCompReqQuantity),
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
      date: l.IBPPurgReceiptDateTime || l.IBPPurgDeliveryDateTime, qty: num(l.IBPPurgReceiptQuantity),
      supplier: kind === 'TRANSFER' ? null : l.ShipFromLocationID || i.IBPPurgSOSShipFromLocationID || null,
      inputs: kind === 'TRANSFER'
        ? [{ product: l.ProductID, location: l.ShipFromLocationID, date: l.IBPPurgRequirementDateTime, qty: num(l.IBPPurgRequirementQuantity) || num(l.IBPPurgReceiptQuantity) }]
        : kind === 'SUBCONTRACT'
          ? (subComps[`${l.IBPPurgDocInt}|${l.IBPPurgDocScheduleLine}`] || []).map((x) => ({
            product: x.ProductID, location: x.ShipFromLocationID, date: x.IBPPurgCompRqmtDateTime, qty: num(x.IBPPurgCompRqmtQuantity),
          }))
          : [],
    });
  }
  receipts.units = units;
  return receipts;
}

module.exports = { syncFromIBP, ingestPlanRun, ibpScenarios, ibpVersions, syncOrdersFromIBP, supplyFromIBP, lastPlanningRun, scenarioStatus, fulfil, jobs: { paramMap, isRunFor, describeRun } };
