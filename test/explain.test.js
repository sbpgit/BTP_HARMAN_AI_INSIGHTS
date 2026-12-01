'use strict';
// Smoke tests for the explain service.
// Run: npm test   (uses in-memory SQLite, no seed data is loaded)
const cds = require('@sap/cds');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { GET, POST } = cds.test(__dirname + '/..');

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
      jobName: 'FA163E8F52331FD1B58D2939D6D90F96', text: '#OBP004', createdBy: null, finishedAt: '2026-10-30T13:54:18.000Z', template: '/IBP/RM_CONFIRMATION_RUN_V2',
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
    const s = { ID: 'SBPDEMO_FIN', run_job: 'S&OP Operator - 106', run_finished_at: '2026-11-16T08:00:00Z', simulation: 'ABC123', load_version: 4 };
    const r = { code: 'FIN', jobText: 'S&OP Operator - 106', finishedAt: '2026-11-16T08:00:00.000Z', simulation: 'ABC123' };
    const scenarios = [{ IBPScenarioID: 'ABC123' }];
    assert.strictEqual(tsDecision(s, r, scenarios).action, 'keep');
    assert.strictEqual(tsDecision({ ...s, load_version: 3 }, r, scenarios).action, 'load'); // stored by an older app version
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

describe('forecast not on time (order-based run)', () => {
  const seed = async () => {
    const E = cds.entities('hx.ibp.explain');
    if (await SELECT.one.from(E.Scenarios).where({ ID: 'FCR' })) return;
    await INSERT.into(E.Scenarios).entries({ ID: 'FCR', planning_area: 'FCPA', version_id: '__BASELINE' });
    const w = (week_date, open, onTime, late, unc) => ({ scenario: 'FCR', product: 'HU-IVI-15', location: '1900', week_date, open_qty: open, on_time_qty: onTime, late_qty: late, uncovered_qty: unc });
    await INSERT.into(E.ForecastFulfillment).entries([w('2027-05-10', 900, 900, 0, 0), w('2027-05-17', 984, 921, 63, 0), w('2027-07-19', 1890, 416, 1474, 0), w('2027-07-26', 1000, 0, 700, 300)]);
    const l = (resource, week, week_date, pct) => ({ scenario: 'FCR', resource, location: '1010', week, week_date, unit: 'H', utilization_pct: pct, available_hours: 100, constrained_load_hours: pct });
    await INSERT.into(E.CapacityLoad).entries([l('WFA1_1010_001', 1, '2027-05-10', 100), l('WFA1_1010_001', 2, '2027-07-12', 101), l('WOTHER', 1, '2027-05-10', 100)]);
    await INSERT.into(E.CapacityDrivers).entries([{ scenario: 'FCR', resource: 'WFA1_1010_001', week: 1, driver_id: 'FC:HU-IVI-15@1900|1', product: 'HU-IVI-15' }]);
  };

  it('explains late and uncovered forecast with the full resources that make the product', async () => {
    await seed();
    const e = await fn("explainForecast(scenario='FCR',product='HU-IVI-15',location='1900',narrate=false)");
    assert.match(e.headline, /^HU-IVI-15 at 1900: 2,237 of 4,774 open forecast confirmed late and 300 not covered/);
    assert.deepStrictEqual(e.rootCauses.map((r) => [r.type, r.object]), [['CAPACITY', 'WFA1_1010_001']]); // WOTHER does not make it
    const f = JSON.parse(e.facts);
    assert.deepStrictEqual([f.firstIssueWeekOf, f.lastIssueWeekOf, f.weeksWithIssues.length], ['2027-05-17', '2027-07-26', 3]);
  });

  it('proposes no capacity for a resource that is only full (no late order traced to it)', async () => {
    await seed();
    const f = JSON.parse((await fn("explainCapacity(scenario='FCR',resource='WFA1_1010_001',narrate=false)")).facts);
    assert.strictEqual(f.proposedAction, null);
    assert.match(f.noProposal, /full in 2 week\(s\), but no late sales order or late forecast is traced to it/);
  });

  it('proposes the hours short in the weeks late orders are traced to, in whole shifts, in the version of the run shown', async () => {
    const E = cds.entities('hx.ibp.explain');
    if (!(await SELECT.one.from(E.Scenarios).where({ ID: 'CAPR' }))) {
      await INSERT.into(E.Scenarios).entries({ ID: 'CAPR', planning_area: 'OBP7F', version_id: '__BASELINE' });
      const l = (week, week_date) => ({ scenario: 'CAPR', resource: 'WFA1_1010_001', location: '1010', week, week_date, unit: 'H', utilization_pct: 100, available_hours: 100, constrained_load_hours: 100 });
      await INSERT.into(E.CapacityLoad).entries([l(1, '2027-05-10'), l(2, '2027-05-17'), l(3, '2027-05-24')]);
      await INSERT.into(E.CapacityDrivers).entries([{ scenario: 'CAPR', resource: 'WFA1_1010_001', week: 2, driver_id: '0000250952', kind: 'ORDER', product: 'HU-IVI-15', component: 'PCBA-HU', seconds_per_unit: 360 },
        { scenario: 'CAPR', resource: 'WFA1_1010_001', week: 3, driver_id: '#HU-IVI-12', kind: 'UNPEGGED', product: 'HU-IVI-12', component: 'HU-IVI-12', seconds_per_unit: 36 }]);
      // forecast of HU-IVI-12 (made on it) confirmed late in the week of 26 May: its hours count in the last full week before
      await INSERT.into(E.ForecastFulfillment).entries([{ scenario: 'CAPR', product: 'HU-IVI-12', location: '1900', week_date: '2027-05-26', open_qty: 1500, on_time_qty: 500, late_qty: 800, uncovered_qty: 200 }]);
      await INSERT.into(E.ConstraintEvents).entries([{ scenario: 'CAPR', event_id: 'E1', is_primary: true, constraint_object: 'WFA1_1010_001', constraint_product: 'PCBA-HU',
        constraint_week: 2, component_shortfall_qty: 300, fg_product: 'HU-IVI-15', fg_shortfall_qty: 300 }]);
    }
    const a = JSON.parse((await fn("explainCapacity(scenario='CAPR',resource='WFA1_1010_001',narrate=false)")).facts).proposedAction;
    assert.deepStrictEqual([a.type, a.resource, a.targetVersion], ['ADJUST_CAPACITY', 'WFA1_1010_001', '__BASELINE']); // the run's own version
    // the week the late order is traced to: 300 units × 0.1 h = 30 h short = 2 shifts of 22.5 h; late forecast:
    // 1,000 units × 0.01 h = 10 h in the week of 24 May = 1 shift
    assert.deepStrictEqual(a.weeks.map((w) => [w.weekOf, w.short, w.proposed]), [['2027-05-17', 30, 145], ['2027-05-24', 10, 122.5]]);
    assert.match(a.basis, /late sales orders traced to WFA1_1010_001: 30 h; forecast confirmed late or not covered of products made on it: 10 h/);
    const ex = (await require('../srv/lib/exceptions').runExceptions('CAPR')).find((x) => x.type === 'CAPACITY');
    assert.ok(ex.actions.some((y) => y.kind === 'WHATIF'));
  });

  it('what-if: the selected version (Base Version included), the run kept before a planning run, affected products', async () => {
    await seed();
    const whatIf = require('../srv/lib/ibp-whatif');
    assert.strictEqual(whatIf.whatIfVersion('OBP7F'), 'PV0003'); // nothing selected: the what-if version
    assert.strictEqual(whatIf.whatIfVersion('OBP7F', 'BASELINE'), '__BASELINE');
    const E = cds.entities('hx.ibp.explain');
    const snap = await whatIf.snapshotRun('FCR', 'the what-if on WFA1_1010_001');
    assert.strictEqual(snap, 'FCR_BEFORE');
    const [sc, n, m] = await Promise.all([SELECT.one.from(E.Scenarios).where({ ID: snap }), SELECT.one.from(E.CapacityDrivers).columns('count(*) as c').where({ scenario: 'FCR' }),
      SELECT.one.from(E.CapacityDrivers).columns('count(*) as c').where({ scenario: snap })]);
    assert.deepStrictEqual([sc.version_id, sc.baseline, Number(m.c)], [null, snap, Number(n.c)]);
    assert.match(sc.name, /before the what-if on WFA1_1010_001/);
    const e = await fn(`explainCapacity(scenario='${snap}',resource='WFA1_1010_001',narrate=false)`);
    assert.strictEqual(JSON.parse(e.facts).proposedAction, null); // no action on a kept run
  });

  it('removes a kept run from the app (only kept runs)', async () => {
    await seed();
    const E = cds.entities('hx.ibp.explain');
    const snap = await require('../srv/lib/ibp-whatif').snapshotRun('FCR', 'the what-if');
    await assert.rejects(POST('/odata/v4/explain/removeKeptRun', { scenario: 'FCR' }), /400/);
    await POST('/odata/v4/explain/removeKeptRun', { scenario: snap });
    const [sc, rows, kept] = await Promise.all([SELECT.one.from(E.Scenarios).where({ ID: snap }), SELECT.one.from(E.CapacityDrivers).columns('count(*) as c').where({ scenario: snap }),
      SELECT.one.from(E.Scenarios).where({ ID: 'FCR' })]);
    assert.deepStrictEqual([!!sc, Number(rows.c), !!kept], [false, 0, true]);
  });

  it('follows the date range', async () => {
    await seed();
    const e = await fn("explainForecast(scenario='FCR',product='HU-IVI-15',location='1900',narrate=false,fromDate=2027-07-01,toDate=2027-07-31)");
    assert.match(e.headline, /2,174 of 2,890 open forecast confirmed late and 300 not covered/);
    await assert.rejects(fn("explainForecast(scenario='FCR',product='HU-IVI-15',location='1900',narrate=false,fromDate=2026-01-01,toDate=2026-01-31)"), /404/);
  });
});

