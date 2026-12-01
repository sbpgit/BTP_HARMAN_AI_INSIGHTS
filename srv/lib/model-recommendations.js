'use strict';
/**
 * Forecast model change recommendations from the IBP time-series forecast service (its /api/dp/forecast-
 * recommendations/changes: per product, location and customer of the planning area, whether another algorithm
 * forecasts clearly better, from IBP's latest forecast run), shown as demand exceptions of type MODEL_CHANGE:
 *  - switch: another algorithm is better on both error measures (MASE and IBP's own measure) → a proposed action, high
 *    when the expected accuracy gain is gainHighPp (5) points or more;
 *  - review / pattern_mismatch: better on one measure only, or the current algorithm doesn't fit the pattern → watch.
 * Nothing is written to IBP: the planner reviews the change and sets the model assignment in IBP; the app records the
 * decision. Successors (-NEW / _NEW) are left out: their history is copied from the predecessor.
 *
 * Promotion checks (PROMO_CHECK) come from the full answer (promotionsPath, all planning objects): per promotion of a
 * product, customer and location, the lift in its weeks and the dip after, against a normal week, and whether IBP's
 * outlier correction already takes them out. Listed: promotions with weeks IBP does not (fully) correct, as "x of y
 * weeks corrected", and promotions without a lift (check with Sales whether they ran); fully corrected ones are only
 * counted. Approving the correction is a placeholder write-back for now (recorded, nothing sent to IBP).
 * Read through the BTP destination (cds.requires.ibp.modelRecommendations.destination); without one, from its url.
 * Kept for cacheSeconds (600).
 */
const cds = require('@sap/cds');
const { excludedProduct } = require('./products');

const cfg = () => ({ destination: null, url: null, path: '/api/dp/forecast-recommendations/changes', promotionsPath: '/api/dp/forecast-recommendations', gainHighPp: 5, cacheSeconds: 600,
  ...(cds.env.requires?.ibp?.modelRecommendations || {}) });
const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const pct = (x) => (x == null ? '–' : `${Math.round(Number(x) * 10) / 10}%`);
const cache = new Map();

