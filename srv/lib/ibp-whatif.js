'use strict';
/**
 * What-if on an order-based planning area (OBP7F): a capacity change written to the version selected in the app (Base
 * Version included; cds.requires.ibp.whatIfBaseVersion: false forbids it; none given: cds.requires.ibp.whatIf.<area>,
 * default PV0003), the supply planning run started on it for the products that load the resource, and Undo.
 *
 * Capacity Available Adjusted (CAPACITYAVAILABLEADJ) has the base planning level DAYRES (resource + day): a weekly
 * change is spread evenly over the week's working days (days with capacity). The adjustment replaces the S/4 capacity,
 * so each day is written as its current final capacity plus its share of the change. The day's previous adjustment
 * (or none) is kept for Undo; "none" is restored with the null indicator (a null value would store 0 = no capacity).
 * Every change is logged in WhatIfChanges.
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');

const P = () => cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV';
const HOURS_PER = { S: 1 / 3600, SEC: 1 / 3600, MIN: 1 / 60, STD: 1, H: 1, HR: 1, HUR: 1, TAG: 24, D: 24, DAY: 24 };
const esc = (v) => String(v).replace(/'/g, "''");
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(Date.parse(`${s}T00:00:00Z`) + n * 864e5));
const dayOf = (v) => iso(new Date(Number(/-?\d+/.exec(String(v))[0])));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** names the step of a failed IBP call (shown in the error) */
const step = (name, p) => p.catch((e) => { e.step ??= name; throw e; });

const isBase = (v) => /^_*BASELINE$/i.test(String(v || ''));
/** the version a change goes to: the given one (the version selected in the app), else the area's what-if version */
function whatIfVersion(pa, version = null) {
  const v = version || { OBP7F: 'PV0003', ...(cds.env.requires?.ibp?.whatIf || {}) }[pa];
  if (!v) throw Object.assign(new Error(`No what-if version configured for ${pa} (cds.requires.ibp.whatIf)`), { code: 400 });
  if (isBase(v) && cds.env.requires?.ibp?.whatIfBaseVersion === false) throw Object.assign(new Error('Changes to the Base Version are switched off (cds.requires.ibp.whatIfBaseVersion)'), { code: 400 });
  return isBase(v) ? '__BASELINE' : v;
}

/**
 * Keep a stored run as it is (all its rows under another ID) before a planning run replaces it, to compare the new run
 * with; one snapshot per run (the previous one is replaced). Not tied to an IBP version: never reloaded or removed by a sync.
 */
async function snapshotRun(scenario, label) {
  const E = cds.entities('hx.ibp.explain');
  const snap = `${scenario}`.slice(0, 22) + '_BEFORE';
  await cds.tx(async (tx) => {
    const sc = await tx.run(SELECT.one.from(E.Scenarios).where({ ID: scenario }));
    if (!sc) throw Object.assign(new Error(`Run ${scenario} is not loaded in the app; open the version first`), { code: 400 });
    for (const e of Object.values(E)) {
      if (e.query || !e.keys?.scenario) continue; // rows of a run (entities keyed by scenario)
      await tx.run(DELETE.from(e).where({ scenario: snap }));
      const rows = await tx.run(SELECT.from(e).where({ scenario }));
      for (let i = 0; i < rows.length; i += 1000) if (rows.length) await tx.run(INSERT.into(e).entries(rows.slice(i, i + 1000).map((r) => ({ ...r, scenario: snap }))));
    }
    await tx.run(DELETE.from(E.Scenarios).where({ ID: snap }));
    await tx.run(INSERT.into(E.Scenarios).entries({ ...sc, ID: snap, baseline: snap, version_id: null, load_version: sc.load_version,
      name: `${sc.version_name || sc.name} before ${label}`, version_name: `${sc.version_name || sc.name} (before ${label})`,
      description: `${sc.description || ''} Kept as it was before ${label}, to compare the new planning run with.`.trim() }));
  });
  LOG.info(`run ${scenario} kept as ${snap} (before ${label})`);
  return snap;
}

