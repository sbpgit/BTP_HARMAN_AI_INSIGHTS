'use strict';
// Smoke tests for the explain service.
// Run: npm test   (uses in-memory SQLite, no seed data is loaded)
const cds = require('@sap/cds');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { GET } = cds.test(__dirname + '/..');

const fn = async (path) => (await GET(`/odata/v4/explain/${path}`)).data;

describe('planning explainability', () => {
  it('unknown order returns 404', async () => {
    await assert.rejects(fn("explainOrder(scenario='BASE',orderId='99999999',narrate=false)"), /404/);
  });
});

describe('IBP planning run job', () => {
  const { jobs: { paramMap, isRunFor, describeRun } } = require('../srv/lib/ibp-connector');
  // as returned by JobListGet / JobParamValuesStructGet for #OBP004
  const job = { JobName: 'FA163E8F52331FD1B58D2939D6D90F96', JobRunCount: 'desMDnDv', JobText: '#OBP004', TemplateName: '/IBP/RM_CONFIRMATION_RUN_V2',
    JobStatus: 'F', JobLogStatus: 'I', JobEndDateTime: '/Date(1793368458000)/' };
  const params = paramMap([['P_ALGO', 'FIN_HEUR'], ['P_AREA', 'OBP7F'], ['P_PRF', 'NEW_SUPPLY_RUN'], ['P_REST', '        0'],
    ['P_SIMVE', '-4685'], ['P_TYPE', 'C'], ['P_VERS', 'BASELINE']].map(([JobParameterName, Low]) => ({ JobParameterName, Low })));

  it('matches the run to planning area and simulation version of the sales orders', () => {
    assert.strictEqual(isRunFor(params, 'OBP7F', -4685), true);
    assert.strictEqual(isRunFor(params, 'OBP7F', -4760), false); // PV001
    assert.strictEqual(isRunFor(params, 'SBPDEMO', -4685), false);
  });

  it('describes the run', () => {
    assert.deepStrictEqual(describeRun(job, params), {
      jobName: 'FA163E8F52331FD1B58D2939D6D90F96', text: '#OBP004', finishedAt: '2026-10-30T13:54:18.000Z', template: '/IBP/RM_CONFIRMATION_RUN_V2',
      summary: 'confirmation run, finite heuristic, profile NEW_SUPPLY_RUN, finished 2026-10-30 13:54 UTC',
      simulationVersionId: -4685, scenarioId: null, planningDate: null, planningStart: null, referenceDay: null,
    });
  });
});

