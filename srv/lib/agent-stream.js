'use strict';
/**
 * Streamed AI answers. An explanation asked with the header X-Agent-Stream: 1 returns at once (the app's analysis) with
 * a streamId instead of the agent's narrative; the page then POSTs /odata/v4/agent-stream/<streamId> and gets the
 * agent's answer as server-sent events while the agent writes it (agent: AGENT_PATH/stream, e.g. /chat/stream):
 * "status" { text }, "delta" { text }, "done" { narrative, generatedBy } (the answer is also saved with the
 * explanation) and "error" { message } (then "done" with the app's own text). Only the user who asked may read it,
 * once, within 10 minutes. The route sits under /odata so the approuter forwards it with the user's login.
 */
const cds = require('@sap/cds');
const LOG = cds.log('narrator');
const { sendMessageStream, sendMessage, agentDestination } = require('./narrator');

const pending = new Map(); // streamId → { text, userName, flag, user, explanationId, fallback, at }
const TTL = 10 * 60 * 1000;

/** keep an agent request for the page to stream; returns its id */
function prepareStream({ text, userName, flag, user, explanationId, fallback }) {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > TTL) pending.delete(k);
  const id = cds.utils.uuid();
  pending.set(id, { text, userName, flag, user, explanationId, fallback, at: now });
  return id;
}

async function saveNarrative(explanationId, narrative, generatedBy) {
  try {
    await cds.tx((tx) => tx.run(UPDATE(cds.entities('hx.ibp.explain').Explanations).set({ narrative, generated_by: generatedBy }).where({ ID: explanationId })));
  } catch (e) { LOG.warn(`streamed answer not saved for ${explanationId}: ${e.message}`); }
}

/** the route (after CAP's authentication middlewares: cds.context.user is the signed-in user) */
async function handle(req, res) {
  const p = pending.get(req.params.id);
  const user = cds.context?.user?.id;
  if (!p || p.user !== user) return res.status(404).json({ error: { message: 'This answer is no longer available; ask again.' } });
  pending.delete(req.params.id);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', // no compression or buffering on the way (approuter)
    'X-Accel-Buffering': 'no', Connection: 'keep-alive',
  });
  res.flushHeaders?.();
  const send = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); }); // the page stopped reading (Cancel, other run)
  const keepAlive = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 15000);
  let started = false, sofar = '', narrative, generatedBy;
  try {
    narrative = await sendMessageStream(p.text, p.userName, p.flag, {
      signal: abort.signal,
      onStatus: (text) => send('status', { text }),
      onDelta: (text) => { started = true; sofar += text; send('delta', { text }); },
    });
    generatedBy = `Agent (${agentDestination()})`;
  } catch (e) {
    if (abort.signal.aborted) { // the page stopped reading: what arrived is kept, marked as cancelled
      clearInterval(keepAlive);
      await saveNarrative(p.explanationId, sofar || null, `Agent (${agentDestination()}, cancelled)`);
      return;
    }
    LOG.warn(`streamed answer failed${started ? ' after it started' : ''}: ${e.message}`);
    if (!started) { // nothing shown yet: the answer in one piece (/chat), else the app's own text
      try { narrative = (await sendMessage(p.text, p.userName, p.flag)).content; generatedBy = `Agent (${agentDestination()})`; } catch (e2) {
        LOG.warn(`agent call failed, using template: ${e2.message}`);
        send('error', { message: e2.message });
        narrative = p.fallback; generatedBy = 'template (agent call failed)';
      }
    } else { send('error', { message: e.message }); generatedBy = `Agent (${agentDestination()}, answer incomplete)`; }
  }
  clearInterval(keepAlive);
  narrative = narrative || p.fallback;
  send('done', { narrative, generatedBy });
  res.end();
  await saveNarrative(p.explanationId, narrative, generatedBy);
}

/** mounted at bootstrap (srv/server.js), before the services: POST /odata/v4/agent-stream/:id */
function mount(app) {
  const before = cds.middlewares.before.filter((m) => typeof m === 'function'); // context, authentication
  app.post('/odata/v4/agent-stream/:id', ...before, (req, res, next) => handle(req, res).catch(next));
}

module.exports = { prepareStream, mount, _pending: pending };
