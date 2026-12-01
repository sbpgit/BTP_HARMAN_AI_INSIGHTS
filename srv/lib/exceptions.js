'use strict';
/**
 * Exceptions of a run, detected from the data the app stored for it (the filters apply), ranked by severity and impact:
 *  - order-based: resources at or over full capacity, sales orders late or short, forecast not on time, components short;
 *  - time series: resources at full capacity, demand not covered, projected stock below safety stock.
 * Each exception names the actions that clear it; the executable one (a capacity what-if in the planning area's what-if
 * version) is marked WHATIF. Shape: { id, key (stable: type|object), severity: high | medium, type, title, object, product,
 * location, impact, unit, detail, constraintType, valueItems: [{ product, qty }] (what is at risk, valued in valuation.js),
 * actions: [{ kind: WHATIF | MOVE | OVERRIDE | EXPLAIN, label }] }.
 */
const cds = require('@sap/cds');
const repo = require('./repo');
const { excludedResource, excludedProduct } = require('./products');

const n = (x) => Number(x) || 0;
const fmt = (x) => Math.round(n(x)).toLocaleString('en-US');
const sum = (rows, f) => rows.reduce((t, r) => t + n(f(r)), 0);
const groupBy = (rows, f) => rows.reduce((m, r) => ((m[f(r)] ||= []).push(r), m), {});

