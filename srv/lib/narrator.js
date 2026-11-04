'use strict';
/**
 * Turns engine facts into planner-friendly language.
 *
 * - With AGENT_DESTINATION set, the prompt is posted to the agent through that BTP destination
 *   (POST AGENT_PATH, default /chat, body {"message": "<text>", "userName": "<signed-in user>"}). The message carries
 *   only the planner question and the scenario; the agent fetches the planning data from IBP itself, and
 *   how to answer (grounding, tone, length) is configured in the agent.
 * - Without a destination (or when the agent call fails) a deterministic template narrative is
 *   returned, so the app is fully usable and testable offline.
 */
const cds = require('@sap/cds');
const LOG = cds.log('narrator');
const { helpers: { usd, fmt, wk } } = require('./rootcause');

const agentDestination = () => process.env.AGENT_DESTINATION;
const agentPath = () => process.env.AGENT_PATH ?? '/chat';
const agentConfigured = () => Boolean(agentDestination());
const maxChars = () => Number(process.env.AGENT_MAX_CHARS) || 2000;

function template(expl) {
  // headline is returned separately, so the narrative starts with the reasons
  const lines = [];
  const rc = expl.rootCauses || [];
  if (rc.length) {
    lines.push('Why:');
    rc.slice(0, 4).forEach((r) => {
      const impact = r.impactFgQty ? ` Impact ${fmt(r.impactFgQty)} FG units (${usd(r.impactUsd)}).` : '';
      lines.push(`${r.rank}. ${r.type} on ${r.object}${r.location ? ' at ' + r.location : ''}` +
        `${r.bomLevel ? ` (BOM level ${r.bomLevel})` : ''}${r.week != null ? ` in ${wk(r.week)}` : ''}: ${r.driver}.${impact}`);
    });
  }
  if (!rc.length) lines.push('No binding constraint was found for this subject.');
  if (expl.facts?.order?.scheduleLines) lines.push('', `Confirmations: ${expl.facts.order.scheduleLines}.`);
  for (const p of expl.facts?.pegging?.peggedToChangedSupply || []) {
    lines.push(`Evidence: ${fmt(p.qty)} units are pegged to ${p.element}, changed in this scenario: ${p.change}.`);
  }
  if (expl.recommendations?.length) {
    lines.push('', 'Options:');
    expl.recommendations.slice(0, 3).forEach((r) => lines.push(`- ${r.lever}: ${r.detail}${r.quantifiedBenefit ? ' -> ' + r.quantifiedBenefit : ''}.`));
  }
  return lines.join('\n');
}

// no instructions or facts here: the agent has its own instructions and reads IBP itself
const message = (question, scenario) => (scenario ? `${/\n|:/.test(scenario) ? scenario : `Scenario: ${scenario}`}\n\n${question}` : question);

/**
 * Where the agent should look in IBP: planning area, version and simulation version of a run loaded from IBP;
 * other runs (bundled test data) keep their run ID as "Scenario: …".
 */
function ibpContext(run, fallback) {
  if (!run?.version_id) return fallback;
  return [`Planning area: ${run.planning_area}`,
    `Version: ${run.version_id}${run.version_name ? ` (${run.version_name})` : ''}`,
    run.simulation_version != null && `Simulation version: ${run.simulation_version}`,
    run.run_job && `Planning run: ${run.run_job}`].filter(Boolean).join('\n');
}

/** answer text from a JSON ({answer}, {response}, {message}, ...) or plain-text response */
function parseAnswer(d, source) {
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      return { content: d, usage: null }; // plain-text answer
    }
  }
  const content = d?.answer ?? d?.response ?? d?.reply ?? d?.output ?? d?.content ?? d?.text ?? d?.result ??
    (typeof d?.message === 'string' ? d.message : d?.message?.content);
  if (typeof content !== 'string') {
    throw new Error(`No answer text found in the response from ${source}: ${JSON.stringify(d).slice(0, 300)}`);
  }
  return { content, usage: d.usage ?? null };
}

/** login name of the signed-in user (XSUAA: usually the e-mail); undefined for anonymous / technical users */
function currentUser() {
  const u = cds.context?.user;
  return u && !u._is_anonymous && !u._is_privileged ? u.id : undefined;
}

/** userName for the agent: signed-in user, else the given fallback, else AGENT_DEV_USER (local dev without login) */
const agentUser = (fallback) => currentUser() ?? (fallback || process.env.AGENT_DEV_USER || undefined);

/** planner question (with its scenario), sent as the current user */
const chat = (question, scenario, userName = agentUser()) => sendMessage(message(question, scenario), userName);

/**
 * POST {message, userName} to the agent behind a BTP destination (URL = agent base URL).
 * Authentication (OAuth2ClientCredentials, Basic, ...) and Cloud Connector routing come from the destination.
 */
