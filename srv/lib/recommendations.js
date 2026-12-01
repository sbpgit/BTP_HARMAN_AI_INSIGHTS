'use strict';
/**
 * Recommendations: what the planner should do, built from the exceptions (exceptions.js, valued and with status). Each
 * one is an action with why, impact and the exceptions it clears; exceptions no action covers are "watch" items.
 *  - CAPACITY (supply, order-based): add the hours a work center is short (rootcause.js proposal); clears the
 *    work center and the late forecast / sales orders of the products made on it.
 *  - PULL / SHIFTS (supply, time series): build ahead in weeks with spare capacity, extra shifts for the rest, sized
 *    from the reference run (supply-actions.js); clears IBP's overload alert and the demand not covered of its products.
 *  - REDUCE (supply, time series): excess stock with its cause: over-forecast, minimum lot size or supply ahead of demand.
 *  - MOVE (deployment): move stock along a transport lane to a location running out (ibp-deployment.js).
 *  - OVERRIDE (demand): adjust the demand plan by the measured forecast bias; clears the product's accuracy and bias
 *    exceptions. ALIGN (demand): bring a consensus far from an unbiased statistical forecast back toward it.
 *  - CLEANSE (demand): spikes, promotions and the dips after them. Forecast model reviews (high error, a demand pattern
 *    change) stay on the watchlist: the agent compares the models there, there is no change to approve.
 * Shape: { key, scope, kind, severity, status, title, why, impact: { units, value, currency, text }, clears: [keys],
 *          exception (the one the action belongs to, for its action card), evidence: { type, … } }.
 */
const n = (x) => Number(x) || 0;
const fmt = (x) => Math.round(n(x)).toLocaleString('en-US');
const fmtH = (x) => (Math.round(n(x) * 10) / 10).toLocaleString('en-US');
const rank = { high: 0, medium: 1 };

/** weeks as "CW49–CW51, CW23–CW28 2027"-like text from Monday dates */
function weeksText(dates) {
  const cw = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7));
    const j = new Date(Date.UTC(x.getUTCFullYear(), 0, 4)); return { w: 1 + Math.round(((x - j) / 864e5 - 3 + ((j.getUTCDay() + 6) % 7)) / 7), y: x.getUTCFullYear() }; };
  const list = [...dates].sort().map((d) => ({ d, ...cw(d) }));
  const runs = [];
  for (const x of list) {
    const last = runs.at(-1);
    if (last && Date.parse(`${x.d}T00:00:00Z`) - Date.parse(`${last.to.d}T00:00:00Z`) === 7 * 864e5) last.to = x; else runs.push({ from: x, to: x });
  }
  return runs.map((r) => (r.from === r.to ? `CW${r.from.w} ${r.from.y}` : r.from.y === r.to.y ? `CW${r.from.w}–CW${r.to.w} ${r.to.y}` : `CW${r.from.w} ${r.from.y}–CW${r.to.w} ${r.to.y}`)).join(', ');
}

/** exception types the planner decides on (the decision is recorded), and whose decision it is */
const DECIDE = { SS_STRUCT: 'supply', SPARE_CAP: 'supply', ORDERS_FULL: 'supply', NO_LANE: 'deployment', DEAD_STOCK: 'deployment' };
/** the planner role an action belongs to (none: all roles see it) */
const KIND_ROLE = { CAPACITY: 'supply', PULL: 'supply', SHIFTS: 'supply', REDUCE: 'supply', MOVE: 'deployment', MASTERDATA: 'supply', HANDOVER: 'supply', REVIEW: 'supply',
  OVERRIDE: 'demand', ALIGN: 'demand', MODEL: 'demand', CLEANSE: 'demand', FLAG: 'demand', MODEL_CHANGE: 'demand', PROMO_CLEANSE: 'demand', OUTLIER_MARK: 'demand' };

/**
 * run (order-based or time series): list = the run's exceptions (all roles); mine = the planner's (role); proposals =
 * { <resource>: proposedAction } for capacity exceptions with a what-if; madeOn = { <resource>: [products] }. The
 * actions are built for the whole run; the planner sees those of the role, and watch items another role's action
 * clears say which one (coveredBy).
 */