describe('demand planning (time series): demand plan, accuracy and ABC/XYZ from IBP', () => {
  const { demandPlan, explainDemand } = require('../srv/lib/ibp-demand');
  const now = new Date(), m = (k) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k, 1)).getTime();
  const rowsFor = (url) => {
    const sel = decodeURIComponent(url).match(/\$select=([^&]+)/)[1].split(',');
    const kf = sel.at(-1);
    if (sel.includes('ABCID')) return [{ PRDID: 'P1', ABCID: 'A', XYZID: 'Y', [kf]: 1 }, { PRDID: 'P2', ABCID: '', XYZID: '', [kf]: 1 }];
    const v = { ACTUALSQTY: [[-2, 90]], STATISTICALFORECASTQTY: [[0, 100], [1, 100]], CONSENSUSDEMANDQTY: [[0, 120], [1, 130]], SALESFORECASTQTY: [[0, 110]],
      FORECASTMAPE: [[0, 10], [1, 20]], STATISTICALFORECASTQTYBIAS: [[0, 15]], CONSENSUSDEMAND: [[0, 120]] }[kf] || [];
    // P3: in the demand plan, but not in the supply plan (no CONSENSUSDEMAND): left out
    const p3 = kf === 'CONSENSUSDEMANDQTY' ? [{ PRDID: 'P3', PERIODID3_TSTAMP: `/Date(${m(0)})/`, [kf]: 500 }] : [];
    return [...v.map(([k, x]) => ({ PRDID: 'P1', PERIODID3_TSTAMP: `/Date(${m(k)})/`, [kf]: x })), ...p3];
  };

  it('totals the plan per product, averages the accuracy and reads the segment', async () => {
    const plan = await demandPlan('DPTEST', null, async (url) => rowsFor(url));
    const p = plan.products.find((x) => x.product === 'P1');
    assert.deepStrictEqual([p.abc, p.xyz, p.totals.consensus, p.totals.statistical, p.totals.sales, p.totals.actualsPast, p.consensusVsStatisticalPct, p.mape, p.bias],
      ['A', 'Y', 250, 200, 110, 90, 25, 15, 15]);
    assert.deepStrictEqual(plan.kpis.segments, { AY: 1 });
    assert.deepStrictEqual(plan.products.map((x) => x.product), ['P1']); // only products of the supply plan
    assert.match(explainDemand(plan, 'P1').headline, /^P1 \(AY\): consensus demand 250 .* \+25% vs the statistical forecast \(200\); MAPE 15%, bias 15\./);
    assert.match(explainDemand(plan).headline, /1 products, consensus demand 250/);
    assert.throws(() => explainDemand(plan, 'NOPE'), /No demand plan for NOPE/);
  });
});

describe('exceptions per planner role', () => {
  const { forRole } = require('../srv/lib/exceptions');
  const list = [{ type: 'CAPACITY' }, { type: 'ORDER', constraintType: 'CAPACITY' }, { type: 'ORDER', constraintType: 'LEAD_TIME' }, { type: 'FORECAST' }, { type: 'STOCK' }, { type: 'COVERAGE' }];
  const of = (role, ts) => forRole(list, role, ts).map((x) => `${x.type}${x.constraintType ? `/${x.constraintType}` : ''}`);
  it('gives each role its exceptions, all planners everything', () => {
    assert.strictEqual(of(null, false).length, 6);
    assert.deepStrictEqual(of('supply', false), ['CAPACITY', 'STOCK']);
    assert.deepStrictEqual(of('deployment', false), ['ORDER/CAPACITY', 'ORDER/LEAD_TIME', 'FORECAST']);
    assert.deepStrictEqual(of('transport', false), ['ORDER/LEAD_TIME']);
    assert.deepStrictEqual(of('supply', true), ['CAPACITY', 'STOCK', 'COVERAGE']);
    assert.deepStrictEqual(of('demand', true), ['COVERAGE']);
  });
});