describe('IBP sales order lateness', () => {
  const { fulfil } = require('../srv/lib/ibp-connector');

  it('splits confirmations into on time, late and unconfirmed (IBP order 249259)', () => {
    const f = fulfil(
      [{ date: '2026-02-19T23:00:00Z', qty: 1200 }],
      [{ date: '2026-02-23T23:00:00Z', qty: 321 }, { date: '2026-02-19T23:00:00Z', qty: 600 }]
    );
    assert.deepStrictEqual(f, { total: 1200, onTime: 600, late: 321, unconfirmed: 279, maxDelay: 1 });
  });

  it('reconstructs pegging and finds where lateness starts', () => {
    const { buildPegging } = require('../srv/lib/ibp-pegging');
    // FG@6010 is supplied by a transfer from 6000; FG@6000 is produced from RM bought from SUP1
    const { pegs, events } = buildPegging({
      today: '2026-01-01',
      demands: [{ id: 'SO1/1', orderId: 'SO1', product: 'FG', location: '6010', date: '2026-03-10', qty: 100 }],
      receipts: [
        { id: 'STO 1', kind: 'TRANSFER', product: 'FG', location: '6010', date: '2026-03-12', qty: 100,
          inputs: [{ product: 'FG', location: '6000', date: '2026-03-05', qty: 100 }] },
        { id: 'PLO 1', kind: 'PRODUCTION', product: 'FG', location: '6000', date: '2026-03-08', qty: 100,
          inputs: [{ product: 'RM', location: '6000', date: '2026-03-01', qty: 200 }] },
        { id: 'PR 1', kind: 'PURCHASE', product: 'RM', location: '6000', date: '2026-02-25', qty: 150, supplier: 'SUP1', inputs: [] },
      ],
    });
    const at = (p) => `${p.product}@${p.location} L${p.bom_level} ${p.supply_type} ${p.pegged_qty}${p.late ? ' late' : ''}`;
    assert.deepStrictEqual(pegs.map(at), [
      'FG@6010 L0 TRANSFER 100 late',
      'FG@6000 L0 PRODUCTION 100 late',
      'RM@6000 L1 PURCHASE 150',
      'RM@6000 L1 NOT_COVERED 50 late',
    ]);
    // lateness starts at the 50 RM nobody planned, not at the on-time purchase
    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(
      (({ constraint_type, constraint_product, constraint_location, bom_level, qty, is_primary, root_cause_path }) =>
        ({ constraint_type, constraint_product, constraint_location, bom_level, qty, is_primary, root_cause_path }))(events[0]),
      { constraint_type: 'MATERIAL', constraint_product: 'RM', constraint_location: '6000', bom_level: 1, qty: 50, is_primary: true, root_cause_path: 'FG > FG > RM' });
    assert.match(events[0].detail, /No planned receipt covers 50 units of RM at 6000/);
  });

  it('blames the level where the delay arises, and flags past-due demand', () => {
    const { buildPegging } = require('../srv/lib/ibp-pegging');
    // order requested in February, supply only planned from October: a 2-day production delay below does not explain it
    const { events } = buildPegging({
      today: '2026-10-29',
      demands: [{ id: 'SO2/1', orderId: 'SO2', product: 'FG', location: '6010', date: '2026-02-19', qty: 100 }],
      receipts: [
        { id: 'STR 7', kind: 'TRANSFER', product: 'FG', location: '6010', date: '2026-11-01', qty: 100,
          inputs: [{ product: 'FG', location: '6000', date: '2026-10-28', qty: 100 }] },
        { id: 'PLO 7', kind: 'PRODUCTION', product: 'FG', location: '6000', date: '2026-10-30', qty: 100, inputs: [] },
      ],
    });
    assert.deepStrictEqual(events.map((e) => [e.constraint_type, e.constraint_object, e.constraint_location]), [['PAST_DUE', 'STR 7', '6010']]);
    assert.match(events[0].detail, /needed by 2026-02-19, before the planning run starts \(2026-10-29\); the earliest planned supply \(STR 7\) arrives 2026-11-01, 255 day\(s\) late/);
  });

  it('uses stock on hand before later receipts, and stock is never late', () => {
    const { buildPegging } = require('../srv/lib/ibp-pegging');
    // as in OBP7F: a transfer out of 1010 is covered by production + stock, not by production a week later
    const { pegs, events } = buildPegging({
      today: '2026-11-03',
      demands: [{ id: 'SO/1', orderId: 'SO', product: 'FG', location: '1310', date: '2026-11-05', qty: 100 }],
      receipts: [
        { id: 'STR 1', kind: 'TRANSFER', product: 'FG', location: '1310', date: '2026-11-05', qty: 100,
          inputs: [{ product: 'FG', location: '1010', date: '2026-11-04', qty: 100 }] },
        { id: 'PLO 1', kind: 'PRODUCTION', product: 'FG', location: '1010', date: '2026-11-04', qty: 60, inputs: [] },
        { id: 'PLO 2', kind: 'PRODUCTION', product: 'FG', location: '1010', date: '2026-11-11', qty: 60, inputs: [] },
        { id: 'Stock on hand', kind: 'STOCK', product: 'FG', location: '1010', date: null, qty: 40, inputs: [] },
      ],
    });
    assert.deepStrictEqual(pegs.map((p) => `${p.supply_element} ${p.pegged_qty}${p.late ? ' late' : ''}`), ['STR 1 100', 'Stock on hand 40', 'PLO 1 60']);
    assert.strictEqual(events.length, 0);
  });

  it('allocates confirmations to the earliest requested line first', () => {
    const f = fulfil(
      [{ date: '2026-03-10', qty: 100 }, { date: '2026-03-01', qty: 100 }],
      [{ date: '2026-03-05', qty: 150 }]
    );
    assert.deepStrictEqual(f, { total: 200, onTime: 50, late: 100, unconfirmed: 50, maxDelay: 1 });
  });
});