async function runExceptions(scenario, range = null) {
  const r = repo(range);
  const E = cds.entities('hx.ibp.explain');
  const sc = await r.scenario(scenario);
  if (!sc) throw Object.assign(new Error(`Run ${scenario} not found`), { code: 404 });
  const ts = sc.plan_type === 'TS';
  const whatIf = String(sc.ID).endsWith('_BEFORE') ? null : sc.version_id || { OBP7F: 'PV0003', ...(cds.env.requires?.ibp?.whatIf || {}) }[sc.planning_area] || null; // the run's own version
  const out = [];

  // resources at or over full capacity, per resource
  for (const [res, rows] of Object.entries(groupBy(await r.capacityPeaks(scenario), (x) => x.resource))) {
    if (excludedResource(res)) continue;
    const full = rows.filter((x) => n(x.utilization_pct) >= 99.5);
    if (!full.length) continue;
    const peak = full.reduce((a, b) => (n(b.utilization_pct) > n(a.utilization_pct) ? b : a));
    const over = sum(full, (x) => Math.max(0, n(x.constrained_load_hours) - n(x.available_hours)));
    const unit = rows[0].unit === 'H' ? 'h' : 'capacity units';
    // at risk: the units of late or short sales orders (and forecast) produced on the resource
    const atRisk = await SELECT.from(E.CapacityDrivers).columns('product', 'sum(units) as qty').where({ scenario, resource: res, status: { in: ['LATE', 'SHORT'] } }).groupBy('product');
    // the capacity what-if only where late orders are traced to the resource (only full: the demand fits, no proposal)
    const limits = await SELECT.one.from(E.ConstraintEvents).columns('count(*) as c').where({ scenario, constraint_object: res, is_primary: true });
    // products made on the resource itself (as the capacity proposal counts them: with a time per unit)
    const madeHere = (await SELECT.distinct.from(E.CapacityDrivers).columns('product')
      .where`scenario = ${scenario} and resource = ${res} and seconds_per_unit > 0 and (component = product or component is null)`).map((x) => x.product).filter(Boolean);
    const lateForecast = madeHere.length ? await SELECT.one.from(E.ForecastFulfillment).columns('count(*) as c')
      .where`scenario = ${scenario} and product in ${madeHere} and (late_qty > 0 or uncovered_qty > 0)` : null;
    out.push({ type: 'CAPACITY', object: res, valueItems: atRisk.filter((x) => !excludedProduct(x.product)).map((x) => ({ product: x.product, qty: n(x.qty) })), location: rows[0].location || null,
      severity: full.length >= 4 || n(peak.utilization_pct) > 105 ? 'high' : 'medium',
      title: `${res} at full capacity in ${full.length} week${full.length === 1 ? '' : 's'}`, impact: full.length, unit: 'weeks',
      detail: `peak ${Math.round(n(peak.utilization_pct))}% in the week of ${peak.week_date} (${fmt(peak.constrained_load_hours)} of ${fmt(peak.available_hours)} ${unit})${over > 0.5 ? `; ${fmt(over)} ${unit} over capacity` : ''}`,
      actions: [
        ...(!ts && whatIf && rows[0].unit === 'H' && (n(limits?.c) > 0 || n(lateForecast?.c) > 0) ? [{ kind: 'WHATIF', label: `Raise capacity in ${sc.version_name || whatIf.replace(/^__BASELINE$/, 'Base Version')}` }] : []),
        { kind: 'EXPLAIN', label: 'What loads it, what can be done' },
      ] });
  }

  // time series: resources with spare capacity (average use below spareBelowPct, 75) while others are at full capacity:
  // load can move there where the products' routings allow it
  if (ts && out.some((e) => e.type === 'CAPACITY')) {
    const below = cds.env.requires?.ibp?.supplyChecks?.spareBelowPct ?? 75;
    const full = out.filter((e) => e.type === 'CAPACITY').map((e) => e.object);
    const load = await SELECT.from(E.CapacityLoad).columns('resource', 'location', 'unit', 'avg(utilization_pct) as avg', 'sum(available_hours) as av', 'sum(constrained_load_hours) as ld', 'count(*) as w')
      .where({ scenario: sc.ID }).groupBy('resource', 'location', 'unit');
    for (const x of load.filter((y) => !excludedResource(y.resource) && !full.includes(y.resource) && n(y.av) > 0 && n(y.avg) < below)) {
      const spare = n(x.av) - n(x.ld), u = x.unit === 'H' ? 'h' : 'capacity units';
      out.push({ type: 'SPARE_CAP', object: x.resource, location: x.location || null, resource: x.resource, severity: 'medium', impact: Math.round(spare), unit: u,
        utilization: Math.round(n(x.avg)), fullResources: full,
        title: `${x.resource} used ${Math.round(n(x.avg))}% on average while ${full.join(', ')} ${full.length === 1 ? 'is' : 'are'} full`,
        detail: `${fmt(spare)} ${u} free over ${x.w} weeks${x.location ? ` at ${x.location}` : ''}; check whether products of ${full.join(', ')} can be produced here (alternative source or routing)`,
        actions: [{ kind: 'REVIEW', label: `Review moving load from ${full.join(', ')} to ${x.resource}` }, { kind: 'EXPLAIN', label: 'Which products could move' }] });
    }
  }

  if (!ts) {
    // sales orders late or short
    for (const o of (await r.orders(scenario)).filter((x) => (x.status === 'LATE' || x.status === 'SHORT') && !excludedProduct(x.product))) {
      out.push({ type: 'ORDER', object: o.order_id, product: o.product, location: o.location, constraintType: o.primary_constraint_type || null,
        severity: o.status === 'SHORT' || n(o.max_delay_weeks) >= 2 ? 'high' : 'medium',
        title: `Sales order ${String(o.order_id).replace(/^0+/, '')} ${o.status === 'SHORT' ? 'short' : `late by ${o.max_delay_weeks} week${o.max_delay_weeks === 1 ? '' : 's'}`}`,
        impact: n(o.confirmed_late) + n(o.unconfirmed), unit: o.uom || 'units', valueItems: [{ product: o.product, qty: n(o.confirmed_late) + n(o.unconfirmed) }],
        detail: `${o.product} from ${o.location}, requested ${o.req_date}: ${fmt(o.confirmed_late)} late, ${fmt(o.unconfirmed)} unconfirmed of ${fmt(o.order_qty)}` +
          `${o.primary_constraint_object ? `; limited by ${o.primary_constraint_object}` : ''}`,
        actions: [{ kind: 'EXPLAIN', label: 'Cause and options: expedite, other source, partial delivery' }] });
    }
    // forecast not on time (IBP forecast fulfilment), per product and location
    const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
    const fc = await SELECT.from(E.ForecastFulfillment).columns('product', 'location', 'sum(open_qty) as open', 'sum(late_qty) as late', 'sum(uncovered_qty) as unc')
      .where({ scenario }).groupBy('product', 'location');
    for (const f of fc.filter((x) => n(x.late) + n(x.unc) >= 1 && !excludedProduct(x.product) && (!prods || prods.includes(x.product)) && (!locs || locs.includes(x.location)))) {
      out.push({ type: 'FORECAST', object: `${f.product} @ ${f.location}`, product: f.product, location: f.location,
        severity: n(f.unc) >= 1 ? 'high' : 'medium', title: `Forecast of ${f.product} at ${f.location} not on time`,
        impact: n(f.late) + n(f.unc), unit: 'units', valueItems: [{ product: f.product, qty: n(f.late) + n(f.unc) }], detail: `${fmt(f.late)} late${n(f.unc) >= 1 ? `, ${fmt(f.unc)} not covered` : ''} of ${fmt(f.open)} open forecast`,
        actions: [{ kind: 'EXPLAIN', label: 'Which capacity or material limits it' }] });
    }
  } else {
    // demand not covered, per product
    const gaps = (await r.coverageGaps(scenario)).filter((g) => n(g.uncovered_qty) > 0);
    for (const [prod, rows] of Object.entries(groupBy(gaps, (g) => g.product))) {
      const dem = sum(rows, (g) => g.demand_qty), unc = sum(rows, (g) => g.uncovered_qty);
      const pct = dem ? Math.round((1000 * (dem - unc)) / dem) / 10 : 100;
      out.push({ type: 'COVERAGE', object: prod, product: prod, location: null, severity: pct < 90 ? 'high' : 'medium',
        title: `Demand for ${prod} not covered`, impact: unc, unit: 'units', valueItems: [{ product: prod, qty: unc }],
        detail: `${fmt(unc)} of ${fmt(dem)} consensus demand not covered (${pct}% covered) for ${rows.length} customer${rows.length === 1 ? '' : 's'}`,
        actions: [{ kind: 'EXPLAIN', label: 'Why it is not covered, what can be done' }] });
    }
  }
  // order-based: components short; time series: projected stock below safety stock (per product and location)
  // time series: weeks per product and location in the run, to tell a safety stock that is never reached (structural:
  // the target or the supply is wrong) from a temporary dip
  const weeksOf = ts ? Object.fromEntries((await SELECT.from(E.ComponentShortages).columns('product', 'location', 'count(*) as n').where({ scenario }).groupBy('product', 'location'))
    .map((x) => [`${x.product}|${x.location}`, n(x.n)])) : {};
  for (const rows of Object.values(groupBy((await r.shortageAll(scenario)).filter((x) => !excludedProduct(x.product)), (x) => `${x.product}|${x.location}`))) {
    const x = rows[0], lowest = Math.min(...rows.map((y) => n(y.projected_balance)));
    const total = weeksOf[`${x.product}|${x.location}`] || 0;
    if (ts && total && rows.length / total >= 0.7 && x.safety_stock) { // below the safety stock in 70 % of the weeks or more
      out.push({ type: 'SS_STRUCT', object: `${x.product} @ ${x.location}`, product: x.product, location: x.location, severity: rows.length / total >= 0.85 ? 'high' : 'medium',
        title: `${x.product} at ${x.location}: safety stock ${fmt(x.safety_stock)} never reached (${rows.length} of ${total} weeks)`, impact: rows.length, unit: 'weeks',
        weeksBelow: rows.length, weeksTotal: total, safetyStock: n(x.safety_stock), lowest,
        detail: `projected stock stays below the safety stock of ${fmt(x.safety_stock)} in ${rows.length} of ${total} weeks (lowest ${fmt(lowest)}): the target is out of reach with the supply planned, or the target is too high`,
        valueItems: [{ product: x.product, qty: Math.max(0, n(x.safety_stock) - Math.max(0, lowest)) }],
        actions: [{ kind: 'REVIEW', label: `Review the safety stock target of ${x.product} at ${x.location}` }, { kind: 'EXPLAIN', label: 'Why it is never reached' }] });
      continue;
    }
    out.push({ type: 'STOCK', object: `${x.product} @ ${x.location}`, product: x.product, location: x.location, severity: lowest < 0 ? 'high' : 'medium',
      title: `${x.product} at ${x.location} ${ts ? 'below safety stock' : 'short'} in ${rows.length} week${rows.length === 1 ? '' : 's'}`,
      impact: rows.length, unit: 'weeks', valueItems: lowest < 0 ? [{ product: x.product, qty: -lowest }] : [],
      detail: `from the week of ${x.week_date}; lowest projected stock ${fmt(lowest)}${ts && x.safety_stock != null ? ` (safety stock ${fmt(x.safety_stock)})` : ''}`,
      actions: [{ kind: 'EXPLAIN', label: 'Why it is short, which customers are hit' }] });
  }

  const rank = { high: 0, medium: 1 }, typeRank = { CAPACITY: 0, ORDER: 1, COVERAGE: 1, FORECAST: 2, STOCK: 3, DOS: 3, SS_STRUCT: 3, NO_LANE: 3, LATE_COVER: 2, EXCESS: 4, DEAD_STOCK: 4, SPARE_CAP: 5, ORDERS_FULL: 1, LEAD_TIME: 5 };
  return out.map((e, i) => ({ id: `${e.type}-${i}`, key: `${e.type}|${e.object}`, category: CATEGORY[e.type] || null, ...e, impact: Math.round(n(e.impact) * 100) / 100 }))
    .sort((a, b) => rank[a.severity] - rank[b.severity] || (typeRank[a.type] ?? 6) - (typeRank[b.type] ?? 6) || b.impact - a.impact).slice(0, 100);
}