function forRun({ list, mine, role = null, proposals = {}, madeOn = {} }) {
  const recs = [];
  for (const e of list.filter((x) => x.type === 'CAPACITY' && proposals[x.object])) {
    const p = proposals[e.object], res = e.object, products = new Set(madeOn[res] || []);
    const extra = p.weeks.reduce((t, w) => t + (w.proposed - w.available), 0);
    // what it clears: the late forecast and sales orders of the products made on it (orders: limited by it or its products)
    const linked = list.filter((x) => (x.type === 'FORECAST' && products.has(x.product)) || (x.type === 'ORDER' && (x.constraintType && String(x.detail).includes(res) || products.has(x.product))));
    const units = linked.reduce((t, x) => t + n(x.impact), 0), value = linked.some((x) => x.value != null) ? linked.reduce((t, x) => t + n(x.value), 0) : e.value;
    const short = p.weeks.reduce((t, w) => t + n(w.short), 0);
    recs.push({ key: e.key, scope: e.scope, kind: 'CAPACITY', severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e,
      title: `Add ${fmtH(extra)} h on ${res} in ${weeksText(p.weeks.map((w) => w.weekOf))}`,
      why: `${res} is full and ${fmtH(short)} h short in these weeks` +
        (linked.length ? `; it holds up ${linked.filter((x) => x.type === 'FORECAST').map((x) => `the forecast of ${x.object.replace(' @ ', ' at ')}`).concat(linked.filter((x) => x.type === 'ORDER').length ? [`${linked.filter((x) => x.type === 'ORDER').length} sales order(s)`] : []).slice(0, 3).join(', ')}` : ''),
      impact: { units, value: value ?? null, currency: e.currency || null,
        text: `${Math.round(extra / 22.5)} extra shift(s) of 22.5 h${units ? `; ${fmt(units)} units late or not covered today` : ''}` },
      clears: [...new Set([e.key, ...linked.map((x) => x.key)])], evidence: { type: 'capacity', resource: res } });
  }
  for (const e of list.filter((x) => (x.type === 'DOS' || x.type === 'LATE_COVER') && x.move)) {
    const m = e.move;
    recs.push({ key: e.key, scope: e.scope, kind: 'MOVE', severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e,
      title: `Move ${fmt(m.qty)} ${m.product} from ${m.from} to ${m.to}`,
      why: `${m.to} drops to ${m.toDays} days of supply (minimum ${m.minDays}); ${m.from} holds ${m.fromDays} days and has a transport lane to it${m.mot ? ` (${m.mot})` : ''}`,
      impact: { units: m.qty, value: e.value ?? null, currency: e.currency || null, text: `${m.to}: ${m.toDays} → ${m.toAfter} days; ${m.from}: ${m.fromDays} → ${m.fromAfter} days` },
      clears: [e.key], evidence: { type: 'dos', product: m.product, location: m.to } });
  }
  // time series: a resource that cannot take its load (supply-actions.js capacityPlan): build ahead in the weeks before
  // with spare capacity (PULL), extra shifts for the rest (SHIFTS); clears IBP's overload alert on it and the demand not
  // covered of the products made on it. Proposal: the planner changes the plan in IBP (the app records the decision)
  for (const e of list.filter((x) => x.type === 'CAPACITY' && x.capPlan)) {
    const p = e.capPlan, res = e.object, made = new Set(e.madeHere || []);
    const alerts = list.filter((x) => x.type === 'IBP_ALERT' && x.alert === 'ALRTCAPACITYOVERLOAD' && x.resource === res);
    const covered = list.filter((x) => x.type === 'COVERAGE' && made.has(x.product));
    const units = covered.reduce((t, x) => t + n(x.impact), 0), value = covered.some((x) => x.value != null) ? covered.reduce((t, x) => t + n(x.value), 0) : null;
    const ahead = p.pulled >= 0.5 ? `Build ahead ${fmtH(p.pulled)} h on ${res} in ${weeksText([...new Set(p.pull.map((x) => x.to))])}` : '';
    const more = p.shifts.length ? `add ${p.shiftCount} shift${p.shiftCount === 1 ? '' : 's'} of ${fmtH(p.shifts[0].hours / p.shifts[0].shifts)} h on ${res} in ${weeksText(p.shifts.map((x) => x.weekOf))}` : '';
    const prods = (p.products || []).map((x) => String(x).replace(/^0+(?=.)/, '')).join(', ');
    recs.push({ key: e.key, scope: e.scope, kind: ahead ? 'PULL' : 'SHIFTS', severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e,
      members: [e, ...alerts], title: ahead ? `${ahead}${more ? `, and ${more}` : ''}` : more.charAt(0).toUpperCase() + more.slice(1),
      // sized on the demand the run does not cover (supply-actions.js demandCapacityPlan), in the weeks it is lost
      why: `${fmt(p.units)} units of ${prods} are not covered in ${weeksText(p.weeks)}; producing them on ${res} needs ${fmtH(p.need)} h it does not have` +
        `${ahead ? `; ${fmtH(p.pulled)} h fit in spare capacity in the ${p.aheadWeeks} weeks before` : `; no spare capacity in the ${p.aheadWeeks} weeks before`}` +
        `${p.shifts.length ? `; ${fmtH(p.short)} h need extra shifts` : ''}${p.hoursLeft >= 0.5 ? `; ${fmtH(p.hoursLeft)} h (${fmt(p.unitsLeft)} units) do not fit even with ${4} shifts a week` : ''}` +
        `${p.alsoLimited?.length ? `; the same products also need ${p.alsoLimited.join(', ')}, which ${p.alsoLimited.length === 1 ? 'is' : 'are'} full too` : ''}${alerts.length ? '; IBP raises its capacity overload alert on it' : ''}`,
      impact: { units: p.unitsCovered || null, value, currency: covered.find((x) => x.currency)?.currency || e.currency || null,
        text: `covers ${fmt(p.unitsCovered)} of ${fmt(p.units)} units not covered today${p.unitsLeft ? ` (${fmt(p.unitsLeft)} still short)` : ''}${p.shifts.length ? `, with ${fmtH(p.shiftHours)} h of extra shifts` : ''}${p.alsoLimited?.length ? `, if ${p.alsoLimited.join(', ')} can follow` : ''}` },
      clears: [...new Set([e.key, ...alerts.map((x) => x.key), ...covered.map((x) => x.key)])], evidence: { type: 'capacity', resource: res } });
  }
  // time series: excess stock with its causes (supply-actions.js excessCauses): the largest one gives the action
  for (const e of list.filter((x) => x.type === 'EXCESS' && x.causes?.length)) {
    const c = e.causes[0], at = `${e.product} at ${e.location}`;
    recs.push({ key: e.key, scope: e.scope, kind: 'REDUCE', severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e,
      title: c.kind === 'BIAS' ? `Cut the excess of ${at}: lower its over-forecast (+${c.pct}%) with the demand planner`
        : c.kind === 'LOTSIZE' ? `Cut the excess of ${at}: lower the minimum lot size (${fmt(c.qty)})`
          : `Cut the excess of ${at}: push out or reduce its planned supply`,
      why: `${e.detail}; cause${e.causes.length > 1 ? 's' : ''}: ${e.causes.map((x) => x.text).join('; ')}`,
      impact: { units: n(e.impact) || null, value: e.value ?? null, currency: e.currency || null, text: `${fmt(e.impact)} units less stock to hold at ${e.location}` },
      clears: [e.key], evidence: null, causes: e.causes });
  }
  // missing production lead times: one master data action for all of them (members: decided together)
  const lt = list.filter((x) => x.type === 'LEAD_TIME'), ltOpen = lt.filter((x) => x.status === 'OPEN');
  if (lt.length) {
    const e = ltOpen[0] || lt[0], pairs = (ltOpen.length ? ltOpen : lt).map((x) => `${x.product} at ${x.location}`);
    recs.push({ key: e.key, scope: e.scope, kind: 'MASTERDATA', severity: e.severity, status: ltOpen.length ? 'OPEN' : e.status, statusNote: e.statusNote, exception: e, category: e.category || null,
      members: ltOpen.length ? ltOpen : lt,
      title: pairs.length === 1 ? `Maintain the production lead time of ${pairs[0]}` : `Maintain the production lead time of ${pairs.length} products in IBP`,
      why: `They are produced in the supply plan without a production lead time (PLEADTIME): ${pairs.slice(0, 8).join(', ')}${pairs.length > 8 ? ', …' : ''}`,
      impact: { units: null, value: null, currency: null, text: 'production is planned with its real lead time, so supply is not planned too late' },
      clears: lt.map((x) => x.key), evidence: null });
  }
  // decisions the planner records (review a target, add a lane, hand over to another planner): the exception's own action
  for (const e of list.filter((x) => DECIDE[x.type])) {
    const act = e.actions?.find((a) => a.kind !== 'EXPLAIN');
    if (!act) continue;
    recs.push({ key: e.key, scope: e.scope, kind: act.kind, role: DECIDE[e.type], severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e,
      title: act.label, why: `${e.title}: ${e.detail}`, impact: { units: n(e.impact) || null, value: e.value ?? null, currency: e.currency || null, text: e.detail },
      clears: [e.key], evidence: null });
  }
  for (const r of recs) r.category ||= r.exception?.category || null;
  const roleOf = (r) => r.role || KIND_ROLE[r.kind];
  const shown = recs.filter((r) => !role || !roleOf(r) || roleOf(r) === role);
  const cleared = new Set(shown.flatMap((r) => r.clears));
  const coveredBy = new Map(); // exception → an action of another planner that clears it (only for open actions)
  for (const r of recs.filter((x) => !shown.includes(x) && x.status === 'OPEN')) for (const k of r.clears) if (!coveredBy.has(k)) coveredBy.set(k, r);
  const watch = mine.filter((e) => !cleared.has(e.key)).map((e) => (coveredBy.has(e.key)
    ? { ...e, coveredBy: { title: coveredBy.get(e.key).title, role: roleOf(coveredBy.get(e.key)) } } : e));
  return finish(shown, watch);
}

