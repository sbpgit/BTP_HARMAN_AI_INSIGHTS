'use strict';
/**
 * Root-cause engine for supply planning explainability.
 *
 * Principle: every statement the user sees is derived from planning facts
 * (pegging, constraint events, time-phased balances, capacity loads, scenario deltas).
 * The LLM layer (narrator.js) only verbalises these facts; it never computes them.
 *
 * Constraint taxonomy
 *   MATERIAL   - a purchased component (often BOM level 2-3) has insufficient confirmed supply
 *   CAPACITY   - a resource has insufficient hours in the bucket where production must start
 *   LEAD_TIME  - the requested date is inside the cumulative replenishment lead time and the
 *                pipeline (stock / in-transit / firmed orders) is already consumed
 * Driver analysis adds the "why": scenario deltas (supplier cut, outage, demand surge),
 * allocation to higher-priority demand, and capacity consumed by backlog recovery (bow-wave).
 */

const SHIFT_HOURS = Number(process.env.SHIFT_HOURS || 22.5);     // one extra 3x7.5h day
const AIR_FREIGHT_WEEKS = Number(process.env.AIR_FREIGHT_WEEKS || 1);

const n = (x) => Number(x || 0);
const fmt = (x) => Math.round(n(x)).toLocaleString('en-US');
const usd = (x) => (Math.abs(n(x)) >= 1e6 ? `$${(n(x) / 1e6).toFixed(2)}M` : `$${fmt(x)}`);
const wk = (w) => `W${String(Math.round(n(w))).padStart(2, '0')}`;
/** a week as IBP shows it: calendar week with its days, e.g. "CW48 (23–29 Nov 2026)" (d: the week's Monday) */
function cwLabel(d) {
  if (!d) return '';
  const a = new Date(`${String(d).slice(0, 10)}T00:00:00Z`), b = new Date(a.getTime() + 6 * 864e5);
  const t = new Date(a.getTime() + 3 * 864e5); // Thursday decides the ISO week and its year
  const jan4 = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const cw = 1 + Math.round(((t - jan4) / 864e5 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  const M = (x) => x.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const days = a.getUTCFullYear() !== b.getUTCFullYear() ? `${a.getUTCDate()} ${M(a)} ${a.getUTCFullYear()}–${b.getUTCDate()} ${M(b)} ${b.getUTCFullYear()}`
    : a.getUTCMonth() !== b.getUTCMonth() ? `${a.getUTCDate()} ${M(a)}–${b.getUTCDate()} ${M(b)} ${b.getUTCFullYear()}`
    : `${a.getUTCDate()}–${b.getUTCDate()} ${M(b)} ${b.getUTCFullYear()}`;
  return `CW${cw} (${days})`;
}
/** [3,4,5,8] -> "W03-W05, W08" */
const ranges = (weeks) => {
  const ws = [...new Set(weeks.map((w) => Math.round(n(w))))].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < ws.length; i++) {
    let j = i;
    while (j + 1 < ws.length && ws[j + 1] === ws[j] + 1) j++;
    out.push(i === j ? wk(ws[i]) : `${wk(ws[i])}-${wk(ws[j])}`);
    i = j;
  }
  return out.join(', ');
};
const pct = (a, b) => (n(b) ? Math.round((1000 * n(a)) / n(b)) / 10 : 0);
const sum = (arr, f) => arr.reduce((s, r) => s + n(f(r)), 0);
const groupBy = (arr, keyFn) => arr.reduce((m, r) => {
  const k = keyFn(r);
  (m[k] ||= []).push(r);
  return m;
}, {});

class RootCauseEngine {
  constructor(repo) {
    this.r = repo;
  }

  // ---------------------------------------------------------------- helpers
  /** Multi-level where-used: which finished goods consume a component, with cumulative qty-per */
  async whereUsed(component) {
    const bom = await this.r.bom();
    const products = await this.r.products();
    const out = [];
    const walk = (item, factor, path) => {
      const parents = bom.filter((b) => b.component === item);
      if (!parents.length || products[item]?.bom_level === 0) {
        if (products[item]?.bom_level === 0) out.push({ fg: item, qtyPerFg: factor, path: [...path, item] });
        return;
      }
      for (const p of parents) walk(p.parent, factor * n(p.qty_per), [...path, item]);
    };
    walk(component, 1, []);
    const uniq = {};
    for (const w of out) uniq[w.fg] = w;
    return Object.values(uniq).map((w) => ({
      ...w,
      revenuePerComponentUnit: Math.round(n(products[w.fg]?.unit_value_usd) / w.qtyPerFg),
    }));
  }

  /** Builds nested pegging tree for one order */
  async peggingTree(scenario, orderId) {
    const pegs = await this.r.pegs(scenario, { order_id: orderId });
    const byId = {};
    pegs.forEach((p) => (byId[p.peg_id] = { ...p, children: [] }));
    const roots = [];
    for (const p of Object.values(byId)) {
      if (p.parent_peg_id && byId[p.parent_peg_id]) byId[p.parent_peg_id].children.push(p);
      else roots.push(p);
    }
    return roots;
  }

  /** Who consumed a constrained component up to a given week, by customer (allocation view) */
  async allocation(scenario, product, location, uptoWeek) {
    const customers = await this.r.customers();
    const pegs = (await this.r.pegs(scenario, { product, location })).filter((p) => p.customer && n(p.need_week) <= uptoWeek); // sales orders (not forecast elements)
    const byCust = groupBy(pegs, (p) => p.customer);
    return Object.entries(byCust)
      .map(([c, rows]) => ({
        customer: c,
        priority: customers[c]?.priority,
        qty: sum(rows, (r) => r.pegged_qty),
        backlogRecoveryQty: sum(rows.filter((r) => r.backlog_recovery), (r) => r.pegged_qty),
      }))
      .sort((a, b) => a.priority - b.priority);
  }

  /** Capacity consumption of a resource in a week, split into backlog recovery vs on-time demand */
  async capacityWeek(scenario, resource, week) {
    const routing = (await this.r.routing()).filter((x) => x.resource_id === resource);
    const ids = routing.map((x) => `PLO-${x.product_id}-${x.location_id}-${wk(week)}`);
    const hpu = Object.fromEntries(routing.map((x) => [x.product_id, n(x.hours_per_unit)]));
    const pegs = await this.r.pegsForElements(scenario, ids);
    const rows = pegs.map((p) => ({ ...p, hours: n(p.pegged_qty) * (hpu[p.product] || 0) }));
    const total = sum(rows, (r) => r.hours);
    const backlog = sum(rows.filter((r) => r.backlog_recovery), (r) => r.hours);
    const byCustomer = Object.entries(groupBy(rows, (r) => r.customer))
      .map(([c, rr]) => ({ customer: c, hours: Math.round(sum(rr, (r) => r.hours) * 10) / 10 }));
    const backlogOrders = [...new Set(rows.filter((r) => r.backlog_recovery).map((r) => r.order_id))];
    return { total, backlog, backlogSharePct: pct(backlog, total), byCustomer, hoursPerUnit: hpu, backlogOrders };
  }

  // ---------------------------------------------------------------- constraint analyzers
  async analyzeMaterial(scenario, product, location, week, ctx = {}) {
    const [series, changes, sourcing, products] = await Promise.all([
      this.r.shortageSeries(scenario, product, location),
      this.r.changes(scenario, { product, location }),
      this.r.sourcing(),
      this.r.products(),
    ]);
    const src = sourcing.filter((s) => s.product_id === product);
    const supplier = src[0]?.supplier_id || ctx.supplier;
    const lt = n(src[0]?.planned_delivery_weeks);
    const firstShort = series.find((s) => s.shortage_flag);
    const after = firstShort ? series.filter((s) => s.week > firstShort.week) : [];
    const recovery = after.find((s) => n(s.projected_balance) >= 0);
    const maxDeficit = Math.min(0, ...series.map((s) => n(s.projected_balance)));
    const removedQty = sum(changes.filter((c) => c.attribute === 'CONFIRMED_QTY'), (c) => n(c.base_value) - n(c.scenario_value));
    const slipped = changes.filter((c) => c.attribute === 'DELIVERY_WEEK');
    const demandChanges = await this.r.changes(scenario, { object_type: 'SALES_ORDER' });
    const used = await this.whereUsed(product);
    const demandUp = demandChanges.filter((c) => used.some((u) => u.fg === c.product));
    const alloc = await this.allocation(scenario, product, location, week);

    let driver;
    if (changes.length) {
      driver = `Supply reduced vs baseline: ${changes.length} supply element(s) changed` +
        (removedQty ? `, ${fmt(removedQty)} units of confirmed quantity removed` : '') +
        (slipped.length ? `, ${slipped.length} delivery(ies) pushed out (${slipped.map((s) => `${s.object_id} ${wk(s.base_value)}->${wk(s.scenario_value)}`).join(', ')})` : '') +
        ` - reason: ${[...new Set(changes.map((c) => c.reason))].join('; ')}`;
    } else if (demandUp.length) {
      driver = `Demand increased vs baseline on ${[...new Set(demandUp.map((d) => d.product))].join(', ')} ` +
        `(+${fmt(sum(demandUp, (d) => n(d.scenario_value) - n(d.base_value)))} FG units) consuming the component buffer`;
    } else {
      driver = 'Requirement exceeds confirmed supply in the baseline itself';
    }
    const insideLT = week < lt;
    const recs = [];
    const need = n(ctx.componentShortfall) || Math.abs(maxDeficit);
    recs.push({
      lever: `Expedite / re-negotiate allocation with ${supplier || 'supplier'}`,
      detail: `Request ${fmt(need)} x ${product} at ${location} by ${wk(week)}` +
        (insideLT ? ` (inside the ${lt}-week planned delivery time: only expedite or broker buy possible, no standard PO)` : ''),
      quantifiedBenefit: ctx.fgShortfall ? `Recovers up to ${fmt(ctx.fgShortfall)} FG units for order ${ctx.orderId}` : `Closes max deficit of ${fmt(Math.abs(maxDeficit))}`,
      feasibility: insideLT ? 'Low-medium (supplier-dependent)' : 'Medium',
    });
    if (used.length > 1) {
      const best = [...used].sort((a, b) => b.revenuePerComponentUnit - a.revenuePerComponentUnit);
      recs.push({
        lever: 'Value-based allocation of the constrained component',
        detail: `Revenue per ${product}: ` + best.map((u) => `${u.fg} ${usd(u.revenuePerComponentUnit)}`).join(', ') +
          '. Within contractual priority, steer scarce units to the highest value-per-component FG.',
        quantifiedBenefit: `Spread ${usd(best[0].revenuePerComponentUnit - best[best.length - 1].revenuePerComponentUnit)} per unit between best and worst use`,
        feasibility: 'High (planning decision, configure as allocation / priority rule)',
      });
    }
    if (src.length === 1) {
      recs.push({
        lever: 'Qualify alternate source',
        detail: `${product} is single-sourced from ${src[0]?.supplier_id}. Add alternate supplier / form-fit-function substitute in the source list.`,
        quantifiedBenefit: 'Structural risk reduction (not effective inside the current horizon)',
        feasibility: 'Low in horizon (PPAP / AEC-Q qualification)',
      });
    }
    return {
      driver,
      facts: {
        component: product, location, bomLevel: products[product]?.bom_level ?? ctx.bomLevel, supplier,
        supplierLeadTimeWeeks: lt, constraintWeek: week, insideSupplierLeadTime: insideLT,
        firstShortageWeek: firstShort?.week ?? null, recoveryWeek: recovery?.week ?? null,
        maxCumulativeDeficit: maxDeficit, scenarioChanges: changes.map(({ object_id, attribute, base_value, scenario_value, reason }) => ({ object_id, attribute, base_value, scenario_value, reason })),
        allocationUpToConstraintWeek: alloc, whereUsed: used,
      },
      recs,
    };
  }

  async analyzeCapacity(scenario, resource, week, ctx = {}) {
    const [rows, changes, resources] = await Promise.all([
      this.r.capacity(scenario, resource),
      this.r.changes(scenario, { object_id: resource }),
      this.r.resources(),
    ]);
    const row = rows.find((r) => r.week === week) || {};
    const cw = await this.capacityWeek(scenario, resource, week);
    const onRes = Object.keys(cw.hoursPerUnit);
    const reduced = changes.filter((c) => c.attribute.startsWith('CAPACITY_HOURS'));
    const reducedNow = reduced.find((c) => c.attribute.endsWith(wk(week)));

    // finished goods that load this resource (multi-level where-used of products produced on it)
    const fgs = new Set();
    for (const p of onRes) {
      const products = await this.r.products();
      if (products[p]?.bom_level === 0) fgs.add(p);
      else (await this.whereUsed(p)).forEach((u) => fgs.add(u.fg));
    }
    const demandChanges = (await this.r.changes(scenario, { object_type: 'SALES_ORDER' })).filter((c) => fgs.has(c.product));

    // upstream cause of the backlog: primary constraints of the late orders now consuming this bucket
    let upstream = [];
    let selfCascade = 0;
    if (cw.backlogOrders.length) {
      const ev = (await this.r.eventsForOrders(scenario, cw.backlogOrders)).filter((e) => e.is_primary);
      selfCascade = ev.filter((e) => e.constraint_object === resource).length;
      upstream = Object.entries(groupBy(ev.filter((e) => e.constraint_object !== resource), (e) => e.constraint_object))
        .map(([obj, rr]) => ({ object: obj, orders: rr.length })).sort((a, b) => b.orders - a.orders);
    }
    const upstreamLabel = upstream.length ? upstream.slice(0, 2).map((u) => u.object).join(' / ')
      : reduced.length ? `the capacity cut in ${ranges(reduced.map((c) => c.attribute.slice(-2)))}`
        : selfCascade ? `this resource's own earlier overload (cascading backlog)` : 'an upstream constraint';

    let cls, driver;
    if (reducedNow) {
      cls = 'REDUCED';
      driver = `capacity cut from ${fmt(reducedNow.base_value)} h to ${fmt(reducedNow.scenario_value)} h (${reducedNow.reason})`;
    } else if (cw.backlogSharePct >= 25) {
      cls = 'BACKLOG';
      driver = `${cw.backlogSharePct}% of hours consumed by recovery of orders delayed earlier by ${upstreamLabel} (bow-wave)`;
    } else if (demandChanges.length) {
      cls = 'DEMAND';
      driver = `demand for ${[...new Set(demandChanges.map((d) => `${d.product}`))].join(', ')} up ${fmt(sum(demandChanges, (d) => n(d.scenario_value) - n(d.base_value)))} units vs baseline; earlier-dated orders take the hours first`;
    } else {
      cls = 'BASELINE';
      driver = `load at ${row.utilization_pct}% of capacity; demand variability exceeds headroom`;
    }

    const hpu = cw.hoursPerUnit[ctx.product] || Object.values(cw.hoursPerUnit)[0] || 0;
    const hoursNeeded = ctx.hours ?? (ctx.fgShortfall ? n(ctx.fgShortfall) * hpu : n(row.overload_hours));
    const prior = rows.filter((r) => r.week < week && r.week >= week - 4);
    const spareBefore = sum(prior, (r) => Math.max(0, n(r.available_hours) - n(r.constrained_load_hours)));
    const recs = [];
    if (hoursNeeded > 0) {
      recs.push({
        lever: 'Overtime / additional shift',
        detail: `${fmt(hoursNeeded)} h needed on ${resource} around ${wk(week)} = ${Math.ceil(hoursNeeded / SHIFT_HOURS)} extra day(s) at ${SHIFT_HOURS} h`,
        quantifiedBenefit: hpu ? `+${fmt(hoursNeeded / hpu)} units` : '',
        feasibility: 'High if labour and test equipment available',
      });
    }
    if (spareBefore >= SHIFT_HOURS / 2) {
      recs.push({
        lever: 'Pre-build in earlier buckets',
        detail: `${fmt(spareBefore)} spare hours on ${resource} in ${wk(Math.max(0, week - 4))}-${wk(week - 1)}`,
        quantifiedBenefit: hpu ? `Up to ${fmt(spareBefore / hpu)} units if components can be pulled in` : '',
        feasibility: 'Medium (requires components earlier, check material constraints)',
      });
    }
    if (cls === 'BACKLOG' && upstream.length) {
      recs.push({
        lever: `Fix the upstream constraint first (${upstream[0].object})`,
        detail: `The bow-wave on ${resource} is a symptom; recovering ${upstream[0].object} earlier flattens the catch-up load.`,
        quantifiedBenefit: `${cw.backlogSharePct}% of ${wk(week)} hours freed for on-time demand`,
        feasibility: 'Depends on upstream lever',
      });
    }
    recs.push({
      lever: 'Alternate production source',
      detail: `No alternate production source maintained for ${onRes.join(', ')}; qualify a second line/plant as alternative production source in IBP.`,
      quantifiedBenefit: 'Structural',
      feasibility: 'Low in horizon',
    });
    return {
      cls, driver, upstreamLabel, backlogSharePct: cw.backlogSharePct,
      facts: {
        resource, location: resources[resource]?.location, week, driverClass: cls,
        availableHours: n(row.available_hours), constrainedLoadHours: n(row.constrained_load_hours),
        unconstrainedLoadHours: n(row.unconstrained_load_hours), overloadHours: n(row.overload_hours),
        utilizationPct: n(row.utilization_pct), backlogRecoverySharePct: cw.backlogSharePct, upstreamCausesOfBacklog: upstream,
        loadByCustomer: cw.byCustomer, capacityChanges: reduced.map(({ attribute, base_value, scenario_value, reason }) => ({ attribute, base_value, scenario_value, reason })),
        spareHoursPrior4Weeks: Math.round(spareBefore), hoursNeeded: Math.round(hoursNeeded),
      },
      recs,
    };
  }

  /**
   * Hours a resource is short per week: the late orders' short quantity traced to it (primary constraint events) ×
   * hours per unit (routing; order-based: the capacity trace's time per unit of the product made on it); a week with late
   * orders but no rate known: one shift. Order-based runs also count forecast confirmed late or not covered of the
   * products made on the resource, in the last week it is full up to the forecast's week (production has to happen
   * before). Returns { <week>: hours } with { orders, forecast } hours in total (not enumerable keys).
   */
  async shortfallByWeek(resource, events, drivers, scenario = null, rows = []) {
    const routing = (await this.r.routing()).filter((x) => x.resource_id === resource);
    const hpu = Object.fromEntries(routing.map((x) => [x.product_id, n(x.hours_per_unit)]));
    for (const d of drivers) {
      const made = d.component || d.product;
      if (made && !hpu[made] && n(d.seconds_per_unit) > 0) hpu[made] = n(d.seconds_per_unit) / 3600;
    }
    const out = {}, noRate = new Set();
    for (const e of events) {
      const rate = hpu[e.constraint_product] || hpu[e.fg_product] || 0;
      if (!rate) { noRate.add(e.constraint_week); continue; }
      out[e.constraint_week] = (out[e.constraint_week] || 0) + n(e.component_shortfall_qty || e.fg_shortfall_qty) * rate;
    }
    for (const w of noRate) if ((out[w] || 0) < 0.5) out[w] = SHIFT_HOURS; // short, but no time per unit known: one shift
    const orders = Object.values(out).reduce((t, h) => t + h, 0);
    let forecast = 0;
    const made = {}; // finished product → hours per unit on the resource (the product itself is made on it)
    for (const d of drivers) if (d.product && (d.component === d.product || !d.component) && n(d.seconds_per_unit) > 0) made[d.product] = n(d.seconds_per_unit) / 3600;
    const full = rows.filter((r) => r.unit === 'H' && r.week_date && n(r.utilization_pct) >= 99.5).sort((x, y) => String(x.week_date).localeCompare(String(y.week_date)));
    if (scenario && full.length && Object.keys(made).length) {
      const E = require('@sap/cds').entities('hx.ibp.explain');
      const ff = await SELECT.from(E.ForecastFulfillment).columns('product', 'week_date', 'late_qty', 'uncovered_qty').where({ scenario, product: { in: Object.keys(made) } });
      for (const f of ff) {
        const q = n(f.late_qty) + n(f.uncovered_qty);
        if (q <= 0 || !f.week_date) continue;
        const wk = [...full].reverse().find((r) => String(r.week_date) <= String(f.week_date));
        if (!wk) continue;
        out[wk.week] = (out[wk.week] || 0) + q * made[f.product];
        forecast += q * made[f.product];
      }
    }
    Object.defineProperty(out, 'totals', { value: { orders, forecast }, enumerable: false });
    return out;
  }

  /** Segments a capacity constraint over its weeks by driver class, with FG impact per class */
  async capacityStory(scenario, resource, events) {
    const routing = (await this.r.routing()).filter((x) => x.resource_id === resource);
    const hpu = Object.fromEntries(routing.map((x) => [x.product_id, n(x.hours_per_unit)]));
    const byWeek = groupBy(events, (e) => e.constraint_week);
    const segs = {};
    let worst = null;
    for (const [w, evs] of Object.entries(byWeek)) {
      const hours = sum(evs, (e) => n(e.component_shortfall_qty) * (hpu[e.constraint_product] || 0));
      const a = await this.analyzeCapacity(scenario, resource, Number(w), { hours, product: evs[0].constraint_product });
      const fg = sum(evs, (e) => e.fg_shortfall_qty);
      const seg = (segs[a.cls] ||= { cls: a.cls, weeks: [], fg: 0, hours: 0, driver: a.driver, shares: [], sources: new Set() });
      seg.weeks.push(Number(w)); seg.fg += fg; seg.hours += hours;
      seg.shares.push(a.backlogSharePct);
      a.upstreamLabel.split(' / ').forEach((x) => seg.sources.add(x));
      if (!worst || fg > worst.fg) worst = { fg, a };
    }
    for (const g of Object.values(segs)) {
      if (g.cls === 'BACKLOG') {
        const avg = Math.round(sum(g.shares, (x) => x) / g.shares.length);
        g.driver = `on average ${avg}% of hours consumed by recovery of orders delayed earlier by ${[...g.sources].join(' and ')} (bow-wave)`;
      }
      g.sources = [...g.sources];
      delete g.shares;
    }
    const ordered = Object.values(segs).sort((x, y) => y.fg - x.fg);
    const driver = ordered.map((g) => `${ranges(g.weeks)}: ${g.driver} [${fmt(g.fg)} FG]`).join('; ');
    const totalHours = sum(ordered, (g) => g.hours);
    return { driver, segments: ordered, worst: worst?.a, totalHours };
  }

  async analyzeLeadTime(scenario, event) {
    const lanes = await this.r.lanes();
    const obj = event.constraint_object || '';
    const facts = { object: obj, constraintWeek: event.constraint_week, location: event.constraint_location };
    const recs = [];
    let driver;
    if (obj.includes('->')) {
      const [from, to] = obj.split('->');
      const lane = lanes.find((l) => l.from_location === from && l.to_location === to && l.product_id === event.constraint_product);
      Object.assign(facts, { lane: lane || null });
      driver = `Requested date needs ${event.constraint_product} at ${to} in ${wk(event.constraint_week)}, but replenishment from ${from} takes ` +
        `${lane?.lead_time_weeks ?? '?'} week(s) by ${lane?.mode ?? 'n/a'}; in-transit and stock were already consumed by earlier/higher-priority demand`;
      if (lane && n(lane.lead_time_weeks) > AIR_FREIGHT_WEEKS) {
        recs.push({
          lever: 'Expedite transport (air freight)',
          detail: `Switch ${from}->${to} for ${event.constraint_product} to air (~${AIR_FREIGHT_WEEKS} week) for ${fmt(event.fg_shortfall_qty)} units`,
          quantifiedBenefit: `Saves ${n(lane.lead_time_weeks) - AIR_FREIGHT_WEEKS} week(s)`,
          feasibility: 'High, at freight cost premium',
        });
      }
    } else {
      driver = `Requested date falls inside the production lead time (${obj}); no firmed supply exists early enough`;
      recs.push({
        lever: 'Accept later date or re-sequence firmed orders',
        detail: 'Inside frozen/firm zone: only re-prioritising existing supply can help.',
        quantifiedBenefit: '', feasibility: 'Medium',
      });
    }
    return { driver, facts, recs };
  }

  async analyzeEvent(scenario, e, ctx = {}) {
    if (e.constraint_type === 'MATERIAL') {
      const a = await this.analyzeMaterial(scenario, e.constraint_product, e.constraint_location, e.constraint_week,
        { ...ctx, componentShortfall: e.component_shortfall_qty, fgShortfall: e.fg_shortfall_qty, orderId: e.order_id, supplier: e.supplier, bomLevel: e.bom_level });
      return e.detail ? { ...a, driver: e.detail } : a;
    }
    if (e.detail && e.constraint_type === 'CAPACITY') { // from IBP data: capacity facts + levers, statement from the event
      const a = await this.analyzeCapacity(scenario, e.constraint_object, e.constraint_week, { product: e.constraint_product });
      return { ...a, driver: e.detail };
    }
    if (e.detail) { // LEAD_TIME / PAST_DUE from IBP data: the statement comes with the event
      const pullIn = {
        lever: `Pull in ${e.constraint_object}`,
        detail: `Bring the receipt of ${e.constraint_product} at ${e.constraint_location} forward (check capacity and inputs upstream)`,
        quantifiedBenefit: `Up to ${fmt(e.component_shortfall_qty)} units of ${e.constraint_product} for order ${e.order_id}`,
        feasibility: 'Depends on capacity and material upstream',
      };
      // requested before the run's planning start, supply available: a planning run setting, not a supply problem
      if (/before the planning run starts/.test(e.detail) && /Supply is available/.test(e.detail)) {
        return { driver: e.detail, facts: { object: e.constraint_object, product: e.constraint_product, location: e.constraint_location, path: e.root_cause_path },
          recs: [{ lever: 'Plan from today', detail: 'The run plans from a later day (reference day, e.g. next week); with reference day Today it can confirm the order from the available supply this week',
            quantifiedBenefit: `Up to ${fmt(e.component_shortfall_qty)} units confirmed earlier`, feasibility: 'High (planning run setting)' },
          { lever: 'Agree the confirmed date with the customer', detail: 'Communicate the confirmed date of the next planning run', quantifiedBenefit: 'Realistic confirmation', feasibility: 'High (customer service decision)' }] };
      }
      const recs = e.constraint_type === 'PAST_DUE' ? [{
        lever: 'Agree a new delivery date with the customer',
        detail: `The requested date has passed; confirm the date of the earliest planned supply (${e.constraint_object}) and update the sales order`,
        quantifiedBenefit: 'Realistic confirmation instead of a past-due backlog',
        feasibility: 'High (customer service decision)',
      }, pullIn] : [pullIn];
      return {
        driver: e.detail,
        facts: { object: e.constraint_object, product: e.constraint_product, location: e.constraint_location, bomLevel: e.bom_level, path: e.root_cause_path },
        recs,
      };
    }
    if (e.constraint_type === 'CAPACITY')
      return this.analyzeCapacity(scenario, e.constraint_object, e.constraint_week,
        { ...ctx, fgShortfall: e.component_shortfall_qty, product: e.constraint_product, hours: undefined });
    return this.analyzeLeadTime(scenario, e);
  }

  // ---------------------------------------------------------------- public explanations
  async explainOrder(scenario, orderId) {
    const o = await this.r.order(scenario, orderId);
    if (!o) throw Object.assign(new Error(`Order ${orderId} not found in scenario ${scenario}`), { code: 404 });
    const [events, tree, products, customers, run] = await Promise.all([
      this.r.events(scenario, { order_id: orderId }),
      this.peggingTree(scenario, orderId),
      this.r.products(),
      this.r.customers(),
      this.r.scenario(scenario),
    ]);
    const baseId = run?.baseline || 'BASE';
    const baseOrder = baseId !== scenario ? await this.r.order(baseId, orderId) : null;
    const price = n(products[o.product]?.unit_value_usd);
    const leaves = [];
    const walk = (node, path) => {
      const p = [...path, `${node.product}@${node.location}`];
      if (!node.children.length) leaves.push({ path: p.join(' > '), supplyType: node.supply_type, element: node.supply_element, week: node.supply_week, qty: n(node.pegged_qty), unit: node.uom || undefined, bomLevel: node.bom_level });
      node.children.forEach((c) => walk(c, p));
    };
    tree.forEach((r) => walk(r, []));
    const deepest = Math.max(0, ...leaves.map((l) => l.bomLevel));
    // Evidence: parts of this order pegged to supply elements that were changed in this scenario
    const changed = new Map((await this.r.changes(scenario)).map((c) => [c.object_id, c]));
    const peggedToChanged = leaves.filter((l) => changed.has(l.element)).map((l) => {
      const c = changed.get(l.element);
      return { element: l.element, qty: l.qty, path: l.path, change: `${c.attribute} ${c.attribute === 'DELIVERY_WEEK' ? `${wk(c.base_value)}->${wk(c.scenario_value)}` : `${fmt(c.base_value)}->${fmt(c.scenario_value)}`} (${c.reason})` };
    });

    const rootCauses = [];
    const recommendations = [];
    const analyses = [];
    const sorted = [...events].sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0));
    let rank = 0;
    for (const e of sorted) {
      const a = await this.analyzeEvent(scenario, e, { product: o.product });
      analyses.push({ event: e, ...a });
      rootCauses.push({
        rank: ++rank, type: e.constraint_type, object: e.constraint_object, location: e.constraint_location,
        bomLevel: e.bom_level, week: e.constraint_week, impactFgQty: e.is_primary ? n(e.fg_shortfall_qty) : null,
        impactUsd: e.is_primary ? n(e.fg_shortfall_qty) * price : null,
        driver: (e.is_primary ? '' : '(co-binding) ') + a.driver,
        evidence: e.root_cause_path,
      });
      if (e.is_primary) recommendations.push(...a.recs);
      // Allocation insight: did higher-priority demand take the constrained component?
      if (e.is_primary && e.constraint_type === 'MATERIAL') {
        const higher = a.facts.allocationUpToConstraintWeek.filter((x) => x.priority < o.priority);
        if (higher.length) {
          rootCauses.push({
            rank: ++rank, type: 'ALLOCATION', object: e.constraint_object, location: e.constraint_location,
            bomLevel: e.bom_level, week: e.constraint_week, impactFgQty: null, impactUsd: null,
            driver: `Priority rule: ${higher.map((h) => `${h.customer} (priority ${h.priority}) received ${fmt(h.qty)}`).join(', ')} units of ${e.constraint_object} up to ${wk(e.constraint_week)} before ${o.customer} (priority ${o.priority})`,
            evidence: 'Pegging of constrained component by customer',
          });
        }
      }
    }
    const statusText = { ON_TIME: 'is confirmed on time', LATE: `is confirmed late by up to ${o.max_delay_weeks} week(s)`, SHORT: `cannot be fully confirmed (${fmt(o.unconfirmed)} units open)` }[o.status];
    const primary = rootCauses[0];
    const headline = o.status === 'ON_TIME'
      ? `Order ${orderId} (${o.customer}, ${o.product}) ${statusText}${leaves.length ? `; fully pegged down to BOM level ${deepest}` : ''}.`
      : !primary
      ? `Order ${orderId} (${o.customer}, ${fmt(o.order_qty)} x ${o.product}) ${statusText}; no constraint event was recorded for it.`
      // requested before the run's planning start, supply available: said as such
      : /before the planning run starts/.test(primary.driver || '') && /Supply is available/.test(primary.driver || '')
      ? `Order ${orderId} (${o.customer}, ${fmt(o.order_qty)} x ${o.product}) ${statusText}: requested before the planning run starts; ` +
        `supply is available (${String(primary.driver).split('Supply is available: ')[1]}).`
      : `Order ${orderId} (${o.customer}, ${fmt(o.order_qty)} x ${o.product}) ${statusText}: ` +
        `${primary.type.toLowerCase().replace('_', ' ')} constraint on ${primary.object} at ${primary.location}` +
        (primary.bomLevel ? ` (BOM level ${primary.bomLevel})` : '') + ` in ${wk(primary.week)}.`;
    const facts = {
      order: { id: orderId, customer: o.customer, customerName: customers[o.customer]?.name, priority: o.priority, product: o.product, location: o.location, unit: o.uom || 'units', requestedWeek: o.req_week, requestedDate: o.req_date, qty: n(o.order_qty), onTime: n(o.confirmed_on_time), late: n(o.confirmed_late), unconfirmed: n(o.unconfirmed), scheduleLines: o.schedule_lines, revenueAtRiskUsd: n(o.revenue_at_risk_usd),
        // IBP order attributes (demand prioritization), when loaded from IBP
        ...(o.sold_to || o.order_type ? { attributes: { deliveryPriority: o.priority, soldTo: o.sold_to, customerGroup: o.customer_group, salesOrg: o.sales_org,
          distributionChannel: o.distr_channel, orderType: o.order_type, netValue: o.net_value != null ? n(o.net_value) : null, currency: o.currency } } : {}) },
      planningRun: run?.description,
      baselineStatus: baseOrder ? { status: baseOrder.status, onTime: n(baseOrder.confirmed_on_time) } : null,
      pegging: { deepestBomLevel: deepest, leafSupplyElements: leaves.slice(0, 40), leafCount: leaves.length, peggedToChangedSupply: peggedToChanged },
      constraints: analyses.map((a) => ({ type: a.event.constraint_type, object: a.event.constraint_object, primary: a.event.is_primary, path: a.event.root_cause_path, driver: a.driver, details: a.facts })),
    };
    return { subjectType: 'ORDER', subjectId: orderId, scenario, headline, rootCauses, recommendations: dedupe(recommendations), facts };
  }

  async explainShortage(scenario, product, location) {
    const [products, series] = await Promise.all([this.r.products(), this.r.shortageSeries(scenario, product, location)]);
    if (!series.length) throw Object.assign(new Error(`No time series for ${product}@${location} in ${scenario}`), { code: 404 });
    const firstShort = series.find((s) => s.shortage_flag);
    const week = firstShort ? firstShort.week : series[series.length - 1].week;
    const a = await this.analyzeMaterial(scenario, product, location, week);
    const events = (await this.r.events(scenario, { constraint_product: product, constraint_location: location, is_primary: true }));
    const byFg = Object.entries(groupBy(events, (e) => `${e.fg_product}|${e.customer}`)).map(([k, rows]) => {
      const [fg, customer] = k.split('|');
      return { fg, customer, orders: rows.length, fgShortfall: sum(rows, (r) => r.fg_shortfall_qty), usd: sum(rows, (r) => r.fg_shortfall_qty) * n(products[fg]?.unit_value_usd) };
    }).sort((x, y) => y.usd - x.usd);
    const totalUsd = sum(byFg, (x) => x.usd);
    const bomLevel = products[product]?.bom_level ?? series[0].bom_level;
    const headline = firstShort
      ? `${product} at ${location}${bomLevel != null ? ` (BOM level ${bomLevel})` : ''} goes short in ${wk(firstShort.week)}` +
        (a.facts.recoveryWeek != null ? `, recovers in ${wk(a.facts.recoveryWeek)}` : ', no recovery inside the horizon') +
        `; ${events.length} order(s) across ${new Set(byFg.map((b) => b.customer)).size} customer(s) impacted, ${usd(totalUsd)} revenue at risk.`
      : `${product} at ${location} has no projected shortage in ${scenario}.`;
    const rootCauses = firstShort ? [{
      rank: 1, type: 'MATERIAL', object: product, location, bomLevel, week: firstShort.week,
      impactFgQty: sum(byFg, (b) => b.fgShortfall), impactUsd: totalUsd, driver: a.driver,
      evidence: `Cumulative balance min ${fmt(a.facts.maxCumulativeDeficit)}`,
    }] : [];
    return {
      subjectType: 'SHORTAGE', subjectId: `${product}@${location}`, scenario, headline, rootCauses,
      recommendations: firstShort ? a.recs : [],
      facts: { ...a.facts, impactedFinishedGoods: byFg, series: series.map((s) => ({ week: s.week, req: n(s.requirement_qty), supply: n(s.supply_qty), balance: n(s.projected_balance) })) },
    };
  }

  async explainCapacity(scenario, resource) {
    const [rows, drivers] = await Promise.all([this.r.capacity(scenario, resource), this.r.drivers(scenario, resource)]);
    if (!rows.length) throw Object.assign(new Error(`Resource ${resource} ${this.r.range ? 'has no capacity data in the selected date range' : 'not found'} in ${scenario}`), { code: 404 });
    // what loads it in its most loaded week (capacity trace): sales orders (order-based) or products (time series)
    const peakRow = [...rows].sort((a, b) => n(b.utilization_pct) - n(a.utilization_pct))[0];
    const inPeak = drivers.filter((d) => d.week_date === peakRow.week_date || d.week === peakRow.week);
    // a sales order can have a row per component made on the resource: one entry per order, hours added up
    const orderRows = Object.values(groupBy(inPeak.filter((d) => d.kind === 'ORDER'), (d) => d.order_id))
      .map((g) => ({ ...g[0], hours: sum(g, (d) => d.hours), slack_days: Math.min(...g.map((d) => d.slack_days ?? Infinity)) }));
    const byKey = (f) => Object.values(groupBy(inPeak, f)).map((g) => ({ key: f(g[0]), hours: sum(g, (d) => d.hours), items: g.length })).sort((a, b) => b.hours - a.hours);
    const trace = inPeak.length ? {
      weekOf: peakRow.week_date, loadHours: n(peakRow.constrained_load_hours), availableHours: n(peakRow.available_hours),
      scrapHours: peakRow.scrap_hours != null ? n(peakRow.scrap_hours) : undefined,
      topOrders: [...orderRows].sort((a, b) => b.hours - a.hours).slice(0, 8).map((d) => ({
        order: String(d.order_id).replace(/^0+/, ''), customer: d.customer, product: d.product, requested: d.req_date, status: d.status, slackDays: d.slack_days, hours: n(d.hours) })),
      byCustomer: byKey((d) => d.customer || (d.kind === 'FORECAST' ? 'forecast demand (no sales order yet)' : d.kind === 'UNPEGGED' ? 'not pegged to a sales order or forecast' : '')).filter((x) => x.key).slice(0, 5),
      forecastHours: sum(inPeak.filter((d) => d.kind === 'FORECAST'), (d) => d.hours),
      forecastByProduct: byKey((d) => (d.kind === 'FORECAST' ? `${d.product} @ ${d.location}` : '')).filter((x) => x.key).slice(0, 4),
      byProduct: byKey((d) => d.product).slice(0, 6),
      orders: orderRows.length,
      lateOrShort: orderRows.filter((d) => d.status === 'LATE' || d.status === 'SHORT').length,
      notPlanned: orderRows.filter((d) => d.status === 'NOTPLANNED').map((d) => String(d.order_id).replace(/^0+/, '')),
      minSlackDays: Math.min(...inPeak.filter((d) => d.slack_days != null).map((d) => d.slack_days)),
    } : null;
    const events = await this.r.events(scenario, { constraint_object: resource, is_primary: true });
    const products = await this.r.products();
    const story = events.length ? await this.capacityStory(scenario, resource, events) : null;
    const impact = sum(events, (e) => e.fg_shortfall_qty);
    const impactUsd = sum(events, (e) => n(e.fg_shortfall_qty) * n(products[e.fg_product]?.unit_value_usd));
    const peak = [...rows].sort((a, b) => n(b.unconstrained_load_hours) - n(a.unconstrained_load_hours))[0];
    const binding = [...new Set(events.map((e) => e.constraint_week))];
    const headline = events.length
      ? `${resource} limits the plan in ${ranges(binding)}; ${fmt(impact)} FG units (${usd(impactUsd)}) cannot be confirmed on time. ` +
        `Peak demand-driven load ${fmt(peak.unconstrained_load_hours)} h vs ${fmt(peak.available_hours)} h in ${wk(peak.week)}.`
      : (() => { // no late order is traced to it: say how loaded it is, and that it does not explain lateness here
        const top = [...rows].sort((x, y) => n(y.utilization_pct) - n(x.utilization_pct))[0];
        const over = rows.filter((r) => n(r.utilization_pct) > 100).length;
        return n(top.utilization_pct) > 100
          ? `${resource} is loaded up to ${fmt(top.utilization_pct)}% (${fmt(top.constrained_load_hours)} of ${fmt(top.available_hours)} h${top.week_date ? ` in ${cwLabel(top.week_date)}` : ` in ${wk(top.week)}`}; ${over} week(s) over 100%), but no late order in this run is traced to it.`
          : `${resource} is not a binding constraint in ${scenario} (peak load ${fmt(top.constrained_load_hours)} h vs ${fmt(top.available_hours)} h, ${fmt(top.utilization_pct)}%).`;
      })();
    const rootCauses = (story?.segments || []).map((g, i) => ({
      rank: i + 1, type: g.cls === 'BACKLOG' ? 'BACKLOG' : 'CAPACITY', object: resource, location: rows[0].location,
      bomLevel: null, week: Math.min(...g.weeks), impactFgQty: g.fg,
      impactUsd: Math.round(g.fg * (impact ? impactUsd / impact : 0)),
      driver: `${ranges(g.weeks)}: ${g.driver}`, evidence: `${fmt(g.hours)} h short`,
    }));
    const recommendations = story ? [{
      lever: `Recover capacity on ${resource}`,
      detail: `${fmt(story.totalHours)} h short across ${ranges(binding)} = ${Math.ceil(story.totalHours / SHIFT_HOURS)} extra day(s) at ${SHIFT_HOURS} h`,
      quantifiedBenefit: `Up to ${fmt(impact)} FG units / ${usd(impactUsd)} back on time`, feasibility: 'Medium-high',
    }, ...(story.worst?.recs || []).filter((r) => !r.lever.startsWith('Overtime'))] : [];
    // a what-if the planner can preview and apply, only where the resource is short: the weeks late orders are traced
    // to (primary constraint), with the hours short there (short quantity × hours per unit) in whole shifts of
    // SHIFT_HOURS, at most capacityProposal.maxShiftsPerWeek (4) per week and maxWeeks (12) weeks, earliest first. A
    // resource that is only full (the finite heuristic fills capacity to 100 %) gets no proposal: more capacity there
    // would not bring an order forward. Target: the version of the run shown (Base Version included); a run without an
    // IBP version: the planning area's what-if version (cds.requires.ibp.whatIf.<area>, default PV0003)
    const cdsEnv = require('@sap/cds').env.requires?.ibp || {};
    const sc = await this.r.scenario(scenario);
    const whatIf = { OBP7F: 'PV0003', ...(cdsEnv.whatIf || {}) };
    const target = sc?.version_id || (String(sc?.ID).endsWith('_BEFORE') ? null : whatIf[sc?.planning_area]) || null; // a kept "before" run: no action
    const lim = { maxWeeks: 12, maxShiftsPerWeek: 4, ...(cdsEnv.capacityProposal || {}) };
    const shortWeeks = await this.shortfallByWeek(resource, events, drivers, scenario, rows);
    const weekRows = rows.filter((r) => r.unit === 'H' && r.week_date && (shortWeeks[r.week] || 0) >= 0.5)
      .sort((x, y) => String(x.week_date).localeCompare(String(y.week_date))).slice(0, lim.maxWeeks);
    const extraOf = (h) => Math.min(Math.ceil(h / SHIFT_HOURS), lim.maxShiftsPerWeek) * SHIFT_HOURS;
    const shortTotal = sum(weekRows, (r) => shortWeeks[r.week]);
    const proposedAction = weekRows.length ? {
      id: `cap-${resource}-${weekRows[0].week_date}`, type: 'ADJUST_CAPACITY', resource, location: rows[0].location || null, unit: 'h',
      planningArea: sc?.planning_area || null, targetVersion: target, scenario,
      basis: `${fmt(shortTotal)} h short in the ${weekRows.length} week(s) below` +
        `${Object.keys(shortWeeks).length > weekRows.length ? ` (${Object.keys(shortWeeks).length} weeks short in all)` : ''}; ` +
        `cause, over all weeks: ${[shortWeeks.totals.orders >= 0.5 && `late sales orders traced to ${resource}: ${fmt(shortWeeks.totals.orders)} h`,
        shortWeeks.totals.forecast >= 0.5 && `forecast confirmed late or not covered of products made on it: ${fmt(shortWeeks.totals.forecast)} h`].filter(Boolean).join('; ')}; ` +
        `proposal: the hours short per week in whole shifts of ${SHIFT_HOURS} h (at most ${lim.maxShiftsPerWeek} per week, ${lim.maxWeeks} weeks)`,
      weeks: weekRows.map((r) => ({ weekOf: r.week_date, load: n(r.constrained_load_hours), available: n(r.available_hours), short: Math.round(shortWeeks[r.week] * 10) / 10,
        proposed: Math.round((n(r.available_hours) + extraOf(shortWeeks[r.week])) * 10) / 10 })),
    } : null;
    // why there is no proposal (shown under the answer instead of the card)
    const noProposal = proposedAction ? null : events.length
      ? `Late orders are traced to ${resource}, but the hours short could not be measured in weeks with hour-based capacity; no capacity proposal.`
      : rows.some((r) => n(r.utilization_pct) >= 99.5)
        ? `${resource} is full in ${rows.filter((r) => n(r.utilization_pct) >= 99.5).length} week(s), but no late sales order or late forecast is traced to it: the finite heuristic fills capacity up to 100 %, and the demand fits. More capacity here would not bring an order forward, so there is no capacity proposal.`
        : null;
    return {
      subjectType: 'CAPACITY', subjectId: resource, scenario, headline, rootCauses, recommendations: dedupe(recommendations),
      facts: {
        resource, segments: story?.segments || [], worstWeek: story?.worst?.facts || null, peakWeekTrace: trace, proposedAction, noProposal,
        profile: rows.map((r) => ({ week: r.week, weekOf: r.week_date || undefined, avail: n(r.available_hours), load: n(r.constrained_load_hours), demandLoad: n(r.unconstrained_load_hours) })),
      },
    };
  }

  /**
   * Time-series supply run (e.g. IBP S&OP operator in SBPDEMO): how much consensus demand is covered, where the gaps
   * are (products, customers, weeks), where projected stock falls below safety stock, which resources are fully loaded,
   * and how it compares with the reference run (e.g. infinite heuristic).
   */
  async explainTsRun(scenario, baseline = scenario) {
    const [kpi, kpiB, sc, scB, gaps, gapsB, peaks, belowSafety] = await Promise.all([
      this.r.kpi(scenario), this.r.kpi(baseline), this.r.scenario(scenario), this.r.scenario(baseline),
      this.r.coverageGaps(scenario), baseline !== scenario ? this.r.coverageGaps(baseline) : [],
      this.r.capacityPeaks(scenario), this.r.stockBelowSafety(scenario),
    ]);
    if (!kpi) throw Object.assign(new Error(`Scenario ${scenario} not found`), { code: 404 });
    const name = sc?.name || scenario, baseName = scB?.name || baseline;
    const pctOf = (a, b) => (n(b) ? Math.round((1000 * n(a)) / n(b)) / 10 : 100);
    const agg = (rows, key) => Object.values(groupBy(rows, key)).map((rr) => ({
      key: key(rr[0]), demand: sum(rr, (r) => r.demand_qty), uncovered: sum(rr, (r) => r.uncovered_qty),
      firstShort: rr.map((r) => r.first_short_week_date).filter(Boolean).sort()[0] || null,
    })).map((x) => ({ ...x, coveragePct: pctOf(x.demand - x.uncovered, x.demand) })).sort((x, y) => y.uncovered - x.uncovered);
    const byProduct = agg(gaps, (g) => g.product), byCustomer = agg(gaps, (g) => g.customer || '(none)');
    const baseProd = Object.fromEntries(agg(gapsB, (g) => g.product).map((x) => [x.key, x]));
    const changes = byProduct.map((p) => ({ product: p.key, uncovered: p.uncovered, baselineUncovered: baseProd[p.key]?.uncovered ?? null }))
      .filter((c) => c.baselineUncovered != null && Math.round(c.uncovered - c.baselineUncovered))
      .sort((x, y) => Math.abs(y.uncovered - y.baselineUncovered) - Math.abs(x.uncovered - x.baselineUncovered)).slice(0, 5);
    const loaded = [];
    for (const c of peaks) {
      if (loaded.some((x) => x.resource === c.resource)) continue;
      loaded.push({ resource: c.resource, location: c.location, weekOf: c.week_date, utilizationPct: n(c.utilization_pct), usage: n(c.constrained_load_hours), supply: n(c.available_hours) });
      if (loaded.length === 5) break;
    }
    const stockIssues = Object.values(groupBy(belowSafety, (x) => `${x.product}@${x.location}`)).map((rr) => ({
      product: rr[0].product, location: rr[0].location, weeksBelowSafety: rr.length, firstWeekOf: rr[0].week_date,
      lowestProjected: Math.min(...rr.map((r) => n(r.projected_balance))), safetyStock: n(rr[0].safety_stock),
    })).sort((x, y) => y.weeksBelowSafety - x.weeksBelowSafety).slice(0, 5);
    const cov = n(kpi.on_time_fill_rate_pct);
    const d = baseline !== scenario && kpiB ? Math.round((cov - n(kpiB.on_time_fill_rate_pct)) * 10) / 10 : null;
    const top = byProduct.find((p) => p.uncovered > 0);
    const headline = `${name}: ${cov}% of consensus demand covered` + (d != null ? ` (${d >= 0 ? '+' : ''}${d} pts vs ${baseName})` : '') +
      `; ${fmt(kpi.unconfirmed_qty)} not covered` + (top ? `, most for ${top.key} (${fmt(top.uncovered)}, ${top.coveragePct}% covered).` : '.');
    let rank = 0;
    const rootCauses = [
      ...byProduct.filter((p) => p.uncovered > 0).slice(0, 3).map((p) => ({
        rank: ++rank, type: 'SHORTFALL', object: p.key, location: null, bomLevel: null, week: null, impactFgQty: Math.round(p.uncovered), impactUsd: null,
        driver: `${fmt(p.uncovered)} of ${fmt(p.demand)} not covered (${p.coveragePct}% covered)${p.firstShort ? `, first short in ${cwLabel(p.firstShort)}` : ''}`,
        evidence: 'Consensus vs constrained demand',
      })),
      ...loaded.filter((x) => x.utilizationPct >= 100).slice(0, 2).map((x) => ({
        rank: ++rank, type: 'CAPACITY', object: x.resource, location: x.location, bomLevel: null, week: null, impactFgQty: null, impactUsd: null,
        driver: `loaded ${x.utilizationPct}% in ${cwLabel(x.weekOf)} (${fmt(x.usage)} of ${fmt(x.supply)} h)`, evidence: 'Capacity usage vs supply',
      })),
    ];
    return {
      subjectType: 'RUN', subjectId: scenario, scenario, headline, rootCauses, recommendations: [],
      facts: {
        planningRun: sc?.description, coverage: { demand: n(kpi.order_qty), covered: n(kpi.on_time_qty), uncovered: n(kpi.unconfirmed_qty), pct: cov,
          productCustomerPairs: kpi.orders, fullyCoveredPct: n(kpi.orders_on_time_pct) },
        comparison: d != null ? { with: baseName, coveragePct: n(kpiB.on_time_fill_rate_pct), deltaPts: d, biggestProductChanges: changes } : null,
        mostUncoveredProducts: byProduct.slice(0, 5), mostAffectedCustomers: byCustomer.slice(0, 5),
        stockBelowSafetyStock: stockIssues, mostLoadedResources: loaded,
      },
    };
  }

  /** Time-series run: why demand for a product (optionally one customer) is not covered, week by week, with stock and capacity */
  async explainCoverage(scenario, product, customer = null) {
    const [rows, stock, sc, gaps] = await Promise.all([this.r.coverage(scenario, product, customer), this.r.stock(scenario, product), this.r.scenario(scenario),
      this.r.gaps(scenario, product, customer)]);
    if (!rows.length && !stock.length) throw Object.assign(new Error(`No demand or stock for ${product} in ${scenario}${this.r.range ? ' in the selected date range' : ''}`), { code: 404 });
    const weekly = Object.values(groupBy(rows, (r) => r.week_date)).map((rr) => ({
      weekOf: rr[0].week_date, demand: sum(rr, (r) => r.demand_qty), covered: sum(rr, (r) => r.covered_qty), uncovered: sum(rr, (r) => r.uncovered_qty),
    })).sort((a, b) => String(a.weekOf).localeCompare(String(b.weekOf)));
    const demand = sum(weekly, (w) => w.demand), uncovered = sum(weekly, (w) => w.uncovered);
    const firstShort = weekly.find((w) => w.uncovered > 0)?.weekOf || null;
    const customers = customer ? [] : Object.values(groupBy(rows, (r) => r.customer)).map((rr) => ({
      customer: rr[0].customer, demand: sum(rr, (r) => r.demand_qty), uncovered: sum(rr, (r) => r.uncovered_qty),
    })).filter((c) => c.uncovered > 0).sort((a, b) => b.uncovered - a.uncovered).slice(0, 5);
    const locations = Object.values(groupBy(stock, (x) => x.location)).map((rr) => ({
      location: rr[0].location, safetyStock: n(rr[0].safety_stock), weeksBelowSafety: rr.filter((r) => r.shortage_flag).length,
      firstWeekBelow: rr.find((r) => r.shortage_flag)?.week_date || null, lowestProjected: Math.min(...rr.map((r) => n(r.projected_balance))),
      receipts: sum(rr, (r) => r.supply_qty), dependentDemand: sum(rr, (r) => r.requirement_qty),
    }));
    const low = locations.filter((l) => l.weeksBelowSafety > 0).sort((a, b) => b.weeksBelowSafety - a.weeksBelowSafety);
    const who = customer ? ` for customer ${customer}` : '';
    const headline = `${product}${who}: ${fmt(uncovered)} of ${fmt(demand)} consensus demand not covered (${demand ? Math.round((1000 * (demand - uncovered)) / demand) / 10 : 100}% covered)` +
      (firstShort ? `, first short in ${cwLabel(firstShort)}` : '') +
      (low.length ? `; projected stock below safety stock at ${low.map((l) => `${l.location} (${l.weeksBelowSafety} wk)`).join(', ')}.` : '.');
    let rank = 0;
    const rootCauses = [
      ...(uncovered > 0 ? [{ rank: ++rank, type: 'SHORTFALL', object: product, location: null, bomLevel: null, week: null, impactFgQty: Math.round(uncovered), impactUsd: null,
        driver: `demand not covered in ${weekly.filter((w) => w.uncovered > 0).length} of ${weekly.length} weeks`, evidence: 'Consensus vs constrained demand' }] : []),
      ...low.slice(0, 3).map((l) => ({ rank: ++rank, type: 'STOCK', object: product, location: l.location, bomLevel: null, week: null, impactFgQty: null, impactUsd: null,
        driver: `projected stock below safety stock (${fmt(l.safetyStock)}) in ${l.weeksBelowSafety} week(s) from ${l.firstWeekBelow}; lowest ${fmt(l.lowestProjected)}`,
        evidence: 'Projected vs safety stock' })),
    ];
    return {
      subjectType: 'COVERAGE', subjectId: customer ? `${product} / ${customer}` : product, scenario, headline, rootCauses, recommendations: [],
      facts: { planningRun: sc?.description, product, customer, demand, uncovered, firstShortWeekOf: firstShort,
        weekly: weekly.slice(0, 26), customersMostShort: customers, stockByLocation: locations,
        // statistical forecast behind the demand (Base Version): algorithm picked, time-series property, model fit error
        forecast: gaps.filter((g) => g.forecast_algorithm || g.ts_property).map((g) => ({
          customer: g.customer, algorithm: g.forecast_algorithm, timeSeriesProperty: g.ts_property, mapePct: g.forecast_mape == null ? null : n(g.forecast_mape),
        })) },
    };
  }

  /**
   * Order-based run: why the open forecast of a product at a location is confirmed late or not covered (IBP's forecast
   * fulfilment per week), and which traced resources that make the product or a component of it are full in the weeks
   * up to then (the run fills forecast after sales orders of higher priority).
   */
  async explainForecast(scenario, product, location) {
    const [rows, sc] = await Promise.all([this.r.forecastFulfilment(scenario, product, location), this.r.scenario(scenario)]);
    if (!rows.length) throw Object.assign(new Error(`No open forecast for ${product} at ${location} in ${scenario}${this.r.range ? ' in the selected date range' : ''}`), { code: 404 });
    const open = sum(rows, (r) => r.open_qty), onTime = sum(rows, (r) => r.on_time_qty), late = sum(rows, (r) => r.late_qty), uncovered = sum(rows, (r) => r.uncovered_qty);
    const issues = rows.filter((r) => n(r.late_qty) + n(r.uncovered_qty) > 0.5);
    const first = issues[0]?.week_date || null, last = issues.at(-1)?.week_date || null;
    // resources making it that are full (≥ 99.5%) from 8 weeks before the first late week to the last one
    const from = first ? new Date(Date.parse(first) - 56 * 864e5).toISOString().slice(0, 10) : null;
    const full = [];
    if (first) {
      for (const res of await this.r.makingResources(scenario, product)) {
        const weeks = (await this.r.capacity(scenario, res)).filter((w) => w.week_date >= from && w.week_date <= last && n(w.utilization_pct) >= 99.5);
        if (weeks.length) full.push({ resource: res, location: weeks[0].location, unit: weeks[0].unit, weeks: weeks.map((w) => ({ weekOf: w.week_date, utilizationPct: n(w.utilization_pct), load: n(w.constrained_load_hours), available: n(w.available_hours) })) });
      }
      full.sort((a, b) => b.weeks.length - a.weeks.length);
    }
    const pct = open ? Math.round((1000 * onTime) / open) / 10 : 100;
    const headline = `${product} at ${location}: ${fmt(late)} of ${fmt(open)} open forecast confirmed late` + (uncovered > 0.5 ? ` and ${fmt(uncovered)} not covered` : '') +
      ` (${pct}% on time)` + (first ? `, first in ${cwLabel(first)}` : '') + (full.length ? `; ${full.map((f) => f.resource).join(', ')} at full capacity before then.` : '.');
    let rank = 0;
    const rootCauses = full.slice(0, 3).map((f) => ({ rank: ++rank, type: 'CAPACITY', object: f.resource, location: f.location, bomLevel: null, week: null,
      impactFgQty: null, impactUsd: null,
      driver: `at or over 100% in ${f.weeks.length} week(s) from ${cwLabel(f.weeks[0].weekOf)} to ${cwLabel(f.weeks.at(-1).weekOf)}, while the forecast of ${product} at ${location} is late`,
      evidence: 'IBP capacity (CAPACITYAVAILABLEFIN vs CAPACITYCONS) of resources making the product or its components' }));
    if (!rootCauses.length && issues.length) {
      rootCauses.push({ rank: 1, type: 'LATE', object: product, location, bomLevel: null, week: null, impactFgQty: Math.round(late + uncovered), impactUsd: null,
        driver: 'no resource making it is at full capacity in the app\'s traced resources; the run fills forecast after sales orders and higher forecast priority classes',
        evidence: 'IBP forecast fulfilment (FORECASTCONSTRINTIME / FORECASTCONSTRLATE)' });
    }
    return {
      subjectType: 'FORECAST', subjectId: `${product} @ ${location}`, scenario, headline, rootCauses, recommendations: [],
      facts: { planningRun: sc?.description, product, location, openForecast: open, onTime, late, notCovered: uncovered, firstIssueWeekOf: first, lastIssueWeekOf: last,
        weeksWithIssues: issues.slice(0, 26).map((r) => ({ weekOf: r.week_date, open: n(r.open_qty), onTime: n(r.on_time_qty), late: n(r.late_qty), notCovered: n(r.uncovered_qty) })),
        fullResources: full.map((f) => ({ ...f, weeks: f.weeks.slice(0, 12) })) },
    };
  }

  /** Explains the outcome of a planning run vs a baseline run */
  async explainRun(scenario, baseline = 'BASE') {
    const [kpi, kpiB, sc, products, events, eventsB, changes, scB] = await Promise.all([
      this.r.kpi(scenario), this.r.kpi(baseline), this.r.scenario(scenario), this.r.products(),
      this.r.events(scenario, { is_primary: true }), this.r.events(baseline, { is_primary: true }),
      this.r.changes(scenario), this.r.scenario(baseline),
    ]);
    if (!kpi) throw Object.assign(new Error(`Scenario ${scenario} not found`), { code: 404 });
    const baseName = scB?.name || baseline;
    // where the shortfall sits: by product/location and customer, and the largest open orders (entry points for the agent)
    const orders = await this.r.orders(scenario);
    const open = (o) => n(o.confirmed_late) + n(o.unconfirmed);
    const lateOrders = orders.filter((o) => open(o) > 0);
    const top5 = (rows, keyFn, pick) => Object.values(groupBy(rows, keyFn))
      .map((rr) => ({ ...pick(rr[0]), orders: rr.length, lateQty: sum(rr, (r) => r.confirmed_late), unconfirmedQty: sum(rr, (r) => r.unconfirmed) }))
      .sort((a, b) => b.lateQty + b.unconfirmedQty - (a.lateQty + a.unconfirmedQty)).slice(0, 5);
    // most loaded time-based resources (peak week), e.g. from IBP capacity key figures
    const peaks = [];
    for (const c of await this.r.capacityPeaks?.(scenario) || []) {
      if (peaks.some((p) => p.resource === c.resource)) continue;
      peaks.push({ resource: c.resource, location: c.location, weekOf: c.week_date, utilizationPct: n(c.utilization_pct),
        loadHours: n(c.constrained_load_hours), availableHours: n(c.available_hours) });
      if (peaks.length === 5) break;
    }
    const shortfall = {
      mostLoadedResources: peaks,
      unit: orders.find((o) => o.uom)?.uom || 'units',
      ordersNotOnTime: lateOrders.length, ordersTotal: orders.length,
      byProductLocation: top5(lateOrders, (o) => `${o.product}@${o.location}`, (o) => ({ product: o.product, location: o.location })),
      byCustomer: top5(lateOrders, (o) => o.customer, (o) => ({ customer: o.customer })),
      largestOpenOrders: [...lateOrders].sort((a, b) => open(b) - open(a)).slice(0, 5).map((o) => ({
        order: o.order_id, customer: o.customer, product: o.product, location: o.location, requestedDate: o.req_date,
        openQty: open(o), status: o.status, constraint: o.primary_constraint_object || undefined,
      })),
    };
    const agg = (evts) => Object.fromEntries(Object.entries(groupBy(evts, (e) => `${e.constraint_type}|${e.constraint_object}`)).map(([k, rows]) => [k, {
      type: rows[0].constraint_type, object: rows[0].constraint_object, location: rows[0].constraint_location,
      product: rows[0].constraint_product, bomLevel: rows[0].bom_level,
      weeks: [...new Set(rows.map((r) => r.constraint_week))].sort((a, b) => a - b),
      orders: rows.length, customers: [...new Set(rows.map((r) => r.customer))],
      fgQty: sum(rows, (r) => r.fg_shortfall_qty),
      usd: sum(rows, (r) => n(r.fg_shortfall_qty) * n(products[r.fg_product]?.unit_value_usd)),
    }]));
    const A = agg(events), B = scenario === baseline ? {} : agg(eventsB);
    const total = sum(Object.values(A), (x) => x.usd);
    const groups = Object.entries(A).map(([k, g]) => ({ key: k, ...g, baselineUsd: B[k]?.usd || 0 }))
      .sort((a, b) => b.usd - a.usd);

    const rootCauses = [];
    const recommendations = [];
    let rank = 0;
    for (const g of groups.slice(0, 6)) {
      let driver;
      const direct = changes.filter((c) => c.object_id === g.object || (c.product === g.product && c.location === g.location && c.object_type !== 'SALES_ORDER'));
      if (g.type === 'CAPACITY') {
        const story = await this.capacityStory(scenario, g.object, events.filter((e) => e.constraint_object === g.object));
        driver = story.driver;
        if (rank < 2 && story.worst) {
          recommendations.push({
            lever: `Recover capacity on ${g.object}`,
            detail: `${fmt(story.totalHours)} h short across ${ranges(g.weeks)} = ${Math.ceil(story.totalHours / SHIFT_HOURS)} extra day(s) at ${SHIFT_HOURS} h (overtime, weekend shifts, contract manufacturing)`,
            quantifiedBenefit: `Up to ${fmt(g.fgQty)} FG units / ${usd(g.usd)} back on time`,
            feasibility: 'Medium-high',
          });
          recommendations.push(...story.worst.recs.filter((r) => !r.lever.startsWith('Overtime')).slice(0, 1));
        }
      } else if (g.type === 'MATERIAL') {
        const a = await this.analyzeMaterial(scenario, g.product, g.location, g.weeks[0]);
        driver = a.driver;
        if (rank < 2) recommendations.push(...a.recs.slice(0, 2));
      } else {
        driver = direct.length ? `Linked change: ${direct[0].reason}` : 'Request inside replenishment lead time; pipeline inventory exhausted';
      }
      rootCauses.push({
        rank: ++rank, type: g.type, object: g.object, location: g.location, bomLevel: g.bomLevel,
        week: g.weeks[0], impactFgQty: g.fgQty, impactUsd: Math.round(g.usd),
        driver: `${driver}. Hits ${g.orders} order(s) of ${g.customers.join(', ')} in ${ranges(g.weeks)}` +
          (scenario !== baseline ? `; baseline impact ${usd(g.baselineUsd)}` : ''),
        evidence: `${pct(g.usd, total)}% of shortfall value`,
      });
    }
    // Scenario changes that did not translate into service impact (absorbed by buffers)
    const hit = new Set(groups.flatMap((g) => [g.object, g.product]));
    const absorbed = [...new Set(changes.filter((c) => !hit.has(c.object_id) && !hit.has(c.product) && c.object_type !== 'SALES_ORDER').map((c) => `${c.object_type}:${c.product || c.object_id}`))];
    const d = (a, b) => Math.round((n(a) - n(b)) * 100) / 100;
    const top2 = pct(sum(groups.slice(0, 2), (g) => g.usd), total);
    const headline = `${sc?.name || scenario}: on-time fill rate ${n(kpi.on_time_fill_rate_pct)}%` +
      (scenario !== baseline ? ` (${d(kpi.on_time_fill_rate_pct, kpiB?.on_time_fill_rate_pct) >= 0 ? '+' : ''}${d(kpi.on_time_fill_rate_pct, kpiB?.on_time_fill_rate_pct)} pts vs ${baseName})` : '') +
      `, ${usd(kpi.revenue_at_risk_usd)} revenue at risk` +
      (groups.length && total ? `; top ${Math.min(2, groups.length)} constraint(s) explain ${top2}% of the shortfall value.` : '.');
    return {
      subjectType: 'RUN', subjectId: scenario, scenario, headline, rootCauses, recommendations: dedupe(recommendations),
      facts: {
        scenario: sc, kpi, baselineKpi: kpiB,
        // policy of the bundled test data; runs from IBP describe themselves in scenario.description
        planningPolicy: sc?.baseline ? undefined : {
          sequencing: 'Orders planned by requested week, then customer priority (OEM_B=1, OEM_A=2, OEM_C=3)',
          lateness: 'Up to 4 weeks late confirmation, remainder unconfirmed',
          constraints: 'Finite material (confirmed POs + supplier capacity after planned delivery time) and finite resource capacity',
        },
        shortfall,
        scenarioChanges: changes.length, changeSummary: [...new Set(changes.map((c) => c.reason))],
        constraintGroups: groups, absorbedChanges: absorbed,
      },
    };
  }
}

function dedupe(recs) {
  const seen = new Set();
  return recs.filter((r) => (seen.has(r.lever + r.detail) ? false : seen.add(r.lever + r.detail)));
}

module.exports = { RootCauseEngine, helpers: { fmt, usd, wk, pct, ranges, cwLabel } };