/** most severe first, then the largest value at risk (exceptions without a value keep their order) */
function rankByValue(list) {
  const rank = { high: 0, medium: 1 };
  return list.map((e, i) => [e, i]).sort(([a, i], [b, j]) => rank[a.severity] - rank[b.severity]
    || (a.value != null && b.value != null ? b.value - a.value : a.value != null && b.value == null ? -1 : a.value == null && b.value != null ? 1 : 0) || i - j).map(([e]) => e);
}

/**
 * The exception types a planner role sees (none / unknown role: all). Transport planners: sales orders whose limiting
 * step is a transfer or lead time (order-based).
 */
const ROLE_TYPES = {
  supply: { OBP: ['CAPACITY', 'STOCK', 'EXCESS'], TS: ['CAPACITY', 'STOCK', 'SS_STRUCT', 'EXCESS', 'COVERAGE', 'LEAD_TIME', 'IBP_ALERT', 'SPARE_CAP', 'ORDERS_FULL'] },
  deployment: { OBP: ['ORDER', 'FORECAST', 'DOS', 'EXCESS', 'NO_LANE', 'DEAD_STOCK', 'LATE_COVER'] },
  transport: { OBP: ['ORDER'] },
  demand: { TS: ['COVERAGE'] },
};
function forRole(list, role, ts) {
  const types = ROLE_TYPES[role]?.[ts ? 'TS' : 'OBP'];
  if (!types) return list;
  return list.filter((e) => types.includes(e.type) && (role !== 'transport' || ['LEAD_TIME', 'TRANSFER'].includes(e.constraintType)));
}

/** exception type → category (the planner's checklist: demand, supply, order-based) */
const CATEGORY = {
  OUTLIER: 'Outliers', OUTLIER_CORRECTED: 'Outliers', PROMOTION: 'Promotions', PROMO_CHECK: 'Promotions', OUTLIER_CHECK: 'Outliers',
  FORECAST_UNDER: 'Forecast', FORECAST_OVER: 'Forecast', WEEKLY_BIAS: 'Forecast', CONSENSUS_GAP: 'Forecast', NO_FORECAST: 'Forecast', MODEL_REVIEW: 'Forecast model', PATTERN_CHANGE: 'Forecast model', MODEL_CHANGE: 'Forecast model', SEGMENT: 'Forecast model',
  STOCK: 'Inventory', EXCESS: 'Inventory', DOS: 'Inventory', SS_STRUCT: 'Inventory', NO_LANE: 'Inventory', DEAD_STOCK: 'Inventory',
  COVERAGE: 'Demand vs supply', ORDER: 'Demand vs supply', FORECAST: 'Demand vs supply', LATE_COVER: 'Demand vs supply', LEAD_TIME: 'Lead times',
  CAPACITY: 'Capacity', SPARE_CAP: 'Capacity', ORDERS_FULL: 'Capacity',
  ORDERS_ABOVE: 'Orders vs plan', SUCCESSOR: 'Phase-in / phase-out', RELEASE: 'Release to supply',
  IBP_ALERT: 'IBP alerts',
};