describe('stored runs: kept until IBP has a new planning run', () => {
  const { runs: { obpDecision, deleteRun } } = require('../srv/lib/ibp-connector');
  const { tsDecision } = require('../srv/lib/ibp-timeseries');
  const stored = { ID: 'OBP7F_BASELINE', run_job: 'Order-Based Planning: Supply Planning Run', run_finished_at: '2026-11-13T14:13:00.000Z', simulation_version: -4685 };
  const groups = [{ SimulationVersionID: -4685 }];
  const job = (finishedAt) => ({ text: stored.run_job, finishedAt });

  it('order-based version: same run kept, new run loaded, missing version removed', () => {
    assert.deepStrictEqual(obpDecision(null, groups, job('2026-11-13T14:13:00Z')), { action: 'load' });
    assert.strictEqual(obpDecision(stored, groups, job('2026-11-13T14:13:00Z')).action, 'keep'); // same time, other format
    assert.strictEqual(obpDecision(stored, groups, job('2026-11-18T09:00:00Z')).action, 'load');
    assert.strictEqual(obpDecision(stored, [], null).action, 'remove');
    assert.strictEqual(obpDecision(stored, [{ SimulationVersionID: -4700 }], null).action, 'load');
    assert.deepStrictEqual(obpDecision(stored, groups, null), { action: 'keep', reason: 'no-run-job' });
    assert.deepStrictEqual(obpDecision(stored, groups, undefined), { action: 'keep', reason: 'job-check-failed' });
    assert.strictEqual(obpDecision({ ...stored, run_job: null, run_finished_at: null }, groups, job('2026-11-13T14:13:00Z')).action, 'load');
    assert.strictEqual(obpDecision(stored, groups, job('2026-11-13T14:13:00Z'), false).action, 'remove'); // no planning data
    assert.strictEqual(obpDecision(stored, groups, job('2026-11-13T14:13:00Z'), null).action, 'keep'); // not checked
  });

  it('time-series run: same run kept, new run loaded, scenario gone removed', () => {
    const s = { ID: 'SBPDEMO_FIN', run_job: 'S&OP Operator - 106', run_finished_at: '2026-11-16T08:00:00Z', simulation: 'ABC123', load_version: 2 };
    const r = { code: 'FIN', jobText: 'S&OP Operator - 106', finishedAt: '2026-11-16T08:00:00.000Z', simulation: 'ABC123' };
    const scenarios = [{ IBPScenarioID: 'ABC123' }];
    assert.strictEqual(tsDecision(s, r, scenarios).action, 'keep');
    assert.strictEqual(tsDecision({ ...s, load_version: 1 }, r, scenarios).action, 'load'); // stored by an older app version
    assert.strictEqual(tsDecision(s, { ...r, finishedAt: '2026-11-17T08:00:00Z' }, scenarios).action, 'load');
    assert.strictEqual(tsDecision(s, { ...r, simulation: 'XYZ999' }, scenarios).action, 'load');
    assert.strictEqual(tsDecision(undefined, r, scenarios).action, 'load');
    assert.strictEqual(tsDecision(s, { code: 'FIN', unreadable: true }, []).action, 'remove');
    assert.strictEqual(tsDecision(s, { code: 'FIN', unreadable: true }, scenarios).action, 'keep');
    assert.strictEqual(tsDecision(s, { code: 'FIN', unreadable: true }, null).action, 'keep'); // scenarios not read: nothing removed
    assert.strictEqual(tsDecision(undefined, { code: 'FIN', unreadable: true }, []).action, 'none');
  });

  it('removing a run deletes its rows and keeps other runs', async () => {
    const E = cds.entities('hx.ibp.explain');
    await INSERT.into(E.Scenarios).entries([{ ID: 'GONE', planning_area: 'OBP7F' }, { ID: 'KEPT', planning_area: 'OBP7F' }]);
    await INSERT.into(E.CapacityLoad).entries([{ scenario: 'GONE', resource: 'R1', week: 1 }, { scenario: 'KEPT', resource: 'R1', week: 1 }]);
    await INSERT.into(E.ScenarioKPIs).entries([{ scenario: 'GONE', orders: 1 }, { scenario: 'KEPT', orders: 2 }]);
    await deleteRun('GONE');
    assert.deepStrictEqual((await SELECT.from(E.Scenarios).columns('ID')).map((x) => x.ID), ['KEPT']);
    assert.deepStrictEqual((await SELECT.from(E.CapacityLoad).columns('scenario')).map((x) => x.scenario), ['KEPT']);
    assert.deepStrictEqual((await SELECT.from(E.ScenarioKPIs).columns('scenario')).map((x) => x.scenario), ['KEPT']);
  });
});

