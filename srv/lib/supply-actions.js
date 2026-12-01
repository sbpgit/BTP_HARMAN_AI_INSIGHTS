'use strict';
/**
 * The supply planner's actions on a time-series run (SBPDEMO), worked out from the stored runs:
 *  - capacityPlan: the load a resource cannot take, from the reference run (infinite heuristic: its overload per week;
 *    the finite run caps the load at 100 %, IBP's capacity overload alert then only says "full"). Each week's overload is
 *    built ahead in the weeks before it with spare capacity in the run shown (nearest week first, at most aheadWeeks
 *    back, not before this week); the rest needs extra shifts of shiftHours (at most maxShiftsPerWeek per week and
 *    maxWeeks weeks). Settings: cds.requires.ibp.capacityProposal { maxWeeks 12, maxShiftsPerWeek 4, aheadWeeks 4 }.
 *  - demandCapacityPlan: the capacity a full resource needs for the demand the run shown does not cover. The uncovered
 *    quantity of the products made on it, per week (DemandCoverage), × their time per unit on it (CapacityDrivers) =
 *    hours needed; placed by building ahead in the weeks before with spare capacity (at most aheadWeeks back, not before
 *    this week), the rest in extra shifts of shiftHours in the week itself (at most maxShiftsPerWeek); what does not fit
 *    is reported. No uncovered demand on the products made there: no plan (full, but nothing is lost).
 *  - excessCauses: why a product is in excess at a location: an over-forecast (the demand plan's measured bias), a
 *    minimum production lot size that alone explains half of the excess or more, else supply planned ahead of demand.
 */
const n = (x) => Number(x) || 0;
const r1 = (x) => Math.round(x * 10) / 10;
const fmt = (x) => Math.round(n(x)).toLocaleString('en-US');
const SHIFT_HOURS = Number(process.env.SHIFT_HOURS || 22.5); // one extra 3 × 7.5 h day, as the order-based proposal
const days = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5;

/** own, ref: CapacityLoad rows of one resource (run shown, reference run; the same rows when it is the reference) */
function capacityPlan(own, ref, { from = '', shiftHours = SHIFT_HOURS, maxShiftsPerWeek = 4, maxWeeks = 12, aheadWeeks = 4 } = {}) {
  const byWeek = (rows) => new Map(rows.filter((r) => r.week_date && String(r.week_date) >= from).map((r) => [String(r.week_date), r]));
  const o = byWeek(own), f = byWeek(ref);
  const weeks = [...new Set([...o.keys(), ...f.keys()])].sort();
  const spare = new Map(weeks.map((w) => [w, Math.max(0, n(o.get(w)?.available_hours) - n(o.get(w)?.constrained_load_hours))]));
  const over = weeks.map((w) => ({ w, h: n((f.get(w) || o.get(w))?.overload_hours) })).filter((x) => x.h >= 0.5);
  if (!over.length) return null; // only full: the demand fits, nothing to add
  const pull = [], shifts = [];
  for (const { w, h } of over) {
    let rest = h;
    for (const e of weeks.filter((x) => x < w && days(x, w) <= aheadWeeks * 7).reverse()) {
      const s = spare.get(e);
      if (rest < 0.5) break;
      if (s < 0.5) continue;
      const take = Math.min(s, rest);
      spare.set(e, s - take); rest -= take;
      pull.push({ from: w, to: e, hours: r1(take) });
    }
    if (rest >= 0.5 && shifts.length < maxWeeks) {
      const k = Math.min(Math.ceil(rest / shiftHours), maxShiftsPerWeek);
      shifts.push({ weekOf: w, short: r1(rest), shifts: k, hours: r1(k * shiftHours) });
    }
  }
  const sum = (xs, k) => r1(xs.reduce((t, x) => t + x[k], 0));
  return { weeks: over.map((x) => x.w), overload: sum(over, 'h'), pull, pulled: sum(pull, 'hours'), shifts, shiftHours: sum(shifts, 'hours'),
    shiftCount: shifts.reduce((t, x) => t + x.shifts, 0), short: sum(shifts, 'short'), aheadWeeks };
}

