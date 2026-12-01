'use strict';
/**
 * Deployment check of an order-based version (OBP7F): days of supply per product and location over the next days,
 * read live from IBP's planning data (DAYSOFSUPPLY, STOCKPROJECTED; per day). A location below the minimum days of
 * supply is an exception. A move is proposed only along a transport lane IBP has for the product (LOCID → LOCTO, with
 * planned distribution on it in the next months: DISTRDEMANDLANE), from a location holding more than the maximum, and
 * only what that location can give from today's stock while keeping the target days of its own demand. Proposal
 * only: nothing is written to S/4 (no S/4 connection); the lane's transit time is not in the planning data.
 * Settings: cds.requires.ibp.deployment { horizonDays 14, minDays 7, targetDays 14, maxDays 30, laneWeeks 13 }.
 */
const cds = require('@sap/cds');
const { excludedProduct } = require('./products');

const cfg = () => ({ horizonDays: 14, minDays: 7, targetDays: 14, maxDays: 30, laneWeeks: 13, cacheSeconds: 600, ...(cds.env.requires?.ibp?.deployment || {}) });
const iso = (d) => d.toISOString().slice(0, 10);
const dayOf = (v) => iso(new Date(Number(/-?\d+/.exec(String(v))[0])));
const fmt = (x) => Math.round(Number(x) || 0).toLocaleString('en-US');
const r1 = (x) => Math.round(x * 10) / 10;
const path = (pa) => `${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${pa}`;
const cache = new Map();

/**
 * per product and location: days of supply today and lowest in the horizon, stock today, demand per day (today's
 * stock ÷ today's days of supply; else the average over the horizon); and the product's transport lanes
 */
