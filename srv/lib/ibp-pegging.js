'use strict';
/**
 * Reconstructed multi-level pegging for IBP order-based planning data.
 *
 * IBP does not expose its own pegging through API_SALES / API_PRODUCTION / API_PURCHASING, so it is rebuilt here:
 * per product@location, all requirements (sales order lines, production order components, stock transfer and
 * subcontracting sources) are covered by the planned receipts there in date order (earliest requirement first).
 * Each sales order line is then walked down through the receipts that cover it and the inputs of those receipts.
 *
 * Approximation: stock on hand is IBP's initial stock of the current bucket (a receipt without date: never late), forecast demand
 * is not read, and OBP's own allocation rules (customer priority,
 * fixing) are not replayed, so the result can differ from IBP's pegging where supply is scarce.
 *
 * Pure function of its input, no IBP calls (unit-testable).
 */

const day = (ts) => (ts ? String(ts).slice(0, 10) : null);
const at = (product, location) => `${product}@${location}`;
const round = (x) => Math.round(x * 100) / 100;
const MAKES = new Set(['PRODUCTION', 'SUBCONTRACT']); // receipt kinds whose inputs are one BOM level lower

/**
 * @param demands  [{ id, orderId, product, location, date, qty }] sales order lines
 * @param receipts [{ id, kind: PRODUCTION|PURCHASE|TRANSFER|SUBCONTRACT, product, location, date, qty, supplier?, released?,
 *                    inputs: [{ product, location, date, qty }] }]
 * @param today    planning date: requirements before it are past due (IBP plans no supply before today)
 */
function buildPegging({ demands, receipts, today = new Date().toISOString().slice(0, 10), maxDepth = 10, maxNodesPerOrder = 400 }) {
  // 1) requirements per product@location: sales order lines + inputs of receipts
  const reqs = demands.map((d) => ({ ...d, date: day(d.date), source: 'SALES_ORDER', links: [], uncovered: 0 }));
  const recs = receipts.map((r) => ({ ...r, date: day(r.date), open: r.qty }));
  for (const r of recs) {
    // a released (S/4) document whose input was due before today has already received / issued it (from stock
    // the app does not read): do not peg that input to future supply
    r.inputReqs = (r.inputs || []).filter((i) => i.qty > 0 && !(r.released && day(i.date) < today)).map((i, n) => {
      const q = { id: `${r.id}#${n + 1}`, product: i.product, location: i.location, date: day(i.date) || r.date, qty: i.qty, source: r.kind, links: [], uncovered: 0 };
      reqs.push(q);
      return q;
    });
  }

  // 2) cover requirements with receipts at the same product@location, earliest first (FIFO)
  const group = (rows) => rows.reduce((m, x) => ((m[at(x.product, x.location)] ||= []).push(x), m), {});
  const byDate = (a, b) => (a.date || '').localeCompare(b.date || '') || String(a.id).localeCompare(String(b.id));
  const supply = group(recs);
  for (const [pl, list] of Object.entries(group(reqs))) {
    const pool = (supply[pl] || []).sort(byDate);
    for (const q of list.sort(byDate)) {
      let left = q.qty;
      for (const r of pool) {
        if (left <= 0) break;
        const take = Math.min(left, r.open);
        if (take <= 0) continue;
        r.open -= take;
        left -= take;
        q.links.push({ receipt: r, qty: take });
      }
      q.uncovered = left;
    }
  }

  // 3) walk each sales order line down the chain
  const pegs = [];
  const events = [];
  for (const d of reqs.filter((q) => q.source === 'SALES_ORDER')) {
    const out = [];
    let n = 0;
    const node = (q, qty, parent, depth, bom, extra) => {
      const peg = {
        peg_id: `${d.id}-${++n}`, parent_peg_id: parent?.peg_id ?? null, order_id: d.orderId, peg_depth: depth, bom_level: bom,
        product: q.product, location: q.location, need_date: q.date, pegged_qty: round(qty), ...extra,
      };
      out.push(peg);
      return peg;
    };
    const walk = (q, scale, parent, depth, bom) => {
      for (const { receipt: r, qty } of q.links) {
        const part = qty * scale;
        if (part < 0.005 || out.length >= maxNodesPerOrder) continue;
        const peg = node(q, part, parent, depth, bom, {
          supply_type: r.kind, supply_element: r.id, supply_date: r.date, supplier: r.supplier || null,
          late: Boolean(r.date && q.date && r.date > q.date),
        });
        if (depth < maxDepth) {
          for (const i of r.inputReqs) walk(i, part / r.qty, peg, depth + 1, bom + (MAKES.has(r.kind) ? 1 : 0));
        }
      }
      if (q.uncovered * scale >= 0.005 && out.length < maxNodesPerOrder) {
        node(q, q.uncovered * scale, parent, depth, bom, { supply_type: 'NOT_COVERED', supply_element: null, supply_date: null, late: true });
      }
    };
    walk(d, 1, null, 0, 0);
    pegs.push(...out);

    // 4) where the problem starts: follow late / uncovered nodes down from the sales order line. A late child
    //    explains its parent only if it is at least as late; otherwise the delay arises at the parent itself
    //    (its own lead time, or a requirement that is already past due). Nodes below on-time nodes did not delay the order.
    const kids = out.reduce((m, p) => ((m[p.parent_peg_id] ||= []).push(p), m), {});
    const byId = Object.fromEntries(out.map((p) => [p.peg_id, p]));
    const path = (p) => { const ps = []; for (let x = p; x; x = byId[x.parent_peg_id]) ps.unshift(x.product); return ps.join(' > '); };
    const delay = (p) => (p.supply_type === 'NOT_COVERED' ? Infinity : days(p.need_date, p.supply_date));
    const origins = [];
    // marked on the node too, so the trace can show where the delay starts
    const follow = (p) => {
      const lateKids = (kids[p.peg_id] || []).filter((k) => k.late && delay(k) >= delay(p) - 1);
      if (lateKids.length) lateKids.forEach(follow); else origins.push(p);
    };
    out.filter((p) => !p.parent_peg_id && p.late).forEach(follow);
    const agg = {};
    for (const p of origins) {
      p.is_cause = true;
      const type = p.need_date < today ? 'PAST_DUE'
        : p.supply_type === 'NOT_COVERED' || p.supply_type === 'PURCHASE' ? 'MATERIAL' : 'LEAD_TIME';
      const k = `${type}|${at(p.product, p.location)}`;
      const a = (agg[k] ||= {
        order_id: d.orderId, constraint_type: type, constraint_product: p.product, constraint_location: p.location,
        constraint_object: type === 'MATERIAL' ? p.product : p.supply_element || p.product, bom_level: p.bom_level,
        need_date: p.need_date, supply_date: p.supply_date, supplier: p.supplier, qty: 0, root_cause_path: path(p),
        not_covered: false,
      });
      a.qty += p.pegged_qty;
      a.not_covered ||= p.supply_type === 'NOT_COVERED';
      if (p.need_date < a.need_date) a.need_date = p.need_date;
    }
    Object.values(agg).sort((a, b) => b.qty - a.qty)
      .forEach((a, i) => events.push({ ...a, qty: round(a.qty), is_primary: i === 0, detail: describe(a) }));
  }
  return { pegs, events, requirements: reqs, receipts: recs };
}

