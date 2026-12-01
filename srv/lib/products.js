'use strict';
/**
 * Products and resources the app leaves out everywhere (test and template data in IBP):
 *  - products with an ID starting with one of cds.requires.ibp.excludeProductPrefixes (default IBP, 0000, VEH, VH, SBP;
 *    case-insensitive) or listed in excludeProducts (default FG126, TG0011);
 *  - resources listed in excludeResources (default RE01, RE02).
 * Products listed in keepProducts (default 2382, 2390, 2393: new products) are always kept; they match with or
 * without leading zeros (SBPDEMO stores them as 000000000000002382, which the 0000 prefix would leave out).
 * Applied when runs are loaded from IBP, to the demand plan, the checks and the filter lists.
 */
const cds = require('@sap/cds');

const ibp = () => cds.env.requires?.ibp || {};
const prefixes = () => (ibp().excludeProductPrefixes ?? ['IBP', '0000', 'VEH', 'VH', 'SBP']).map((p) => String(p).toUpperCase());
const products = () => new Set((ibp().excludeProducts ?? ['FG126', 'TG0011']).map((p) => String(p).toUpperCase()));
const resources = () => new Set((ibp().excludeResources ?? ['RE01', 'RE02']).map((r) => String(r).toUpperCase()));
const keep = () => new Set((ibp().keepProducts ?? ['2382', '2390', '2393']).map((p) => String(p).toUpperCase().replace(/^0+(?=.)/, '')));
const excludedProduct = (id) => {
  const s = String(id ?? '').toUpperCase();
  if (keep().has(s.replace(/^0+(?=.)/, ''))) return false;
  return products().has(s) || prefixes().some((p) => p && s.startsWith(p));
};
const excludedResource = (id) => resources().has(String(id ?? '').toUpperCase());

module.exports = { excludedProduct, excludedResource, prefixes };
