'use strict';
/**
 * The planner workspaces (Demand, Supply time series / order based, Deployment): one queue of items per capability
 * tile, each item an exception with the agent's action for it (from recommendations.js: what to do, its effect and
 * confidence, where it writes) and what its detail card shows (spec): facts, one chart of the evidence and its data.
 * Chart specs are plain data the page draws: bars { labels, series: [[name, colour, values]], ref }, cap { weeks:
 * [{ w, cap, load, over }] }, hbars { rows: [[label, value, colour]], marks: [[value, label, colour]], unit }, line
 * { labels, lines: [[name, colour, values]], band: [low, high] }. Colours are theme tokens (neg, accent, ai, crit, pos,
 * grey, soft, ink).
 */
const { confidenceOf } = require('./recommendations');

const n = (x) => Number(x) || 0;
const fmt = (x) => Math.round(n(x)).toLocaleString('en-US');
const f1 = (x) => (Math.round(n(x) * 10) / 10).toLocaleString('en-US');
const addMonths = (m, k) => { const d = new Date(`${m.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + k); return d.toISOString().slice(0, 10); };
const mon = (m) => new Date(`${m.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) + ` '${m.slice(2, 4)}`;
const cw = (d) => {
  const x = new Date(`${String(d).slice(0, 10)}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7));
  const j = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
  return `CW${1 + Math.round(((x - j) / 864e5 - 3 + ((j.getUTCDay() + 6) % 7)) / 7)}`;
};
const shortId = (id) => String(id ?? '').replace(/^0+(?=.)/, '');
const cwy = (d) => `${cw(d)} ${String(d).slice(0, 4)}`;
const split = (t, k = 4) => String(t || '').split(/;\s+/).filter(Boolean).slice(0, k);

/** where the action writes, per kind (what Approve does in the app) */
const WRITES = {
  OVERRIDE: 'IBP Base Version: final demand plan (adjusted quantity), with Undo', ALIGN: 'IBP Base Version: final demand plan (adjusted quantity), with Undo',
  CLEANSE: 'IBP Base Version: outlier-corrected history, with Undo', MODEL: 'Model assignment in IBP (the app compares the models)',
  CAPACITY: 'IBP what-if: capacity written to the selected version, planning run started, results compared (with Undo)',
  PULL: 'Recorded for the supply planner · the plan is changed in IBP', SHIFTS: 'Recorded for the supply planner · capacity changed in IBP',
  REDUCE: 'Recorded for the supply planner · supply changed in IBP', MOVE: 'Recorded for the deployment planner · stock transport order created in S/4',
  MASTERDATA: 'Recorded · maintained in IBP master data', OUTLIER_MARK: 'Placeholder write-back for now: recorded, nothing sent to IBP yet', PROMO_CLEANSE: 'Placeholder write-back for now: recorded, nothing sent to IBP yet', MODEL_CHANGE: 'Recorded for the demand planner · model assignment changed in IBP (no write-back)', FLAG: 'Flagged for the S&OP review (recorded)', REVIEW: 'Recorded for the planner · changed in IBP',
  HANDOVER: 'Handed over to the demand planner (recorded)',
};

/** the action for each exception a recommendation clears (the first one wins: that recommendation is its action) */
function actionsByKey(recs) {
  const by = new Map();
  for (const r of recs) {
    for (const k of r.clears?.length ? r.clears : [r.key]) {
      if (by.has(k)) continue;
      by.set(k, { kind: r.kind, title: r.title, why: r.why || null, effect: r.impact?.text || null, confidence: r.confidence ?? confidenceOf(r) ?? null,
        writes: WRITES[r.kind] || 'Recorded in the app', primary: r.key === k, key: r.key, members: (r.members || []).map((m) => m.key),
        proposal: r.months || r.exception?.proposal || null, pct: r.pct ?? null, customer: r.customer || null, location: r.location || null, move: r.exception?.move || null, capPlan: r.exception?.capPlan || null });
    }
  }
  return by;
}

/* ---------- demand ---------- */
function demandSpec(e, plan) {
  const p = plan?.products.find((x) => x.product === e.product);
  if (!p) return null;
  const v = (k, m) => n(p.monthly?.[k]?.[m]);
  const TM = plan.thisMonth, past12 = Array.from({ length: 12 }, (_, i) => addMonths(TM, i - 12)), next6 = Array.from({ length: 6 }, (_, i) => addMonths(TM, i));
  const bars = (ms, keys, extra = {}) => ({ kind: 'bars', labels: ms.map(mon), series: keys.map(([k, name, c]) => [name, c, ms.map((m) => v(k, m))]), ...extra });
  const tbl = (ms, keys) => ({ head: ['Key figure', ...ms.map(mon)], rows: keys.map(([k, name]) => [name, ...ms.map((m) => fmt(v(k, m)))]) });
  const where = e.where?.top?.length ? [`Most of it: ${e.where.top.map((x) => `${x.customer ? `customer ${String(x.customer).replace(/^0+/, '')}` : 'all customers'}${x.location ? ` at ${x.location}` : ''} (${x.share}%)`).join(', ')}`] : [];
  switch (e.type) {
    case 'ORDERS_ABOVE': {
      const k = [['orders', 'Open sales orders', 'neg'], ['finalPlan', 'Final demand plan', 'accent'], ['consensus', 'Consensus demand', 'ai'], ['statistical', 'Statistical forecast', 'grey']];
      return { facts: [...split(e.detail, 2), ...where], chartTitle: 'Next 6 months: orders against the plan', chart: bars(next6, k), data: tbl(next6, k) };
    }
    case 'SUCCESSOR': {
      const q = plan.products.find((x) => x.product === e.predecessor), ms = next6;
      return { facts: split(e.detail, 3), chartTitle: `Consensus of ${e.product} and ${e.predecessor}`,
        chart: { kind: 'bars', labels: ms.map(mon), series: [[e.product, 'ai', ms.map((m) => v('consensus', m))], [e.predecessor, 'grey', ms.map((m) => n(q?.monthly?.consensus?.[m]))]] },
        data: { head: ['Product', ...ms.map(mon)], rows: [[e.product, ...ms.map((m) => fmt(v('consensus', m)))], [e.predecessor, ...ms.map((m) => fmt(q?.monthly?.consensus?.[m]))]] } };
    }
    case 'RELEASE': {
      const k = [['consensus', 'Consensus demand', 'ai'], ['supplyInput', 'Demand for supply planning', 'accent'], ['orders', 'Open sales orders', 'neg']];
      return { facts: split(e.detail, 3), chartTitle: 'Next 6 months: consensus and what supply planning receives', chart: bars(next6, k), data: tbl(next6, k) };
    }
    case 'CONSENSUS_GAP': {
      const k = [['statistical', 'Statistical forecast', 'grey'], ['sales', 'Sales input', 'crit'], ['marketing', 'Marketing input', 'soft'], ['finalPlan', 'Final demand plan', 'accent'], ['consensus', 'Consensus demand', 'ai']];
      const run3 = past12.slice(-3).reduce((t, m) => t + v('actuals', m), 0) / 3;
      return { facts: [...split(e.detail, 3), ...where], chartTitle: 'Next 6 months: what the consensus is built from',
        chart: bars(next6, k, run3 ? { ref: { value: run3, label: `last 3 months' sales ${fmt(run3)}` } } : {}), data: tbl(next6, k) };
    }
    case 'FORECAST_UNDER': case 'FORECAST_OVER': case 'MODEL_REVIEW': case 'PATTERN_CHANGE': {
      const ms = past12.filter((m) => v('actuals', m) || v('expost', m)), k = [['actuals', 'Actual sales', 'accent'], ['expost', 'Forecast (ex-post)', 'grey']];
      return { facts: [...split(e.detail, 3), ...where], chartTitle: 'Last 12 months: forecast against actual sales', chart: bars(ms, k),
        data: { head: ['Month', 'Actual', 'Forecast', 'Error'], rows: ms.map((m) => [mon(m), fmt(v('actuals', m)), fmt(v('expost', m)), v('actuals', m) ? `${Math.round((100 * (v('expost', m) - v('actuals', m))) / v('actuals', m))}%` : '–']) } };
    }
    case 'OUTLIER': case 'OUTLIER_CORRECTED': case 'PROMOTION': {
      const ms = Array.from({ length: 24 }, (_, i) => addMonths(TM, i - 24)).filter((m) => v('actuals', m)), k = [['actuals', 'Actual sales', 'grey'], ['cleansed', 'Outlier-corrected history', 'accent']];
      // the months found (spike, correction, promotion) highlighted; further candidates for "Check more outliers": months
      // 2 standard deviations or more from the average of the same 24 months, not found yet
      const found = new Set((e.months || []).map((m) => String(m).slice(0, 7)));
      const act = ms.map((m) => v('actuals', m)), mean = act.reduce((t, x) => t + x, 0) / Math.max(1, act.length);
      const sd = Math.sqrt(act.reduce((t, x) => t + (x - mean) ** 2, 0) / Math.max(1, act.length - 1));
      const more = sd > 0 ? ms.map((m, i) => ({ month: mon(m), value: Math.round(act[i]), z: Math.round(((act[i] - mean) / sd) * 10) / 10, pct: Math.round((100 * (act[i] - mean)) / mean) }))
        .filter((x, i) => Math.abs(x.z) >= 2 && !found.has(ms[i].slice(0, 7))) : [];
      return { facts: [...split(e.detail, 3), ...where], chartTitle: 'History: actual sales and the corrected history the forecast learns from (outlier months shaded)',
        chart: { ...bars(ms, k), highlight: ms.map((m, i) => (found.has(m.slice(0, 7)) ? i : -1)).filter((i) => i >= 0), legendExtra: [['negsoft', e.type === 'PROMOTION' ? 'Promotion month' : 'Outlier month']] },
        outliers: { found: ms.filter((m) => found.has(m.slice(0, 7))).map(mon), more, mean: Math.round(mean), sd: Math.round(sd), months: ms.length },
        data: { head: ['Month', 'Actual', 'Corrected', 'Change'], rows: ms.filter((m) => Math.abs(v('cleansed', m) - v('actuals', m)) >= 1)
          .map((m) => [mon(m), fmt(v('actuals', m)), fmt(v('cleansed', m)), `${Math.round((100 * (v('cleansed', m) - v('actuals', m))) / v('actuals', m))}%`]) } };
    }
    case 'OUTLIER_CHECK': {
      // weekly actuals around the flagged weeks: spikes red, dips amber, the flagged weeks shaded
      const sr = e.series || [], fl = (x) => x.flag && (/dip/i.test(x.flag.type) ? 'crit' : 'neg');
      return { facts: e.facts || split(e.detail), cause: e.cause, effect: e.effect,
        chartTitle: `${shortId(e.product)} for customer ${shortId(e.customer)} at ${e.location}: weekly actuals, outlier weeks shaded`,
        chart: sr.some((x) => x.actual != null) ? { kind: 'bars', labels: sr.map((x) => cwy(x.week)), highlight: sr.map((x, i) => (x.flag ? i : -1)).filter((i) => i >= 0),
          series: [['Actuals', 'grey', sr.map((x) => n(x.actual)), sr.map((x) => fl(x) || null)]], legendExtra: [['neg', 'Spike'], ['crit', 'Dip after a spike']] } : null,
        data: { head: ['Week', 'Type', 'Actuals', 'Normal week', 'Deviation', 'IBP', 'Marker'], rows: (e.weeks || []).map((w) => [w.label || cwy(w.week), w.role, fmt(w.sold), fmt(w.normal), `${w.dev > 0 ? '+' : ''}${f1(w.dev)}%`, String(w.verdict || '–').replace('_', ' '), w.marker ? 'proposed' : '–']) },
        outliers: { found: (e.weeks || []).map((w) => w.label || cwy(w.week)), more: [], service: true, pattern: e.pattern } };
    }
    case 'PROMO_CHECK': {
      const w = e.weekDetails || [];
      const lab = (x) => `${cw(x.week)}${x.role === 'promotion' ? ' (promo)' : ''}`;
      const noLift = e.promotion?.result === 'no_lift';
      return { facts: e.facts || split(e.detail),
        cause: noLift ? `${e.promotion?.id} (planned +${e.promotion?.plannedPct}%) shows no lift against the weekly average: it may not have run as planned.`
          : `${e.promotion?.id} lifted sales above the weekly average${w.some((x) => x.finding === 'dip') ? ', and customers bought ahead, so the week after dipped' : ''}; IBP corrects ${e.corrected} of ${e.toCorrect} of these weeks.`,
        effect: noLift ? 'The plan may count on a promotion effect that does not happen.' : `The statistical forecast learns the promotion's ${w.some((x) => x.finding === 'dip') ? 'lift and dip' : 'lift'} as normal demand, so the next forecasts are off.`,
        chartTitle: `${e.promotion?.id}: weekly actuals against the weekly average`,
        chart: w.length ? { kind: 'bars', labels: w.map(lab), series: [['Actuals', 'accent', w.map((x) => n(x.sold))]], line: ['Weekly avg', 'ink', w.map((x) => n(x.normal_week))] } : null,
        data: w.length ? { head: ['Week', 'Role', 'Actuals', 'Weekly avg', 'Deviation', 'IBP'], rows: w.map((x) => [cw(x.week), x.role, fmt(x.sold), fmt(x.normal_week), `${x.deviation_pct > 0 ? '+' : ''}${x.deviation_pct}%`, x.ibp_verdict ? x.ibp_verdict.replace('_', ' ') : '–']) } : null };
    }
    case 'MODEL_CHANGE': {
      const s = e.chart?.series || [], b = e.chart?.backtest?.series || [], L = e.chart?.lines || {};
      const v = (x) => (x == null ? null : Number(x));
      return { facts: e.facts || split(e.detail),
        chartTitle: 'History and forecast per month: the recommended model against the current one and IBP\'s forecast',
        chart: s.length ? { kind: 'line', interactive: true, split: Math.max(0, s.findIndex((x) => x.type !== 'history')), splitLabel: 'Forecast', labels: s.map((x) => x.label), lines: [[L.actual || 'Actual', 'ink', s.map((x) => v(x.actual))], [L.ibp_outlier_corrected || 'Actual after outlier correction', 'grey', s.map((x) => v(x.ibp_outlier_corrected))],
          [L.forecast_recommended || 'Recommended model', 'crit', s.map((x) => v(x.forecast_recommended))], [L.forecast_current || 'Current model', 'soft', s.map((x) => v(x.forecast_current))], [L.ibp_forecast || 'IBP forecast', 'accent', s.map((x) => v(x.ibp_forecast))]] } : null,
        chart2: b.length ? { title: `Back-test: ${e.chart.backtest.description || 'out-of-sample forecasts of the test quarters'}`,
          chart: { kind: 'line', interactive: true, labels: b.map((x) => x.label), lines: [['Actual', 'ink', b.map((x) => v(x.actual))], [`${e.chart.backtest.lines?.current || 'Current'} (current)`, 'soft', b.map((x) => v(x.current))], [`${e.chart.backtest.lines?.best_tested || 'Best tested'} (recommended)`, 'crit', b.map((x) => v(x.best_tested))]] } } : null,
        data: s.length ? { head: ['Month', 'Actual', 'After outlier correction', 'Recommended', 'Current', 'IBP forecast'], rows: s.map((x) => [x.label, ...[x.actual, x.ibp_outlier_corrected, x.forecast_recommended, x.forecast_current, x.ibp_forecast].map((y) => (y == null ? '–' : fmt(y)))]) } : null };
    }
    case 'WEEKLY_BIAS': {
      const w = e.weekly || [];
      return { facts: split(e.detail, 4), chartTitle: `Weekly sales against the forecast made ${4} weeks earlier (checked weeks: ${w.filter((x) => x.checked).map((x) => cw(x.week)).join(', ').replace(/^(CW\d+).*?(CW\d+)$/, '$1–$2')})`,
        chart: { kind: 'bars', labels: w.map((x) => cw(x.week)), series: [['Actual sales', 'accent', w.map((x) => x.actual ?? 0)], ['Forecast 4 weeks earlier', 'grey', w.map((x) => x.forecast ?? 0)]] },
        data: { head: ['Week', 'Actual', 'Forecast 4 weeks earlier', 'Off', 'Checked'], rows: w.map((x) => [cw(x.week), x.actual == null ? '–' : fmt(x.actual), x.forecast == null ? '–' : fmt(x.forecast),
          x.actual && x.forecast != null ? `${x.forecast > x.actual ? '+' : ''}${Math.round((100 * (x.forecast - x.actual)) / x.actual)}%` : '–', x.checked ? 'yes' : '']) } };
    }
    case 'COVERAGE': case 'NO_FORECAST': {
      const ms = [...past12.slice(-6), ...next6], k = [['actuals', 'Actual sales', 'grey'], ['consensus', 'Consensus demand', 'ai']];
      return { facts: [...split(e.detail, 3), ...where], chartTitle: 'Last 6 and next 6 months: sales and consensus', chart: bars(ms, k), data: tbl(ms, k) };
    }
    default: return { facts: [...split(e.detail), ...where] };
  }
}

/* ---------- supply ---------- */
/** own / ref: CapacityLoad rows of the run and its reference (infinite) run for one resource */
function capacityWeeks(own, ref, from) {
  const r = new Map((ref || []).map((x) => [String(x.week_date), x]));
  return own.filter((x) => String(x.week_date) >= from).sort((a, b) => String(a.week_date).localeCompare(String(b.week_date)))
    .map((x) => ({ w: String(x.week_date), cap: n(x.available_hours), load: n(x.constrained_load_hours), over: n((r.get(String(x.week_date)) || x).overload_hours) }));
}
function supplySpec(e, ctx = {}) {
  if (e.type === 'CAPACITY' && ctx.weeks?.[e.object]?.length) {
    const all = ctx.weeks[e.object], p = e.capPlan, u = all[0];
    const loads = ctx.loads?.[e.object] || [];
    const demand = p?.mode === 'demand', needAt = new Map((p?.byWeek || []).map((x) => [x.week, x]));
    // time series: the hours needed for the demand not covered, in the weeks it is lost; the window from 4 weeks before
    // the first of them (order-based: the run's own overload, from this week)
    const i0 = demand ? Math.max(0, all.findIndex((w) => needAt.has(w.w)) - 4) : 0;
    const weeks = all.slice(i0, i0 + 26).map((w) => ({ ...w, over: demand ? n(needAt.get(w.w)?.hours) : w.over }));
    const prods = (p?.products || []).map(shortId).join(', ');
    const cause = demand ? `${fmt(p.units)} units of ${prods} are not covered from ${cwy(p.weeks[0])} on (${p.weeks.length} week${p.weeks.length === 1 ? '' : 's'}); making them on ${e.object} needs ${f1(p.need)} h it does not have.`
      : ctx.ts ? `${e.object} is full, but no demand of the products made on it is lost: the run fits the load by producing earlier or later.` : split(e.detail, 1)[0];
    const effect = demand ? `Without more capacity these ${fmt(p.units)} units stay uncovered${p.alsoLimited?.length ? `; the same products also need ${p.alsoLimited.join(', ')}, which ${p.alsoLimited.length === 1 ? 'is' : 'are'} full too` : ''}.`
      : ctx.ts ? 'No customer is affected today, but there is no room for extra demand on it.' : null;
    return { cause, effect,
      facts: [cause, `Week capacity ${f1(u.cap)} h${e.unit === 'h' || u.cap ? ` (${Math.round(u.cap / 22.5)} shifts of 22.5 h)` : ''}`,
        ...(loads.length ? [`What loads it: ${loads.slice(0, 3).map((x) => `${shortId(x.product)} ${fmt(x.hours)} h`).join(', ')}`] : []),
        ...(e.ibpAlert ? [`IBP raises its capacity overload alert on it in ${e.ibpAlert.weeks} week${e.ibpAlert.weeks === 1 ? '' : 's'}${e.ibpAlert.first ? `, from ${cwy(e.ibpAlert.first)}` : ''}`] : []),
        ...(demand ? [`The proposal covers ${fmt(p.unitsCovered)} of ${fmt(p.units)} units${p.unitsLeft ? `; ${fmt(p.unitsLeft)} units (${f1(p.hoursLeft)} h) do not fit even with 4 extra shifts a week` : ''}`] : [])],
      chartTitle: `${e.object}: capacity and load per week (hours)${demand ? ', with the hours needed for the demand not covered' : ''}`,
      chart: { kind: 'cap', weeks: weeks.map((w) => ({ ...w, w: cw(w.w) })), overLabel: demand ? 'hours needed for demand not covered' : 'more than capacity' },
      data: { head: ['Week', 'Capacity', 'Load', demand ? 'Needed for demand not covered' : 'Not fitting'], rows: weeks.map((w) => [cwy(w.w), f1(w.cap), f1(w.load), f1(w.over)]) },
      adjust: p ? p.shifts.slice(0, 12).map((s) => ({ week: cwy(s.weekOf), shifts: s.shifts, note: `${f1(s.short)} h short` })) : null };
  }
  if (e.type === 'SPARE_CAP') {
    const rows = [[e.object, e.utilization, 'pos'], ...(ctx.util ? e.fullResources.map((r) => [r, ctx.util[r] ?? 100, 'neg']) : [])];
    return { facts: split(e.detail, 3), chartTitle: 'Average use of capacity', chart: { kind: 'hbars', rows, unit: '%', marks: [[100, 'full', 'ink']] } };
  }
  if ((e.type === 'SS_STRUCT' || e.type === 'STOCK') && ctx.stock?.[`${e.product}|${e.location}`]?.length) {
    // the stock calculation per week: projected stock = last week's + receipts − requirements, against the safety stock;
    // the weeks below it highlighted, the chart window around the first of them
    const all = ctx.stock[`${e.product}|${e.location}`], prod = shortId(e.product);
    const low = (x) => n(x.projected_balance) < 0 || (n(x.safety_stock) > 0 && n(x.projected_balance) < n(x.safety_stock));
    const shortW = all.filter(low), first = shortW[0], i0 = first ? all.indexOf(first) : 0;
    const start = Math.max(0, Math.min(i0 - 8, all.length - 26)), w = all.slice(start, start + 26);
    const prev = (x) => { const i = all.indexOf(x); return i > 0 ? n(all[i - 1].projected_balance) : null; };
    const calc = (x) => `${cwy(x.week_date)}: ${prev(x) != null ? `${fmt(prev(x))} from the week before` : 'opening stock'} + receipts ${fmt(x.supply_qty)} − requirements ${fmt(x.requirement_qty)} = projected ${fmt(x.projected_balance)} against a safety stock of ${fmt(x.safety_stock)}${low(x) ? ` (short by ${fmt(n(x.safety_stock) - n(x.projected_balance))})` : ''}`;
    const atEnd = first && all.length - i0 <= 2; // the last weeks of the horizon: the run plans no supply after it
    const noReceipt = first && n(first.supply_qty) === 0 && n(first.requirement_qty) > 0;
    const cause = !first ? split(e.detail, 1)[0]
      : atEnd ? `End of the planning horizon: ${cwy(first.week_date)} is one of the run's last weeks and no receipt is planned after it, so the stock is used up there. Usually not a real shortage.`
        : e.type === 'SS_STRUCT' ? `Supply is planned to just cover requirements, not to rebuild the safety stock: projected stock stays below ${fmt(first.safety_stock)} in ${shortW.length} of ${all.length} weeks.`
          : noReceipt ? `In ${cwy(first.week_date)} requirements of ${fmt(first.requirement_qty)} come without a receipt that week, so stock drops to ${fmt(first.projected_balance)}.`
            : `In ${cwy(first.week_date)} receipts of ${fmt(first.supply_qty)} do not cover requirements of ${fmt(first.requirement_qty)} and the safety stock of ${fmt(first.safety_stock)}.`;
    const lowest = shortW.reduce((a, b) => (n(b.projected_balance) < n(a.projected_balance) ? b : a), first || all[0]);
    const effect = !first ? null : n(lowest.projected_balance) < 0 ? `Stock goes negative (${fmt(lowest.projected_balance)} in ${cwy(lowest.week_date)}): demand cannot be served in full.`
      : `Less buffer than planned in ${shortW.length} week${shortW.length === 1 ? '' : 's'}: a demand peak or a late delivery would hit customers${atEnd ? ' (here only at the end of the horizon)' : ''}.`;
    const isLow = w.map(low);
    return { facts: [cause, ...(first ? [calc(first)] : []), `Below safety stock in ${shortW.length} of ${all.length} weeks${shortW.length ? `: ${shortW.slice(0, 8).map((x) => cwy(x.week_date)).join(', ')}${shortW.length > 8 ? ', …' : ''}` : ''}`,
      `Lowest projected stock ${fmt(lowest.projected_balance)} in ${cwy(lowest.week_date)}`],
    cause, effect,
    chartTitle: `${prod} at ${e.location}: projected stock per week against the safety stock (weeks below it in red)`,
    chart: { kind: 'bars', labels: w.map((x) => cw(x.week_date)), highlight: isLow.map((v, i) => (v ? i : -1)).filter((i) => i >= 0),
      series: [['Projected stock', 'accent', w.map((x) => Math.max(0, n(x.projected_balance))), isLow.map((v) => (v ? 'neg' : null))], ['Receipts', 'grey', w.map((x) => n(x.supply_qty))], ['Requirements', 'soft', w.map((x) => n(x.requirement_qty))]],
      ...(w[0].safety_stock ? { ref: { value: n(w[0].safety_stock), label: `safety stock ${fmt(w[0].safety_stock)}` } } : {}),
      legendExtra: [['neg', 'Below safety stock']] },
    data: { head: ['Week', 'Stock before', 'Receipts', 'Requirements', 'Projected stock', 'Safety stock', 'Gap'],
      rows: all.map((x) => [cwy(x.week_date), prev(x) == null ? '–' : fmt(prev(x)), fmt(x.supply_qty), fmt(x.requirement_qty), fmt(x.projected_balance), fmt(x.safety_stock), low(x) ? `−${fmt(n(x.safety_stock) - n(x.projected_balance))} ◀` : '']) } };
  }
  if (e.type === 'ORDERS_FULL' && ctx.plan) {
    const s = demandSpec({ ...e, type: 'ORDERS_ABOVE' }, ctx.plan);
    return s ? { ...s, facts: split(e.detail, 3) } : { facts: split(e.detail) };
  }
  if (e.type === 'EXCESS' && e.causes?.length) return { facts: [...split(e.detail, 2), ...e.causes.map((c) => c.text)] };
  return { facts: split(e.detail), trace: e.type === 'ORDER' || e.type === 'FORECAST' };
}

/* ---------- deployment ---------- */
function deploySpec(e, dos) {
  const at = (l) => dos?.locations.find((x) => x.product === e.product && x.location === l);
  const m = e.move;
  if (m) {
    const facts = [`${m.to} drops to ${m.toDays ?? '–'} days of supply (minimum ${m.minDays})`, `${m.from} holds ${m.fromDays} days and has a transport lane to it${m.mot ? ` (${m.mot})` : ''}`,
      "The lane's transit time is not in the planning data"];
    const rows = [[`${m.from} today`, m.fromDays, 'grey'], [`${m.from} after the move`, m.fromAfter, 'accent'],
      ...(m.toDays != null ? [[`${m.to} lowest`, m.toDays, 'neg']] : []), ...(m.toAfter != null ? [[`${m.to} after the move`, m.toAfter, 'pos']] : [])];
    const a = at(m.from), b = at(m.to);
    return { facts: e.type === 'LATE_COVER' ? [...split(e.detail, 2), facts[1], facts[2]] : facts, chartTitle: 'Days of supply: today and after the move',
      chart: { kind: 'hbars', rows, unit: ' d', marks: [[m.minDays, `minimum ${m.minDays}`, 'crit'], [m.targetDays, `target ${m.targetDays}`, 'pos']] },
      data: a && b ? { head: ['Day', m.from, m.to], rows: a.series.map((d, i) => [d.day.slice(5), f1(d.dos), b.series[i] ? f1(b.series[i].dos) : '–']) } : null,
      adjustQty: m.qty };
  }
  const locs = (dos?.locations || []).filter((x) => x.product === e.product && x.series?.length);
  if (['DOS', 'EXCESS', 'NO_LANE', 'DEAD_STOCK'].includes(e.type) && locs.length) {
    const pick = [locs.find((x) => x.location === e.location), ...locs.filter((x) => x.location !== e.location && x.location !== e.from), ...(e.from ? [at(e.from)] : [])].filter(Boolean);
    const shown = [...new Set(pick)].slice(0, 4), colours = ['neg', 'accent', 'crit', 'ai'];
    if (e.from) { const i = shown.findIndex((x) => x.location === e.from); if (i > 0) shown.splice(1, 0, ...shown.splice(i, 1)); }
    const days = shown[0].series.map((d) => d.day.slice(5));
    return { facts: split(e.detail, 3), chartTitle: `${e.product}: days of supply per location, next ${days.length} days`,
      chart: { kind: 'line', labels: days, lines: shown.map((x, i) => [x.location, colours[i], x.series.map((d) => d.dos)]), band: [7, 30] },
      data: { head: ['Day', ...shown.map((x) => x.location)], rows: days.map((d, i) => [d, ...shown.map((x) => (x.series[i] ? f1(x.series[i].dos) : '–'))]) } };
  }
  return { facts: split(e.detail), trace: e.type === 'ORDER' || e.type === 'FORECAST' };
}

/** the item the page shows: the exception, its action and its card */
function item(e, action, spec) {
  const { valueItems, actions, capPlan, causes, ...x } = e;
  return { ...x, action: action || null, spec: spec || { facts: split(e.detail) }, explain: (actions || []).find((a) => a.kind === 'EXPLAIN')?.label || null,
    proposal: e.proposal || action?.proposal || null };
}

/** days of supply per product and location (lowest in the horizon) for the products with an exception */
function network(dos, products) {
  const keep = new Set(products);
  const by = new Map();
  for (const x of dos?.locations || []) {
    if (!keep.has(x.product)) continue;
    (by.get(x.product) || by.set(x.product, {}).get(x.product))[x.location] = x.demandPerDay > 0 ? x.dosLowest : null;
  }
  return [...by.entries()].map(([product, locs]) => ({ product, locs })).sort((a, b) => a.product.localeCompare(b.product));
}

module.exports = { actionsByKey, demandSpec, supplySpec, deploySpec, capacityWeeks, item, network, WRITES, cw };