describe('exceptions of the demand plan', () => {
  const { demandExceptions, demandForRole } = require('../srv/lib/exceptions');
  const { forDemand } = require('../srv/lib/recommendations');
  const prod = (product, abc, xyz, { totals, ...x } = {}) => ({ product, abc, xyz, mape: null, bias: null, consensusVsStatisticalPct: null, ...x,
    totals: { consensus: 1000, statistical: 1000, finalPlan: 1000, sales: 0, marketing: 0, adjustment: 0, actualsPast: 500, ...totals } });
  // 12 months of history: steady 100 with one uncleansed spike (P1), one corrected month (P2), a promotion (P3)
  const months = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}-01`);
  const steady = (spike = {}) => Object.fromEntries(months.map((m) => [m, spike[m] ?? 100]));
  const under = { expost: Object.fromEntries(months.map((m) => [m, 70])) }; // forecast 30 % below sales
  const plan = { thisMonth: '2026-01-01', products: [
    prod('P1', 'A', 'Z', { mape: 25, monthly: { actuals: steady({ '2025-08-01': 400 }), cleansed: steady({ '2025-08-01': 400 }), ...under } }),
    prod('P2', 'C', 'X', { mape: 45, monthly: { actuals: steady({ '2025-03-01': 150 }), cleansed: steady() } }),
    prod('P3', 'B', 'Y', { mape: 10, consensusVsStatisticalPct: 30, monthly: { actuals: steady(), cleansed: steady(), expostEvent: { '2025-05-01': 40 } } }),
    prod('P4', 'C', 'Y', { totals: { consensus: 0, statistical: 0, actualsPast: 800 } }), // no forecast ahead
    prod('P5', 'B', 'X', { mape: 5 }), // fine
  ] };
  const gaps = [{ product: 'P5', demand_qty: 100, uncovered_qty: 20 }, { product: 'P5', demand_qty: 100, uncovered_qty: 0 }, { product: 'OTHER', demand_qty: 10, uncovered_qty: 10 }];
  const ex = demandExceptions(plan, gaps, { ID: 'TS_FIN', name: 'Finite' });
  const by = (product, type) => ex.find((e) => e.product === product && e.type === type);
  it('applies the rules per category: outliers, promotions, forecast, model', () => {
    assert.deepStrictEqual([by('P1', 'OUTLIER').severity, by('P1', 'OUTLIER').category, by('P1', 'OUTLIER').months], ['high', 'Outliers', ['2025-08-01']]);
    assert.match(by('P2', 'OUTLIER_CORRECTED').detail, /Mar 2025: 150 → 100 \(-33%\)/);
    assert.strictEqual(by('P3', 'PROMOTION').category, 'Promotions');
    const u = by('P1', 'FORECAST_UNDER');
    assert.deepStrictEqual([u.severity, u.category, u.actions[0].kind], ['high', 'Forecast', 'OVERRIDE']); // -30 % (P1 history has the spike: forecast 840 vs 1,500 sold)
    assert.strictEqual(by('P2', 'MODEL_REVIEW').severity, 'high');
    assert.strictEqual(by('P1', 'MODEL_REVIEW').severity, 'high'); // A product from 20 %
    assert.ok(!by('P5', 'MODEL_REVIEW'));
    assert.strictEqual(by('P1', 'SEGMENT').severity, 'medium');
    assert.strictEqual(by('P3', 'CONSENSUS_GAP').severity, 'medium');
    assert.strictEqual(by('P4', 'NO_FORECAST').severity, 'high');
    const cov = by('P5', 'COVERAGE');
    assert.strictEqual(cov.severity, 'high'); // weeks with a gap only: 80 of 100 covered (below 90 %)
    assert.match(cov.detail, /20 of 100 .*80% covered.* Finite/);
  });
  it('ranks high before medium; only demand-plan products for coverage; roles', () => {
    assert.deepStrictEqual(ex.map((e) => e.severity), [...ex.map((e) => e.severity)].sort((a, b) => (a === b ? 0 : a === 'high' ? -1 : 1)));
    assert.ok(!ex.some((e) => e.product === 'OTHER'));
    assert.deepStrictEqual([...new Set(demandForRole(ex, 'supply').map((e) => e.type))].sort(), ['COVERAGE', 'FORECAST_UNDER', 'NO_FORECAST']);
    assert.strictEqual(demandForRole(ex, 'demand').length, ex.length);
  });
  it('turns them into actions: adjust the plan, cleanse the history; model reviews and the rest are watch', () => {
    const r = forDemand({ mine: ex.map((e) => ({ ...e, status: 'OPEN' })) });
    const kinds = r.recommendations.map((x) => `${x.kind}:${x.exception.product}`).sort();
    assert.deepStrictEqual(kinds, ['CLEANSE:P1', 'CLEANSE:P3', 'OVERRIDE:P1']);
    assert.deepStrictEqual([...new Set(r.watch.map((e) => e.type))].sort(), ['CONSENSUS_GAP', 'COVERAGE', 'MODEL_REVIEW', 'NO_FORECAST', 'OUTLIER_CORRECTED', 'SEGMENT']);
  });
});

describe('agents: value at risk, deployment moves, demand override, decisions', () => {
  const { valueExceptions } = require('../srv/lib/valuation');
  const { rankByValue, forecastBias, demandExceptions } = require('../srv/lib/exceptions');
  const { dosExceptions, deploymentChecks } = require('../srv/lib/ibp-deployment');
  it('values exceptions with known prices and ranks severe, then valuable first', () => {
    const list = valueExceptions([
      { key: 'A', severity: 'medium', valueItems: [{ product: 'P1', qty: 10 }] },
      { key: 'B', severity: 'high', valueItems: [{ product: 'NOPRICE', qty: 99 }] },
      { key: 'C', severity: 'high', valueItems: [{ product: 'P1', qty: 2 }, { product: 'P2', qty: 1 }] },
    ], { currency: 'USD', prices: { P1: 50, P2: 1000 } });
    assert.deepStrictEqual(list.map((e) => [e.key, e.value]), [['A', 500], ['B', null], ['C', 1100]]);
    assert.ok(list.every((e) => !('valueItems' in e)));
    assert.deepStrictEqual(rankByValue(list).map((e) => e.key), ['C', 'B', 'A']);
  });
  it('proposes moves along transport lanes from a location above the maximum, using its spare stock once, shortest location first', () => {
    const rows = [
      { product: 'P', location: 'DC1', dosToday: 2, dosLowest: 1, lowestDay: '2026-11-26', stockToday: 20, demandPerDay: 10 },
      { product: 'P', location: 'DC2', dosToday: 5, dosLowest: 4, lowestDay: '2026-11-27', stockToday: 50, demandPerDay: 10 },
      { product: 'P', location: 'DC3', dosToday: 40, dosLowest: 38, lowestDay: '2026-12-01', stockToday: 400, demandPerDay: 10 }, // spare (40-14)*10 = 260
      { product: 'COMP', location: 'PL1', dosToday: 0, dosLowest: 0, lowestDay: '2026-11-25', stockToday: 0, demandPerDay: 5 },
    ];
    const lanes = [{ product: 'P', from: 'DC3', to: 'DC1', mot: 'TRUCK' }, { product: 'P', from: 'DC3', to: 'DC2', mot: 'TRUCK' }];
    const ex = dosExceptions({ locations: rows, lanes }, null, new Set(['P']));
    assert.deepStrictEqual(ex.map((e) => [e.location, e.severity, e.move?.qty]), [['DC1', 'high', 130], ['DC2', 'medium', 100]]);
    // no transport lane from the location with spare stock: no move, and the reason
    const none = dosExceptions({ locations: rows, lanes: [{ product: 'P', from: 'PLANT', to: 'DC1' }] }, null, new Set(['P']));
    assert.ok(none.every((e) => !e.move && !e.actions.some((a) => a.kind === 'MOVE')));
    const dos = none.filter((e) => e.type === 'DOS');
    assert.match(dos[0].detail, /DC3 \(40 days\) has stock to spare but no transport lane to DC1 \(lanes to DC1: from PLANT\)/);
    // the missing lane is its own exception: a master data action for the deployment planner
    const nl = none.filter((e) => e.type === 'NO_LANE');
    assert.deepStrictEqual(nl.map((e) => [e.from, e.location, e.actions[0].kind]), [['DC3', 'DC1', 'MASTERDATA'], ['DC3', 'DC2', 'MASTERDATA']]);
    assert.strictEqual(ex[1].move.fromAfter, 17); // DC3 gives 130 + 100 = 230 units at 10 a day: 40 - 23 days
    assert.ok(!ex.some((e) => e.product === 'COMP')); // components are not deployment exceptions
    assert.strictEqual(ex[0].key, 'DOS|P@DC1');
  });
  it('finds dead stock (stock, no demand) and forecast late where another location with a lane holds stock', () => {
    const locations = [
      { product: 'P', location: 'DC1', dosToday: 3, dosLowest: 2, stockToday: 30, demandPerDay: 10 },
      { product: 'P', location: 'DC3', dosToday: 40, dosLowest: 38, stockToday: 400, demandPerDay: 10 }, // spare (40-14)*10 = 260
      { product: 'P', location: 'DC4', dosToday: 0, dosLowest: 0, stockToday: 75, demandPerDay: 0 },
    ];
    const late = [{ type: 'FORECAST', product: 'P', location: 'DC1', severity: 'high', impact: 120 }];
    const out = deploymentChecks({ locations, lanes: [{ product: 'P', from: 'DC3', to: 'DC1', mot: 'TRUCK' }] }, late, null, new Set(['P']));
    assert.deepStrictEqual(out.map((e) => [e.type, e.location, e.impact]), [['DEAD_STOCK', 'DC4', 75], ['LATE_COVER', 'DC1', 120]]);
    const m = out[1].move;
    assert.deepStrictEqual([m.from, m.to, m.qty, m.fromAfter, m.toAfter], ['DC3', 'DC1', 120, 28, 14]);
    assert.strictEqual(out[1].actions[0].kind, 'MOVE');
  });
  it('measures the forecast bias from history and proposes the override that removes it', () => {
    const monthly = { actuals: { '2026-01-01': 100, '2026-06-01': 100 }, expost: { '2026-01-01': 80, '2026-06-01': 80 } };
    assert.deepStrictEqual(forecastBias({ monthly }, '2026-11-01'), { pct: -20, forecast: 160, actuals: 200, months: 2, consistency: 100, trackingSignal: -2 }); // both months below sales
    const plan = { thisMonth: '2026-11-01', products: [{ product: 'P', abc: 'A', xyz: 'Y', mape: 30, bias: null, consensusVsStatisticalPct: 0, monthly,
      totals: { consensus: 1000, statistical: 1000, finalPlan: 1000, actualsPast: 200 } }] };
    const ov = demandExceptions(plan).find((e) => e.type === 'FORECAST_UNDER').actions.find((a) => a.kind === 'OVERRIDE');
    assert.strictEqual(ov.pct, 25); // forecast 20 % below actual sales: plan × 100/80
  });
  it('overview: a planner role sees only its agent', async () => {
    const all = JSON.parse((await GET("/odata/v4/explain/overview(role=null)")).data.value);
    assert.deepStrictEqual(all.agents.map((a) => a.id), ['demand', 'supply', 'deployment']); // the transport agent is hidden for now
    const dp = JSON.parse((await GET("/odata/v4/explain/overview(role='demand')")).data.value);
    assert.deepStrictEqual([dp.role, dp.agents.map((a) => a.id)], ['demand', ['demand']]);
  });
  it('streamed agent answers: only the user who asked, only once', async () => {
    const { prepareStream } = require('../srv/lib/agent-stream');
    await assert.rejects(POST('/odata/v4/agent-stream/unknown', {}), /404/);
    const id = prepareStream({ text: 'x', user: 'someone-else', explanationId: 'none', fallback: 'f' });
    await assert.rejects(POST(`/odata/v4/agent-stream/${id}`, {}), /404/); // asked by another user
  });
  it('keeps decisions on exceptions and shows them in the write-back log', async () => {
    await POST('/odata/v4/explain/setExceptionStatus', { scope: 'DP:SBPDEMO', key: 'BIAS|P', status: 'DISMISSED', note: 'promotion planned', title: 'P: biased forecast' });
    const log = JSON.parse((await GET('/odata/v4/explain/writeBackLog()')).data.value);
    assert.match(log[0].text, /Dismissed: P: biased forecast \(promotion planned\)/);
    await assert.rejects(POST('/odata/v4/explain/setExceptionStatus', { scope: 'X', key: 'Y', status: 'MAYBE' }), /400/);
  });
});

describe("IBP's own alerts of a planning run", () => {
  it('reads the alert key figures in the run\'s scenario: one exception per alert and object, with its weeks', async () => {
    const { runAlerts } = require('../srv/lib/ibp-supply-checks');
    const urls = [];
    const ts = (d) => `/Date(${Date.parse(`${d}T00:00:00Z`)})/`;
    const get = async (u) => { urls.push(decodeURIComponent(u)); return u.includes('ALRTCAPACITYOVERLOAD') ? [
      { RESID: 'SMT 2510001', LOCID: '2510', PERIODID4_TSTAMP: ts('2026-11-30'), ALRTCAPACITYOVERLOAD: '1' },
      { RESID: 'SMT 2510001', LOCID: '2510', PERIODID4_TSTAMP: ts('2026-11-23'), ALRTCAPACITYOVERLOAD: '1' },
      { RESID: 'FA 2510001', LOCID: '2510', PERIODID4_TSTAMP: ts('2026-11-23'), ALRTCAPACITYOVERLOAD: '0' }] : []; };
    const a = await runAlerts('SBPDEMO', 'SIM123', get, { from: '2026-11-23', to: '2026-12-31' });
    assert.ok(urls.every((u) => u.includes("SCENARIOID eq 'SIM123'")));
    assert.deepStrictEqual(a.map((x) => [x.type, x.resource, x.weeks, x.severity]), [['IBP_ALERT', 'SMT 2510001', ['2026-11-23', '2026-11-30'], 'medium']]);
    assert.match(a[0].title, /IBP alert: capacity overload on SMT 2510001 at 2510 in 2 weeks/);
  });
});

describe('security roles per planner, Admin, Viewer', () => {
  const roles = require('../srv/lib/roles');
  const user = (...rs) => ({ id: 'u', is: (r) => rs.includes(r) });
  it('gives each role its planner types; Admin all; Viewer and the earlier Planner none (read only)', () => {
    assert.deepStrictEqual(roles.plannersOf(user('DemandPlanner')), ['demand']);
    assert.deepStrictEqual(roles.plannersOf(user('SupplyPlanner', 'TransportPlanner')), ['supply', 'transport']);
    assert.deepStrictEqual(roles.plannersOf(user('Admin')), ['demand', 'supply', 'deployment', 'transport']);
    assert.deepStrictEqual(roles.plannersOf(user('PlanningAdmin')), ['demand', 'supply', 'deployment', 'transport']); // earlier admin
    assert.deepStrictEqual(roles.whoami(user('Viewer')).readOnly, true);
    assert.deepStrictEqual(roles.whoami(user('Planner')).readOnly, true); // earlier planner: read and load only
    assert.ok(!roles.canAct(user('DemandPlanner'), 'supply'));
  });
});

describe('features from the planning agents app: simulation, confidence, auto-approve', () => {
  const forecast = require('../srv/lib/forecast');
  const { confidenceOf } = require('../srv/lib/recommendations');
  it('back-tests forecast models per horizon and picks the lowest error', () => {
    const y = Array.from({ length: 24 }, (_, i) => 1000 + 20 * i); // a steady trend
    const sim = forecast.simulate(y, 0.3);
    assert.deepStrictEqual(sim.results.map((r) => r.model), ['ses', 'holt', 'hw', 'ma']);
    assert.strictEqual(sim.bestShort, 'holt'); // the trend model wins on a trend
    assert.ok(sim.results.find((r) => r.model === 'holt').short.mape < sim.results.find((r) => r.model === 'ses').short.mape);
    assert.strictEqual(forecast.metrics(y.slice(0, 8), 'ses'), null); // too little history for the long horizon
    assert.ok(!forecast.simulate(y.slice(0, 14)).results.some((r) => r.model === 'hw')); // season 12 needs 15+ months
  });
  it('rates how sure the agent is per action type', () => {
    assert.strictEqual(confidenceOf({ kind: 'OVERRIDE', exception: { consistency: 92, biasMonths: 12, mape: 30 } }), 92);
    assert.strictEqual(confidenceOf({ kind: 'OVERRIDE', exception: { consistency: 92, biasMonths: 12, mape: 70 } }), 77); // very noisy forecast
    assert.strictEqual(confidenceOf({ kind: 'OVERRIDE', exception: { consistency: 100, biasMonths: 4 } }), 60); // too little history
    assert.strictEqual(confidenceOf({ kind: 'CLEANSE', exception: { sigma: 4 } }), 95);
    assert.strictEqual(confidenceOf({ kind: 'MOVE', exception: { move: { fromAfter: 25, targetDays: 14 } } }), 92);
    assert.strictEqual(confidenceOf({ kind: 'CAPACITY', exception: {} }), null); // never automatic
  });
  it('keeps auto-approve rules (Admin) with the learning statistics', async () => {
    await POST('/odata/v4/explain/setAutoApprove', { kind: 'MASTERDATA', enabled: false, threshold: 95 });
    const d = JSON.parse((await GET('/odata/v4/explain/autoApproveRules()')).data.value);
    const r = d.rules.find((x) => x.kind === 'MASTERDATA');
    assert.deepStrictEqual([r.enabled, r.threshold, r.planner], [false, 95, 'supply']);
    assert.deepStrictEqual(d.rules.map((x) => x.kind), ['OVERRIDE', 'CLEANSE', 'MOVE', 'MASTERDATA']);
    await assert.rejects(POST('/odata/v4/explain/setAutoApprove', { kind: 'CAPACITY', enabled: true }), /400/); // never automatic
  });
  it('tells the page who the user is and the write-back mode', async () => {
    const me = JSON.parse((await GET('/odata/v4/explain/whoami()')).data.value);
    assert.deepStrictEqual([me.admin, me.planners.length, me.writeBack], [true, 4, 'live']); // development: all roles
  });
});

describe('test / template products are left out everywhere', () => {
  const { excludedProduct } = require('../srv/lib/products');
  it('leaves out products starting with IBP, 0000, VEH, VH or SBP (any case) and the test products FG126, TG0011, keeps the others (new products 2382, 2390, 2393 too)', () => {
    assert.deepStrictEqual(['IBP-100', '000000000000002290', 'VEH-01', 'sbp_test', 'HU-IVI-15', 'TCU-5G', 'FG126', 'TG0011', 'VH-2', 'XIBP-1', '', '2382', '2390', '2393', '000000000000002390'].map(excludedProduct),
      [true, true, true, true, false, false, true, true, true, false, false, false, false, false, false]); // 2382, 2390, 2393: new products, kept (also with leading zeros)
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
  it('lists forecast elements with the day they are pegged to, and traces them like sales orders', () => {
    const fc = { PrimaryDemandDocType: 'FCST', PrimaryDemandDocExt: '', PrimaryDemandDocInt: 3079005, PrimaryDemandProductID: 'HU-IVI-15', PrimaryDemandLocationID: '1900', PrimDemandPeggedDateTime: 20270721220000 };
    const p = fromIbpPegging([
      { ...fc, NetworkPeggingLevel: 1, SupplyDocType: 'STR_ITM', SupplyDocInt: 2730950, SupplyDocExt: '0010033120', SupplyProductID: 'HU-IVI-15', SupplyLocationID: '1900',
        DemandDocType: 'FCST', DemandDocInt: 3079005, PeggedSupplyQuantity: 179.3, AffectedPrimaryDemandQuantity: 179.3, SupplyRqmtDateTime: 20270721220000, SupReqdEndDateTime: 20270721220000 },
      { ...fc, NetworkPeggingLevel: 2, SupplyDocType: 'INHPLANORD', SupplyDocInt: 3307755, SupplyDocExt: '', SupplyProductID: 'HU-IVI-15', SupplyLocationID: '1010',
        DemandDocType: 'STR_ITM', DemandDocInt: 2730950, PeggedSupplyQuantity: 179.3, AffectedPrimaryDemandQuantity: 179.3, SupplyRqmtDateTime: 20270715220000, SupReqdEndDateTime: 20270716220000,
        GatingInd: 'X', GatingFctrTp: 'CAPA', GatingRsce: 'WFA1_1010_001' },
    ], { supplyIds: ['STR_ITM 0010033120/0', 'INHPLANORD 3307755'], monday, orderIdOf: (ext) => ext, orderQty: () => 0 });
    const localDay = (iso) => new Date(Date.parse(iso) + 2 * 3600e3).toISOString().slice(0, 10); // Europe/Berlin in summer
    assert.deepStrictEqual(p.forecastElements(localDay), [{ order_id: 'FC#3079005', element_id: '3079005', product: 'HU-IVI-15', location: '1900', date: '2027-07-22', qty: 179.3, supply: 'STR_ITM 0010033120/0' }]);
    const t = p.trace('FC#3079005', { reqDate: '2027-07-22', qty: 179.3, planFrom: '2026-11-23', localDay });
    assert.deepStrictEqual(t.pegs.map((x) => [x.supply_element, x.late, x.is_cause]), [['STR_ITM 0010033120/0', false, false], ['INHPLANORD 3307755', true, true]]);
    assert.deepStrictEqual(t.events.map((e) => [e.constraint_type, e.constraint_object]), [['CAPACITY', 'WFA1_1010_001']]);
    assert.deepStrictEqual(p.shares['STR_ITM 0010033120/0'].map((x) => x.order_id), ['FC:HU-IVI-15@1900@2027-07-19']); // capacity trace unchanged
  });
  it('supplier capacity: the purchase on its lane is on the resource, other supply keeps its kind', () => {
    const p = fromIbpPegging(rows, { supplyIds: ['INHPLANORD 3306270', 'PR_ITM 3229551/1'], monday, orderIdOf: (ext) => ext, orderQty: () => 113 });
    assert.deepStrictEqual(p.shares['PR_ITM 3229551/1'].map((x) => [x.order_id, x.pegged_qty]), [['0000250952', 109]]);
    const boards = p.coverage('0000250952', 'PCBA-HU-MAIN', '1010', (sid) => (sid === 'PR_ITM 3229551/1' ? 'ON' : null), true);
    assert.strictEqual(boards.on, 109);
    assert.deepStrictEqual(boards.reasons.map((r) => [r.why, r.units]), [['STOCK', 4]]);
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

describe('more actions: build ahead, shifts, excess causes, consensus, dips, pattern change, tracking signal, coverage', () => {
  const { capacityPlan, excessCauses } = require('../srv/lib/supply-actions');
  const { forRun, forDemand, confidenceOf } = require('../srv/lib/recommendations');
  const { demandExceptions } = require('../srv/lib/exceptions');
  const wk = (d, available, load, overload = 0) => ({ week_date: d, available_hours: available, constrained_load_hours: load, overload_hours: overload });
  // finite run: full in CW50, spare in the weeks before; infinite (reference) run: 60 h over in CW50, 100 h in CW52
  const own = [wk('2026-11-23', 112.5, 72.5), wk('2026-11-30', 112.5, 102.5), wk('2026-12-07', 112.5, 112.5), wk('2026-12-14', 112.5, 112.5), wk('2026-12-21', 112.5, 112.5)];
  const ref = [wk('2026-12-07', 112.5, 172.5, 60), wk('2026-12-21', 112.5, 212.5, 100)];
  const plan = capacityPlan(own, ref, { from: '2026-11-23' });
  it('builds the overload ahead where the run shown has spare capacity, the rest in whole shifts', () => {
    assert.deepStrictEqual(plan.pull, [{ from: '2026-12-07', to: '2026-11-30', hours: 10 }, { from: '2026-12-07', to: '2026-11-23', hours: 40 }]);
    assert.deepStrictEqual(plan.shifts, [{ weekOf: '2026-12-07', short: 10, shifts: 1, hours: 22.5 }, { weekOf: '2026-12-21', short: 100, shifts: 4, hours: 90 }]); // at most 4 a week
    assert.deepStrictEqual([plan.overload, plan.pulled, plan.short, plan.shiftCount], [160, 50, 110, 5]);
    assert.strictEqual(capacityPlan(own, own, { from: '2026-11-23' }), null); // only full: nothing to add
  });
  it('turns the plan into one action that clears IBP\'s overload alert and the demand not covered of its products', () => {
    const list = [
      { key: 'CAPACITY|SMT', scope: 'TS_FIN', type: 'CAPACITY', object: 'SMT', severity: 'high', status: 'OPEN', capPlan: { ...plan, refName: 'S_INFINITE' }, madeHere: ['P1'] },
      { key: 'IBP_ALERT|ALRTCAPACITYOVERLOAD|SMT@2510', scope: 'TS_FIN', type: 'IBP_ALERT', alert: 'ALRTCAPACITYOVERLOAD', resource: 'SMT', severity: 'high', status: 'OPEN' },
      { key: 'COVERAGE|P1', scope: 'TS_FIN', type: 'COVERAGE', product: 'P1', impact: 300, severity: 'high', status: 'OPEN' },
      { key: 'COVERAGE|P9', scope: 'TS_FIN', type: 'COVERAGE', product: 'P9', impact: 5, severity: 'medium', status: 'OPEN' },
      { key: 'EXCESS|P2@2510', scope: 'TS_FIN', type: 'EXCESS', product: 'P2', location: '2510', impact: 400, detail: 'projected 900 vs target', severity: 'medium', status: 'OPEN',
        causes: excessCauses({ product: 'P2', location: '2510', impact: 400, minLotSize: 500 }, { pct: 18 }) },
    ];
    const r = forRun({ list, mine: list, role: 'supply' });
    const pull = r.recommendations.find((x) => x.kind === 'PULL');
    assert.match(pull.title, /^Build ahead 50 h on SMT in CW48–CW49 2026, and add 5 shifts of 22.5 h on SMT in CW50 2026, CW52 2026$/);
    assert.deepStrictEqual(pull.clears, ['CAPACITY|SMT', 'IBP_ALERT|ALRTCAPACITYOVERLOAD|SMT@2510', 'COVERAGE|P1']);
    assert.strictEqual(pull.members.length, 2); // decided with the alert
    assert.strictEqual(confidenceOf(pull), null); // capacity: always a planner
    const red = r.recommendations.find((x) => x.kind === 'REDUCE');
    assert.match(red.title, /lower its over-forecast \(\+18%\)/);
    assert.deepStrictEqual(red.causes.map((c) => c.kind), ['BIAS', 'LOTSIZE']);
    assert.deepStrictEqual(r.watch.map((e) => e.key), ['COVERAGE|P9']);
    assert.deepStrictEqual(excessCauses({ product: 'P', location: 'L', impact: 400, minLotSize: 100 }, { pct: 3 }).map((c) => c.kind), ['SUPPLY']);
  });
  // 24 months of history: steady 100, a promotion in May 2024 with a dip after it (P1); demand up 40 % for the last 6
  // months and a forecast still at 100 (P2); a consensus 30 % above an unbiased statistical forecast (P3)
  const months = Array.from({ length: 24 }, (_, i) => `${2024 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`);
  const series = (f) => Object.fromEntries(months.map((m, i) => [m, f(m, i)]));
  const prod = (product, monthly, totals = {}, x = {}) => ({ product, abc: 'B', xyz: 'Y', mape: null, bias: null, consensusVsStatisticalPct: null, monthly, ...x,
    totals: { consensus: 1000, statistical: 1000, finalPlan: 1000, sales: 0, marketing: 0, adjustment: 0, actualsPast: 2400, ...totals } });
  const dipped = series((m) => (m === '2024-06-01' ? 60 : 100));
  const shifted = series((m, i) => (i >= 18 ? 140 : 100));
  const dex = demandExceptions({ thisMonth: '2026-01-01', products: [
    prod('P1', { actuals: dipped, cleansed: dipped, expostEvent: { '2024-05-01': 30 } }),
    prod('P2', { actuals: shifted, cleansed: shifted, expost: series(() => 100) }),
    prod('P3', { actuals: series(() => 100), cleansed: series(() => 100), expost: series(() => 100) }, { consensus: 1300, finalPlan: 1300 }, { consensusVsStatisticalPct: 30 }),
  ] }).map((e) => ({ ...e, status: 'OPEN' }));
  const by = (product, type) => dex.find((e) => e.product === product && e.type === type);
  it('finds the dip after a promotion, a demand level shift and a consensus far from an unbiased forecast', () => {
    assert.deepStrictEqual(by('P1', 'PROMOTION').dipMonths, ['2024-06-01']);
    assert.match(by('P1', 'PROMOTION').title, /1 dip after it not restored/);
    const pc = by('P2', 'PATTERN_CHANGE');
    assert.deepStrictEqual([pc.shiftPct, pc.since, pc.category], [40, '2025-07-01', 'Forecast model']);
    const u = by('P2', 'FORECAST_UNDER');
    assert.strictEqual(u.trackingSignal, -12); // 6 of 12 months 40 below sales, none above: -240 ÷ a mean error of 20
    assert.match(u.detail, /tracking signal -12 \(a persistent bias\)/);
    assert.strictEqual(by('P3', 'CONSENSUS_GAP').actions[0].pct, -23.1);
    assert.ok(!by('P2', 'CONSENSUS_GAP'));
  });
  it('recommends aligning the plan and cleansing the dip; the demand shift is watched', () => {
    const r = forDemand({ mine: dex });
    const align = r.recommendations.find((x) => x.kind === 'ALIGN');
    assert.deepStrictEqual([align.exception.product, align.pct], ['P3', -23.1]);
    assert.match(align.title, /Lower the demand plan of P3 by 23.1% toward the statistical forecast/);
    assert.ok(!r.recommendations.some((x) => x.kind === 'MODEL') && r.watch.some((e) => e.type === 'PATTERN_CHANGE' && e.product === 'P2')); // on the watchlist
    assert.ok(r.recommendations.some((x) => x.kind === 'CLEANSE' && x.exception.product === 'P1'));
    // the tracking signal moves the override confidence: beyond ±4 up, within ±2 down
    const ex = { consistency: 80, biasMonths: 12, mape: 30 };
    assert.deepStrictEqual([6, 3, 1].map((ts) => confidenceOf({ kind: 'OVERRIDE', exception: { ...ex, trackingSignal: ts } })), [85, 80, 70]);
  });
});

describe('demand recommendations name their customers and locations', () => {
  const { whereOf, demandExceptions } = require('../srv/lib/exceptions');
  const months = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}-01`);
  const s = (f) => Object.fromEntries(months.map((m, i) => [m, f(m, i)]));
  // OEM_A at 1010 sells 100 a month against a forecast of 60 (most of the under-forecast); OEM_B at 2000 sells 50 vs 45;
  // OEM_C at 2000 has the spike in August; ahead OEM_A carries the consensus above the statistical forecast
  const cells = [
    { customer: 'OEM_A', location: '1010', monthly: { actuals: s(() => 100), expost: s(() => 60), consensus: { '2026-02-01': 300 }, statistical: { '2026-02-01': 100 } } },
    { customer: 'OEM_B', location: '2000', monthly: { actuals: s(() => 50), expost: s(() => 45), consensus: { '2026-02-01': 100 }, statistical: { '2026-02-01': 100 } } },
    { customer: 'OEM_C', location: '2000', monthly: { actuals: s((m) => (m === '2025-08-01' ? 400 : 20)), expost: s(() => 20) } },
  ];
  it('finds who carries the bias, the spike and the consensus gap', () => {
    assert.deepStrictEqual(whereOf({ type: 'FORECAST_UNDER' }, cells, '2026-01-01'),
      { top: [{ customer: 'OEM_A', location: '1010', share: 52 }, { customer: 'OEM_C', location: '2000', share: 41 }], of: 3 }); // 480, 380 (the spike month), 60 (OEM_B: 7 %, left out)
    assert.deepStrictEqual(whereOf({ type: 'OUTLIER', months: ['2025-08-01'] }, cells, '2026-01-01').top[0], { customer: 'OEM_C', location: '2000', share: 100 });
    assert.deepStrictEqual(whereOf({ type: 'CONSENSUS_GAP' }, cells, '2026-01-01').top, [{ customer: 'OEM_A', location: '1010', share: 100 }]);
    assert.strictEqual(whereOf({ type: 'OUTLIER_CORRECTED' }, cells, '2026-01-01'), null); // no months: nothing to place
    assert.strictEqual(whereOf({ type: 'FORECAST_UNDER' }, [], '2026-01-01'), null);
  });
  it('demand not covered: the customers short in the supply run', () => {
    const plan = { thisMonth: '2026-01-01', products: [{ product: 'P', abc: 'B', xyz: 'X', monthly: {}, totals: { consensus: 100, statistical: 100 } }] };
    const gaps = [{ product: 'P', customer: 'OEM_A', demand_qty: 100, uncovered_qty: 30 }, { product: 'P', customer: 'OEM_B', demand_qty: 100, uncovered_qty: 10 }];
    assert.deepStrictEqual(demandExceptions(plan, gaps).find((e) => e.type === 'COVERAGE').where,
      { top: [{ customer: 'OEM_A', location: null, share: 75 }, { customer: 'OEM_B', location: null, share: 25 }], of: 2 });
  });
});

