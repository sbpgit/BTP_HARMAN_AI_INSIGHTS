'use strict';
/** CAP server with the route that streams the AI agent's answers (srv/lib/agent-stream.js) */
const cds = require('@sap/cds');

cds.on('bootstrap', (app) => require('./lib/agent-stream').mount(app));

module.exports = cds.server;
