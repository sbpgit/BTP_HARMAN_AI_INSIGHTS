'use strict';
/**
 * IBP's own detailed pegging for order-based planning (the pegging behind "Analyze Supply Usage"), read through two
 * released APIs:
 *  - Snapshot Management for Stock and Order Data (/IBP/API_TRANSACTIONAL_SNPSHT): the app keeps ONE snapshot
 *    definition per planning area and version (e.g. BTPEXPL_OBP7F_BASELINE), creates it once and recalculates it on
 *    every load; a calculation replaces the snapshot's data (it stays readable for some hours).
 *  - Detailed Pegging Extraction (/IBP/API_DETAILEDPEGGING, communication scenario SAP_COM_0A72): the pegging rows of
 *    that snapshot: supply document -> demand it serves -> the sales order (or forecast) at the top, with quantities.
 * Snapshots made by others (e.g. the AI agent's OBPAI_…) are not used.
 *
 * The rows replace the app's rebuilt pegging for the capacity trace: shares of each production order per sales order
 * (and forecast), and how each sales order is covered per component (see fromIbpPegging).
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');

const cfgOf = () => cds.env.requires?.ibp?.detailedPegging || {};
const SNP = () => cfgOf().snapshotPath || '/sap/opu/odata4/ibp/api_transactional_snpsht/srvd_a2x/ibp/api_transactional_snpsht/0001/';
const PEG = () => cfgOf().peggingPath || '/sap/opu/odata4/ibp/api_detailedpegging/srvd_a2x/ibp/api_detailedpegging/0001/';
const NS = 'com.sap.gateway.srvd_a2x.ibp.api_transactional_snpsht.v0001';
const esc = (v) => String(v).replace(/'/g, "''");
const noZeros = (v) => String(v ?? '').replace(/^0+/, '');

/** the app's snapshot definition for a planning area and version, e.g. BTPEXPL_OBP7F_BASELINE */
const snapshotId = (pa, version) => `${cfgOf().idPrefix || 'BTPEXPL'}_${pa}_${String(version).replace(/^_+/, '')}`.slice(0, 40);

async function call(method, url, data) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destinationName = cds.env.requires?.ibp?.destination || 'IBPExternal';
  const res = await executeHttpRequest({ destinationName }, {
    method, url, data, timeout: 180000, headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  });
  return res.data;
}

/** the snapshot definition's UUID; created the first time (detailed pegging incl. gating orders) */
async function ensureDefinition(pa, version) {
  const id = snapshotId(pa, version);
  const found = (await call('get', `${SNP()}IBPTransaclSnapshot?$filter=${encodeURIComponent(`IBPTransaclSnpshtID eq '${esc(id)}'`)}&$select=IBPTransaclSnpshtUUID`)).value;
  if (found?.length) return { id, uuid: found[0].IBPTransaclSnpshtUUID };
  const created = await call('post', `${SNP()}IBPTransaclSnapshot`, {
    IBPTransaclSnpshtID: id, IBPTransaclSnpshtDesc: 'BTP planning explainer: detailed pegging', PlanningAreaID: pa, VersionID: version,
    _IBPDetldPggngSnpshtFilter: { _IBPDetPggngGOsAreIncFltr: [{ Operator: 'EQ', GatingOrdersAreIncluded: true }] },
  });
  LOG.info(`detailed pegging: snapshot definition ${id} created`);
  return { id, uuid: created.IBPTransaclSnpshtUUID };
}