describe('planner workspaces (workspace.js)', () => {
  const wsp = require('../srv/lib/workspace');
  it('gives every exception a recommendation clears its action, with where it writes', () => {
    const recs = [{ key: 'LEAD_TIME|A', kind: 'MASTERDATA', title: 'Maintain lead times', impact: { text: 'x' }, confidence: 95, clears: ['LEAD_TIME|A', 'LEAD_TIME|B'], members: [{ key: 'LEAD_TIME|A' }, { key: 'LEAD_TIME|B' }] },
      { key: 'DOS|P@DC1', kind: 'MOVE', title: 'Move 10', impact: { text: 'y' }, clears: ['DOS|P@DC1'], exception: { move: { qty: 10, fromAfter: 30, targetDays: 14 } } }];
    const by = wsp.actionsByKey(recs);
    assert.deepStrictEqual(by.get('LEAD_TIME|B').members, ['LEAD_TIME|A', 'LEAD_TIME|B']);
    assert.match(by.get('LEAD_TIME|B').writes, /master data/);
    assert.strictEqual(by.get('DOS|P@DC1').confidence, 92);
    assert.strictEqual(by.get('DOS|P@DC1').move.qty, 10);
  });
  it('draws a move as days of supply before and after, and a product across its locations as lines', () => {
    const dos = { locations: [{ product: 'P', location: 'DC1', demandPerDay: 10, dosLowest: 2, series: [{ day: '2026-11-27', dos: 3 }, { day: '2026-11-28', dos: 2 }] },
      { product: 'P', location: 'DC3', demandPerDay: 10, dosLowest: 38, series: [{ day: '2026-11-27', dos: 40 }, { day: '2026-11-28', dos: 39 }] }] };
    const move = { product: 'P', from: 'DC3', to: 'DC1', qty: 120, fromDays: 40, fromAfter: 28, toDays: 2, toAfter: 14, targetDays: 14, minDays: 7 };
    const s = wsp.deploySpec({ type: 'DOS', product: 'P', location: 'DC1', move, detail: 'a; b' }, dos);
    assert.strictEqual(s.chart.kind, 'hbars');
    assert.deepStrictEqual(s.chart.rows.map((r) => r[1]), [40, 28, 2, 14]);
    assert.deepStrictEqual([s.data.head, s.data.rows], [['Day', 'DC3', 'DC1'], [['11-27', '40', '3'], ['11-28', '39', '2']]]); // from, to
    const l = wsp.deploySpec({ type: 'EXCESS', product: 'P', location: 'DC3', detail: 'x' }, dos);
    assert.deepStrictEqual([l.chart.kind, l.chart.lines.map((x) => x[0])], ['line', ['DC3', 'DC1']]);
  });
  it('shows a full resource with the load the reference run cannot fit, per week from this week', () => {
    const own = [{ week_date: '2026-11-16', available_hours: 100, constrained_load_hours: 100, overload_hours: 0 }, { week_date: '2026-11-23', available_hours: 100, constrained_load_hours: 100, overload_hours: 0 }];
    const ref = [{ week_date: '2026-11-23', overload_hours: 30 }];
    assert.deepStrictEqual(wsp.capacityWeeks(own, ref, '2026-11-23'), [{ w: '2026-11-23', cap: 100, load: 100, over: 30 }]);
  });
});