async function daysOfSupply(pa, version, get, today = iso(new Date())) {
  const c = cfg(), key = `${pa}|${version}|${today}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < c.cacheSeconds * 1000) return hit.data;
  const v = String(version).replace(/'/g, "''");
  const to = iso(new Date(Date.parse(`${today}T00:00:00Z`) + c.horizonDays * 864e5));
  const laneTo = iso(new Date(Date.parse(`${today}T00:00:00Z`) + c.laneWeeks * 7 * 864e5));
  const f = `PERIODID0_TSTAMP ge datetime'${today}T00:00:00' and PERIODID0_TSTAMP lt datetime'${to}T00:00:00' and VERSIONID eq '${v}'`;
  const fl = `PERIODID0_TSTAMP ge datetime'${today}T00:00:00' and PERIODID0_TSTAMP lt datetime'${laneTo}T00:00:00' and VERSIONID eq '${v}'`;
  const [rows, laneRows] = await Promise.all([
    get(`${path(pa)}?$select=PRDID,LOCID,PERIODID0_TSTAMP,DAYSOFSUPPLY,STOCKPROJECTED&$filter=${encodeURIComponent(f)}&$format=json`),
    get(`${path(pa)}?$select=PRDID,LOCID,LOCTO,MOTID,DISTRDEMANDLANE&$filter=${encodeURIComponent(fl)}&$format=json`).catch(() => null),
  ]);
  const by = new Map();
  for (const r of rows) {
    if (excludedProduct(r.PRDID)) continue;
    const k = `${r.PRDID}|${r.LOCID}`;
    (by.get(k) || by.set(k, []).get(k)).push({ day: dayOf(r.PERIODID0_TSTAMP), dos: Number(r.DAYSOFSUPPLY) || 0, stock: Number(r.STOCKPROJECTED) || 0 });
  }
  const locations = [...by.entries()].map(([k, days]) => {
    days.sort((a, b) => a.day.localeCompare(b.day));
    const [product, location] = k.split('|');
    const rates = days.filter((d) => d.dos > 0 && d.stock > 0).map((d) => d.stock / d.dos);
    const low = days.reduce((a, b) => (b.dos < a.dos ? b : a));
    const todayRate = days[0].dos > 0 && days[0].stock > 0 ? days[0].stock / days[0].dos : 0;
    return { product, location, dosToday: r1(days[0].dos), dosLowest: r1(low.dos), lowestDay: low.day, stockToday: days[0].stock,
      series: days.map((d) => ({ day: d.day, dos: r1(d.dos), stock: d.stock })),
      demandPerDay: todayRate || (rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0) };
  });
  // lanes (product, from, to, means of transport); null: not read (no move is proposed then)
  const lanes = laneRows ? [...new Map(laneRows.filter((r) => r.LOCID && r.LOCTO).map((r) => [`${r.PRDID}|${r.LOCID}|${r.LOCTO}`,
    { product: r.PRDID, from: r.LOCID, to: r.LOCTO, mot: r.MOTID || null }])).values()] : null;
  const data = { locations, lanes };
  cache.set(key, { at: Date.now(), data });
  return data;
}

/**
 * exceptions (type DOS) from the days of supply; range: product / location filters; finished: the products to check
 * (those with sales orders or forecast in the run; components at plants are the supply planner's material check)
 */
function dosExceptions(dos, range = null, finished = null) {
  const c = cfg();
  let list = Array.isArray(dos) ? dos : dos.locations; // (a plain list: no lanes known)
  const lanes = Array.isArray(dos) ? null : dos.lanes;
  if (finished) list = list.filter((x) => finished.has(x.product));
  const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
  const byProduct = new Map();
  for (const x of list) (byProduct.get(x.product) || byProduct.set(x.product, []).get(x.product)).push(x);
  const out = [];
  for (const [product, rows] of byProduct) {
    if (prods && !prods.includes(product)) continue;
    const laneOf = (from, to) => lanes?.find((l) => l.product === product && l.from === from && l.to === to) || null;
    // donors: locations above the maximum; what they can give from today's stock keeping the target days of their own
    // demand; the shortest locations are served first, each donor's stock is used once
    const donors = rows.filter((x) => x.dosToday > c.maxDays && x.demandPerDay > 0).sort((a, b) => b.dosToday - a.dosToday)
      .map((d) => ({ ...d, spare: Math.max(0, d.stockToday - c.targetDays * d.demandPerDay), given: 0 }));
    for (const x of rows.filter((y) => y.dosLowest < c.minDays && y.demandPerDay > 0).sort((a, b) => a.dosLowest - b.dosLowest)) {
      if (locs && !locs.includes(x.location)) continue;
      const need = Math.max(0, (c.targetDays - x.dosLowest) * x.demandPerDay);
      const withLane = donors.filter((d) => d.location !== x.location && d.spare >= 1 && laneOf(d.location, x.location));
      const donor = withLane[0] || null;
      const qty = donor ? Math.round(Math.min(need, donor.spare)) : 0;
      if (donor) { donor.spare -= qty; donor.given += qty; }
      const lane = donor ? laneOf(donor.location, x.location) : null;
      const inbound = (lanes || []).filter((l) => l.product === product && l.to === x.location).map((l) => l.from);
      const noMove = donors.some((d) => d.location !== x.location && d.spare >= 1)
        ? `; ${donors.filter((d) => d.location !== x.location && d.spare >= 1).map((d) => `${d.location} (${d.dosToday} days)`).join(', ')} has stock to spare but no transport lane to ${x.location}` +
          `${inbound.length ? ` (lanes to ${x.location}: from ${inbound.join(', ')})` : ''}`
        : '; no location with a lane to it holds more than the maximum';
      // a location with stock to spare but no lane to the short one: the lane is missing in master data
      const stranded = !donor && lanes ? donors.filter((d) => d.location !== x.location && d.spare >= 1) : [];
      if (stranded.length) {
        const d0 = stranded[0];
        out.push({ type: 'NO_LANE', key: `NO_LANE|${product}@${d0.location}>${x.location}`, object: `${product} ${d0.location} → ${x.location}`, product, location: x.location,
          from: d0.location, severity: x.dosLowest <= c.minDays / 2 ? 'high' : 'medium', impact: Math.round(Math.min(need, d0.spare)), unit: 'units',
          title: `${product}: ${d0.location} has stock to spare but no transport lane to ${x.location}`,
          detail: `${x.location} falls to ${x.dosLowest} days; ${d0.location} holds ${d0.dosToday} days (${fmt(d0.stockToday)} units)${inbound.length ? `; lanes to ${x.location} exist only from ${inbound.join(', ')}` : `; no lane to ${x.location} at all`}`,
          valueItems: [{ product, qty: Math.min(need, d0.spare) }],
          actions: [{ kind: 'MASTERDATA', label: `Add a transport lane ${d0.location} → ${x.location} for ${product}` }, { kind: 'EXPLAIN', label: 'What the lane would allow' }] });
      }
      out.push({ type: 'DOS', key: `DOS|${product}@${x.location}`, object: `${product} @ ${x.location}`, product, location: x.location,
        severity: x.dosLowest <= c.minDays / 2 ? 'high' : 'medium', impact: Math.round(need), unit: 'units',
        title: `${product} at ${x.location}: ${x.dosLowest <= 0 ? 'out of stock' : `${x.dosLowest} days of supply`} within ${c.horizonDays} days (minimum ${c.minDays})`,
        detail: `today ${x.dosToday} days (${fmt(x.stockToday)} units, about ${fmt(x.demandPerDay)} a day), lowest ${x.dosLowest} on ${x.lowestDay}` +
          (donor && qty > 0 ? `; ${donor.location} holds ${donor.dosToday} days (${fmt(donor.stockToday)} units) and has a lane to ${x.location}` : lanes ? noMove : '; transport lanes not read'),
        move: donor && qty > 0 ? { product, from: donor.location, to: x.location, qty, mot: lane?.mot || null,
          fromDays: donor.dosToday, fromAfter: r1((donor.stockToday - donor.given) / donor.demandPerDay),
          toDays: x.dosLowest, toAfter: r1(x.dosLowest + qty / x.demandPerDay), targetDays: c.targetDays, minDays: c.minDays } : null,
        valueItems: [{ product, qty: need }],
        actions: [...(donor && qty > 0 ? [{ kind: 'MOVE', label: `Approve move: ${fmt(qty)} from ${donor.location} to ${x.location}` }] : []),
          { kind: 'EXPLAIN', label: 'Why it runs low, what can be done' }] });
    }
    // excess: today above the maximum days of supply (what is not moved to a short location stays excess)
    for (const x of rows.filter((y) => y.dosToday > c.maxDays && y.demandPerDay > 0)) {
      if (locs && !locs.includes(x.location)) continue;
      const d = donors.find((y) => y.location === x.location), given = d?.given || 0;
      const excess = Math.max(0, x.stockToday - given - c.maxDays * x.demandPerDay);
      if (excess < 1) continue;
      out.push({ type: 'EXCESS', key: `EXCESS|${product}@${x.location}`, object: `${product} @ ${x.location}`, product, location: x.location,
        severity: x.dosToday > 2 * c.maxDays ? 'high' : 'medium', impact: Math.round(excess), unit: 'units',
        title: `${product} at ${x.location}: excess stock, ${x.dosToday} days of supply (maximum ${c.maxDays})`,
        detail: `${fmt(x.stockToday)} units at about ${fmt(x.demandPerDay)} a day; ${fmt(excess)} units above ${c.maxDays} days${given ? ` after the proposed move of ${fmt(given)}` : ''}`,
        valueItems: [{ product, qty: excess }],
        actions: [{ kind: 'EXPLAIN', label: 'Why it is planned, what to reduce' }] });
    }
  }
  return out;
}

/**
 * dead stock: a finished product holding stock at a location with no demand there in the horizon (days of supply not
 * calculable); late cover: forecast not on time at a location (FORECAST exceptions of the run) while another location
 * with a lane to it holds more than the target days, so the forecast could be covered by a move
 */
function deploymentChecks(dos, forecasts = [], range = null, finished = null) {
  const c = cfg(), out = [];
  const lanes = dos.lanes || [];
  const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
  const keep = (x) => (!prods || prods.includes(x.product)) && (!locs || locs.includes(x.location));
  for (const x of dos.locations.filter((y) => keep(y) && (!finished || finished.has(y.product)) && y.stockToday >= 1 && !(y.demandPerDay > 0))) {
    out.push({ type: 'DEAD_STOCK', key: `DEAD_STOCK|${x.product}@${x.location}`, object: `${x.product} @ ${x.location}`, product: x.product, location: x.location,
      severity: 'medium', impact: Math.round(x.stockToday), unit: 'units',
      title: `${x.product} at ${x.location}: ${fmt(x.stockToday)} in stock, no demand in ${c.horizonDays} days`,
      detail: `stock with no sales orders or forecast at ${x.location}; move it to a location that sells ${x.product}, or confirm it is kept on purpose`,
      valueItems: [{ product: x.product, qty: x.stockToday }],
      actions: [{ kind: 'REVIEW', label: `Review the stock of ${x.product} at ${x.location}` }, { kind: 'EXPLAIN', label: 'Where it could be used' }] });
  }
  const at = new Map(dos.locations.map((x) => [`${x.product}|${x.location}`, x]));
  for (const f of forecasts) {
    const donor = lanes.filter((l) => l.product === f.product && l.to === f.location).map((l) => at.get(`${f.product}|${l.from}`))
      .filter((d) => d && d.demandPerDay > 0 && d.dosToday > c.targetDays).sort((a, b) => b.dosToday - a.dosToday)[0];
    if (!donor) continue;
    const spare = Math.max(0, donor.stockToday - c.targetDays * donor.demandPerDay), qty = Math.round(Math.min(spare, f.impact));
    if (qty < 1) continue;
    const to = at.get(`${f.product}|${f.location}`);
    out.push({ type: 'LATE_COVER', key: `LATE_COVER|${f.product}@${f.location}`, object: `${f.product} @ ${f.location}`, product: f.product, location: f.location,
      severity: f.severity, impact: f.impact, unit: 'units',
      title: `${f.product} at ${f.location}: forecast late while ${donor.location} holds ${donor.dosToday} days`,
      detail: `${fmt(f.impact)} of the forecast at ${f.location} is late or not covered; ${donor.location} can give ${fmt(qty)} keeping ${c.targetDays} days of its own demand`,
      move: { product: f.product, from: donor.location, to: f.location, qty, mot: lanes.find((l) => l.product === f.product && l.from === donor.location && l.to === f.location)?.mot || null,
        fromDays: donor.dosToday, fromAfter: r1((donor.stockToday - qty) / donor.demandPerDay),
        toDays: to?.dosLowest ?? null, toAfter: to?.demandPerDay > 0 ? r1(to.dosLowest + qty / to.demandPerDay) : null, targetDays: c.targetDays, minDays: c.minDays },
      valueItems: f.valueItems || [{ product: f.product, qty: f.impact }],
      actions: [{ kind: 'MOVE', label: `Approve move: ${fmt(qty)} from ${donor.location} to ${f.location}` }, { kind: 'EXPLAIN', label: 'Why the forecast is late' }] });
  }
  return out;
}

module.exports = { daysOfSupply, dosExceptions, deploymentChecks, settings: cfg, _reset: () => cache.clear() };