/**
 * demand plan: mine = the planner's demand exceptions. Actions: adjust the demand plan (under / over-forecasted),
 * review the forecast model (the agent compares the models), cleanse spikes and promotions in the history.
 */
function forDemand({ mine }) {
  const recs = [], cleared = new Set();
  const base = (e) => ({ key: e.key, scope: e.scope, severity: e.severity, status: e.status, statusNote: e.statusNote, exception: e, category: e.category || null,
    where: e.where || null }); // the customers and locations it comes from
  for (const e of mine.filter((x) => (x.type === 'FORECAST_UNDER' || x.type === 'FORECAST_OVER') && x.actions?.some((a) => a.kind === 'OVERRIDE'))) {
    const ov = e.actions.find((a) => a.kind === 'OVERRIDE'), units = n(e.riskUnits) || null;
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'OVERRIDE', pct: ov.pct,
      title: `${ov.pct > 0 ? 'Raise' : 'Lower'} the demand plan of ${e.product} by ${Math.abs(ov.pct)}% for the next months`,
      why: `${e.type === 'FORECAST_UNDER' ? 'Under' : 'Over'}-forecasted: ${e.detail}`,
      impact: { units, value: e.value ?? null, currency: e.currency || null, text: units ? `about ${fmt(units)} units closer to what sells${e.type === 'FORECAST_UNDER' ? ' (fewer shortages)' : ' (less excess)'}` : 'forecast in line with sales' },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // consensus far from an unbiased statistical forecast: bring the plan back toward it (not where the bias override acts)
  const overridden = new Set(recs.map((r) => r.exception.product));
  for (const e of mine.filter((x) => x.type === 'CONSENSUS_GAP' && !overridden.has(x.product) && x.actions?.some((a) => a.kind === 'OVERRIDE'))) {
    const ov = e.actions.find((a) => a.kind === 'OVERRIDE');
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'ALIGN', pct: ov.pct,
      title: `${ov.pct > 0 ? 'Raise' : 'Lower'} the demand plan of ${e.product} by ${Math.abs(ov.pct)}% toward the statistical forecast`,
      why: e.detail,
      impact: { units: e.valueItems?.[0]?.qty ?? null, value: e.value ?? null, currency: e.currency || null, text: 'a plan in line with a forecast that has matched sales; the sales and marketing inputs behind the gap are worth a check first' },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // forecast model reviews (high error, demand pattern change) are not proposed actions: no change to approve (the agent
  // compares the models on request), so they stay on the watchlist (category Forecast model)
  for (const e of mine.filter((x) => x.type === 'OUTLIER' || x.type === 'PROMOTION')) {
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'CLEANSE',
      title: e.type === 'OUTLIER' ? `Cleanse ${e.months?.length || ''} sales spike${e.months?.length === 1 ? '' : 's'} of ${e.product} before the next forecast run`
        : `Cleanse the promotion uplift of ${e.product} in the history`,
      why: e.detail, impact: { units: n(e.riskUnits) || null, value: e.value ?? null, currency: e.currency || null, text: 'the statistical forecast stops learning from one-off demand' },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // weekly lag-4 bias of one customer and location: change their final plan by the proposal (months: per month)
  for (const e of mine.filter((x) => x.type === 'WEEKLY_BIAS' && x.proposal?.length)) {
    cleared.add(e.key);
    const delta = e.proposal.reduce((t, m) => t + m.proposed - m.final, 0), cust = String(e.customer).replace(/^0+/, '');
    recs.push({ ...base(e), kind: 'OVERRIDE', months: e.proposal, pct: e.proposalPct, customer: e.customer, location: e.location,
      title: `${e.proposalPct > 0 ? 'Raise' : 'Reduce'} the demand plan of ${String(e.product).replace(/^0+(?=.)/, '')} for customer ${cust} at ${e.location} by ${Math.abs(e.proposalPct)}%`,
      why: e.detail, confidence: e.sameWeeks >= 8 ? 90 : e.sameWeeks >= 7 ? 85 : 75, // the more weeks off in the same direction, the surer
      impact: { units: Math.abs(delta), value: e.value ?? null, currency: e.currency || null, text: `${delta > 0 ? '+' : ''}${Math.round(delta).toLocaleString('en-US')} units over ${e.proposal.length} months for this customer; the plan follows what it buys now` },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // orders above the plan: raise the final demand plan to the orders in those months (months: the proposal per month)
  for (const e of mine.filter((x) => x.type === 'ORDERS_ABOVE' && x.proposal?.length && !overridden.has(x.product))) {
    cleared.add(e.key);
    const up = e.proposal.reduce((t, m) => t + m.proposed - m.final, 0);
    recs.push({ ...base(e), kind: 'OVERRIDE', months: e.proposal,
      title: `Raise the demand plan of ${e.product} to the open orders (+${fmt(up)} in ${e.proposal.length} month${e.proposal.length === 1 ? '' : 's'})`,
      why: e.detail, confidence: 90, // orders in hand: firm demand
      impact: { units: up, value: e.value ?? null, currency: e.currency || null, text: `supply plans for the orders in hand (+${fmt(up)} units)` },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // model change of the forecast service (switch): the planner changes the model in IBP; the app records the decision
  for (const e of mine.filter((x) => x.type === 'MODEL_CHANGE' && x.change === 'switch')) {
    cleared.add(e.key);
    const m = e.modelCard || {};
    recs.push({ ...base(e), kind: 'MODEL_CHANGE', customer: e.customer, location: e.location,
      title: `Change the forecast model of ${e.product} for customer ${String(e.customer).replace(/^0+/, '')} at ${e.location}: ${m.from} → ${m.to}`,
      why: e.detail, confidence: null, // a model change always needs a planner
      impact: { units: null, value: null, currency: null, text: `accuracy ${m.current}% → ${m.expected}% (+${m.gainPp} points)${m.ibpMeasure ? `; IBP's ${m.ibpMeasure} ${Number(m.ibpNow).toFixed(1)} → ${Number(m.ibpNew).toFixed(1)}` : ''}` },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // outlier weeks of the OBP agent's history cleansing: set the outlier markers it proposes (placeholder write-back for now)
  for (const e of mine.filter((x) => x.type === 'OUTLIER_CHECK' && x.weeks?.length)) {
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'OUTLIER_MARK', customer: e.customer, location: e.location,
      title: `Set outlier markers on ${e.weeks.length} week${e.weeks.length === 1 ? '' : 's'} of ${String(e.product).replace(/^0+(?=.)/, '')} for customer ${String(e.customer).replace(/^0+/, '')} at ${e.location}`,
      why: e.cause, confidence: null,
      impact: { units: null, value: null, currency: null, text: 'the forecast stops learning these spikes and dips as normal demand' },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // promotion weeks IBP does not (fully) correct: take them out of the history (placeholder write-back for now)
  for (const e of mine.filter((x) => x.type === 'PROMO_CHECK' && x.weeks?.length && x.promotion?.result !== 'no_lift')) {
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'PROMO_CLEANSE', customer: e.customer, location: e.location,
      title: `Correct ${e.weeks.length} week${e.weeks.length === 1 ? '' : 's'} of ${e.promotion.id} in the history of ${String(e.product).replace(/^0+(?=.)/, '')} for customer ${String(e.customer).replace(/^0+/, '')}`,
      why: e.detail, confidence: null,
      impact: { units: null, value: null, currency: null, text: `${e.corrected} of ${e.toCorrect} week${e.toCorrect === 1 ? '' : 's'} corrected in IBP today; the forecast stops learning from the promotion's lift and dip` },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  // decisions for the S&OP meeting: a successor repeating its predecessor, a consensus not released to supply
  for (const e of mine.filter((x) => x.type === 'SUCCESSOR' || x.type === 'RELEASE')) {
    const a = e.actions?.find((x) => x.kind === 'FLAG');
    if (!a) continue;
    cleared.add(e.key);
    recs.push({ ...base(e), kind: 'FLAG', title: a.label, why: e.detail,
      impact: { units: n(e.impact) || null, value: e.value ?? null, currency: e.currency || null,
        text: e.type === 'SUCCESSOR' ? `${fmt(e.impact)} units no longer planned twice` : `${fmt(e.impact)} units of consensus reach supply planning` },
      clears: [e.key], evidence: { type: 'demand', product: e.product } });
  }
  return finish(recs, mine.filter((e) => !cleared.has(e.key)));
}

/**
 * How sure the agent is about a recommendation (%), from the evidence behind it; auto-approve rules act at or above
 * their threshold. Capacity changes (a write and a planning run) and model reviews have none: always a planner.
 *  - OVERRIDE: the share of the last 12 months the forecast was off in the same direction (a persistent bias), less
 *    when the forecast error is very high (the plan may be wrong for other reasons), more with a tracking signal beyond
 *    ±4, less within ±2;
 *  - CLEANSE: how far the weakest spike lies outside the normal range (3 σ ≈ 85 %, 5 σ and more 97 %);
 *  - MOVE: lane known, the giving location keeps more than its target days after the move;
 *  - MASTERDATA: a missing value is a fact (95 %).
 */
const AUTO_KINDS = ['OVERRIDE', 'CLEANSE', 'MOVE', 'MASTERDATA'];
function confidenceOf(r) {
  const e = r.exception || {};
  if (r.kind === 'OVERRIDE') {
    if (!e.consistency || (e.biasMonths || 0) < 6) return 60; // too little history to be sure
    // the tracking signal confirms a persistent bias (beyond ±4) or says the misses are noise (within ±2)
    const ts = e.trackingSignal == null ? null : Math.abs(e.trackingSignal);
    return Math.max(50, Math.min(98, Math.round(e.consistency - (e.mape > 60 ? 15 : e.mape > 40 ? 5 : 0) + (ts == null ? 0 : ts >= 4 ? 5 : ts < 2 ? -10 : 0))));
  }
  if (r.kind === 'CLEANSE') return e.sigma ? Math.max(70, Math.min(97, Math.round(55 + 10 * e.sigma))) : 70;
  if (r.kind === 'MOVE') { const m = e.move || {}; return m.fromAfter >= (m.targetDays || 14) + 7 ? 92 : m.fromAfter >= (m.targetDays || 14) ? 85 : 70; }
  if (r.kind === 'MASTERDATA') return 95;
  return null;
}

/** open first, high first, then the largest value or units; counts for the agent KPI cards */
function finish(recs, watch) {
  for (const r of recs) if (r.confidence === undefined) r.confidence = confidenceOf(r);
  recs.sort((a, b) => (a.status === 'OPEN' ? 0 : 1) - (b.status === 'OPEN' ? 0 : 1) || rank[a.severity] - rank[b.severity]
    || n(b.impact.value) - n(a.impact.value) || n(b.impact.units) - n(a.impact.units));
  const open = recs.filter((r) => r.status === 'OPEN');
  return {
    recommendations: recs, watch,
    counts: { recommendations: recs.length, open: open.length, written: recs.filter((r) => r.status === 'WRITTEN').length, approved: recs.filter((r) => r.status === 'APPROVED').length,
      dismissed: recs.filter((r) => r.status === 'DISMISSED').length, units: open.reduce((t, r) => t + n(r.impact.units), 0),
      value: open.some((r) => r.impact.value != null) ? open.reduce((t, r) => t + n(r.impact.value), 0) : null, currency: open.find((r) => r.impact.currency)?.impact.currency || null,
      watch: watch.filter((e) => e.status === 'OPEN').length, watchHigh: watch.filter((e) => e.status === 'OPEN' && e.severity === 'high').length },
  };
}

module.exports = { forRun, forDemand, finish, weeksText, confidenceOf, AUTO_KINDS, KIND_ROLE };
