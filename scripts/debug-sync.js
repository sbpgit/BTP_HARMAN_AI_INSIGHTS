'use strict';
// Runs syncOrdersFromIBP once without the server, for stepping through it in a debugger.
// Run in a VS Code "JavaScript Debug Terminal" (breakpoints in srv/lib/*.js are hit):
//   cds bind --exec -- node scripts/debug-sync.js [planningArea] [versionId]
//   e.g. cds bind --exec -- node scripts/debug-sync.js OBP7F PV0003
// Uses the in-memory database of the development profile and the IBP destinations bound by `cds bind`.
const cds = require('@sap/cds');

(async () => {
  cds.env; // loads .env and package.json settings
  cds.model = cds.compile.for.nodejs(await cds.load('*'));
  await cds.deploy(cds.model).to('db'); // empty in-memory tables
  const { syncOrdersFromIBP } = require('../srv/lib/ibp-connector');

  const [planningArea = cds.env.requires.ibp?.planningArea, versionId = '__BASELINE'] = process.argv.slice(2);
  console.log(`syncOrdersFromIBP({ planningArea: '${planningArea}', versionId: '${versionId}' })`);
  const t = Date.now();
  const result = await syncOrdersFromIBP({ planningArea, versionId });
  console.log(`done in ${((Date.now() - t) / 1000).toFixed(1)} s:`, result);
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e.message);
  const r = e.cause?.response ?? e.response;
  if (r) console.error(`HTTP ${r.status}`, JSON.stringify(r.data).slice(0, 500));
  process.exit(1);
});
