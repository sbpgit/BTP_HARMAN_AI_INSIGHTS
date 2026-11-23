'use strict';
/**
 * Names of customers and locations from IBP master data (cds.requires.ibp.names), shown next to their IDs.
 * Read after each load from IBP; an ID whose name in IBP is only the ID again (or empty) gets no entry.
 * Sources are read in order: a later source does not overwrite a name already found (e.g. plant 1010 is named in
 * OBP7F's BP8LOCATION, while SBPDEMO's SBPLOCATION only repeats the ID).
 */
const cds = require('@sap/cds');
const LOG = cds.log('ibp');
const { internal: { cfg, get, insertInBatches } } = require('./ibp-connector');

const DEFAULT_SOURCES = [
  { kind: 'LOCATION', entity: 'BP8LOCATION', planningArea: 'OBP7F', id: 'LOCID', name: 'LOCNAME' },
  { kind: 'LOCATION', entity: 'SBPLOCATION', planningArea: 'SBPDEMO', id: 'LOCID', name: 'LOCDESCR' },
  { kind: 'CUSTOMER', entity: 'SBPCUSTOMER', planningArea: 'SBPDEMO', id: 'CUSTID', name: 'CUSTDESCR' },
];

async function syncNames() {
  const c = cfg();
  const base = c.masterDataPath || '/sap/opu/odata/IBP/MASTER_DATA_API_SRV';
  const names = new Map(); // "KIND|id" -> row
  for (const s of c.names || DEFAULT_SOURCES) {
    try {
      const rows = await get(`${base}/${s.entity}?$select=${s.id},${s.name}&$filter=${encodeURIComponent(`PlanningAreaID eq '${s.planningArea}'`)}&$format=json`);
      for (const r of rows) {
        const id = String(r[s.id] ?? '').trim(), name = String(r[s.name] ?? '').trim();
        const key = `${s.kind}|${id}`;
        if (!id || !name || name === id || names.has(key)) continue;
        names.set(key, { kind: s.kind, id, name: name.slice(0, 120) });
      }
    } catch (e) {
      LOG.warn(`names not read from ${s.entity} (${s.planningArea}): ${e.cause?.response?.status ?? e.message}`);
    }
  }
  if (!names.size) return 0; // keep what is there when IBP returned nothing
  const { MasterNames } = cds.entities('hx.ibp.explain');
  await cds.tx(async (tx) => {
    await tx.run(DELETE.from(MasterNames));
    await insertInBatches(tx, MasterNames, [...names.values()]);
  });
  return names.size;
}

module.exports = { syncNames };