describe('the planning run as IBP planned it (S/4 changes after the run show after the next run)', () => {
  const { runs: { lockToRun } } = require('../srv/lib/ibp-connector');
  const run = '2026-11-19T13:24:09Z';
  const o = (order_id, updated_at, extra = {}) => ({ scenario: 'X', order_id, updated_at, not_planned: false, req_date: '2026-11-23', order_qty: 105,
    confirmed_on_time: 105, confirmed_late: 0, unconfirmed: 0, status: 'ON_TIME', lines: [{ date: '2026-11-23', qty: 105, n: 1 }],
    conf: [{ date: '2026-11-23', qty: 105 }], ...extra });

  it('sets aside orders changed after the run, with the run confirmations as their demand', () => {
    const changed = o('0000250120', '2026-11-20T08:06:18Z', { req_date: '2027-05-24', lines: [{ date: '2027-05-24', qty: 105, n: 1 }] });
    const r = lockToRun([o('0000249000', '2026-11-13T08:00:00Z'), changed, o('0000249983', '2026-11-20T07:34:21Z', { not_planned: true })], { runFinishedAt: run });
    assert.deepStrictEqual(r.orders.map((x) => x.order_id), ['0000249000']);
    assert.deepStrictEqual(r.changed, ['250120']);
    assert.deepStrictEqual(r.notPlanned, ['249983']);
    assert.deepStrictEqual(r.all.find((x) => x.order_id === '0000250120').lines, [{ date: '2026-11-23', qty: 105, n: 1 }]);
  });

  it('without the run finish time nothing is set aside', () => {
    assert.deepStrictEqual(lockToRun([o('1', '2026-11-20T08:00:00Z')], {}).changed, []);
  });

  it('a reload of the same run keeps the stored orders, also changed or deleted ones', () => {
    const stored = [{ ...o('0000250120', null), confirmed_on_time: 100, confirmed_late: 5, status: 'LATE' }, { ...o('0000249500', null), order_qty: 40 }];
    const live = [o('0000250120', '2026-11-20T08:06:18Z', { req_date: '2027-05-24', order_qty: 120, lines: [{ date: '2027-05-24', qty: 120, n: 1 }] }),
      o('0000250999', '2026-11-20T09:00:00Z')];
    const r = lockToRun(live, { runFinishedAt: run, storedRows: stored });
    const kept = r.orders.find((x) => x.order_id === '0000250120');
    assert.deepStrictEqual([kept.req_date, kept.order_qty, kept.status, kept.confirmed_late], ['2026-11-23', 105, 'LATE', 5]);
    assert.deepStrictEqual(kept.lines, [{ date: '2026-11-23', qty: 105, n: 1 }]); // pegging uses the stored date, not the changed one
    assert.ok(r.orders.some((x) => x.order_id === '0000249500')); // deleted in S/4 since: kept as stored
    assert.deepStrictEqual(r.changed, ['250999']); // not stored, changed after the run
  });

  it('reads the order attributes demand prioritization uses, and keeps them when the same run is reloaded', () => {
    const { runs: { orderAttributes } } = require('../srv/lib/ibp-connector');
    const a = orderAttributes({ IBPSlsDeliveryPriority: '3', IBPSlsSoldToParty: '0003000050', IBPSlsCustomerGroup: '', IBPSlsSalesOrg: '0001',
      IBPSlsDistributionChannel: '01', IBPSlsDocumentTypeExt: 'TA', IBPSlsNetValueAmount: 19950, IBPSlsDocumentCurrency: 'EUR' });
    assert.deepStrictEqual(a, { priority: 3, sold_to: '0003000050', customer_group: null, sales_org: '0001', distr_channel: '01', order_type: 'TA', net_value: 19950, currency: 'EUR' });
    assert.strictEqual(orderAttributes(undefined).priority, null);
    // stored by an older load without attributes: they come from IBP; stored values win otherwise
    const r = lockToRun([o('1', '2026-11-13T08:00:00Z', a)], { runFinishedAt: run, storedRows: [{ ...o('1', null), priority: 1, sold_to: null }] });
    assert.deepStrictEqual([r.orders[0].priority, r.orders[0].sold_to, r.orders[0].order_type], [1, '0003000050', 'TA']);
  });

  it('counts the updated-within cutoff from changes up to the run only', () => {
    const r = lockToRun([o('1', '2026-10-01T00:00:00Z'), o('2', '2026-11-19T10:00:00Z'), o('3', '2027-01-30T00:00:00Z')], { runFinishedAt: run, withinDays: 30 });
    assert.strictEqual(r.cutoff, '2026-10-20');
    assert.deepStrictEqual(r.orders.map((x) => x.order_id), ['2']);
  });
});