describe('weekly lag-4 forecast bias (weekly-bias.js)', () => {
  const { weeklyBias, _reset } = require('../srv/lib/weekly-bias');
  const ts = (d) => `/Date(${Date.parse(`${d}T00:00:00Z`)})/`;
  const today = '2026-11-27', weeks = Array.from({ length: 52 }, (_, i) => new Date(Date.parse('2025-11-24T00:00:00Z') + 7 * i * 864e5).toISOString().slice(0, 10));
  const rows = (prd, cust, f) => weeks.map((w, i) => ({ PRDID: prd, CUSTID: cust, LOCID: '1310', PERIODID4_TSTAMP: ts(w), ACTUALSQTY: f(w, i) }));
  const step = rows('000000000000002390', 'C1', (w) => (w < '2026-09-14' ? 2800 : 2100) + ((w.charCodeAt(9) % 3) - 1) * 40); // 25 % lower from 14 Sep
  const flat = rows('P2', 'C1', (w) => 1200 + ((w.charCodeAt(9) % 3) - 1) * 50);
  const lumpy = rows('P3', 'C1', (w, i) => (i % 3 ? 0 : 120));
  const get = async (url) => (url.includes('ACTUALSQTY') ? [...step, ...flat, ...lumpy] : [{ PRDID: 'P3', CUSTID: 'C1', LOCID: '1310', ZFCSTALG: 'Croston Method' }]);
  it('flags a lasting over-forecast at 4 weeks ahead per customer, skips steady and intermittent demand, proposes the cut', async () => {
    _reset();
    const preview = async (product, months) => months.map((m) => ({ month: m, statistical: 1000, final: 1000 }));
    const d = await weeklyBias('SBPDEMO', get, { today, preview });
    assert.deepStrictEqual(d.list.map((e) => [e.product, e.customer]), [['000000000000002390', 'C1']]);
    const e = d.list[0];
    assert.strictEqual(e.severity, Math.abs(e.biasPct) >= 20 ? 'high' : 'medium');
    assert.ok(e.biasPct >= 10 && e.sameWeeks >= 6, `bias ${e.biasPct}% in ${e.sameWeeks} weeks`);
    assert.strictEqual(e.proposalPct, Math.round((100 / (1 + e.biasPct / 100) - 100) * 10) / 10);
    assert.strictEqual(e.proposal[0].proposed, Math.round(1000 * (1 + e.proposalPct / 100)));
    assert.match(e.title, /^2390 for customer C1 at 1310: over-forecast/);
    assert.deepStrictEqual(d.skipped.map((x) => [x.product, x.reason]), [['P3', 'intermittent']]);
  });
});