/**
 * Exceptions of a demand plan (time series; ibp-demand.js demandPlan), per product, most severe first:
 *  - OUTLIER: sales spikes in the history that were not cleansed (actual beyond mean ± outlierSigma × std. deviation
 *    while the outlier-corrected history equals it): high for A/B products in the last 12 months; OUTLIER_CORRECTED:
 *    months whose correction changed the actuals by outlierCorrectionPct (15 %) or more (check them): medium;
 *  - PROMOTION: months with a promotion (ex-post event impact) whose uplift is still in the corrected history, and the
 *    dip in the month after a promotion that is not restored: medium;
 *  - FORECAST_UNDER / FORECAST_OVER: ex-post forecast below / above actual sales by underOverPct (10 %) or more over
 *    the last 12 months: high from 20 % or for A products; offers the override that removes it; with its tracking signal;
 *  - MODEL_REVIEW: forecast error (MAPE) ≥ mapeMedium (20 %): high from mapeHigh (40 %) or for A products; the agent
 *    compares the forecast models (IBP's model results are not in the planning data);
 *  - PATTERN_CHANGE: the demand level of the last 6 months shifted levelShiftPct (25 %) or more and the forecast has
 *    not followed: high from 40 % or for A products; the agent compares the forecast models;
 *  - CONSENSUS_GAP: consensus demand more than ±consensusGapPct (20 %) from the statistical forecast ahead: medium;
 *    when the statistical forecast is unbiased, offers the override that brings the plan back toward it;
 *  - NO_FORECAST: sales history but no consensus demand ahead: high;
 *  - COVERAGE: consensus demand not covered in the supply run (gaps: CoverageGaps rows of a stored time-series run);
 *  - SEGMENT: high value, erratic demand (AZ): medium.
 * Thresholds: cds.requires.ibp.demandPlanning.exceptions { mapeHigh, mapeMedium, consensusGapPct, underOverPct,
 * outlierSigma, outlierCorrectionPct, levelShiftPct }.
 */