describe('product and location filter (with or without a date range)', () => {
  const repo = require('../srv/lib/repo');
  const seed = async () => {
    const E = cds.entities('hx.ibp.explain');
    if (await SELECT.one.from(E.Scenarios).where({ ID: 'FLT' })) return;
    await INSERT.into(E.Scenarios).entries({ ID: 'FLT', planning_area: 'FLTPA' });
    const o = (order_id, product, location, req_date, qty, onTime, status) => ({ scenario: 'FLT', order_id, product, location, req_date,
      order_qty: qty, confirmed_on_time: onTime, confirmed_late: qty - onTime, unconfirmed: 0, status });
    await INSERT.into(E.OrderFulfillment).entries([o('1', 'FG-A', '1000', '2027-01-05', 10, 10, 'ON_TIME'),
      o('2', 'FG-A', '2000', '2027-02-10', 20, 0, 'LATE'), o('3', 'FG-B', '2000', '2027-01-06', 30, 30, 'ON_TIME')]);
    const l = (resource, location, week, week_date) => ({ scenario: 'FLT', resource, location, week, week_date, unit: 'H', utilization_pct: 80 });
    await INSERT.into(E.CapacityLoad).entries([l('R-A', '1000', 1, '2027-01-04'), l('R-B', '2000', 1, '2027-01-04')]);
    await INSERT.into(E.CapacityDrivers).entries([{ scenario: 'FLT', resource: 'R-A', week: 1, driver_id: '1', product: 'FG-A' },
      { scenario: 'FLT', resource: 'R-B', week: 1, driver_id: '3', product: 'FG-B', component: 'SUB-A' }]);
  };

  it('lists the products and locations of the planning area', async () => {
    await seed();
    const { products, locations } = await fn("filterValues(planningArea='FLTPA')");
    assert.deepStrictEqual({ products, locations }, { products: ['FG-A', 'FG-B'], locations: ['1000', '2000'] });
  });

  it('limits KPIs to the product and location, together with the dates', async () => {
    await seed();
    const kpi = async (args) => (await fn(`rangeKpis(planningArea='FLTPA',${args})`)).value[0];
    assert.strictEqual((await kpi("fProduct='FG-A'")).order_qty, 30);
    assert.strictEqual((await kpi("fProduct='FG-A',fLocation='2000'")).orders_on_time_pct, 0);
    assert.strictEqual((await kpi("fLocation='2000',fromDate=2027-01-01,toDate=2027-01-31")).order_qty, 30);
    assert.strictEqual((await kpi("fromDate=2027-01-01,toDate=2027-01-31")).order_qty, 40);
    // several products / locations: comma-separated
    assert.strictEqual((await kpi("fProduct='FG-A,FG-B'")).order_qty, 60);
    assert.strictEqual((await kpi("fProduct='FG-A,FG-B',fLocation='1000,2000',fromDate=2027-01-01,toDate=2027-01-31")).order_qty, 40);
    assert.strictEqual((await kpi("fLocation='1000, 3000'")).order_qty, 10);
  });

  it('shows the resources at the location, and those that make the product or a component of it', async () => {
    await seed();
    const res = async (range) => (await repo(range).capacityPeaks('FLT')).map((x) => x.resource).sort();
    assert.deepStrictEqual(await res(null), ['R-A', 'R-B']);
    assert.deepStrictEqual(await res({ product: 'FG-A' }), ['R-A']);
    assert.deepStrictEqual(await res({ product: 'SUB-A' }), ['R-B']);
    assert.deepStrictEqual(await res({ location: '1000' }), ['R-A']);
    assert.deepStrictEqual(await res({ product: 'FG-A', location: '2000' }), []);
    assert.deepStrictEqual(await res({ product: ['FG-A', 'SUB-A'] }), ['R-A', 'R-B']);
    assert.deepStrictEqual(await res({ product: ['FG-A', 'FG-B'], location: ['2000'] }), ['R-B']);
    assert.deepStrictEqual((await repo({ product: ['FG-A', 'SUB-A'] }).drivers('FLT', 'R-B')).map((x) => x.driver_id), ['3']);
  });
});