describe('model change recommendations of the forecast service (model-recommendations.js)', () => {
  const { toExceptions } = require('../srv/lib/model-recommendations');
  const obj = (product, type, gain) => ({ product_id: product, location_id: '1310', customer_id: '0003000050', action: type,
    change: { type, summary: `Change A to B.`, type_description: 'd', from_algorithm: 'A', to_algorithm: 'B', reason: 'B is better' },
    model_card: { current_model: 'A', recommended_model: 'B', current_accuracy_pct: 80, expected_accuracy_pct: 80 + gain, accuracy_gain_pp: gain, ibp_error_measure: 'MAPE', current_ibp_measure: 20, recommended_ibp_measure: 18 },
    data_pattern: { description: 'Smooth' }, chart: { series: [] } });
  it('makes a proposed action of a switch (high from 5 points), a watch item of a review, and leaves out successors, test products and other areas', () => {
    const d = { status: 'success', planning_area: 'SBPDEMO', planning_objects: [obj('HU-IVI-12', 'switch', 5), obj('HU-IVI-15', 'switch', 2.4), obj('TCU-5G', 'review', 1.4),
      obj('TCU-5G-NEW', 'review', 1.4), obj('000000000000002390', 'switch', 9), obj('IBP-TEST', 'switch', 9)] };
    const ex = toExceptions(d, 'SBPDEMO');
    assert.deepStrictEqual(ex.map((e) => [e.product, e.severity, e.actions[0].kind]), [['HU-IVI-12', 'high', 'MODEL_CHANGE'], ['HU-IVI-15', 'medium', 'MODEL_CHANGE'], ['TCU-5G', 'medium', 'FLAG'],
      ['000000000000002390', 'high', 'MODEL_CHANGE']]); // new products with history (2382, 2390, 2393) are included; successors (-NEW) are not
    assert.strictEqual(ex[0].key, 'MODEL_CHANGE|HU-IVI-12|0003000050|1310');
    assert.deepStrictEqual(toExceptions(d, 'OTHER'), []);
    const { forDemand } = require('../srv/lib/recommendations');
    const r = forDemand({ mine: ex.map((e) => ({ ...e, status: 'OPEN', scope: 'DP:SBPDEMO' })) });
    assert.deepStrictEqual(r.recommendations.map((x) => [x.kind, x.confidence]), [['MODEL_CHANGE', null], ['MODEL_CHANGE', null], ['MODEL_CHANGE', null]]); // always a planner
    assert.deepStrictEqual(r.watch.map((x) => x.product), ['TCU-5G']);
  });
});