function demandExceptions(plan, gaps = [], run = null) {
  const dpc = cds.env.requires?.ibp?.demandPlanning || {};
  const t = { mapeHigh: 40, mapeMedium: 20, consensusGapPct: 20, underOverPct: 10, outlierSigma: 2.5, outlierCorrectionPct: 15, levelShiftPct: 25, ...(dpc.exceptions || {}) };
  const out = [];
  const seg = (p) => (p.abc || p.xyz ? `${p.abc || '–'}${p.xyz || '–'}` : null);
  const add = (p, x) => out.push({ product: p.product, location: null, object: p.product, abc: p.abc || null, segment: seg(p), consensus: p.totals?.consensus || 0, ...x,
    category: CATEGORY[x.type] || null, title: `${p.product}${seg(p) ? ` (${seg(p)})` : ''}: ${x.title}` });
  const explain = (label) => ({ kind: 'EXPLAIN', label }), open = { kind: 'OPEN', label: 'Open the demand trace' };
  const mon = (m) => new Date(`${m}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const yearAgo = (() => { if (!plan.thisMonth) return ''; const d = new Date(`${plan.thisMonth}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 12); return d.toISOString().slice(0, 10); })();
  for (const p of plan.products) {
    const tt = p.totals || {};
    // outliers: spikes not cleansed, and large corrections (history before this month)
    const hist = Object.entries(p.monthly?.actuals || {}).filter(([m, v]) => m < plan.thisMonth && v > 0).sort(([a], [b]) => a.localeCompare(b));
    if (hist.length >= 6) {
      const vals = hist.map(([, v]) => v), mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length);
      const cleansedOf = (m) => p.monthly?.cleansed?.[m];
      const spikes = hist.filter(([m, v]) => sd > 0 && Math.abs(v - mean) > t.outlierSigma * sd && (cleansedOf(m) == null || Math.abs(cleansedOf(m) - v) / v < 0.05));
      if (spikes.length) {
        const recent = spikes.some(([m]) => m >= yearAgo);
        add(p, { type: 'OUTLIER', severity: recent && (p.abc === 'A' || p.abc === 'B') ? 'high' : 'medium', impact: spikes.length, unit: 'months',
          title: `${spikes.length} sales ${spikes.length === 1 ? 'spike' : 'spikes'} not cleansed`, months: spikes.map(([m]) => m),
          sigma: Math.round(Math.min(...spikes.map(([, v]) => Math.abs(v - mean) / sd)) * 10) / 10, // the weakest spike, in standard deviations
          detail: `${spikes.map(([m, v]) => `${mon(m)}: ${fmt(v)} (${v > mean ? '+' : ''}${Math.round((100 * (v - mean)) / mean)}% vs the average ${fmt(mean)})`).join('; ')}; the outlier-corrected history keeps ${spikes.length === 1 ? 'it' : 'them'}, so the forecast learns from ${spikes.length === 1 ? 'it' : 'them'}`,
          valueItems: [{ product: p.product, qty: spikes.reduce((a, [, v]) => a + Math.abs(v - mean), 0) }],
          actions: [{ kind: 'REVIEW', label: 'Mark as reviewed' }, explain('Is it a real outlier, what to cleanse'), open] });
      }
      const corrected = hist.filter(([m, v]) => cleansedOf(m) != null && Math.abs(cleansedOf(m) - v) / v >= t.outlierCorrectionPct / 100);
      if (corrected.length) {
        add(p, { type: 'OUTLIER_CORRECTED', severity: 'medium', impact: corrected.length, unit: 'months', title: `outlier correction changed ${corrected.length} month${corrected.length === 1 ? '' : 's'} of history`,
          months: corrected.map(([m]) => m),
          detail: corrected.slice(-4).map(([m, v]) => `${mon(m)}: ${fmt(v)} → ${fmt(cleansedOf(m))} (${cleansedOf(m) > v ? '+' : ''}${Math.round((100 * (cleansedOf(m) - v)) / v)}%)`).join('; ') + '; check that the corrections are real outliers, not demand',
          actions: [{ kind: 'REVIEW', label: 'Mark as reviewed' }, explain('Are these corrections right'), open] });
      }
      // promotions: months with an event (ex-post event impact) whose uplift is still in the corrected history; and the
      // dip after a promotion (customers stocked up): the month after it below the normal range (mean − 1 σ and 15 %
      // under the mean), not restored in the corrected history
      const promo = hist.filter(([m]) => (p.monthly?.expostEvent?.[m] || 0) > 0 && (cleansedOf(m) == null || Math.abs(cleansedOf(m) - p.monthly.actuals[m]) / p.monthly.actuals[m] < 0.05));
      const dips = hist.filter(([m, v], i) => i > 0 && (p.monthly?.expostEvent?.[hist[i - 1][0]] || 0) > 0 && v < mean - sd && v < 0.85 * mean
        && (cleansedOf(m) == null || cleansedOf(m) <= v * 1.05));
      if (promo.length || dips.length) {
        const parts = [promo.length && `uplift not cleansed in ${promo.length} month${promo.length === 1 ? '' : 's'}`, dips.length && `${dips.length} dip${dips.length === 1 ? '' : 's'} after it not restored`].filter(Boolean);
        add(p, { type: 'PROMOTION', severity: 'medium', impact: promo.length + dips.length, unit: 'months', title: `promotion ${parts.join(', ')}`,
          months: [...promo, ...dips].map(([m]) => m).sort(), dipMonths: dips.map(([m]) => m),
          detail: [...promo.map(([m]) => `${mon(m)}: promotion impact ${fmt(p.monthly.expostEvent[m])} still in the history`),
            ...dips.map(([m, v]) => `${mon(m)}: ${fmt(v)} after the promotion (${Math.round((100 * (v - mean)) / mean)}% vs the average ${fmt(mean)}), not restored`)].join('; ') +
            '; the forecast learns the uplift and the dip after it unless both are cleansed',
          valueItems: dips.length ? [{ product: p.product, qty: dips.reduce((t, [, v]) => t + mean - v, 0) }] : [],
          actions: [{ kind: 'REVIEW', label: 'Mark as reviewed' }, explain('How much of it to cleanse'), open] });
      }
      // pattern change: the level of the last 6 months moved levelShiftPct (25 %) or more from the 12 months before, in 5
      // of the 6 months (spikes left out), and the forecast has not followed (ex-post forecast off by 10 % or more)
      if (hist.length >= 18) {
        const spikeSet = new Set(spikes.map(([m]) => m)), clean = hist.filter(([m]) => !spikeSet.has(m));
        const last = clean.slice(-6), before = clean.slice(-18, -6);
        const avg = (xs) => xs.reduce((t, [, v]) => t + v, 0) / xs.length;
        if (last.length === 6 && before.length >= 9) {
          const lv = avg(last), bv = avg(before), shift = bv ? (100 * (lv - bv)) / bv : 0, up = shift > 0;
          const steady = last.filter(([, v]) => (up ? v > bv : v < bv)).length >= 5;
          const fc = last.filter(([m]) => p.monthly?.expost?.[m]), fv = fc.length ? avg(fc.map(([m]) => [m, p.monthly.expost[m]])) : null;
          const lagging = fv == null || (up ? fv < 0.9 * lv : fv > 1.1 * lv);
          if (Math.abs(shift) >= t.levelShiftPct && steady && lagging) {
            const s = Math.round(shift);
            add(p, { type: 'PATTERN_CHANGE', severity: Math.abs(s) >= 40 || p.abc === 'A' ? 'high' : 'medium', impact: Math.abs(s), unit: '%',
              title: `demand level shifted ${s > 0 ? '+' : ''}${s}% in the last 6 months`, shiftPct: s, since: last[0][0],
              detail: `average ${fmt(lv)} a month since ${mon(last[0][0])} vs ${fmt(bv)} in the 12 months before (spikes left out)` +
                `${fv != null ? `; the forecast of those months averaged ${fmt(fv)}, so the model has not followed the new level` : ''}; a model that adapts faster (or a new level) fits better`,
              actions: [{ kind: 'MODEL', label: 'Compare the models' }, open] });
          }
        }
      }
    }
    // measured bias of the forecast over the last 12 months: ex-post forecast vs actual sales; the override that removes
    // it scales the plan ahead by actual / forecast (at most ±30 %)
    const fb = forecastBias(p, plan.thisMonth);
    const overridePct = fb && Math.abs(fb.pct) >= 5 ? Math.max(-30, Math.min(30, Math.round((100 / (1 + fb.pct / 100) - 100) * 10) / 10)) : null;
    const override = overridePct != null && tt.finalPlan ? [{ kind: 'OVERRIDE', label: `Adjust the demand plan ${overridePct > 0 ? '+' : ''}${overridePct}%`, pct: overridePct }] : [];
    const biasUnits = overridePct != null ? Math.abs(tt.finalPlan * overridePct / 100) : 0;
    if (fb && Math.abs(fb.pct) >= t.underOverPct) {
      const under = fb.pct < 0;
      add(p, { type: under ? 'FORECAST_UNDER' : 'FORECAST_OVER', severity: Math.abs(fb.pct) >= 20 || p.abc === 'A' ? 'high' : 'medium',
        title: `${under ? 'under' : 'over'}-forecasted (${fb.pct > 0 ? '+' : ''}${fb.pct}% vs actual sales)`, impact: Math.abs(fb.pct), unit: '%',
        detail: `over the last 12 months the forecast was ${fmt(fb.forecast)} against ${fmt(fb.actuals)} sold (${fb.pct > 0 ? '+' : ''}${fb.pct}%)` +
          `${under ? ': risk of shortages and lost sales' : ': risk of excess stock'}; tracking signal ${fb.trackingSignal} (${Math.abs(fb.trackingSignal) >= 4 ? 'a persistent bias' : 'within the noise band of ±4'})` +
          `${p.mape != null ? `; MAPE ${p.mape}%` : ''}`,
        valueItems: biasUnits ? [{ product: p.product, qty: biasUnits }] : [], biasPct: fb.pct, consistency: fb.consistency, biasMonths: fb.months, trackingSignal: fb.trackingSignal, mape: p.mape ?? null,
        actions: [...override, explain(under ? 'Why it is under-forecasted' : 'Why it is over-forecasted'), open] });
    }
    if (p.mape != null && p.mape >= t.mapeMedium) {
      add(p, { type: 'MODEL_REVIEW', severity: p.mape >= t.mapeHigh || p.abc === 'A' ? 'high' : 'medium', title: `forecast model to review (MAPE ${p.mape}%)`, impact: p.mape, unit: '%',
        detail: `average forecast error ${p.mape}% over the last 12 months${fb ? `; forecast ${fb.pct > 0 ? '+' : ''}${fb.pct}% vs actual sales` : ''}; another model may fit this demand pattern better`,
        biasPct: fb?.pct ?? null,
        actions: [{ kind: 'MODEL', label: 'Compare the models' }, open] });
    }
    const g = p.consensusVsStatisticalPct;
    if (g != null && Math.abs(g) > t.consensusGapPct && tt.consensus) {
      // the statistical forecast has no bias of its own (no under / over-forecast): bring the plan back toward it
      // (statistical ÷ consensus, at most ±30 %); a biased forecast keeps the gap to watch
      const alignPct = Math.max(-30, Math.min(30, Math.round((100 * tt.statistical / tt.consensus - 100) * 10) / 10));
      const align = tt.finalPlan && tt.statistical && !(fb && Math.abs(fb.pct) >= t.underOverPct) && Math.abs(alignPct) >= 5
        ? [{ kind: 'OVERRIDE', label: `Align the demand plan ${alignPct > 0 ? '+' : ''}${alignPct}%`, pct: alignPct, align: true }] : [];
      add(p, { type: 'CONSENSUS_GAP', severity: 'medium', title: `consensus ${g > 0 ? '+' : ''}${g}% vs statistical forecast`, impact: Math.abs(g), unit: '%',
        detail: `consensus demand ${fmt(tt.consensus)} vs statistical forecast ${fmt(tt.statistical)} in the months ahead (sales input ${fmt(tt.sales)}, marketing ${fmt(tt.marketing)}, adjustments ${fmt(tt.adjustment)})` +
          `${align.length ? `; the statistical forecast has been unbiased over the last 12 months${fb ? ` (${fb.pct > 0 ? '+' : ''}${fb.pct}% vs actual sales)` : ''}` : ''}`,
        valueItems: [{ product: p.product, qty: Math.abs(tt.consensus - tt.statistical) }],
        actions: [...align, explain('Which input drives the gap, is it justified'), open] });
    }
    if (!tt.consensus && tt.actualsPast > 0) {
      add(p, { type: 'NO_FORECAST', severity: 'high', title: 'no forecast ahead', impact: tt.actualsPast, unit: 'units',
        detail: `${fmt(tt.actualsPast)} sold in the history but no consensus demand from ${plan.thisMonth?.slice(0, 7)} on`,
        valueItems: [{ product: p.product, qty: (tt.actualsPast / Math.max(1, Object.keys(p.monthly?.actuals || {}).length)) * 6 }], // about 6 months of sales
        actions: [explain('Why there is no forecast, what to plan'), open] });
    }
    if (p.abc === 'A' && p.xyz === 'Z') {
      add(p, { type: 'SEGMENT', severity: 'medium', title: 'high value, erratic demand', impact: tt.consensus || 0, unit: 'units',
        detail: `AZ segment: a large share of value with hard-to-forecast demand${p.mape != null ? ` (MAPE ${p.mape}%)` : ''}; review often, consider safety stock`, actions: [explain('How to plan this product'), open] });
    }
  }
  // orders vs plan: open sales orders above the final demand plan or the consensus supply plans with (next 6 months)
  const ahead = (plan.months || []).filter((m) => m >= plan.thisMonth).slice(0, 6);
  const monl = (m) => new Date(`${m}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) + ` '${m.slice(2, 4)}`;
  for (const p of plan.products) {
    const v = (k, m) => p.monthly?.[k]?.[m] || 0;
    const over = ahead.filter((m) => v('orders', m) > 0 && v('orders', m) > 1.05 * Math.min(v('finalPlan', m) || Infinity, v('consensus', m) || Infinity));
    if (!over.length) continue;
    const aboveFinal = over.reduce((t, m) => t + Math.max(0, v('orders', m) - v('finalPlan', m)), 0), aboveCons = over.reduce((t, m) => t + Math.max(0, v('orders', m) - v('consensus', m)), 0);
    const peak = over.reduce((a, m) => (v('orders', m) > v('orders', a) ? m : a));
    const basis = !v('consensus', peak) || (v('finalPlan', peak) && v('finalPlan', peak) <= v('consensus', peak)) ? ['demand plan', v('finalPlan', peak)] : ['consensus', v('consensus', peak)];
    const raise = over.filter((m) => v('orders', m) > v('finalPlan', m)); // the plan is raised to the orders in these months
    add(p, { type: 'ORDERS_ABOVE', severity: aboveCons > 0 ? 'high' : 'medium', impact: Math.round(Math.max(aboveFinal, aboveCons)), unit: 'units',
      title: `${fmt(v('orders', peak))} ordered in ${monl(peak)}, ${(v('orders', peak) / Math.max(1, basis[1])).toFixed(1)}× the ${basis[0]} (${fmt(basis[1])})`,
      detail: `open sales orders exceed the plan in ${over.map(monl).join(', ')}; ${fmt(aboveFinal)} units above the final demand plan, ${fmt(aboveCons)} above the consensus that supply plans with`,
      months: over, aboveFinal: Math.round(aboveFinal), aboveCons: Math.round(aboveCons),
      valueItems: [{ product: p.product, qty: Math.max(aboveFinal, aboveCons) }],
      proposal: raise.map((m) => ({ month: m, statistical: Math.round(v('statistical', m)), final: Math.round(v('finalPlan', m)), proposed: Math.round(v('orders', m)) })),
      actions: [...(raise.length ? [{ kind: 'OVERRIDE', label: `Raise the demand plan to the orders (+${fmt(aboveFinal)})` }] : []), explain('Why the plan is below the orders'), open] });
  }
  // phase-in / phase-out: a successor (e.g. X-NEW) repeating its predecessor's consensus, so supply plans it twice
  const byId = new Map(plan.products.map((p) => [p.product, p]));
  for (const p of plan.products) {
    const suf = (dpc.successorSuffixes || ['-NEW', '_NEW']).find((x) => p.product.toUpperCase().endsWith(x.toUpperCase()));
    const prev = suf && byId.get(p.product.slice(0, -suf.length));
    if (!prev || (p.totals?.actualsPast || 0) > 0) continue;
    const same = ahead.filter((m) => (p.monthly?.consensus?.[m] || 0) > 0 && Math.abs((p.monthly.consensus[m] || 0) - (prev.monthly?.consensus?.[m] || 0)) < 1);
    if (same.length < 2) continue;
    const twice = same.reduce((t, m) => t + (p.monthly.consensus[m] || 0), 0);
    add(p, { type: 'SUCCESSOR', severity: 'high', impact: Math.round(twice), unit: 'units', predecessor: prev.product, months: same,
      title: `repeats the consensus of ${prev.product} in ${same.length} months`,
      detail: `${p.product} has no sales yet; its consensus equals ${prev.product}'s in ${same.map(monl).join(', ')}, so supply plans ${fmt(twice)} units twice`,
      valueItems: [{ product: p.product, qty: twice }],
      actions: [{ kind: 'FLAG', label: `Agree the phase-in of ${p.product} and the phase-out of ${prev.product}` }, explain('Who takes which months'), open] });
  }
  // consensus not passed to supply planning (no demand for supply planning ahead)
  for (const p of plan.unreleased || []) {
    const ms = ahead.filter((m) => (p.monthly?.consensus?.[m] || 0) > 0), cons = ms.reduce((t, m) => t + p.monthly.consensus[m], 0);
    if (!ms.length) continue;
    const orders = ms.reduce((t, m) => t + (p.monthly?.orders?.[m] || 0), 0);
    add(p, { type: 'RELEASE', severity: 'high', impact: Math.round(cons), unit: 'units', months: ms,
      title: `consensus of ${fmt(cons)} not passed to supply planning (${ms.map(monl).join(', ')})`,
      detail: `demand for supply planning is 0 against a consensus of ${fmt(cons)}${orders ? `; open orders ${fmt(orders)}` : ''}`,
      valueItems: [{ product: p.product, qty: cons }],
      actions: [{ kind: 'FLAG', label: `Release the consensus of ${p.product} to supply planning, or confirm it is planned elsewhere` }, explain('Why it is not released')] });
  }
  // demand not covered in the supply run, per product (only products of the demand plan)
  const byProduct = new Map(plan.products.map((p) => [p.product, p]));
  for (const [prod, rows] of Object.entries(groupBy(gaps.filter((g) => n(g.uncovered_qty) > 0 && byProduct.has(g.product)), (g) => g.product))) {
    const dem = sum(rows, (g) => g.demand_qty), unc = sum(rows, (g) => g.uncovered_qty);
    const pct = dem ? Math.round((1000 * (dem - unc)) / dem) / 10 : 100;
    const perCustomer = Object.entries(groupBy(rows, (g) => g.customer || '')).map(([customer, rs]) => ({ customer: customer || null, location: null, weight: sum(rs, (g) => g.uncovered_qty) }));
    add(byProduct.get(prod), { type: 'COVERAGE', severity: pct < 90 ? 'high' : 'medium', title: 'demand not covered', impact: unc, unit: 'units', scenario: run?.ID || null,
      valueItems: [{ product: prod, qty: unc }], where: topShares(perCustomer),
      detail: `${fmt(unc)} of ${fmt(dem)} consensus demand not covered (${pct}% covered) in the supply run${run?.name ? ` ${run.name}` : ''}`,
      actions: [explain('Why it is not covered, what can be done'), open] });
  }
  const rank = { high: 0, medium: 1 }, abcRank = { A: 0, B: 1, C: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || (abcRank[a.abc] ?? 3) - (abcRank[b.abc] ?? 3) || b.consensus - a.consensus || b.impact - a.impact)
    .slice(0, 200).map((e, i) => ({ id: `${e.type}-${i}`, key: `${e.type}|${e.object}`, ...e, impact: Math.round(n(e.impact) * 100) / 100 }));
}

