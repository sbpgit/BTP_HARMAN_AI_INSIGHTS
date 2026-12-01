'use strict';
/**
 * Reconstructed multi-level pegging for IBP order-based planning data.
 *
 * IBP does not expose its own pegging through API_SALES / API_PRODUCTION / API_PURCHASING, so it is rebuilt here:
 * per product@location, all requirements (sales order lines, production order components, stock transfer and
 * subcontracting sources) are covered by the planned receipts there in date order (earliest requirement first).
 * Each sales order line is then walked down through the receipts that cover it and the inputs of those receipts.
 *
 * Forecast demand (open forecast not yet consumed by sales orders) is pegged too, but only to what is left after the
 * sales orders and dependent requirements of the same product@location: the sales orders' pegging does not change.
 *
 * Approximation: stock on hand is IBP's initial stock of the current bucket (a receipt without date: never late), and
 * OBP's own allocation rules (customer priority, fixing) are not replayed, so the result can differ from IBP's pegging
 * where supply is scarce.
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
 * @param forecasts [{ id, product, location, date, qty }] open forecast per product@location and week (optional)
 * @param today    planning date: requirements before it are past due (IBP plans no supply before today)
 */
function buildPegging({ demands, receipts, forecasts = [], today = new Date().toISOString().slice(0, 10), maxDepth = 10, maxNodesPerOrder = 400, strategy = 'fifo', tie = 'id', slicing = 'proportional', traces = true, planningStart = null }) {
  const planFrom = planningStart || today; // the first day the planning run plans from (reference day applied)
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

  // open forecast: covered only by what the other requirements leave (sorted after them below)
  const fcReqs = forecasts.filter((f) => f.qty > 0).map((f) => ({ ...f, orderId: f.id, date: day(f.date), source: 'FORECAST', links: [], uncovered: 0 }));

  // 2) cover requirements with receipts at the same product@location, earliest first (FIFO); forecast last
  const group = (rows) => rows.reduce((m, x) => ((m[at(x.product, x.location)] ||= []).push(x), m), {});
  const byDate = (a, b) => (a.date || '').localeCompare(b.date || '') || String(a.id).localeCompare(String(b.id));
  const forecastLast = (a, b) => (a.source === 'FORECAST') - (b.source === 'FORECAST') || byDate(a, b);
  const supply = group(recs);
  const take = (q, r, left) => {
    const t = Math.min(left, r.open);
    if (t <= 0) return left;
    q.links.push({ receipt: r, qty: t, offset: r.qty - r.open }); // offset: where in the receipt this part starts
    r.open -= t;
    return left - t;
  };
  for (const [pl, list] of Object.entries(group([...reqs, ...fcReqs]))) {
    const pool = (supply[pl] || []).sort(byDate);
    if (strategy === 'jit' || strategy === 'jit-asc') {
      // just in time, as a planning run creates supply for each requirement: requirements from the latest need date
      // backwards each take the latest receipts on or before their date (stock on hand last); then what is still open
      // takes the earliest receipts after it (late). Forecast after the other requirements, the same way.
      for (const part of [list.filter((q) => q.source !== 'FORECAST'), list.filter((q) => q.source === 'FORECAST')]) {
        // jit: latest need date first; jit-asc: earliest need date first (each still takes the latest receipts before it)
        const tieAsc = (a, b) => (b.date || '').localeCompare(a.date || '') || String(a.id).localeCompare(String(b.id));
        const order = strategy === 'jit' ? [...part].sort(tie === 'asc' ? tieAsc : (a, b) => byDate(b, a)) : [...part].sort(byDate);
        for (const q of order) {
          let left = q.qty;
          for (const r of [...pool].reverse()) { // latest first; receipts without date (stock) sort first, so come last here
            if (left <= 0) break;
            if (r.date && q.date && r.date > q.date) continue;
            left = take(q, r, left);
          }
          q.left = left;
        }
        for (const q of [...part].sort(byDate)) {
          let left = q.left;
          for (const r of pool) {
            if (left <= 0) break;
            if (!(r.date && q.date && r.date > q.date)) continue;
            left = take(q, r, left);
          }
          q.uncovered = left;
          delete q.left;
        }
      }
      continue;
    }
    for (const q of list.sort(forecastLast)) {
      let left = q.qty;
      for (const r of pool) {
        if (left <= 0) break;
        left = take(q, r, left);
      }
      q.uncovered = left;
    }
  }

  // 3) walk each sales order line (and each open forecast) down the chain
  const pegs = [];
  const events = [];
  const forecastPegs = [];
  const trace = (d, maxNodes = maxNodesPerOrder) => {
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
    // ou = sales order (or forecast) units the requirement q stands for in this branch: a receipt covering a share of q
    // covers that share of them, so over all receipts of one component they add up to the order quantity, whatever
    // the BOM quantity or the scrap of the levels above (unrounded: summed later)
    const walk = (q, scale, parent, depth, bom, ou) => {
      for (const { receipt: r, qty } of q.links) {
        const part = qty * scale;
        if (part < 0.005 || out.length >= maxNodes) continue;
        const linkOu = q.qty ? (ou * qty) / q.qty : 0;
        const peg = node(q, part, parent, depth, bom, {
          supply_type: r.kind, supply_element: r.id, supply_date: r.date, supplier: r.supplier || null,
          late: Boolean(r.date && q.date && r.date > q.date), order_units: linkOu,
        });
        if (depth < maxDepth) {
          for (const i of r.inputReqs) walk(i, part / r.qty, peg, depth + 1, bom + (MAKES.has(r.kind) ? 1 : 0), linkOu);
        }
      }
      if (q.uncovered * scale >= 0.005 && out.length < maxNodes) {
        node(q, q.uncovered * scale, parent, depth, bom, { supply_type: 'NOT_COVERED', supply_element: null, supply_date: null, late: true,
          order_units: q.qty ? (ou * q.uncovered) / q.qty : 0 });
      }
    };
    walk(d, 1, null, 0, 0, d.qty);
    return out;
  };
  // forecast: pegging only, no causes; one forecast week spans many orders, so its trace may be much larger
  // traces: false skips the per-order trace (pegs, events): only shares() and coverage() are needed
  if (traces) for (const d of fcReqs) forecastPegs.push(...trace(d, maxNodesPerOrder * 50));
  if (traces) for (const d of reqs.filter((q) => q.source === 'SALES_ORDER')) {
    const out = trace(d);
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
      const type = p.need_date < planFrom ? 'PAST_DUE'
        : p.supply_type === 'NOT_COVERED' || p.supply_type === 'PURCHASE' ? 'MATERIAL' : 'LEAD_TIME';
      const k = `${type}|${at(p.product, p.location)}`;
      const a = (agg[k] ||= {
        order_id: d.orderId, constraint_type: type, constraint_product: p.product, constraint_location: p.location,
        constraint_object: type === 'MATERIAL' ? p.product : p.supply_element || p.product, bom_level: p.bom_level,
        need_date: p.need_date, supply_date: p.supply_date, supplier: p.supplier, qty: 0, root_cause_path: path(p),
        not_covered: false, planning_start: planFrom,
      });
      a.qty += p.pegged_qty;
      a.not_covered ||= p.supply_type === 'NOT_COVERED';
      if (p.need_date < a.need_date) a.need_date = p.need_date;
    }
    Object.values(agg).sort((a, b) => b.qty - a.qty)
      .forEach((a, i) => events.push({ ...a, qty: round(a.qty), is_primary: i === 0, detail: describe(a) }));
    // requested before the run's planning start, with supply on time (e.g. stock on hand): late only because the run
    // confirms nothing before its planning start (reference day, e.g. next week)
    if (!origins.length && d.date && d.date < planFrom) {
      const sup = out.find((p) => !p.parent_peg_id && p.supply_type !== 'NOT_COVERED');
      const a = { order_id: d.orderId, constraint_type: 'PAST_DUE', constraint_product: d.product, constraint_location: d.location,
        constraint_object: sup?.supply_element || d.product, bom_level: 0, need_date: d.date, supply_date: planFrom, supplier: null,
        qty: round(d.qty), root_cause_path: d.product, not_covered: !sup, planning_start: planFrom, before_start: true,
        supply: sup ? (sup.supply_type === 'STOCK' ? `stock on hand at ${d.location}` : `${sup.supply_element} (${sup.supply_date})`) : null };
      events.push({ ...a, is_primary: true, detail: describe(a) });
      const root = out.find((p) => !p.parent_peg_id);
      if (root) root.is_cause = true;
    }
  }
  /**
   * How one sales order's units are covered for one component (product), in sales order units: a walk over the pegging
   * links that only adds up quantities (no node limit, nothing kept per step). Production of the component is
   * classified by classify(receipt): 'ON' (made on the traced resource) or a reason (BEFORE_RUN, OTHER_RESOURCE, …).
   * Higher up the component's chain the order can stop before it needs the component: STOCK, PURCHASE, TRANSFER,
   * SUBCONTRACT (without inputs), production without it (WITHOUT_COMPONENT), a released order that has already issued
   * it (ALREADY_ISSUED), or not covered (NOT_COVERED). Returns { on, reasons: [{ why, product, location, units }] }.
   */
  const reach = new Map(); // component|product@location -> does its supply use the component (at any level)?
  const reaches = (pl, comp, compKey, path = new Set()) => {
    const k = `${compKey || comp}|${pl}`;
    if (reach.has(k)) return reach.get(k);
    if (path.has(pl)) return false; // a cycle: not via this way
    path.add(pl);
    const v = (supply[pl] || []).some((r) => (r.inputs || []).some((i) =>
      (compKey ? at(i.product, i.location) === compKey : i.product === comp) || reaches(at(i.product, i.location), comp, compKey, path)));
    path.delete(pl);
    if (!path.size || v) reach.set(k, v); // a "no" found inside a cycle check is only kept for the outermost call
    return v;
  };
  const byOrder = reqs.filter((q) => q.source === 'SALES_ORDER').reduce((m, q) => ((m[q.orderId] ||= []).push(q), m), {});
  // allKinds: classify is also asked for receipts other than production (e.g. purchases on a supplier capacity);
  // it returns null to keep the receipt's own kind
  const coverage = (orderId, comp, compLoc, classify, allKinds = false) => {
    const isComp = (x) => x.product === comp && (!compLoc || x.location === compLoc);
    const compKey = compLoc ? at(comp, compLoc) : null;
    const usesComp = (i) => (compKey ? at(i.product, i.location) === compKey : i.product === comp) || reaches(at(i.product, i.location), comp, compKey);
    let on = 0;
    const out = new Map();
    const add = (why, product, location, u) => {
      if (!(u > 0)) return;
      const k = `${why}|${product}|${location}`;
      (out.get(k) || out.set(k, { why, product, location, units: 0 }).get(k)).units += u;
    };
    const walk = (q, ou, depth) => {
      if (!q.qty) return;
      add('NOT_COVERED', q.product, q.location, (ou * q.uncovered) / q.qty);
      for (const { receipt: r, qty } of q.links) {
        const u = (ou * qty) / q.qty;
        if (isComp(q)) {
          const why = r.kind === 'PRODUCTION' ? classify(r) : (allKinds && classify(r)) || r.kind;
          if (why === 'ON') on += u; else add(why, r.product, r.location, u);
          continue;
        }
        const next = r.inputReqs.filter(usesComp);
        if (next.length && depth < maxDepth) { for (const i of next) walk(i, u, depth + 1); continue; }
        const uses = (r.inputs || []).some(usesComp);
        add(r.kind === 'PRODUCTION' ? (uses ? 'ALREADY_ISSUED' : 'WITHOUT_COMPONENT') : r.kind, r.product, r.location, u);
      }
    };
    // sequential slicing (see shares): the order's consecutive slice of each receipt, mapped to the same slice of its inputs
    const walkSeq = (q, a, b, ouPerUnit, depth) => {
      let cum = 0;
      for (const l of q.links) {
        const lo = Math.max(a, cum), hi = Math.min(b, cum + l.qty);
        const start = cum;
        cum += l.qty;
        if (hi - lo < 1e-9) continue;
        const r = l.receipt, len = hi - lo, u = len * ouPerUnit;
        if (isComp(q)) {
          const why = r.kind === 'PRODUCTION' ? classify(r) : (allKinds && classify(r)) || r.kind;
          if (why === 'ON') on += u; else add(why, r.product, r.location, u);
          continue;
        }
        const next = r.inputReqs.filter(usesComp);
        const ra = l.offset + (lo - start);
        if (next.length && depth < maxDepth) { for (const i of next) { const k = i.qty / r.qty; walkSeq(i, ra * k, (ra + len) * k, u / (len * k), depth + 1); } continue; }
        const uses = (r.inputs || []).some(usesComp);
        add(r.kind === 'PRODUCTION' ? (uses ? 'ALREADY_ISSUED' : 'WITHOUT_COMPONENT') : r.kind, r.product, r.location, u);
      }
      const ulo = Math.max(a, cum), uhi = Math.min(b, q.qty);
      if (uhi > ulo) add('NOT_COVERED', q.product, q.location, (uhi - ulo) * ouPerUnit);
    };
    for (const q of byOrder[orderId] || []) (slicing === 'sequential' ? walkSeq(q, 0, q.qty, 1, 0) : walk(q, q.qty, 0));
    return { on, reasons: [...out.values()].filter((r) => r.units >= 0.5).map((r) => ({ ...r, units: round(r.units) })).sort((a, b) => b.units - a.units) };
  };

  /**
   * Each receipt's shares per sales order and open forecast: { receiptId: [{ order_id, pegged_qty, order_units }] }, from
   * a walk over all pegging links without the trace's node limit (large orders are not cut off), adding up quantities only.
   * pegged_qty: the receipt's units for the order; order_units: the sales order (forecast) units they cover.
   */
  const shares = () => {
    const out = new Map(); // receipt id -> Map(order id -> { qty, ou })
    const walk = (orderId, q, scale, ou, depth) => {
      if (!q.qty) return;
      for (const { receipt: r, qty } of q.links) {
        const part = qty * scale, u = (ou * qty) / q.qty;
        if (part < 1e-9) continue;
        const m = out.get(r.id) || out.set(r.id, new Map()).get(r.id);
        const x = m.get(orderId) || m.set(orderId, { qty: 0, ou: 0 }).get(orderId);
        x.qty += part; x.ou += u;
        if (depth < maxDepth) for (const i of r.inputReqs) walk(orderId, i, part / r.qty, u, depth + 1);
      }
    };
    // sequential: an order's part of a receipt is a consecutive slice of it, mapped to the same slice of the receipt's
    // inputs (as IBP's pegging); proportional: every part gets the same mix of the inputs' receipts
    const walkSeq = (orderId, q, a, b, ouPerUnit, depth) => {
      let cum = 0;
      for (const l of q.links) {
        const lo = Math.max(a, cum), hi = Math.min(b, cum + l.qty);
        const start = cum;
        cum += l.qty;
        if (hi - lo < 1e-9) continue;
        const r = l.receipt, len = hi - lo, u = len * ouPerUnit;
        const m = out.get(r.id) || out.set(r.id, new Map()).get(r.id);
        const x = m.get(orderId) || m.set(orderId, { qty: 0, ou: 0 }).get(orderId);
        x.qty += len; x.ou += u;
        const ra = l.offset + (lo - start);
        if (depth < maxDepth) for (const i of r.inputReqs) { const k = i.qty / r.qty; walkSeq(orderId, i, ra * k, (ra + len) * k, u / (len * k), depth + 1); }
      }
    };
    for (const q of reqs) if (q.source === 'SALES_ORDER') (slicing === 'sequential' ? walkSeq(q.orderId, q, 0, q.qty, 1, 0) : walk(q.orderId, q, 1, q.qty, 0));
    for (const q of fcReqs) (slicing === 'sequential' ? walkSeq(q.orderId, q, 0, q.qty, 1, 0) : walk(q.orderId, q, 1, q.qty, 0));
    return Object.fromEntries([...out].map(([id, m]) => [id, [...m].map(([order_id, x]) => ({ order_id, pegged_qty: x.qty, order_units: x.ou }))]));
  };

  return { pegs, events, forecastPegs, requirements: reqs, receipts: recs, coverage, shares };
}

const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
const KIND = { PURCHASE: 'purchase', TRANSFER: 'stock transfer', SUBCONTRACT: 'subcontracting order', PRODUCTION: 'planned order' };

/** one-line statement of a constraint, only from the data */
function describe(a) {
  const qty = Math.round(a.qty).toLocaleString('en-US');
  if (a.before_start) {
    return `${a.constraint_product} at ${a.constraint_location} was requested ${a.need_date}, before the planning run starts (${a.planning_start}); ` +
      `IBP confirms it from that date. ${a.supply ? `Supply is available: ${a.supply}` : 'No planned receipt covers it'}`;
  }
  if (a.constraint_type === 'PAST_DUE') {
    return `${a.constraint_product} at ${a.constraint_location} was needed by ${a.need_date}, before the planning run starts (${a.planning_start}); ` +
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