/** e: an EXCESS exception of a time-series run (impact: units above the limit; minLotSize); bias: forecastBias of the product */
function excessCauses(e, bias, underOverPct = 10) {
  const causes = [];
  if (bias && bias.pct >= underOverPct) {
    causes.push({ kind: 'BIAS', pct: bias.pct, text: `the forecast of ${e.product} is ${bias.pct}% above actual sales over the last 12 months, so supply is planned for demand that does not come` });
  }
  if (n(e.minLotSize) > 0 && n(e.minLotSize) >= 0.5 * n(e.impact)) {
    causes.push({ kind: 'LOTSIZE', qty: n(e.minLotSize), text: `the minimum production lot size of ${e.product} at ${e.location} is ${fmt(e.minLotSize)}, ${n(e.minLotSize) >= n(e.impact) ? 'more than' : 'at least half of'} the ${fmt(e.impact)} units in excess` });
  }
  if (!causes.length) causes.push({ kind: 'SUPPLY', text: 'neither an over-forecast nor the lot size explains it: supply is planned ahead of demand' });
  return causes;
}

/**
 * own: CapacityLoad rows of the resource in the run shown; uncovered: [{ week_date, product, qty }] of the products made
 * on it; secs: { product: seconds per unit on the resource }
 */
function demandCapacityPlan(own, uncovered, secs, { from = '', shiftHours = SHIFT_HOURS, maxShiftsPerWeek = 4, aheadWeeks = 4 } = {}) {
  const need = new Map(); // week → { h, units, products }
  for (const u of uncovered) {
    const w = String(u.week_date), s = n(secs[u.product]);
    if (w < from || n(u.qty) <= 0 || !s) continue;
    const x = need.get(w) || need.set(w, { h: 0, units: 0, products: new Set() }).get(w);
    x.h += (n(u.qty) * s) / 3600; x.units += n(u.qty); x.products.add(u.product);
  }
  if (!need.size) return null; // full, but no demand of the products made here is lost
  const byWeek = new Map(own.filter((r) => r.week_date && String(r.week_date) >= from).map((r) => [String(r.week_date), r]));
  const weeks = [...new Set([...byWeek.keys(), ...need.keys()])].sort();
  const spare = new Map(weeks.map((w) => [w, Math.max(0, n(byWeek.get(w)?.available_hours) - n(byWeek.get(w)?.constrained_load_hours))]));
  const pull = [], shifts = [], out = [];
  let placedUnits = 0, totalUnits = 0, totalH = 0, leftH = 0;
  for (const w of [...need.keys()].sort()) {
    const x = need.get(w);
    let rest = x.h;
    for (const e of weeks.filter((y) => y < w && days(y, w) <= aheadWeeks * 7).reverse()) {
      if (rest < 0.05) break;
      const sp = spare.get(e);
      if (sp < 0.05) continue;
      const take = Math.min(sp, rest);
      spare.set(e, sp - take); rest -= take;
      pull.push({ from: w, to: e, hours: r1(take) });
    }
    let added = 0;
    if (rest >= 0.05) {
      const k = Math.min(Math.ceil(rest / shiftHours), maxShiftsPerWeek);
      added = k * shiftHours;
      shifts.push({ weekOf: w, short: r1(rest), shifts: k, hours: r1(added) });
    }
    const left = Math.max(0, rest - added), placed = x.h - left;
    placedUnits += x.h ? (x.units * placed) / x.h : 0; totalUnits += x.units; totalH += x.h; leftH += left;
    out.push({ week: w, hours: r1(x.h), units: Math.round(x.units), left: r1(left), products: [...x.products] });
  }
  const sum = (xs, k) => r1(xs.reduce((t, y) => t + y[k], 0));
  return { mode: 'demand', weeks: out.map((x) => x.week), byWeek: out, need: r1(totalH), units: Math.round(totalUnits), unitsCovered: Math.round(placedUnits),
    unitsLeft: Math.round(totalUnits - placedUnits), hoursLeft: r1(leftH), pull, pulled: sum(pull, 'hours'), shifts, shiftHours: sum(shifts, 'hours'),
    shiftCount: shifts.reduce((t, y) => t + y.shifts, 0), short: sum(shifts, 'short'), aheadWeeks, overload: r1(totalH),
    products: [...new Set(out.flatMap((x) => x.products))] };
}

module.exports = { capacityPlan, demandCapacityPlan, excessCauses, SHIFT_HOURS };
