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
      simulationVersionId: -4685, scenarioId: null,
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
    assert.match(events[0].detail, /needed by 2026-02-19, before the planning date; the earliest planned supply \(STR 7\) arrives 2026-11-01, 255 day\(s\) late/);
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
