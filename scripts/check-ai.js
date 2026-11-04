'use strict';
// Connection check for the agent: sends one small prompt through the same call the app uses
// and prints the answer or the full error. Run: cds bind --exec -- npm run check:ai   (reads AGENT_* from the environment or .env)
const cds = require('@sap/cds');
cds.env; // loads .env / default-env.json into process.env (development profile)
const { agentConfigured, agentDestination, agentPath, chat } = require('../srv/lib/narrator');

(async () => {
  if (!agentConfigured()) {
    console.error('Agent is not configured: set AGENT_DESTINATION to the BTP destination of the agent.');
    process.exit(1);
  }
  console.log('agent       :', `destination ${agentDestination()}, POST ${agentPath()}`);
  try {
    const { content, usage } = await chat('Connection test: reply with one short sentence.');
    console.log('\nOK, agent answered:\n' + content);
    console.log('tokens      :', JSON.stringify(usage));
  } catch (e) {
    console.error('\nFAILED:', e.message);
    process.exit(1);
  }
})();
