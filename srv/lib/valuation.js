'use strict';
/**
 * Value of an exception in money: units × price per unit. Prices from an IBP key figure (cds.requires.ibp.valuation:
 * planningArea SBPDEMO, keyFigure AOPPRICE, currency USD, uom EA: the average non-zero monthly value of the last and
 * next 12 months) and, on top, a price list in the configuration (valuation.prices: { <product>: <price> }). Products
 * without a price get no value (the exception keeps its units). Cached for a while (prices change rarely).
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');

const cfg = () => ({ planningArea: 'SBPDEMO', keyFigure: 'AOPPRICE', currency: 'USD', uom: 'EA', cacheSeconds: 3600, ...(cds.env.requires?.ibp?.valuation || {}) });
const iso = (d) => d.toISOString().slice(0, 10);
let cache = null;

/** { currency, prices: { product: price } } */
async function prices(get) {
  const c = cfg();
  if (cache && Date.now() - cache.at < c.cacheSeconds * 1000) return cache.data;
  const out = {};
  if (c.keyFigure && c.planningArea && get) {
    const now = new Date(), from = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1)), to = new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), 1));
    const f = `PERIODID3_TSTAMP ge datetime'${iso(from)}T00:00:00' and PERIODID3_TSTAMP lt datetime'${iso(to)}T00:00:00' and VERSIONID eq '__BASELINE'` +
      ` and CURRTOID eq '${c.currency}' and UOMTOID eq '${c.uom}'`;
    try {
      const rows = await get(`${cds.env.requires?.ibp?.servicePath || '/sap/opu/odata/IBP/PLANNING_DATA_API_SRV'}/${c.planningArea}?$select=PRDID,${c.keyFigure}&$filter=${encodeURIComponent(f)}&$format=json`);
      const by = {};
      for (const r of rows) { const v = Number(r[c.keyFigure]); if (v > 0) (by[r.PRDID] ||= []).push(v); }
      for (const [p, v] of Object.entries(by)) out[p] = Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100;
    } catch (e) {
      LOG.warn(`prices not read from IBP (${c.planningArea} ${c.keyFigure}): ${e.cause?.response?.status ?? e.response?.status ?? e.message}`);
    }
  }
  Object.assign(out, c.prices || {});
  const data = { currency: c.currency, prices: out };
  cache = { at: Date.now(), data };
  return data;
}

/**
 * Exceptions with a value: each one names what to value as valueItems [{ product, qty }]; value = Σ qty × price of the
 * products that have one (null when none has). valueItems is removed from the result.
 */
function valueExceptions(list, { currency, prices: p }) {
  return list.map(({ valueItems, ...e }) => {
    const priced = (valueItems || []).filter((x) => p[x.product] != null && Number(x.qty) > 0);
    const riskUnits = Math.round((valueItems || []).reduce((t, x) => t + (Number(x.qty) || 0), 0)); // units at risk (also without a price)
    return priced.length ? { ...e, riskUnits, value: Math.round(priced.reduce((t, x) => t + Number(x.qty) * p[x.product], 0)), currency } : { ...e, riskUnits, value: null, currency: null };
  });
}

module.exports = { prices, valueExceptions, _reset: () => { cache = null; } };