describe('promotion checks of the forecast service (model-recommendations.js)', () => {
  const { toPromotionChecks, promotionCounts } = require('../srv/lib/model-recommendations');
  const wk = (week, role, verdict, marker = 1) => ({ week, role, sold: 100, normal_week: 80, deviation_pct: 25, ibp_uses: 90, ibp_verdict: verdict, proposed_outlier_marker: marker, text: `${week} ${role}` });
  const promo = (id, result, weeks) => ({ promotion_id: id, type: 'Price discount', status: 'COMPLETED', planned_uplift_pct: 50, result, details: 'd', text: `${id} text`, week_details: weeks });
  const d = { status: 'success', planning_area: 'SBPDEMO', planning_objects: [
    { product_id: '000000000000002382', customer_id: '0003000041', location_id: '1310', promotion_check: { promotions: [
      promo('P1', 'lift', [wk('2025-03-10', 'promotion', 'corrected'), wk('2025-03-17', 'after', 'not_corrected')]),
      promo('P2', 'lift', [wk('2026-07-06', 'promotion', 'corrected')]),
      promo('P3', 'lift', [wk('2026-10-05', 'promotion', 'not_corrected')])] } },
    { product_id: '000000000000002390', customer_id: '0001000050', location_id: '1310', promotion_check: { promotions: [promo('P4', 'no_lift', [wk('2026-08-03', 'promotion', null, null)])] } }] };
  it('lists promotions IBP does not fully correct (x of y corrected) and those without a lift; counts the corrected ones', () => {
    const l = toPromotionChecks(d, 'SBPDEMO');
    assert.deepStrictEqual(l.map((e) => [e.promotion.id, e.corrected, e.toCorrect, e.severity, e.actions[0].kind]),
      [['P1', 1, 2, 'medium', 'PROMO_CLEANSE'], ['P3', 0, 1, 'high', 'PROMO_CLEANSE'], ['P4', 0, 0, 'medium', 'FLAG']]);
    assert.deepStrictEqual(l[0].weeks.map((w) => w.week), ['2025-03-17']); // only the week IBP does not correct
    assert.match(l[0].title, /^2382 for customer 3000041 at 1310: P1 1 of 2 weeks corrected in IBP/);
    assert.deepStrictEqual(promotionCounts(d), { promotions: 4, corrected: 1 });
    const { forDemand } = require('../srv/lib/recommendations');
    const r = forDemand({ mine: l.map((e) => ({ ...e, status: 'OPEN', scope: 'DP:SBPDEMO' })) });
    assert.deepStrictEqual(r.recommendations.map((x) => [x.kind, x.exception.promotion.id]), [['PROMO_CLEANSE', 'P3'], ['PROMO_CLEANSE', 'P1']]);
    assert.deepStrictEqual(r.watch.map((x) => x.promotion.id), ['P4']);
  });
});