async function http(method, url, data) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destinationName = cds.env.requires?.ibp?.destination || 'IBPExternal';
  return (await executeHttpRequest({ destinationName }, { method, url, data, timeout: 120000, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } })).data;
}

/** a resource's capacity per day in a version: available, adjustment (null = none), final, display unit */
async function capacityDays(pa, version, resource, from, to) {
  const f = `RESID eq '${esc(resource)}' and VERSIONID eq '${esc(version)}' and PERIODID0_TSTAMP ge datetime'${from}T00:00:00' and PERIODID0_TSTAMP lt datetime'${to}T00:00:00'`;
  const rows = (await http('get', `${P()}/${pa}?$select=RESID,PERIODID0_TSTAMP,CAPACITYUNITDISP,CAPACITYAVAILABLE,CAPACITYAVAILABLEADJ,CAPACITYAVAILABLEADJ_isNull,CAPACITYAVAILABLEFIN&$filter=${encodeURIComponent(f)}&$format=json`)).d.results;
  return rows.map((r) => ({ day: dayOf(r.PERIODID0_TSTAMP), unit: String(r.CAPACITYUNITDISP || 'H').toUpperCase(), available: Number(r.CAPACITYAVAILABLE) || 0,
    adj: r.CAPACITYAVAILABLEADJ_isNull ? null : Number(r.CAPACITYAVAILABLEADJ), fin: Number(r.CAPACITYAVAILABLEFIN) || 0 })).sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * one write transaction (committed) of a key figure at its base planning level: keys = the root attributes (period as
 * 'YYYY-MM-DD'), rows [{ k: { <attribute>: value }, value }]; clear: the null indicator instead of a value. Returns
 * IBP's messages (none = accepted).
 */
async function writeCells(pa, version, keys, kf, rows, { clear = false } = {}) {
  if (!rows.length) return [];
  if (mode() === 'mock') { LOG.info(`mock write-back: ${rows.length} ${kf} values for ${pa} ${version} not sent to IBP`); return []; }
  const t = (await http('get', `${P()}/getTransactionID?$format=json`)).d;
  const id = t.Value || Object.values(t).find((v) => typeof v === 'string' && v.length >= 16);
  const fields = [...keys, kf, ...(clear ? [`${kf}_isNull`] : [])].join(',');
  const cell = (k, v) => (/TSTAMP$/.test(k) ? `/Date(${Date.parse(`${v}T00:00:00Z`)})/` : v);
  await http('post', `${P()}/${pa}Trans`, {
    Transactionid: id, AggregationLevelFieldsString: fields, VersionID: version, DoCommit: true,
    [`Nav${pa}`]: rows.map((r) => ({ ...Object.fromEntries(keys.map((k) => [k, cell(k, r.k[k])])),
      ...(clear ? { [kf]: null, [`${kf}_isNull`]: true } : { [kf]: String(Math.round(r.value * 1000) / 1000) }) })),
  });
  for (let i = 0; i < 10; i++) { // IBP processes the transaction asynchronously; messages appear when it is done (none = fine)
    await sleep(3000);
    const m = (await http('get', `${P()}/${pa}Message?$filter=${encodeURIComponent(`Transactionid eq '${id}'`)}&$format=json`)).d.results;
    if (m.length) return m.map((x) => x.MsgText);
  }
  return [];
}

/** capacity (base planning level DAYRES: resource + day) */
const write = (pa, version, rows, opts) => writeCells(pa, version, ['RESID', 'PERIODID0_TSTAMP'], 'CAPACITYAVAILABLEADJ',
  rows.map((r) => ({ k: { RESID: r.resource, PERIODID0_TSTAMP: r.day }, value: r.value })), opts);

/**
 * Apply a capacity change: weeks = [{ weekOf: 'YYYY-MM-DD' (Monday), hours: change in hours (+ / −) }].
 * Returns the logged change with the days written (before / after, in the resource's unit and in hours).
 */
async function applyCapacity(pa, resource, weeks, user, target = null) {
  const version = whatIfVersion(pa, target);
  const E = cds.entities('hx.ibp.explain');
  const days = [], originals = [];
  for (const w of weeks.filter((x) => Number(x.hours))) {
    const cur = await capacityDays(pa, version, resource, w.weekOf, addDays(w.weekOf, 7));
    const working = cur.filter((d) => d.fin > 0);
    if (!working.length) throw Object.assign(new Error(`${resource} has no capacity in ${version} in the week of ${w.weekOf}`), { code: 400 });
    const perUnit = HOURS_PER[working[0].unit] ?? 1; // hours per display unit (e.g. seconds: 1/3600)
    const share = Number(w.hours) / perUnit / working.length;
    for (const d of working) {
      const value = Math.max(0, d.fin + share);
      days.push({ resource, day: d.day, value, unit: d.unit, beforeHours: Math.round(d.fin * perUnit * 100) / 100, afterHours: Math.round(value * perUnit * 100) / 100 });
      originals.push({ resource, day: d.day, adj: d.adj });
    }
  }
  if (!days.length) throw Object.assign(new Error('No change to write'), { code: 400 });
  const messages = await write(pa, version, days);
  const ID = cds.utils.uuid();
  await cds.tx(async (tx) => tx.run(INSERT.into(E.WhatIfChanges).entries({
    ID, planning_area: pa, version, resource, kind: 'ADJUST_CAPACITY', status: messages.length ? 'REJECTED' : 'WRITTEN', changed_by: user,
    weeks: JSON.stringify(weeks), written: JSON.stringify(days), originals: JSON.stringify(originals), messages: [mode() === 'mock' ? 'mock: not sent to IBP' : null, ...messages].filter(Boolean).join(' | ').slice(0, 1000) || null,
  })));
  LOG.info(`what-if ${ID}: ${resource} in ${pa} ${version}: ${days.length} days written by ${user}${messages.length ? `; IBP: ${messages.join(' | ')}` : ''}`);
  return { id: ID, version, resource, days, messages, status: messages.length ? 'REJECTED' : 'WRITTEN' };
}

/** Undo a logged change: the days get their previous adjustment back (none: the null indicator) */
/**
 * Promotion correction (demand planner): the promotion's lift and dip weeks of one product, customer and location to
 * take out of the history the forecast learns from. Placeholder: recorded with the weeks and the values proposed,
 * nothing is sent to IBP yet (the key figure and level are still to be agreed); Undo only records it as undone.
 */
async function applyPromoCorrection(pa, { product, customer, location, promotion, weeks }, user) {
  const E = cds.entities('hx.ibp.explain'), ID = cds.utils.uuid();
  const summary = (weeks || []).map((w) => ({ week: w.week, role: w.role, sold: w.sold, normal: w.normal, ibpUses: w.ibpUses }));
  await cds.tx(async (tx) => tx.run(INSERT.into(E.WhatIfChanges).entries({
    ID, planning_area: pa, version: '__BASELINE', resource: `${promotion} · ${product} · ${customer} @ ${location}`, kind: 'PROMO_OUTLIER', status: 'WRITTEN', changed_by: user,
    weeks: JSON.stringify(weeks || []), written: JSON.stringify(summary), originals: '[]', messages: 'placeholder: not sent to IBP (promotion write-back still to be connected)',
  })));
  LOG.info(`promotion correction ${ID} (placeholder, not sent to IBP): ${promotion} ${product} ${customer} ${location}, ${summary.length} week(s) by ${user}`);
  return { id: ID, status: 'WRITTEN', mode: 'placeholder', weeks: summary, messages: [] };
}

async function undoCapacity(id, user) {
  const E = cds.entities('hx.ibp.explain');
  // own short transaction (not the request's): the update below runs in another one (SQLite has one connection)
  const c = await cds.tx((tx) => tx.run(SELECT.one.from(E.WhatIfChanges).where({ ID: id })));
  if (!c) throw Object.assign(new Error(`What-if change ${id} not found`), { code: 404 });
  if (c.status === 'UNDONE') return { id, status: 'UNDONE', messages: [] };
  if (c.kind === 'PROMO_OUTLIER') { // placeholder write-back: nothing was sent to IBP, nothing to restore
    await cds.tx(async (tx) => tx.run(UPDATE(E.WhatIfChanges).set({ status: 'UNDONE', undone_by: user }).where({ ID: id })));
    return { id, status: 'UNDONE', messages: [] };
  }
  const orig = JSON.parse(c.originals || '[]');
  const w = c.kind === 'ADJUST_DEMAND' || c.kind === 'CLEANSE_HISTORY'
    ? (rows, opts) => writeCells(c.planning_area, c.version, DEMAND_KEYS, c.kind === 'CLEANSE_HISTORY' ? cleansedKf() : demandKf(), rows.map((o) => ({ k: o.k, value: o.value })), opts)
    : write.bind(null, c.planning_area, c.version);
  const messages = [...await w(orig.filter((o) => o.adj == null), { clear: true }),
    ...await w(orig.filter((o) => o.adj != null).map((o) => ({ ...o, value: o.adj })))];
  if (c.kind === 'ADJUST_DEMAND' || c.kind === 'CLEANSE_HISTORY') require('./ibp-demand').clearCache();
  await cds.tx(async (tx) => tx.run(UPDATE(E.WhatIfChanges).set({ status: messages.length ? 'UNDO_REJECTED' : 'UNDONE', undone_by: user,
    messages: [c.messages, ...messages].filter(Boolean).join(' | ').slice(0, 1000) || null }).where({ ID: id })));
  return { id, status: messages.length ? 'UNDO_REJECTED' : 'UNDONE', messages };
}

/**
 * Demand plan override (time series, e.g. SBPDEMO): the demand planner's adjusted quantity (cds.requires.ibp.
 * demandPlanning.overrideKeyFigure, default ADJDEMANDPLANNINGQTY; it replaces the demand planning quantity in the final
 * demand plan) per product, customer, location and month. A product's new monthly total is spread over its cells in
 * proportion to their current final demand plan; the previous adjustment (or none) is kept for Undo.
 */
/**
 * Write-back mode (cds.requires.ibp.writeBack.mode or WRITEBACK_MODE): live (default) writes to IBP and starts
 * planning runs; mock writes nothing and starts nothing, but logs every change like a live one (for demos and tests).
 */
const mode = () => String(process.env.WRITEBACK_MODE || cds.env.requires?.ibp?.writeBack?.mode || 'live').toLowerCase() === 'mock' ? 'mock' : 'live';
const DEMAND_KEYS = ['PRDID', 'CUSTID', 'LOCID', 'PERIODID3_TSTAMP'];
const demandKf = () => cds.env.requires?.ibp?.demandPlanning?.overrideKeyFigure || 'ADJDEMANDPLANNINGQTY';
const monthAdd = (m, k) => { const d = new Date(`${m.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + k); return iso(d); };

/** a product's cells per month in a version: { month: [{ k, final, adj (null = none), statistical }] } */
async function demandCells(pa, version, product, months, scope = null) {
  const kf = demandKf(), uom = cds.env.requires?.ibp?.timeSeries?.uom || 'EA';
  const sorted = [...months].sort();
  const f = `PRDID eq '${esc(product)}'${scope?.customer ? ` and CUSTID eq '${esc(scope.customer)}'` : ''}${scope?.location ? ` and LOCID eq '${esc(scope.location)}'` : ''} and VERSIONID eq '${esc(version)}' and UOMTOID eq '${esc(uom)}' and PERIODID3_TSTAMP ge datetime'${sorted[0]}T00:00:00' and PERIODID3_TSTAMP lt datetime'${monthAdd(sorted.at(-1), 1)}T00:00:00'`;
  const rows = (await http('get', `${P()}/${pa}?$select=PRDID,CUSTID,LOCID,PERIODID3_TSTAMP,FINALDEMANDPLANNINGQTY,STATISTICALFORECASTQTY,${kf},${kf}_isNull&$filter=${encodeURIComponent(f)}&$format=json`)).d.results;
  const out = {};
  for (const r of rows) {
    const month = dayOf(r.PERIODID3_TSTAMP).slice(0, 7) + '-01';
    (out[month] ||= []).push({ k: { PRDID: r.PRDID, CUSTID: r.CUSTID, LOCID: r.LOCID, PERIODID3_TSTAMP: month },
      final: Number(r.FINALDEMANDPLANNINGQTY) || 0, statistical: Number(r.STATISTICALFORECASTQTY) || 0, adj: r[`${kf}_isNull`] ? null : Number(r[kf]) });
  }
  return out;
}

/** the months ahead of a product's plan for the action card: [{ month, statistical, final }] */
async function demandPreview(pa, product, months, version = '__BASELINE', scope = null) {
  const cells = await demandCells(pa, whatIfVersion(pa, version), product, months, scope);
  const sum = (l, f) => l.reduce((t, x) => t + f(x), 0);
  return months.map((m) => ({ month: m, statistical: Math.round(sum(cells[m] || [], (x) => x.statistical)), final: Math.round(sum(cells[m] || [], (x) => x.final)) }));
}

/**
 * Apply a demand override: months = [{ month: 'YYYY-MM-01', final: new total of the product's final demand plan }];
 * scope { customer, location }: only that customer's and location's plan (the total is then theirs)
 */
async function applyDemand(pa, product, months, user, target = '__BASELINE', scope = null) {
  const version = whatIfVersion(pa, target);
  const E = cds.entities('hx.ibp.explain');
  const cells = await demandCells(pa, version, product, months.map((m) => m.month), scope);
  const rows = [], originals = [], summary = [];
  for (const m of months) {
    const list = (cells[m.month] || []).filter((x) => x.final > 0);
    const now = list.reduce((t, x) => t + x.final, 0);
    if (!now || Math.round(now) === Math.round(Number(m.final))) continue; // nothing to spread on, or no change
    const factor = Math.max(0, Number(m.final)) / now;
    for (const x of list) { rows.push({ k: x.k, value: x.final * factor }); originals.push({ k: x.k, adj: x.adj }); }
    summary.push({ month: m.month, before: Math.round(now), after: Math.round(now * factor), cells: list.length });
  }
  if (!rows.length) throw Object.assign(new Error(`No change to write for ${product} (no final demand plan in these months, or the same values)`), { code: 400 });
  const messages = await writeCells(pa, version, DEMAND_KEYS, demandKf(), rows);
  require('./ibp-demand').clearCache();
  const ID = cds.utils.uuid();
  await cds.tx(async (tx) => tx.run(INSERT.into(E.WhatIfChanges).entries({
    ID, planning_area: pa, version, resource: scope?.customer ? `${product} · ${scope.customer}${scope.location ? ` @ ${scope.location}` : ''}` : product, kind: 'ADJUST_DEMAND', status: messages.length ? 'REJECTED' : 'WRITTEN', changed_by: user,
    weeks: JSON.stringify(months), written: JSON.stringify(summary), originals: JSON.stringify(originals), messages: [mode() === 'mock' ? 'mock: not sent to IBP' : null, ...messages].filter(Boolean).join(' | ').slice(0, 1000) || null,
  })));
  LOG.info(`demand override ${ID}: ${product} in ${pa} ${version}: ${rows.length} cells in ${summary.length} months by ${user}${messages.length ? `; IBP: ${messages.join(' | ')}` : ''}`);
  return { id: ID, version, product, months: summary, cells: rows.length, messages, status: messages.length ? 'REJECTED' : 'WRITTEN' };
}

/**
 * History cleansing (demand planner): the product's cleansed history (cds.requires.ibp.demandPlanning.
 * cleansedKeyFigure, default ZACTUALSQTYOUTLIERCORRECTED, the history the statistical forecast uses) for chosen months
 * of the Base Version, per customer, location and month; a month's new total is spread in proportion to its cells'
 * actual sales; the previous values (or none) are kept for Undo. months = [{ month: 'YYYY-MM-01', value }].
 */
const cleansedKf = () => cds.env.requires?.ibp?.demandPlanning?.cleansedKeyFigure || 'ZACTUALSQTYOUTLIERCORRECTED';
async function applyCleansing(pa, product, months, user, target = '__BASELINE') {
  const version = whatIfVersion(pa, target), kf = cleansedKf(), E = cds.entities('hx.ibp.explain');
  const uom = cds.env.requires?.ibp?.timeSeries?.uom || 'EA', sorted = months.map((m) => m.month).sort();
  const f = `PRDID eq '${esc(product)}' and VERSIONID eq '${esc(version)}' and UOMTOID eq '${esc(uom)}' and PERIODID3_TSTAMP ge datetime'${sorted[0]}T00:00:00' and PERIODID3_TSTAMP lt datetime'${monthAdd(sorted.at(-1), 1)}T00:00:00'`;
  const rows = (await http('get', `${P()}/${pa}?$select=PRDID,CUSTID,LOCID,PERIODID3_TSTAMP,ACTUALSQTY,${kf},${kf}_isNull&$filter=${encodeURIComponent(f)}&$format=json`)).d.results;
  const byMonth = {};
  for (const r of rows) {
    const month = dayOf(r.PERIODID3_TSTAMP).slice(0, 7) + '-01';
    (byMonth[month] ||= []).push({ k: { PRDID: r.PRDID, CUSTID: r.CUSTID, LOCID: r.LOCID, PERIODID3_TSTAMP: month }, actual: Number(r.ACTUALSQTY) || 0, adj: r[`${kf}_isNull`] ? null : Number(r[kf]) });
  }
  const write = [], originals = [], summary = [];
  for (const m of months) {
    const list = (byMonth[m.month] || []).filter((x) => x.actual > 0), act = list.reduce((t, x) => t + x.actual, 0);
    if (!act) continue;
    const now = list.reduce((t, x) => t + (x.adj ?? x.actual), 0), target2 = Math.max(0, Number(m.value));
    for (const x of list) { write.push({ k: x.k, value: (x.actual / act) * target2 }); originals.push({ k: x.k, adj: x.adj }); }
    summary.push({ month: m.month, actual: Math.round(act), before: Math.round(now), after: Math.round(target2), cells: list.length });
  }
  if (!write.length) throw Object.assign(new Error(`No sales history of ${product} in these months to cleanse`), { code: 400 });
  const messages = await writeCells(pa, version, DEMAND_KEYS, kf, write);
  require('./ibp-demand').clearCache();
  const ID = cds.utils.uuid();
  await cds.tx(async (tx) => tx.run(INSERT.into(E.WhatIfChanges).entries({
    ID, planning_area: pa, version, resource: product, kind: 'CLEANSE_HISTORY', status: messages.length ? 'REJECTED' : 'WRITTEN', changed_by: user,
    weeks: JSON.stringify(months), written: JSON.stringify(summary), originals: JSON.stringify(originals),
    messages: [mode() === 'mock' ? 'mock: not sent to IBP' : null, ...messages].filter(Boolean).join(' | ').slice(0, 1000) || null,
  })));
  LOG.info(`history cleansing ${ID}: ${product} in ${pa} ${version}: ${write.length} cells in ${summary.length} months by ${user} (${mode()})`);
  return { id: ID, version, product, months: summary, cells: write.length, messages, mode: mode(), status: messages.length ? 'REJECTED' : 'WRITTEN' };
}

/**
 * Start the supply planning run on the what-if version: the template of the Base Version's runs
 * (cds.requires.ibp.planningRunTemplate) with that run's parameters, version and simulation version of the what-if
 * version, no product restriction, today's planning date. IBP checks that the job user may read and write the version;
 * when it may not, nothing is started and IBP's reason is returned (started: false).
 * The job runs as a business user (JobUser; IBP refuses the communication user): cds.requires.ibp.planningRunJobUser,
 * else the user who scheduled the Base Version's run. Note: the API's TestModeInd does not prevent scheduling.
 */
async function runPlan(pa, { version: target = null, baseParams, simulationVersion, jobUser, products = [] }) {
  const version = whatIfVersion(pa, target);
  if (mode() === 'mock') return { started: false, version, reason: 'Write-back is in mock mode: no planning run is started in IBP.' };
  const c = cds.env.requires?.ibp || {};
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  // the user that may write the version must start the run (IBP checks its planning version access): BTPUSER with SAP_COM_0326
  const destinationName = c.planningRunDestination || c.destination || 'IBPExternal';
  const JOBS = '/sap/opu/odata/sap/BC_EXT_APPJOB_MANAGEMENT;v=0002';
  const tpl = c.planningRunTemplate || '/IBP/RM_CONFIRMATION_RUN_V2';
  const user = c.planningRunJobUser || jobUser;
  if (!user) throw Object.assign(new Error('No job user for the planning run (cds.requires.ibp.planningRunJobUser)'), { code: 400 });
  const p = { ...baseParams, P_AREA: pa, P_VERS: version.replace(/^_+/, ''), P_SIMVE: String(simulationVersion), P_DATE: iso(new Date()).replace(/-/g, '') };
  delete p.S_MATNR; delete p.P_SIMID; // not in an IBP scenario; products: the given ones (none: all)
  if (products.length) p.S_MATNR = products;
  const values = encodeURIComponent(JSON.stringify({ VALUES: Object.entries(p).map(([NAME, LOW]) => ({ NAME,
    T_VALUE: [].concat(LOW).map((x) => ({ SIGN: 'I', OPTION: 'EQ', LOW: String(x), HIGH: '' })) })) }));
  const call = async (fn, extra) => (await executeHttpRequest({ destinationName }, { method: 'post', headers: { Accept: 'application/json' },
    url: `${JOBS}/${fn}?JobTemplateName='${encodeURIComponent(tpl)}'&JobParameterValues='${values}'&JobParameterValuesSimple=''&JobUser='${encodeURIComponent(user)}'${extra}&$format=json` })).data.d;
  const check = await step('job check', call('JobScheduleCheck', ''));
  const errors = JSON.parse(check.ErrMessages || '[]').filter((m) => m.type === 'E').map((m) => m.message);
  if (errors.length) return { started: false, version, reason: [...new Set(errors)].join(' ') };
  const text = `BTP what-if: supply planning run on ${version}`;
  const r = await step('job schedule', call('JobSchedule', `&JobText='${encodeURIComponent(text)}'`));
  LOG.info(`what-if: planning run on ${pa} ${version} started as ${user} (${r.JobName} / ${r.JobRunCount})`);
  return { started: true, version, jobName: r.JobName, jobCount: r.JobRunCount, status: r.JobStatus };
}

/** status of a started job: S scheduled, R running, F finished, A aborted (IBP's codes) */
async function jobStatus(jobName, jobCount) {
  const c = cds.env.requires?.ibp || {};
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const r = (await executeHttpRequest({ destinationName: c.planningRunDestination || c.destination || 'IBPExternal' }, { method: 'get', headers: { Accept: 'application/json' },
    url: `/sap/opu/odata/sap/BC_EXT_APPJOB_MANAGEMENT;v=0002/JobStatusGet?JobName='${encodeURIComponent(jobName)}'&JobRunCount='${encodeURIComponent(jobCount)}'&$format=json` })).data.d;
  return { jobName, jobCount, status: r.JobStatus };
}

module.exports = { applyPromoCorrection, mode, step, isBase, snapshotRun, whatIfVersion, applyDemand, applyCleansing, cleansedKf, demandPreview, writeCells, applyCapacity, undoCapacity, runPlan, jobStatus, capacityDays };