describe('pegging: sales order units per component', () => {
  const { buildPegging } = require('../srv/lib/ibp-pegging');
  it('adds up to the order quantity per component, whatever the BOM quantity and scrap', () => {
    // 10 FG at the DC, transferred from the plant; made by two production orders (6 + 4) that need 2.2 boards per unit
    // (BOM 2, 10% scrap); the boards come from two board orders in different weeks
    const { pegs } = buildPegging({
      today: '2026-11-01',
      demands: [{ id: 'SO1-10', orderId: 'SO1', product: 'FG', location: 'DC', date: '2026-12-20', qty: 10 }],
      receipts: [
        { id: 'STR1', kind: 'TRANSFER', product: 'FG', location: 'DC', date: '2026-12-15', qty: 10, inputs: [{ product: 'FG', location: 'P', date: '2026-12-10', qty: 10 }] },
        { id: 'PO1', kind: 'PRODUCTION', product: 'FG', location: 'P', date: '2026-12-01', qty: 6, inputs: [{ product: 'BOARD', location: 'P', date: '2026-11-28', qty: 13.2 }] },
        { id: 'PO2', kind: 'PRODUCTION', product: 'FG', location: 'P', date: '2026-12-08', qty: 4, inputs: [{ product: 'BOARD', location: 'P', date: '2026-12-05', qty: 8.8 }] },
        { id: 'B1', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-11-20', qty: 15, inputs: [] },
        { id: 'B2', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-11-27', qty: 7, inputs: [] },
      ],
    });
    const ou = (el) => pegs.filter((p) => p.supply_element === el).reduce((s, p) => s + p.order_units, 0);
    assert.strictEqual(Math.round(ou('PO1') + ou('PO2')), 10);
    assert.strictEqual(Math.round((ou('B1') + ou('B2')) * 1000) / 1000, 10); // 22 boards = 10 ordered
    assert.ok(ou('B1') > 6 && ou('B2') < 4); // the earlier board order covers the earlier requirement first
  });
});

describe('pegging: exact rest of a sales order per component', () => {
  const { buildPegging } = require('../srv/lib/ibp-pegging');
  it('splits the order into production on the resource, stock of the finished product and not covered', () => {
    // 20 FG ordered: 4 from FG stock at the DC, 10 transferred and assembled from boards made in two weeks, 6 not covered
    const peg = buildPegging({
      today: '2026-11-01',
      demands: [{ id: 'SO1-10', orderId: 'SO1', product: 'FG', location: 'DC', date: '2026-12-20', qty: 20 }],
      receipts: [
        { id: 'Stock on hand', kind: 'STOCK', product: 'FG', location: 'DC', date: null, qty: 4, inputs: [] },
        { id: 'STR1', kind: 'TRANSFER', product: 'FG', location: 'DC', date: '2026-12-15', qty: 10, inputs: [{ product: 'FG', location: 'P', date: '2026-12-10', qty: 10 }] },
        { id: 'PO1', kind: 'PRODUCTION', product: 'FG', location: 'P', date: '2026-12-08', qty: 10, inputs: [{ product: 'BOARD', location: 'P', date: '2026-12-01', qty: 11 }] },
        { id: 'B1', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-11-23', qty: 8, inputs: [] },
        { id: 'B2', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-11-30', qty: 3, inputs: [] },
      ],
    });
    const cov = peg.coverage('SO1', 'BOARD', 'P', () => 'ON');
    assert.strictEqual(Math.round(cov.on), 10); // boards for 10 FG, made on the resource
    assert.deepStrictEqual(cov.reasons.map((r) => [r.why, r.product, r.units]), [['NOT_COVERED', 'FG', 6], ['STOCK', 'FG', 4]]);
  });

  it('gives each production order its share for every sales order, also for large orders (no trace limit)', () => {
    const peg = buildPegging({
      today: '2026-11-01', maxNodesPerOrder: 3,
      demands: [{ id: 'SO1-10', orderId: 'SO1', product: 'FG', location: 'P', date: '2026-12-20', qty: 10 }],
      receipts: [1, 2, 3, 4, 5].map((n) => ({ id: `PO${n}`, kind: 'PRODUCTION', product: 'FG', location: 'P', date: `2026-12-0${n}`, qty: 2,
        inputs: [{ product: 'BOARD', location: 'P', date: `2026-11-2${n}`, qty: 2.2 }] }))
        .concat([{ id: 'B1', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-11-20', qty: 11, inputs: [] }]),
    });
    const sh = peg.shares();
    assert.strictEqual(Math.round(sh.B1[0].pegged_qty * 10) / 10, 11); // all 11 boards, although the trace stops after 3 steps
    assert.strictEqual(Math.round(sh.B1[0].order_units), 10);
  });
});

describe('pegging like IBP (capacity trace)', () => {
  const { buildPegging } = require('../srv/lib/ibp-pegging');
  it('gives same-day orders consecutive slices of a shared production order and its components', () => {
    // two orders of 10 on the same day share one production order of 20, whose boards come from two board orders
    const input = {
      today: '2026-11-01',
      demands: [{ id: 'SO1-10', orderId: 'SO1', product: 'FG', location: 'P', date: '2027-01-20', qty: 10 },
        { id: 'SO2-10', orderId: 'SO2', product: 'FG', location: 'P', date: '2027-01-20', qty: 10 }],
      receipts: [
        { id: 'PO1', kind: 'PRODUCTION', product: 'FG', location: 'P', date: '2027-01-15', qty: 20, inputs: [{ product: 'BOARD', location: 'P', date: '2027-01-14', qty: 20 }] },
        { id: 'B1', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-12-10', qty: 10, inputs: [] },
        { id: 'B2', kind: 'PRODUCTION', product: 'BOARD', location: 'P', date: '2026-12-11', qty: 10, inputs: [] },
      ],
    };
    const of = (sh, id) => Object.fromEntries((sh[id] || []).map((x) => [x.order_id, Math.round(x.pegged_qty)]));
    const seq = buildPegging({ ...input, strategy: 'jit', tie: 'asc', slicing: 'sequential', traces: false }).shares();
    assert.deepStrictEqual([of(seq, 'B2'), of(seq, 'B1')], [{ SO1: 10 }, { SO2: 10 }]); // each order one board order
    const prop = buildPegging({ ...input, strategy: 'jit', tie: 'asc', slicing: 'proportional', traces: false }).shares();
    assert.deepStrictEqual(of(prop, 'B2'), { SO1: 5, SO2: 5 }); // proportional: the same mix for both
  });
});

describe('planning start of a run (reference day)', () => {
  const { jobs: { describeRun } } = require('../srv/lib/ibp-connector');
  const { buildPegging } = require('../srv/lib/ibp-pegging');
  const job = { JobName: 'J', JobRunCount: '1', JobText: 'Order-Based Planning: Supply Planning Run', TemplateName: '/IBP/RM_CONFIRMATION_RUN_V2', JobEndDateTime: '/Date(1795526649000)/' };
  it('starts next week (Monday) with reference day NWEEK, on the planning date with TOD', () => {
    assert.strictEqual(describeRun(job, { P_DATE: '20261119', P_REFDAY: 'NWEEK', P_WDAY: 'MO' }).planningStart, '2026-11-23');
    assert.strictEqual(describeRun(job, { P_DATE: '20261119', P_REFDAY: 'TOD', P_WDAY: 'MO' }).planningStart, '2026-11-19');
    assert.strictEqual(describeRun(job, { P_DATE: '20261123', P_REFDAY: 'NWEEK', P_WDAY: 'MO' }).planningStart, '2026-11-30'); // a Monday: the next one
  });
  it('explains an order requested before the planning start that stock covers', () => {
    const peg = buildPegging({
      today: '2026-11-19', planningStart: '2026-11-23',
      demands: [{ id: 'SO1-10', orderId: 'SO1', product: 'AMP', location: '1900', date: '2026-11-17', qty: 138 }],
      receipts: [{ id: 'Stock on hand', kind: 'STOCK', product: 'AMP', location: '1900', date: null, qty: 1820, inputs: [] }],
    });
    const e = peg.events.find((x) => x.order_id === 'SO1');
    assert.strictEqual(e.constraint_type, 'PAST_DUE');
    assert.match(e.detail, /requested 2026-11-17, before the planning run starts \(2026-11-23\); IBP confirms it from that date\. Supply is available: stock on hand at 1900/);
  });
});

describe("IBP's detailed pegging for the capacity trace", () => {
  const { fromIbpPegging } = require('../srv/lib/ibp-detailed-pegging');
  const { monday } = require('../srv/lib/ibp-pegging');
  // 250952: transfer 10032974 (113) from planned orders 3306270 (109) and 3306271 (4); boards from planned order 3308848 / 3229551
  const row = (lvl, st, si, se, prod, loc, dt, di, q) => ({ NetworkPeggingLevel: lvl, SupplyDocType: st, SupplyDocInt: si, SupplyDocExt: se, SupplyProductID: prod, SupplyLocationID: loc,
    DemandDocType: dt, DemandDocInt: di, PrimaryDemandDocType: 'SD_ITM', PrimaryDemandDocExt: '0000250952', PrimaryDemandDocItem: '10', PeggedSupplyQuantity: q, AffectedPrimaryDemandQuantity: q });
  const rows = [
    row(1, 'STR_ITM', 2730900, '0010032974', 'HU-IVI-15', '1900', 'SD_ITM', 1, 113),
    row(2, 'INHPLANORD', 3306270, '', 'HU-IVI-15', '1010', 'STR_ITM', 2730900, 109),
    row(2, 'INHPLANORD', 3306271, '', 'HU-IVI-15', '1010', 'STR_ITM', 2730900, 4),
    row(3, 'PR_ITM', 3229551, '', 'PCBA-HU-MAIN', '1010', 'INHPLANORD', 3306270, 109),
    row(3, 'STOCK', 1342990, '', 'PCBA-HU-MAIN', '1010', 'INHPLANORD', 3306271, 4),
    { ...row(2, 'INHPLANORD', 3306270, '', 'HU-IVI-15', '1010', 'FCST', 9, 20), PrimaryDemandDocType: 'FCST', PrimaryDemandDocExt: '', PrimaryDemandProductID: 'HU-IVI-15', PrimaryDemandLocationID: '1900', PrimDemandPeggedDateTime: 20270108220000 },
  ];
  const peg = fromIbpPegging(rows, {
    supplyIds: ['INHPLANORD 3306270', 'INHPLANORD 3306271', 'STR_ITM 0010032974/0'], monday,
    orderIdOf: (ext) => ext, orderQty: () => 113,
  });
  it('gives each production order its sales orders and forecast, as IBP pegs them', () => {
    assert.deepStrictEqual(peg.shares['INHPLANORD 3306270'].map((x) => [x.order_id, x.pegged_qty]), [['0000250952', 109], ['FC:HU-IVI-15@1900@2027-01-04', 20]]);
    assert.deepStrictEqual(peg.shares['INHPLANORD 3306271'].map((x) => [x.order_id, x.pegged_qty]), [['0000250952', 4]]);
  });
  it('splits a sales order per component into the resource and where the rest comes from', () => {
    const fa = peg.coverage('0000250952', 'HU-IVI-15', '1010', (sid) => (sid === 'INHPLANORD 3306270' ? 'ON' : 'BEFORE_RUN'));
    assert.strictEqual(fa.on, 109);
    assert.deepStrictEqual(fa.reasons.map((r) => [r.why, r.units]), [['BEFORE_RUN', 4]]);
    const boards = peg.coverage('0000250952', 'PCBA-HU-MAIN', '1010', () => 'ON');
    assert.deepStrictEqual(boards.reasons.map((r) => [r.why, r.units]), [['PURCHASE', 109], ['STOCK', 4]]);
  });
});

describe("pegging trace and root causes from IBP's pegging", () => {
  const { fromIbpPegging } = require('../srv/lib/ibp-detailed-pegging');
  const { monday } = require('../srv/lib/ibp-pegging');
  const base = { PrimaryDemandDocType: 'SD_ITM', PrimaryDemandDocExt: '0000249983', PrimaryDemandDocItem: '10', PrimaryDemandProductID: 'TCU-5G', PrimaryDemandLocationID: '1310' };
  const rows = [
    { ...base, NetworkPeggingLevel: 1, SupplyDocType: 'STR_ITM', SupplyDocInt: 3315816, SupplyDocExt: '', SupplyProductID: 'TCU-5G', SupplyLocationID: '1310', DemandDocType: 'SD_ITM', DemandDocInt: 1,
      PeggedSupplyQuantity: 6502, AffectedPrimaryDemandQuantity: 6502, SupplyRqmtDateTime: 20270201230000, SupReqdEndDateTime: 20270211230000, GatingInd: 'X', GatingFctrTp: '', GatingRsce: '' },
    { ...base, NetworkPeggingLevel: 2, SupplyDocType: 'INHPLANORD', SupplyDocInt: 3315828, SupplyDocExt: '', SupplyProductID: 'TCU-5G', SupplyLocationID: '2510', DemandDocType: 'STR_ITM', DemandDocInt: 3315816,
      PeggedSupplyQuantity: 6502, AffectedPrimaryDemandQuantity: 6502, SupplyRqmtDateTime: 20270201230000, SupReqdEndDateTime: 20270210230000, GatingInd: 'X', GatingFctrTp: 'CAPA', GatingRsce: 'WFA_2510_001' },
  ];
  const peg = fromIbpPegging(rows, { supplyIds: ['INHPLANORD 3315828'], monday, orderIdOf: (ext) => ext, orderQty: () => 6502 });
  const localDay = (iso) => new Date(Date.parse(iso) + 3600000).toISOString().slice(0, 10); // CET
  it('builds the order tree with local dates and marks IBP gating factors', () => {
    const t = peg.trace('0000249983', { reqDate: '2027-02-02', qty: 6502, planFrom: '2026-11-23', localDay });
    assert.deepStrictEqual(t.pegs.map((p) => [p.peg_depth, p.supply_type, p.supply_element, p.need_date, p.supply_date, p.late, p.is_cause]),
      [[0, 'TRANSFER', 'STR_ITM 3315816', '2027-02-02', '2027-02-12', true, true], [1, 'PRODUCTION', 'INHPLANORD 3315828', '2027-02-02', '2027-02-11', true, true]]);
    const primary = t.events.find((e) => e.is_primary);
    assert.strictEqual(primary.constraint_type, 'CAPACITY');
    assert.strictEqual(primary.constraint_object, 'WFA_2510_001');
    assert.match(primary.detail, /IBP gating factor: capacity of WFA_2510_001/);
  });
});