describe('history cleansing of the OBP agent service (cleansing.js)', () => {
  const cl = require('../srv/lib/cleansing');
  it('makes one item per product, customer and location of the weeks outside the promotion calendar, with the pattern', async () => {
    cl._set({ summary: 's', lastHistoryWeek: '2025-09-29', patterns: [{ product: '2393', customer: 'C1', location: '1310', explanation: 'looks like a regular promotion', everyWeeks: '5-6' }],
      items: [
        { source: 'promotion calendar', promotion: 'P1', product: '2382', customer: 'C1', location: '1310', week: '2025-03-17', type: 'After promotion', actual: 1, normalWeek: 2, deviationPct: -28, ibpStatus: 'NOT_CORRECTED' },
        { source: 'not in the calendar', product: '2393', customer: 'C1', location: '1310', week: '2025-08-04', weekLabel: 'CW32 2025', type: 'Spike', actual: 5204, normalWeek: 2891, deviationPct: 80, ibpStatus: 'NOT_CORRECTED', proposedMarker: 1, explanation: 'w1' },
        { source: 'not in the calendar', product: '2393', customer: 'C1', location: '1310', week: '2025-08-11', weekLabel: 'CW33 2025', type: 'Dip after spike', actual: 2100, normalWeek: 2891, deviationPct: -27, ibpStatus: 'NOT_CORRECTED', proposedMarker: 1, explanation: 'w2' }] });
    const get = async () => [{ PRDID: '000000000000002393', CUSTID: 'C1', LOCID: '1310', PERIODID4_TSTAMP: `/Date(${Date.parse('2025-08-04T00:00:00Z')})/`, ACTUALSQTY: 5204 }];
    const r = await cl.cleansingChecks('SBPDEMO', get, ['000000000000002393']);
    assert.deepStrictEqual(r.list.map((e) => [e.product, e.weeks.length, e.severity, e.actions[0].kind]), [['000000000000002393', 2, 'high', 'OUTLIER_MARK']]);
    assert.match(r.list[0].title, /^2393 for customer C1 at 1310: 2 weeks to clean \(1 spike, 1 dip after\), looks like an unrecognised promotion/);
    assert.strictEqual(r.list[0].series.find((x) => x.week === '2025-08-04').actual, 5204);
    cl._reset();
  });
});

describe('what changed since the last run (changes.js)', () => {
  const { trackChanges } = require('../srv/lib/changes');
  const it1 = (key, severity, impact) => ({ key, title: key, severity, impact });
  it('marks new and worse issues and lists the resolved ones, only when the run changes', async () => {
    const first = await trackChanges('t:ws', 'run-1', [it1('A', 'medium', 10), it1('B', 'high', 5), it1('C', 'medium', 3)]);
    assert.deepStrictEqual(first, { first: true });
    const same = await trackChanges('t:ws', 'run-1', [it1('A', 'medium', 10)]); // same run again: still nothing before it
    assert.deepStrictEqual(same, { first: true });
    const next = await trackChanges('t:ws', 'run-2', [it1('A', 'high', 10), it1('B', 'high', 7), it1('D', 'medium', 1)]);
    assert.strictEqual(next.since, 'run-1');
    assert.deepStrictEqual([...next.isNew], ['D']);
    assert.deepStrictEqual([...next.worse].sort(), ['A', 'B']); // A: medium → high; B: impact 5 → 7 (+40 %)
    assert.deepStrictEqual(next.gone.map((g) => g.key), ['C']);
    const again = await trackChanges('t:ws', 'run-2', [it1('A', 'high', 10), it1('B', 'high', 7), it1('D', 'medium', 1)]); // reloaded: same comparison
    assert.deepStrictEqual([...again.isNew], ['D']);
  });
});

describe('capacity for the demand not covered (supply-actions.js demandCapacityPlan)', () => {
  const { demandCapacityPlan } = require('../srv/lib/supply-actions');
  it('sizes the hours on the uncovered units in the weeks they are lost, builds ahead first, then whole shifts', () => {
    const own = [{ week_date: '2027-06-07', available_hours: 100, constrained_load_hours: 80 }, { week_date: '2027-06-14', available_hours: 100, constrained_load_hours: 100 },
      { week_date: '2027-06-21', available_hours: 100, constrained_load_hours: 100 }];
    const p = demandCapacityPlan(own, [{ week_date: '2027-06-14', product: 'P', qty: 600 }, { week_date: '2027-06-21', product: 'P', qty: 3000 }], { P: 60 }, { from: '2027-06-01' });
    assert.deepStrictEqual([p.need, p.units, p.pulled, p.shiftCount, p.unitsCovered, p.unitsLeft], [60, 3600, 20, 2, 3600, 0]); // 10 h + 50 h; 20 h spare in CW23
    assert.deepStrictEqual(p.shifts.map((s) => [s.weekOf, s.shifts]), [['2027-06-21', 2]]);
    const capped = demandCapacityPlan(own, [{ week_date: '2027-06-21', product: 'P', qty: 9000 }], { P: 60 }, { from: '2027-06-01', aheadWeeks: 0 });
    assert.deepStrictEqual([capped.shiftCount, capped.hoursLeft, capped.unitsLeft], [4, 60, 3600]); // 150 h needed, 4 × 22.5 h fit
    assert.strictEqual(demandCapacityPlan(own, [], { P: 60 }, { from: '2027-06-01' }), null); // full, but nothing lost
  });
});