/** recalculate the snapshot and wait until it can be read; returns its calculation time */
async function calculate(uuid) {
  const started = Date.now();
  await call('post', `${SNP()}IBPTransaclSnapshot(${uuid})/${NS}.CalculateSnapshot`, {});
  const waitMs = (cfgOf().waitSeconds ?? 120) * 1000;
  for (;;) {
    const h = (await call('get', `${SNP()}IBPTransaclSnapshot(${uuid})/_IBPSnpshtCalcHistory?$orderby=ExecutionDateTime desc&$top=1`)).value?.[0];
    const fresh = h && Date.parse(h.ExecutionDateTime) >= started - 60000;
    if (fresh && h.IBPTransaclSnpshtStatus === 'EXTRACTABLE') return h.SnapshotCalculationDateTime;
    if (fresh && /ERROR|FAIL|CANCEL/i.test(h.IBPTransaclSnpshtStatus || '')) throw new Error(`snapshot calculation ended with status ${h.IBPTransaclSnpshtStatus}`);
    if (Date.now() - started > waitMs) throw new Error(`snapshot not extractable after ${waitMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const FIELDS = ['SupplyDocType', 'SupplyDocInt', 'SupplyDocExt', 'SupplyProductID', 'SupplyLocationID', 'DemandDocType', 'DemandDocInt',
  'PrimaryDemandDocType', 'PrimaryDemandDocExt', 'PrimaryDemandDocInt', 'PrimaryDemandDocItem', 'PrimaryDemandProductID', 'PrimaryDemandLocationID',
  'PrimDemandPeggedDateTime', 'NetworkPeggingLevel', 'PeggedSupplyQuantity', 'TotalSupplyQuantity', 'AffectedPrimaryDemandQuantity', 'GatingInd',
  'GatingFctrTp', 'GatingRsce', 'SupplyRqmtDateTime', 'SupReqdEndDateTime'];

/**
 * IBP's detailed pegging of a planning area and version, as of now: recalculates the app's snapshot and reads all its
 * rows (get: the connector's paged reader). Returns { rows, snapshot, calculatedAt }.
 */
async function detailedPeggingFromIBP(pa, version, get) {
  const { id, uuid } = await ensureDefinition(pa, version);
  const calculatedAt = await calculate(uuid);
  const rows = await get(`${PEG()}IBPDetailedPegging?$select=${FIELDS.join(',')}&$filter=${encodeURIComponent(`IBPTransaclSnpshtUUID eq ${uuid}`)}`);
  LOG.info(`detailed pegging: ${rows.length} rows from snapshot ${id} (calculated ${calculatedAt})`);
  return { rows, snapshot: id, calculatedAt };
}

/** IBP's document key, as the app's supply IDs: document type and number without leading zeros */
const docKey = (type, ext, int) => `${type}|${noZeros(ext) || noZeros(int)}`;
const day = (v) => { const s = String(v ?? ''); return /^\d{8}/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null; };
const STOCKISH = { STOCK: 'STOCK', PO_ITM: 'PURCHASE', PR_ITM: 'PURCHASE', STR_ITM: 'TRANSFER', SUBCON: 'SUBCONTRACT' };
const MAKES = new Set(['INHPLANORD', 'PRODORD', 'PRODUCTION']);

/**
 * The pegging rows in the shapes the capacity trace needs (pure; unit-tested):
 *  - shares: { supplyId: [{ order_id, pegged_qty, order_units }] } for the app's supply IDs (e.g. 'INHPLANORD 3226781');
 *    order_id is the app's sales order ID, or 'FC:<product>@<location>@<week>' for forecast
 *  - coverage(orderId, comp, compLoc, classify, allKinds): how a sales order is covered for one component, in sales order
 *    units, as the rebuilt pegging's coverage(): { on, reasons: [{ why, product, location, units }] }; allKinds: classify
 *    is also asked for purchases (supplier capacities), null keeps their own kind
 *  - trace(id, …): pegging trace of a sales order, or of a forecast element ('FC#<element number>')
 *  - forecastElements(localDay): IBP's forecast orders with the day they are pegged to and their first-level supply
 * supplyIds: the app's supply IDs; orderIdOf(ext, item): the app's sales order ID; monday(date): week start.
 */
function fromIbpPegging(rows, { supplyIds, orderIdOf, monday, orderQty }) {
  const bySupplyKey = new Map();
  for (const id of supplyIds) {
    const [type, ...num] = String(id).split(' ');
    bySupplyKey.set(`${type}|${noZeros(num.join(' ').replace(/\/.*$/, ''))}`, id);
  }
  const supplyIdOf = (r) => bySupplyKey.get(docKey(r.SupplyDocType, r.SupplyDocExt, r.SupplyDocInt)) || null;
  const primaryOf = (r) => (r.PrimaryDemandDocType === 'SD_ITM'
    ? orderIdOf(r.PrimaryDemandDocExt, r.PrimaryDemandDocItem)
    : r.PrimaryDemandDocType === 'FCST' && r.PrimaryDemandProductID
      ? `FC:${r.PrimaryDemandProductID}@${r.PrimaryDemandLocationID}@${day(r.PrimDemandPeggedDateTime) ? monday(day(r.PrimDemandPeggedDateTime)) : ''}` : null);

  const shares = {};
  const byOrder = new Map();
  for (const r of rows) {
    const order = primaryOf(r);
    if (!order) continue;
    // sales orders by the app's order ID; forecast elements (IBP's forecast orders) as 'FC#<element number>' for their trace
    const traceKey = order.startsWith('FC:') ? `FC#${r.PrimaryDemandDocInt}` : order;
    (byOrder.get(traceKey) || byOrder.set(traceKey, []).get(traceKey)).push(r);
    const sid = supplyIdOf(r);
    if (!sid) continue;
    const list = (shares[sid] ||= []);
    const x = list.find((y) => y.order_id === order) || (list.push({ order_id: order, pegged_qty: 0, order_units: 0 }), list.at(-1));
    x.pegged_qty += Number(r.PeggedSupplyQuantity) || 0;
    x.order_units += Number(r.AffectedPrimaryDemandQuantity) || 0;
  }

  const coverage = (orderId, comp, compLoc, classify, allKinds = false) => {
    const list = byOrder.get(orderId) || [];
    const key = (t, n) => `${t}|${n}`;
    const isComp = (r) => r.SupplyProductID === comp && (!compLoc || r.SupplyLocationID === compLoc);
    // supply node -> its row(s); a row's parent is the row whose supply is this row's demand
    const bySupply = new Map();
    for (const r of list) (bySupply.get(key(r.SupplyDocType, r.SupplyDocInt)) || bySupply.set(key(r.SupplyDocType, r.SupplyDocInt), []).get(key(r.SupplyDocType, r.SupplyDocInt))).push(r);
    const parentOf = (r) => bySupply.get(key(r.DemandDocType, r.DemandDocInt))?.[0] || null;
    const hasChildren = new Set(list.map((r) => key(r.DemandDocType, r.DemandDocInt)));
    const chain = new Set(); // products (at locations) above the component in this order's network
    for (const r of list.filter(isComp)) for (let p = parentOf(r), n = 0; p && n < 20; p = parentOf(p), n++) chain.add(`${p.SupplyProductID}@${p.SupplyLocationID}`);
    const out = new Map();
    let on = 0;
    const add = (why, r, u) => {
      if (!(u > 0)) return;
      const k = `${why}|${r.SupplyProductID}|${r.SupplyLocationID}`;
      (out.get(k) || out.set(k, { why, product: r.SupplyProductID, location: r.SupplyLocationID, units: 0 }).get(k)).units += u;
    };
    let counted = 0;
    for (const r of list.filter(isComp)) {
      const u = Number(r.AffectedPrimaryDemandQuantity) || 0;
      counted += u;
      if (MAKES.has(r.SupplyDocType)) {
        const sid = supplyIdOf(r);
        const why = sid ? classify(sid) : 'OTHER_RESOURCE';
        if (why === 'ON') on += u; else add(why, r, u);
      } else {
        const sid = allKinds ? supplyIdOf(r) : null;
        const why = (sid && classify(sid)) || STOCKISH[r.SupplyDocType] || r.SupplyDocType;
        if (why === 'ON') on += u; else add(why, r, u);
      }
    }
    // the order's units that never need the component: they end higher up its chain (e.g. stock of the finished product)
    for (const r of list) {
      if (isComp(r) || hasChildren.has(key(r.SupplyDocType, r.SupplyDocInt)) || !chain.has(`${r.SupplyProductID}@${r.SupplyLocationID}`)) continue;
      const u = Number(r.AffectedPrimaryDemandQuantity) || 0;
      counted += u;
      add(MAKES.has(r.SupplyDocType) ? 'WITHOUT_COMPONENT' : STOCKISH[r.SupplyDocType] || r.SupplyDocType, r, u);
    }
    const rest = (orderQty(orderId) || 0) - counted;
    if (rest > 0.5) add('NOT_COVERED', { SupplyProductID: comp, SupplyLocationID: compLoc }, rest);
    return { on, reasons: [...out.values()].filter((x) => x.units >= 0.5).map((x) => ({ ...x, units: Math.round(x.units * 100) / 100 })).sort((a, b) => b.units - a.units) };
  };

  /**
   * The pegging trace of one sales order from IBP's rows, in the shape of the rebuilt trace (Pegging rows), and its
   * root causes from IBP's gating factors (GatingInd / GatingFctrTp / GatingRsce: CAPA = capacity of a resource or
   * supplier capacity, PASTTIME = past due, others as lead time); without a gating factor, an order requested before
   * the run's planning start whose supply is there is explained as such. null when IBP has no pegging for the order.
   * localDay(ts): IBP UTC timestamp -> planning-time-zone day; reqDate, qty: the order's; planFrom: planning start.
   */
  const SUPPLY_TYPE = { INHPLANORD: 'PRODUCTION', PRODORD: 'PRODUCTION', STR_ITM: 'TRANSFER', PO_ITM: 'PURCHASE', PR_ITM: 'PURCHASE', SPR_ITM: 'SUBCONTRACT', STOCK: 'STOCK' };
  const isoOf = (v) => { const s = String(v ?? ''); return /^\d{14}$/.test(s) && !/^0+$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z` : null; };
  const trace = (orderId, { reqDate, qty, planFrom, localDay, tag = '' }) => {
    const list = byOrder.get(orderId);
    if (!list?.length) return null;
    const k = (t, n) => `${t}|${n}`;
    const childrenOf = new Map();
    for (const r of list) (childrenOf.get(k(r.DemandDocType, r.DemandDocInt)) || childrenOf.set(k(r.DemandDocType, r.DemandDocInt), []).get(k(r.DemandDocType, r.DemandDocInt))).push(r);
    const pegs = [];
    const done = new Set();
    let n = 0;
    const dayOf = (v) => { const iso = isoOf(v); return iso ? localDay(iso) : null; };
    const walk = (r, parent, depth, bom) => {
      const sk = k(r.SupplyDocType, r.SupplyDocInt);
      const type = SUPPLY_TYPE[r.SupplyDocType] || r.SupplyDocType;
      const need = depth === 0 ? reqDate : dayOf(r.SupplyRqmtDateTime);
      const supplyDate = type === 'STOCK' ? null : dayOf(r.SupReqdEndDateTime);
      const node = {
        peg_id: `${tag}${orderId}-${++n}`.slice(0, 40), parent_peg_id: parent?.peg_id ?? null, order_id: orderId, peg_depth: depth, bom_level: bom,
        product: r.SupplyProductID, location: r.SupplyLocationID, need_date: need, pegged_qty: Math.round((Number(r.PeggedSupplyQuantity) || 0) * 100) / 100,
        supply_type: type, supply_element: type === 'STOCK' ? 'Stock on hand' : supplyIdOf(r) || `${r.SupplyDocType} ${noZeros(r.SupplyDocExt) || r.SupplyDocInt}`,
        supply_date: supplyDate, supplier: null, late: Boolean(supplyDate && need && supplyDate > need),
        is_cause: r.GatingInd === 'X', gating: r.GatingInd === 'X' ? { type: r.GatingFctrTp || '', resource: r.GatingRsce || '' } : null,
      };
      pegs.push(node);
      if (done.has(sk) || depth > 12) return; // a supply serving several demands: its inputs once
      done.add(sk);
      for (const c of childrenOf.get(sk) || []) walk(c, node, depth + 1, bom + (MAKES.has(r.SupplyDocType) ? 1 : 0));
    };
    const top = list.filter((r) => (r.DemandDocType === 'SD_ITM' || r.DemandDocType === 'FCST') && r.NetworkPeggingLevel <= 1);
    for (const r of (top.length ? top : list.filter((x) => x.NetworkPeggingLevel === Math.min(...list.map((y) => y.NetworkPeggingLevel))))) walk(r, null, 0, 0);
    const covered = pegs.filter((p) => !p.parent_peg_id).reduce((s0, p) => s0 + p.pegged_qty, 0);
    if (qty - covered > 0.5) pegs.push({ peg_id: `${tag}${orderId}-${++n}`.slice(0, 40), parent_peg_id: null, order_id: orderId, peg_depth: 0, bom_level: 0,
      product: list[0].PrimaryDemandProductID, location: list[0].PrimaryDemandLocationID, need_date: reqDate, pegged_qty: Math.round((qty - covered) * 100) / 100,
      supply_type: 'NOT_COVERED', supply_element: null, supply_date: null, supplier: null, late: true, is_cause: true });

    // root causes: IBP's gating factors, one per type and resource / product
    const events = [];
    const agg = new Map();
    for (const p of pegs.filter((x) => x.gating)) {
      const t = p.gating.type;
      const type = t === 'CAPA' ? 'CAPACITY' : t === 'PASTTIME' ? 'PAST_DUE' : p.supply_type === 'PURCHASE' ? 'MATERIAL' : 'LEAD_TIME';
      const object = t === 'CAPA' ? p.gating.resource || p.product : type === 'MATERIAL' ? p.product : p.supply_element || p.product;
      const key = `${type}|${object}`;
      const a = agg.get(key) || agg.set(key, { order_id: orderId, constraint_type: type, constraint_product: p.product, constraint_location: p.location,
        constraint_object: object, bom_level: p.bom_level, need_date: p.need_date || reqDate, supply_date: p.supply_date, supplier: null, qty: 0,
        root_cause_path: p.product, gatingType: t }).get(key);
      a.qty = Math.max(a.qty, p.pegged_qty);
    }
    const label = { CAPACITY: 'capacity', PAST_DUE: 'past due', MATERIAL: 'material', LEAD_TIME: 'lead time' };
    [...agg.values()].sort((x, y) => (y.constraint_type === 'CAPACITY') - (x.constraint_type === 'CAPACITY') || y.bom_level - x.bom_level)
      .forEach((a, i) => events.push({ ...a, is_primary: i === 0, detail: a.constraint_type === 'CAPACITY'
        ? `IBP gating factor: capacity of ${a.constraint_object} limits ${a.constraint_product} at ${a.constraint_location} (${Math.round(a.qty).toLocaleString('en-US')} units of this order)`
        : a.constraint_type === 'PAST_DUE'
          ? `IBP gating factor: past due. ${a.constraint_product} at ${a.constraint_location} was needed by ${a.need_date}, before the planning run starts (${planFrom})`
          : `IBP gating factor: ${label[a.constraint_type]} of ${a.constraint_product} at ${a.constraint_location} (${a.gatingType || 'no type'})` }));
    // no gating factor: requested before the planning start with the supply there
    if (!events.length && reqDate && planFrom && reqDate < planFrom) {
      const sup = pegs.find((p) => !p.parent_peg_id && p.supply_type !== 'NOT_COVERED');
      if (pegs[0]) pegs[0].is_cause = true;
      events.push({ order_id: orderId, constraint_type: 'PAST_DUE', constraint_product: list[0].PrimaryDemandProductID, constraint_location: list[0].PrimaryDemandLocationID,
        constraint_object: sup?.supply_element || list[0].PrimaryDemandProductID, bom_level: 0, need_date: reqDate, supply_date: planFrom, supplier: null,
        qty, root_cause_path: list[0].PrimaryDemandProductID, is_primary: true,
        detail: `${list[0].PrimaryDemandProductID} at ${list[0].PrimaryDemandLocationID} was requested ${reqDate}, before the planning run starts (${planFrom}); ` +
          `IBP confirms it from that date. ${sup ? `Supply is available: ${sup.supply_type === 'STOCK' ? `stock on hand at ${sup.location}` : `${sup.supply_element} (${sup.supply_date})`}` : 'No planned receipt covers it'}` });
    }
    return { pegs, events };
  };

  /**
   * Forecast elements (IBP's forecast orders, element number = PrimaryDemandDocInt): product, location, the day the
   * element is pegged to (IBP keeps no other date for it: not its original forecast week, so no lateness per element),
   * the quantity its first-level supply covers, and that supply. [{ order_id: 'FC#<n>', element_id, product, location, date, qty, supply }]
   */
  const forecastElements = (localDay) => [...byOrder.entries()].filter(([k]) => k.startsWith('FC#')).map(([k, list]) => {
    const top = list.filter((r) => r.DemandDocType === 'FCST' && r.NetworkPeggingLevel <= 1);
    const first = (top[0] || list[0]);
    const iso = isoOf(first.PrimDemandPeggedDateTime);
    const sup = [...new Set(top.map((r) => (r.SupplyDocType === 'STOCK' ? 'Stock on hand' : supplyIdOf(r) || `${r.SupplyDocType} ${noZeros(r.SupplyDocExt) || r.SupplyDocInt}`)))];
    return { order_id: k, element_id: k.slice(3), product: first.PrimaryDemandProductID, location: first.PrimaryDemandLocationID,
      date: iso ? localDay(iso) : null, qty: Math.round(top.reduce((t, r) => t + (Number(r.PeggedSupplyQuantity) || 0), 0) * 100) / 100, supply: sup.join(', ').slice(0, 80) };
  }).filter((e) => e.qty > 0);

  return { shares, coverage, trace, forecastElements };
}

module.exports = { detailedPeggingFromIBP, fromIbpPegging, snapshotId };