async function sendMessage(text, userName) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destinationName = agentDestination();
  const source = `destination ${destinationName}${agentPath()}`;
  LOG.debug(`POST ${source}: userName=${userName ?? '(none)'}, message ${Math.min(text.length, maxChars())} chars`);
  try {
    const res = await executeHttpRequest(
      { destinationName },
      {
        method: 'post', url: agentPath(),
        data: { message: text.slice(0, maxChars()), ...(userName ? { userName } : {}) },
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        timeout: Number(process.env.AGENT_TIMEOUT_MS) || 60000,
      },
      { fetchCsrfToken: false }
    );
    return parseAnswer(res.data, source);
  } catch (e) {
    const r = e.cause?.response ?? e.response;
    if (r) throw new Error(`${source} answered HTTP ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    throw e;
  }
}

/**
 * Summary request for a version loaded from IBP, shown when the version is selected. Besides the IBP identifiers
 * it gives the agent concrete entry points (KPIs, most affected product/plant and customers, largest open orders,
 * constraints found by the app), so it can look them up instead of asking which material or order to investigate.
 * Lists are shortened until the message fits the agent's limit.
 */
function runSummaryQuestion(expl, run, ctx) {
  const f = expl.facts || {};
  const k = f.kpi || {};
  const b = run.baseline && run.baseline !== run.ID ? f.baselineKpi : null;
  const sf = f.shortfall || {};
  const u = sf.unit || 'units';
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const name = run.version_name || run.version_id;
  const build = (n) => [
    `Summarise the sales order fulfilment of ${name} for a planner: the overall result, the main reasons, and the orders, products and customers to act on first.`,
    `App figures: ${num(sf.ordersTotal ?? k.orders)} sales order items, ${num(k.order_qty)} ${u} requested; on time ${Number(k.on_time_fill_rate_pct || 0).toFixed(1)}% (${num(k.on_time_qty)} ${u}), late ${num(k.late_qty)} ${u}, unconfirmed ${num(k.unconfirmed_qty)} ${u}; ${num(sf.ordersNotOnTime)} orders not on time.`,
    b && `Base Version for comparison: on time ${Number(b.on_time_fill_rate_pct || 0).toFixed(1)}%, late ${num(b.late_qty)} ${u}, unconfirmed ${num(b.unconfirmed_qty)} ${u}.`,
    sf.byProductLocation?.length && `Most affected product at location (late + unconfirmed ${u}, orders): ` +
      sf.byProductLocation.slice(0, n).map((p) => `${p.product} at ${p.location} ${num(p.lateQty + p.unconfirmedQty)} (${p.orders})`).join('; ') + '.',
    sf.byCustomer?.length && `Most affected customers: ` +
      sf.byCustomer.slice(0, n).map((c) => `${c.customer} ${num(c.lateQty + c.unconfirmedQty)} ${u} (${c.orders} orders)`).join('; ') + '.',
    sf.largestOpenOrders?.length && `Largest open sales orders: ` +
      sf.largestOpenOrders.slice(0, n).map((o) => `${o.order} (${o.product} at ${o.location}, requested ${o.requestedDate}, ${num(o.openQty)} ${u} open${o.constraint ? `, limited by ${o.constraint}` : ''})`).join('; ') + '.',
    expl.rootCauses?.length && `Constraints found by the app: ` +
      expl.rootCauses.slice(0, Math.min(n, 3)).map((r) => `${String(r.type).toLowerCase().replace('_', ' ')} on ${r.object}${r.location ? ` at ${r.location}` : ''}`).join('; ') + '.',
  ].filter(Boolean).join('\n');
  for (const n of [5, 3, 2, 1]) { // shorten the lists until context + question fit
    const q = build(n);
    if (message(q, ctx).length <= maxChars()) return q;
  }
  return build(1);
}

async function narrate(expl, question, run) {
  const ctx = ibpContext(run, expl.scenario);
  const q = question || (expl.subjectType === 'RUN' && run?.version_id ? runSummaryQuestion(expl, run, ctx) : defaultQuestion(expl, run));
  if (!agentConfigured()) return { narrative: template(expl), generatedBy: 'template (agent not configured)' };
  try {
    const { content } = await chat(q, ctx);
    return { narrative: content || template(expl), generatedBy: `Agent (${agentDestination()})` };
  } catch (e) {
    LOG.warn('Agent narration failed, using template:', e.message);
    return { narrative: template(expl), generatedBy: 'template (agent call failed)' };
  }
}

function defaultQuestion(expl, run) {
  // runs from IBP: name the version as planners know it; other versions are compared with the Base Version
  if (expl.subjectType === 'RUN' && run?.version_id) {
    const name = run.version_name || run.version_id;
    return run.baseline && run.baseline !== run.ID
      ? `Why did ${name} produce this result compared with the Base Version?`
      : `Why did ${name} produce this result, and which orders are late or short?`;
  }
  return {
    ORDER: `Why is order ${expl.subjectId} not delivered as requested, and what can I do?`,
    SHORTAGE: `Why is ${expl.subjectId} short and which customers are affected?`,
    CAPACITY: `Why is ${expl.subjectId} overloaded?`,
    RUN: `Why did planning scenario ${expl.subjectId} produce this result compared with baseline?`,
  }[expl.subjectType] || 'Explain this planning result.';
}

module.exports = { ibpContext, narrate, template, agentConfigured, agentDestination, agentPath, maxChars, agentUser, chat, sendMessage };
