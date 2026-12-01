'use strict';
/**
 * Thin data-access layer. All analysis code goes through this object so the engine
 * can be unit-tested with an in-memory stub and so the persistence (HANA Cloud,
 * Datasphere remote tables, or live IBP OData) can be swapped without touching logic.
 *
 * range = { from, to } (dates, inclusive) limits what is read to the date range selected in the app: sales orders by
 * requested date, weekly data (capacity, capacity drivers, demand coverage, stock) by week: a week belongs to the range
 * when its Thursday (most of its days, ISO rule) is in it, so a week crossing a month end counts in one month only. KPIs and demand-not-covered are then calculated for the range instead of read as
 * stored for the whole run. Without range everything is read as stored.
 *
 * range.product / range.location (optional, with or without dates): sales orders of that product / ship-from location;
 * demand coverage of that product (time-series demand has no location); capacity of resources that make the product
 * (finished product or a component of it) / at that plant; stock of that product / location.
 */
const cds = require('@sap/cds');

const round = (x) => Math.round(x * 100) / 100;
const num = (x) => Number(x) || 0;

module.exports = function repo(range = null) {
  const E = cds.entities('hx.ibp.explain');
  const cache = new Map();
  const once = async (key, fn) => {
    if (!cache.has(key)) cache.set(key, await fn());
    return cache.get(key);
  };
  const thu = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  // weeks (Mondays) whose Thursday lies in [from, to]
  const dated = Boolean(range?.from && range?.to);
  // product / location: one or more each (lists), or null
  const listOf = (v) => { const a = [].concat(v ?? []).filter(Boolean); return a.length ? a : null; };
  const prd = listOf(range?.product), loc = listOf(range?.location);
  const r = dated || prd || loc ? { from: dated ? range.from : null, to: dated ? range.to : null, fromWeek: dated ? thu(range.from, -3) : null,
    toWeek: dated ? thu(range.to, -3) : null, product: prd, location: loc } : null;
  // a query limited to the filter: orders by requested date, product and ship-from location; weekly rows by week
  const byDate = (q) => {
    if (dated) q = q.and({ req_date: { '>=': r.from } }).and({ req_date: { '<=': r.to } });
    if (prd) q = q.and({ product: { in: prd } });
    if (loc) q = q.and({ location: { in: loc } });
    return q;
  };
  const byWeek = (q) => (dated ? q.and({ week_date: { '>=': r.fromWeek } }).and({ week_date: { '<=': r.toWeek } }) : q);
  // capacity: resources at the locations, and (product) those that make one of the products or one of their components
  const resourcesFor = (scenario) => SELECT.distinct.from(E.CapacityDrivers).columns('resource').where`scenario = ${scenario} and (product in ${prd} or component in ${prd})`;
  const byRes = (q, scenario) => {
    q = byWeek(q);
    if (loc) q = q.and({ location: { in: loc } });
    if (prd) q = q.and({ resource: { in: resourcesFor(scenario) } });
    return q;
  };
  const byProd = (q) => (prd ? q.and({ product: { in: prd } }) : q);
  const byStock = (q) => { q = byProd(byWeek(q)); return loc ? q.and({ location: { in: loc } }) : q; };
  // constraint events and other order-keyed rows: only those of orders requested in the range
  const ordersInRange = (scenario) => byDate(SELECT.from(E.OrderFulfillment).columns('order_id').where({ scenario }));
  const byOrder = (q, scenario) => (r ? q.and({ order_id: { in: ordersInRange(scenario) } }) : q);

  /** demand not covered per product × customer, calculated from the weekly coverage in the range (CoverageGaps shape) */
  async function gapsInRange(scenario, where = {}) {
    const [rows, stored] = await Promise.all([
      byProd(byWeek(SELECT.from(E.DemandCoverage).where({ scenario, ...where }))).orderBy('week'),
      byProd(SELECT.from(E.CoverageGaps).columns('product', 'customer', 'forecast_algorithm', 'ts_property', 'forecast_mape').where({ scenario, ...where })),
    ]);
    const forecast = new Map(stored.map((g) => [`${g.product}|${g.customer}`, g]));
    const by = new Map();
    for (const x of rows) {
      const k = `${x.product}|${x.customer}`;
      const g = by.get(k) || by.set(k, { scenario, product: x.product, customer: x.customer, demand_qty: 0, covered_qty: 0, uncovered_qty: 0,
        first_short_week_date: null, weeks_short: 0 }).get(k);
      g.demand_qty += num(x.demand_qty);
      g.covered_qty += num(x.covered_qty);
      g.uncovered_qty += num(x.uncovered_qty);
      if (num(x.uncovered_qty) > 0) {
        g.weeks_short++;
        if (!g.first_short_week_date || x.week_date < g.first_short_week_date) g.first_short_week_date = x.week_date;
      }
    }
    return [...by.values()].filter((g) => g.demand_qty > 0).map((g) => {
      const f = forecast.get(`${g.product}|${g.customer}`) || {};
      return { ...g, demand_qty: round(g.demand_qty), covered_qty: round(g.covered_qty), uncovered_qty: round(g.uncovered_qty),
        coverage_pct: Math.round((1000 * g.covered_qty) / g.demand_qty) / 10,
        forecast_algorithm: f.forecast_algorithm ?? null, ts_property: f.ts_property ?? null, forecast_mape: f.forecast_mape ?? null };
    }).sort((a, b) => b.uncovered_qty - a.uncovered_qty || String(a.product).localeCompare(String(b.product)));
  }

  /** a run's KPIs for the range, in the ScenarioKPIs shape: order-based from its orders, time series from its demand coverage */
  async function kpiInRange(scenario) {
    const sc = await SELECT.one.from(E.Scenarios).columns('ID', 'plan_type').where({ ID: scenario });
    if (!sc) return null;
    if (sc.plan_type === 'TS') { // same calculation as the time-series load, over the weeks in the range
      const gaps = await gapsInRange(scenario);
      const demand = gaps.reduce((s, g) => s + g.demand_qty, 0), covered = gaps.reduce((s, g) => s + g.covered_qty, 0);
      return { scenario, orders: gaps.length, order_qty: round(demand), on_time_qty: round(covered), late_qty: 0,
        unconfirmed_qty: round(demand - covered), revenue_at_risk_usd: 0,
        on_time_fill_rate_pct: demand ? Math.round((10000 * covered) / demand) / 100 : 0,
        orders_on_time_pct: gaps.length ? Math.round((10000 * gaps.filter((g) => g.uncovered_qty <= 0).length) / gaps.length) / 100 : 0 };
    }
    // same calculation as the order-based load, over the orders requested in the range
    const orders = await byDate(SELECT.from(E.OrderFulfillment).columns('order_qty', 'confirmed_on_time', 'confirmed_late', 'unconfirmed', 'revenue_at_risk_usd', 'status').where({ scenario }));
    const sumOf = (f) => round(orders.reduce((s, o) => s + num(o[f]), 0));
    const qty = sumOf('order_qty');
    return { scenario, orders: orders.length, order_qty: qty, on_time_qty: sumOf('confirmed_on_time'), late_qty: sumOf('confirmed_late'),
      unconfirmed_qty: sumOf('unconfirmed'), revenue_at_risk_usd: sumOf('revenue_at_risk_usd'),
      on_time_fill_rate_pct: qty ? Math.round((10000 * sumOf('confirmed_on_time')) / qty) / 100 : 0,
      orders_on_time_pct: orders.length ? Math.round((10000 * orders.filter((o) => o.status === 'ON_TIME').length) / orders.length) / 100 : 0 };
  }

  return {
    range: r,
    order: (scenario, order_id) => SELECT.one.from(E.OrderFulfillment).where({ scenario, order_id }),
    orders: (scenario, where = {}) => byDate(SELECT.from(E.OrderFulfillment).where({ scenario, ...where })),
    events: (scenario, where = {}) => byOrder(SELECT.from(E.ConstraintEvents).where({ scenario, ...where }), scenario),
    eventsForOrders: (scenario, ids) =>
      ids.length ? SELECT.from(E.ConstraintEvents).where({ scenario, order_id: { in: ids } }) : [],
    pegs: (scenario, where = {}) => SELECT.from(E.Pegging).where({ scenario, ...where }),
    pegsForElements: (scenario, elementIds) =>
      elementIds.length ? SELECT.from(E.Pegging).where({ scenario, supply_element: { in: elementIds } }) : [],
    shortageSeries: (scenario, product, location) =>
      byWeek(SELECT.from(E.ComponentShortages).where({ scenario, product, location })).orderBy('week'),
    shortageAll: (scenario) =>
      byStock(SELECT.from(E.ComponentShortages).where({ scenario, shortage_flag: true })).orderBy('week'),
    capacity: (scenario, resource) =>
      byWeek(SELECT.from(E.CapacityLoad).where({ scenario, resource })).orderBy('week'),
    changes: (scenario, where = {}) => SELECT.from(E.ScenarioChanges).where({ scenario, ...where }),
    /** time-based resources (hours) by peak weekly load */
    capacityPeaks: (scenario) => byRes(SELECT.from(E.CapacityLoad).where({ scenario, unit: { in: ['H', 'CAP'] } }), scenario).orderBy('utilization_pct desc'),
    // time-series runs
    drivers: (scenario, resource) => (prd
      ? byWeek(SELECT.from(E.CapacityDrivers).where`scenario = ${scenario} and resource = ${resource} and (product in ${prd} or component in ${prd})`)
      : byWeek(SELECT.from(E.CapacityDrivers).where({ scenario, resource }))).orderBy('week', 'hours desc'),
    gaps: (scenario, product, customer) => (r ? gapsInRange(scenario, { product, ...(customer ? { customer } : {}) })
      : SELECT.from(E.CoverageGaps).where({ scenario, product, ...(customer ? { customer } : {}) })),
    coverageGaps: (scenario) => (r ? gapsInRange(scenario) : SELECT.from(E.CoverageGaps).where({ scenario }).orderBy('uncovered_qty desc')),
    // order-based runs: forecast fulfilment of a product at a location (weeks of the range), and the traced resources
    // that make the product or one of its components
    forecastFulfilment: (scenario, product, location) => byWeek(SELECT.from(E.ForecastFulfillment).where({ scenario, product, location })).orderBy('week_date'),
    makingResources: async (scenario, product) => (await SELECT.distinct.from(E.CapacityDrivers).columns('resource')
      .where`scenario = ${scenario} and (product = ${product} or component = ${product})`).map((x) => x.resource),
    coverage: (scenario, product, customer) => byWeek(SELECT.from(E.DemandCoverage).where({ scenario, product, ...(customer ? { customer } : {}) })).orderBy('week'),
    stock: (scenario, product) => byStock(SELECT.from(E.ComponentShortages).where({ scenario, product })).orderBy('location', 'week'),
    stockBelowSafety: (scenario) => byStock(SELECT.from(E.ComponentShortages).where({ scenario, shortage_flag: true })).orderBy('week'),
    kpi: (scenario) => (r ? kpiInRange(scenario) : SELECT.one.from(E.ScenarioKPIs).where({ scenario })),
    scenario: (ID) => SELECT.one.from(E.Scenarios).where({ ID }),
    // master data is not replicated: the engine treats every lookup as optional
    products: async () => ({}),
    customers: async () => ({}),
    resources: async () => ({}),
    bom: async () => [],
    routing: async () => [],
    lanes: async () => [],
    sourcing: async () => [],
    // subjects that have planning results, used to route free-text questions
    resourceIds: (scenario) => once(`res|${scenario}`, async () =>
      (await SELECT.distinct.from(E.CapacityLoad).columns('resource').where({ scenario })).map(r => r.resource)),
    shortageProducts: (scenario) => once(`prd|${scenario}`, async () =>
      (await SELECT.distinct.from(E.ComponentShortages).columns('product').where({ scenario, shortage_flag: true })).map(r => r.product)),
    saveExplanation: (row) => INSERT.into(E.Explanations).entries(row),
  };
};