async function read(path = cfg().path) {
  const c = cfg(), hit = cache.get(path);
  if (hit && Date.now() - hit.at < c.cacheSeconds * 1000) return hit.data;
  let data;
  if (c.destination) {
    const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
    data = (await executeHttpRequest({ destinationName: c.destination }, { method: 'get', url: path, headers: { Accept: 'application/json' } })).data;
  } else if (c.url) {
    const r = await fetch(new URL(path, c.url), { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    data = await r.json();
  } else return null; // not configured
  cache.set(path, { at: Date.now(), data });
  return data;
}

/** a successor (-NEW / _NEW): its history is copied from the predecessor, so a model comparison means nothing yet */
function isNew(product) {
  const dpc = cds.env.requires?.ibp?.demandPlanning || {}, s = String(product).toUpperCase();
  return (dpc.successorSuffixes || ['-NEW', '_NEW']).some((x) => s.endsWith(String(x).toUpperCase()));
}

/** the service's answer → MODEL_CHANGE exceptions for the planning area (other areas' answers: none) */
function toExceptions(d, pa) {
  if (!d || d.status !== 'success' || (pa && d.planning_area && d.planning_area !== pa)) return [];
  const c = cfg();
  return (d.planning_objects || []).filter((o) => o.change && !excludedProduct(o.product_id) && !isNew(o.product_id)).map((o) => {
    const ch = o.change, m = o.model_card || {}, dp = o.data_pattern || {}, f = m.forecast_next_weeks || {};
    const action = ch.type === 'switch';
    const cust = String(o.customer_id || '').replace(/^0+/, '');
    const facts = [
      ch.reason,
      m.current_accuracy_pct != null ? `Accuracy ${pct(m.current_accuracy_pct)} → ${pct(m.expected_accuracy_pct)} (${m.accuracy_basis || 'back-test'})` : null,
      m.ibp_error_measure ? `IBP's ${m.ibp_error_measure}: ${m.current_ibp_measure?.toFixed?.(1) ?? '–'} → ${m.recommended_ibp_measure?.toFixed?.(1) ?? '–'}` : null,
      f.weeks ? `Next ${f.weeks} weeks: ${fmt(f.recommended_total)} with ${m.recommended_model}, ${fmt(f.current_total)} with ${m.current_model}, IBP's forecast ${fmt(f.ibp_total)}` : null,
      ...(o.outliers?.by_month || []).map((x) => x.text).slice(0, 2),
      o.algorithms_not_suitable?.length ? `Ruled out: ${o.algorithms_not_suitable.map((x) => `${x.algorithm} (${x.reason})`).join('; ')}` : null,
    ].filter(Boolean);
    return { type: 'MODEL_CHANGE', key: `MODEL_CHANGE|${o.product_id}|${o.customer_id}|${o.location_id}`, object: `${o.product_id} · ${o.customer_id} @ ${o.location_id}`,
      product: o.product_id, customer: o.customer_id, location: o.location_id, change: ch.type,
      severity: action && Number(m.accuracy_gain_pp) >= c.gainHighPp ? 'high' : 'medium', impact: Number(m.accuracy_gain_pp) || 0, unit: 'pp',
      title: `${o.product_id} for customer ${cust} at ${o.location_id}: ${action ? 'change' : 'review'} ${ch.from_algorithm} → ${ch.to_algorithm}`,
      detail: `${ch.summary} ${ch.type_description}; ${dp.description || ''}`.trim(),
      modelCard: { from: ch.from_algorithm, to: ch.to_algorithm, current: m.current_accuracy_pct, expected: m.expected_accuracy_pct, gainPp: m.accuracy_gain_pp, ibpMeasure: m.ibp_error_measure,
        ibpNow: m.current_ibp_measure, ibpNew: m.recommended_ibp_measure, run: d.ibp_run || null },
      facts, chart: o.chart || null,
      valueItems: [],
      actions: [action ? { kind: 'MODEL_CHANGE', label: `Change ${ch.from_algorithm} to ${ch.to_algorithm} in IBP` } : { kind: 'FLAG', label: 'Check the model with the planner' },
        { kind: 'EXPLAIN', label: 'Why this model, what changes in the forecast' }] };
  });
}

async function modelChanges(pa) { return toExceptions(await read(), pa); }

const short = (id) => String(id).replace(/^0+(?=.)/, '');
const dayText = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** the service's full answer → PROMO_CHECK exceptions (promotions IBP does not fully correct, and those without a lift) */
function toPromotionChecks(d, pa) {
  if (!d || d.status !== 'success' || (pa && d.planning_area && d.planning_area !== pa)) return [];
  const out = [];
  for (const o of (d.planning_objects || []).filter((x) => x.promotion_check?.promotions?.length && !excludedProduct(x.product_id))) {
    const all = o.promotion_check.promotions;
    for (const p of all) {
      const marked = (p.week_details || []).filter((w) => w.proposed_outlier_marker); // the weeks to correct (lift, dip)
      const corrected = marked.filter((w) => w.ibp_verdict === 'corrected').length;
      const partly = marked.filter((w) => w.ibp_verdict === 'partly_corrected').length;
      const noLift = p.result === 'no_lift';
      if (!noLift && corrected >= marked.length) continue; // fully corrected in IBP: counted only
      const cust = short(o.customer_id), prod = short(o.product_id);
      const weeks = marked.filter((w) => w.ibp_verdict !== 'corrected');
      out.push({ type: 'PROMO_CHECK', key: `PROMO_CHECK|${o.product_id}|${o.customer_id}|${o.location_id}|${p.promotion_id}`,
        object: `${p.promotion_id} · ${o.product_id} · ${o.customer_id} @ ${o.location_id}`, product: o.product_id, customer: o.customer_id, location: o.location_id,
        promotion: { id: p.promotion_id, type: p.type, status: p.status, plannedPct: p.planned_uplift_pct, result: p.result, details: p.details },
        severity: !noLift && corrected + partly === 0 ? 'high' : 'medium', impact: noLift ? 0 : weeks.length, unit: 'weeks',
        corrected, partly, toCorrect: marked.length,
        title: `${prod} for customer ${cust} at ${o.location_id}: ${noLift ? `${p.promotion_id} showed no lift` : `${p.promotion_id} ${corrected} of ${marked.length} week${marked.length === 1 ? '' : 's'} corrected in IBP${partly ? ` (${partly} partly)` : ''}`}`,
        detail: p.text || '',
        facts: [p.text, `${p.type || 'Promotion'} ${p.details || ''}`.trim(), ...(p.week_details || []).map((w) => w.text),
          !noLift ? `IBP's outlier correction: ${corrected} of ${marked.length} week${marked.length === 1 ? '' : 's'} corrected${partly ? `, ${partly} partly` : ''}` : null].filter(Boolean),
        weekDetails: p.week_details || [], weeks: weeks.map((w) => ({ week: w.week, role: w.role, finding: w.finding, sold: w.sold, normal: w.normal_week, ibpUses: w.ibp_uses, verdict: w.ibp_verdict })),
        valueItems: [],
        actions: noLift ? [{ kind: 'FLAG', label: 'Check with Sales whether the promotion ran' }, { kind: 'EXPLAIN', label: 'Why there was no lift' }]
          : [{ kind: 'PROMO_CLEANSE', label: `Correct ${weeks.length} week${weeks.length === 1 ? '' : 's'} of ${p.promotion_id} in the history` }, { kind: 'EXPLAIN', label: 'Why these weeks distort the forecast' }] });
    }
  }
  return out;
}
/** per product, customer and location: promotions checked and how many IBP corrects fully (for "x of y corrected") */
function promotionCounts(d) {
  let all = 0, ok = 0;
  for (const o of d?.planning_objects || []) for (const p of o.promotion_check?.promotions || []) {
    if (p.result === 'no_lift') { all++; continue; }
    const m = (p.week_details || []).filter((w) => w.proposed_outlier_marker); all++;
    if (m.length && m.every((w) => w.ibp_verdict === 'corrected')) ok++;
  }
  return { promotions: all, corrected: ok };
}
async function promotionChecks(pa) {
  const d = await read(cfg().promotionsPath);
  return { list: toPromotionChecks(d, pa), counts: promotionCounts(d) };
}

module.exports = { modelChanges, toExceptions, promotionChecks, toPromotionChecks, promotionCounts, isNew, settings: cfg, _reset: () => cache.clear() };