/**
 * ex-post forecast vs actual sales of a product over the 12 months before thisMonth: { pct, forecast, actuals, months,
 * consistency, trackingSignal } or null. Tracking signal: the summed error ÷ the mean absolute error (forecast minus
 * actual; beyond ±4 the forecast is biased, not noisy).
 */
function forecastBias(p, thisMonth) {
  if (!thisMonth) return null;
  const d = new Date(`${thisMonth}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 12);
  const from = d.toISOString().slice(0, 10);
  const inRange = (m) => m >= from && m < thisMonth;
  let f = 0, a = 0;
  const signs = [], errors = [];
  for (const [m, v] of Object.entries(p.monthly?.actuals || {})) if (inRange(m) && p.monthly?.expost?.[m]) { a += v; f += p.monthly.expost[m]; signs.push(Math.sign(p.monthly.expost[m] - v)); errors.push(p.monthly.expost[m] - v); }
  if (!(a > 0 && f > 0)) return null;
  const dir = Math.sign(f - a), same = signs.filter((x) => x === dir).length;
  const mad = errors.reduce((t, x) => t + Math.abs(x), 0) / errors.length;
  // consistency: share of months off in the same direction as the year (a persistent bias, not noise)
  return { pct: Math.round((1000 * (f - a)) / a) / 10, forecast: Math.round(f), actuals: Math.round(a), months: signs.length, consistency: signs.length ? Math.round((100 * same) / signs.length) : 0,
    trackingSignal: mad ? Math.round((10 * errors.reduce((t, x) => t + x, 0)) / mad) / 10 : 0 };
}

/** the largest contributors: up to 3 with 10 % or more of the total (at least the largest one), share in % */
function topShares(items) {
  const total = items.reduce((t, x) => t + Math.max(0, x.weight), 0);
  if (!(total > 0)) return null;
  const top = items.filter((x) => x.weight > 0).sort((a, b) => b.weight - a.weight)
    .map((x) => ({ customer: x.customer ?? null, location: x.location ?? null, share: Math.round((100 * x.weight) / total) }))
    .filter((x, i) => i === 0 || x.share >= 10).slice(0, 3);
  return top.length ? { top, of: items.filter((x) => x.weight > 0).length } : null;
}

/**
 * Where a demand exception comes from: the customers and locations of the product (ibp-demand.js demandDetail cells:
 * { customer, location, monthly: { actuals, expost, consensus, statistical } }) that carry most of it, by type:
 *  - FORECAST_UNDER / FORECAST_OVER: the forecast error in the direction of the bias over the last 12 months;
 *  - MODEL_REVIEW: the absolute forecast error over the last 12 months;
 *  - OUTLIER, OUTLIER_CORRECTED, PROMOTION: the distance of the exception's months from the cell's normal level;
 *  - PATTERN_CHANGE: the change of the level since the shift vs the 12 months before;
 *  - CONSENSUS_GAP: consensus minus statistical forecast ahead, in the direction of the gap;
 *  - NO_FORECAST: sales over the last 12 months; SEGMENT: consensus ahead.
 * Returns { top: [{ customer, location, share }], of: cells contributing } or null.
 */
function whereOf(e, cells, thisMonth) {
  if (!cells?.length || !thisMonth) return null;
  const back = (k) => { const d = new Date(`${thisMonth}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - k); return d.toISOString().slice(0, 10); };
  const yearAgo = back(12);
  const vals = (c, name, ok) => Object.entries(c.monthly?.[name] || {}).filter(([m]) => ok(m));
  const tot = (c, name, ok) => vals(c, name, ok).reduce((t, [, v]) => t + v, 0);
  const lastYear = (m) => m >= yearAgo && m < thisMonth, ahead = (m) => m >= thisMonth;
  const err = (c) => vals(c, 'actuals', lastYear).map(([m, a]) => (c.monthly?.expost?.[m] ?? null) == null ? 0 : c.monthly.expost[m] - a);
  const avg = (xs) => (xs.length ? xs.reduce((t, x) => t + x, 0) / xs.length : 0);
  const weight = {
    FORECAST_UNDER: (c) => Math.max(0, -err(c).reduce((t, x) => t + x, 0)),
    FORECAST_OVER: (c) => Math.max(0, err(c).reduce((t, x) => t + x, 0)),
    MODEL_REVIEW: (c) => err(c).reduce((t, x) => t + Math.abs(x), 0),
    NO_FORECAST: (c) => tot(c, 'actuals', lastYear),
    SEGMENT: (c) => tot(c, 'consensus', ahead),
    CONSENSUS_GAP: (c) => tot(c, 'consensus', ahead) - tot(c, 'statistical', ahead), // signed: the direction is applied below
    PATTERN_CHANGE: (c) => {
      if (!e.since) return 0;
      const d = new Date(`${e.since}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 12);
      const before = d.toISOString().slice(0, 10);
      return Math.abs(avg(vals(c, 'actuals', (m) => m >= e.since && m < thisMonth).map(([, v]) => v)) - avg(vals(c, 'actuals', (m) => m >= before && m < e.since).map(([, v]) => v)));
    },
  };
  const months = new Set(e.months || []);
  const spiky = (c) => { // the exception's months against the cell's normal level (its other months of history)
    const normal = avg(vals(c, 'actuals', (m) => m < thisMonth && !months.has(m)).map(([, v]) => v));
    return [...months].reduce((t, m) => t + Math.abs((c.monthly?.actuals?.[m] || 0) - normal), 0);
  };
  const f = weight[e.type] || (['OUTLIER', 'OUTLIER_CORRECTED', 'PROMOTION'].includes(e.type) && months.size ? spiky : null);
  if (!f) return null;
  let items = cells.map((c) => ({ customer: c.customer, location: c.location, weight: f(c) }));
  if (e.type === 'CONSENSUS_GAP') { const dir = Math.sign(items.reduce((t, x) => t + x.weight, 0)); items = items.map((x) => ({ ...x, weight: dir * x.weight })); }
  return topShares(items);
}

/** demand exception types per role (none / demand / unknown: all); supply planners: what the supply plan has to act on */
const DEMAND_ROLE_TYPES = { supply: ['COVERAGE', 'NO_FORECAST', 'FORECAST_UNDER'] };
const demandForRole = (list, role) => (DEMAND_ROLE_TYPES[role] ? list.filter((e) => DEMAND_ROLE_TYPES[role].includes(e.type)) : list);

module.exports = { runExceptions, forRole, ROLE_TYPES, demandExceptions, demandForRole, rankByValue, forecastBias, whereOf, CATEGORY };