const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
const KIND = { PURCHASE: 'purchase', TRANSFER: 'stock transfer', SUBCONTRACT: 'subcontracting order', PRODUCTION: 'production order' };

/** one-line statement of a constraint, only from the data */
function describe(a) {
  const qty = Math.round(a.qty).toLocaleString('en-US');
  if (a.constraint_type === 'PAST_DUE') {
    return `${a.constraint_product} at ${a.constraint_location} was needed by ${a.need_date}, before the planning date; ` +
      (a.not_covered ? `no planned receipt covers ${qty} units` : `the earliest planned supply (${a.constraint_object}) arrives ${a.supply_date}, ${days(a.need_date, a.supply_date)} day(s) late; ${qty} units affected`);
  }
  if (a.not_covered) {
    return `No planned receipt covers ${qty} units of ${a.constraint_product} at ${a.constraint_location} needed from ${a.need_date}`;
  }
  const kind = a.constraint_type === 'MATERIAL' ? KIND.PURCHASE : 'planned receipt';
  return `${a.constraint_product} at ${a.constraint_location}: ${kind} ${a.constraint_type === 'MATERIAL' ? '' : `${a.constraint_object} `}` +
    `${a.supplier ? `from ${a.supplier} ` : ''}arrives ${a.supply_date}, ${days(a.need_date, a.supply_date)} day(s) after it is needed (${a.need_date}); ${qty} units affected`;
}

/** Weekly requirement vs receipts of one product@location (stock on hand counts as a receipt in its week) */
function balanceSeries({ requirements, receipts }, product, location) {
  const w = {};
  const add = (date, k, qty) => ((w[date] ||= { requirement_qty: 0, supply_qty: 0 })[k] += qty);
  const reqs = requirements.filter((q) => q.product === product && q.location === location && q.date);
  const recs = receipts.filter((r) => r.product === product && r.location === location);
  // stock on hand (no date) counts in the first week
  const first = [...reqs.map((q) => q.date), ...recs.map((r) => r.date)].filter(Boolean).sort()[0];
  reqs.forEach((q) => add(monday(q.date), 'requirement_qty', q.qty));
  recs.forEach((r) => (r.date || first) && add(monday(r.date || first), 'supply_qty', r.qty));
  let cr = 0, cs = 0;
  return Object.keys(w).sort().map((week_date) => {
    cr += w[week_date].requirement_qty; cs += w[week_date].supply_qty;
    return { week_date, ...w[week_date], cum_requirement: cr, cum_supply: cs, projected_balance: cs - cr, shortage_flag: cs - cr < 0 };
  });
}

/** Monday (UTC) of the week of a YYYY-MM-DD date */
function monday(date) {
  const t = new Date(`${day(date)}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}
/** whole weeks from the week of `zero` to the week of `date` */
const weekOf = (date, zero) => (date ? Math.round((Date.parse(monday(date)) - Date.parse(monday(zero))) / (7 * 864e5)) : null);

module.exports = { buildPegging, balanceSeries, monday, weekOf };
