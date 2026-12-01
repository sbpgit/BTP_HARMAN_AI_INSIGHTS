'use strict';
/**
 * Turns engine facts into planner-friendly language.
 *
 * - With AGENT_DESTINATION set, the prompt is posted to the agent through that BTP destination
 *   (POST AGENT_PATH, default /chat, body {"message": "<text>", "userName": "<signed-in user>", "Flag": "B" | "T"}).
 *   Flag says how the request started: B = a click in the app (order, run, row, suggested question), T = a question
 *   the user typed and sent with Explain. The message carries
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

// App figures in agent messages: switched OFF for now. The agent gets only the IBP context, the request or the user's
// question, and what it is about; the "App figures: …" lines and lists (KPIs, weeks, customers, orders, stock,
// capacity, forecast) built below are kept for reuse but not sent. Set to true to send them again.
const SEND_APP_FIGURES = true;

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
  if (!rc.length && expl.subjectType !== 'DEMAND' && expl.subjectType !== 'BRIEFING') lines.push('No binding constraint was found for this subject.');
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
/** ISO calendar week of a date, e.g. "CW47 2026" (the Thursday of its week decides the year) */
function isoWeek(d) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7));
  const jan4 = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
  return `CW${1 + Math.round(((x - jan4) / 864e5 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7)} ${x.getUTCFullYear()}`;
}
/** the date range selected in the app, as sent to the agent, e.g. "2026-11-16 to 2027-02-14 (CW47 2026 – CW07 2027)" */
const rangeLabel = (range) => `${range.from} to ${range.to} (${isoWeek(range.from)} – ${isoWeek(range.to)})`;

function ibpContext(run, fallback, range = null) {
  const dated = Boolean(range?.from && range?.to);
  // products / locations selected in the app (one or more each): figures and question are about them
  const named = (one, v) => { const a = [].concat(v ?? []).filter(Boolean); return a.length ? `${one}${a.length > 1 ? 's' : ''} ${a.join(', ')}` : null; };
  const filterLine = range?.product || range?.location
    ? `Filter: ${[named('product', range.product), named('location', range.location)].filter(Boolean).join('; ')}` : null;
  if (!run?.version_id) return range ? [fallback, dated && `Date range: ${rangeLabel(range)}`, filterLine].filter(Boolean).join('\n') : fallback;
  return [`Planning area: ${run.planning_area}`,
    `Version: ${run.version_id}${run.version_name ? ` (${run.version_name})` : ''}`,
    run.simulation_version != null && `Simulation version: ${run.simulation_version}`,
    run.simulation && `Scenario: ${run.scenario_name ? `${run.scenario_name} (simulation ${run.simulation})` : `simulation ${run.simulation}`}`,
    run.run_job && `Planning run: ${run.run_job}${run.plan_type === 'TS' ? ` (${run.name}, time-series supply planning)` : ''}`,
    // order-based run that plans from a later day than its planning date (reference day, e.g. next week): nothing is
    // confirmed before it, so orders requested earlier are late even with supply available
    run.planning_start && run.reference_day && run.reference_day !== 'TOD' &&
      `Planning start: ${run.planning_start} (reference day: ${{ NWEEK: 'next week', NMONTH: 'next month' }[run.reference_day] || run.reference_day})`,
    // time-series runs only: the horizon the app reads them for (cds.requires.ibp.timeSeries fromDate / toDate);
    // a date range selected in the app replaces it
    run.plan_type === 'TS' && !dated && `Planning horizon: ${require('./ibp-timeseries').planningHorizon().label}`,
    // the date range selected in the app: the figures and the question are about it (sales orders by requested date)
    dated && `Date range: ${rangeLabel(range)}${run.plan_type === 'TS' || run.plan_type === 'DP' ? '' : ' (sales orders by requested date)'}`,
    filterLine,
  ].filter(Boolean).join('\n');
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
  if (!u || u._is_anonymous || u._is_privileged) return undefined;
  // the e-mail of the login when it has one: u.id is the token's logon name, which some identity providers set to a
  // technical key (e.g. d39b516b-…) instead of the e-mail; CAP keeps the e-mail in attr.email (XSUAA and IAS tokens)
  const email = [u.attr?.email].flat().find((e) => typeof e === 'string' && e.includes('@'));
  return email || u.id;
}

/** userName for the agent: signed-in user, else the given fallback, else AGENT_DEV_USER (local dev without login) */
const agentUser = (fallback) => currentUser() ?? (fallback || process.env.AGENT_DEV_USER || undefined);

/** planner question (with its scenario), sent as the current user; flag B (click) or T (typed question) */
const chat = (question, scenario, userName = agentUser(), flag) => sendMessage(message(question, scenario), userName, flag);

/**
 * POST {message, userName, Flag} to the agent behind a BTP destination (URL = agent base URL).
 * Authentication (OAuth2ClientCredentials, Basic, ...) and Cloud Connector routing come from the destination.
 */
async function sendMessage(text, userName, flag) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destinationName = agentDestination();
  const source = `destination ${destinationName}${agentPath()}`;
  LOG.debug(`POST ${source}: userName=${userName ?? '(none)'}, Flag=${flag ?? '(none)'}, message ${Math.min(text.length, maxChars())} chars`);
  try {
    const res = await executeHttpRequest(
      { destinationName },
      {
        method: 'post', url: agentPath(),
        data: { message: text.slice(0, maxChars()), ...(userName ? { userName } : {}), ...(flag ? { Flag: flag } : {}) },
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
 * The same request to the agent's streaming endpoint (AGENT_STREAM_PATH, default AGENT_PATH + /stream, e.g.
 * /chat/stream): server-sent events "status" { text } (what the agent is doing), "delta" { text } (the next piece of the
 * answer), "done" { answer, sessionId, usage } and possibly "error" { message }. The destination gives URL and
 * authentication (internet destinations; the request is sent with fetch so the answer can be read while it arrives).
 * Returns the whole answer.
 */
const agentStreamPath = () => process.env.AGENT_STREAM_PATH ?? `${agentPath().replace(/\/$/, '')}/stream`;
async function sendMessageStream(text, userName, flag, { onStatus = () => {}, onDelta = () => {}, signal } = {}) {
  const { buildHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destinationName = agentDestination();
  const source = `destination ${destinationName}${agentStreamPath()}`;
  const req = await buildHttpRequest({ destinationName });
  const timeout = AbortSignal.timeout(Number(process.env.AGENT_TIMEOUT_MS) || 60000);
  const res = await fetch(`${String(req.baseURL).replace(/\/$/, '')}${agentStreamPath()}`, {
    method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { ...req.headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ message: text.slice(0, maxChars()), ...(userName ? { userName } : {}), ...(flag ? { Flag: flag } : {}) }),
  });
  if (!res.ok) throw new Error(`${source} answered HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  if (!/event-stream/.test(res.headers.get('content-type') || '')) return parseAnswer(await res.text(), source).content; // not streamed after all
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', answer = '', final = null;
  const handle = (block) => {
    let event = 'message', data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trimStart();
    }
    if (!data) return;
    let d; try { d = JSON.parse(data); } catch { d = { text: data }; }
    if (event === 'status') onStatus(d.text ?? '');
    else if (event === 'delta' || event === 'message') { answer += d.text ?? ''; onDelta(d.text ?? ''); }
    else if (event === 'done') final = typeof d.answer === 'string' ? d.answer : null;
    else if (event === 'error') throw new Error(`${source}: ${d.message || d.text || data}`.slice(0, 400));
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { handle(buf.slice(0, i).replace(/\r/g, '')); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) handle(buf.replace(/\r/g, ''));
  return final ?? answer;
}

/**
 * Summary request for a version loaded from IBP, shown when the version is selected. Besides the IBP identifiers
 * it gives the agent concrete entry points (KPIs, most affected product/plant and customers, largest open orders,
 * constraints found by the app), so it can look them up instead of asking which material or order to investigate.
 * Lists are shortened until the message fits the agent's limit.
 */
/** the run's exceptions as found by the app (most severe first), for the run summary */
function exceptionsLine(f, n) {
  const x = f.exceptions;
  if (!x?.total) return x ? 'Exceptions found by the app: none.' : null;
  return `Exceptions found by the app: ${x.total} (${x.high} high); most severe: ` +
    x.top.slice(0, Math.max(3, n + 1)).map((e) => `[${e.severity}] ${e.title} (${e.detail}; actions: ${e.actions.join(' / ')})`).join('; ') + '.';
}

function runSummaryQuestion(expl, run, ctx) {
  const f = expl.facts || {};
  const k = f.kpi || {};
  const b = run.baseline && run.baseline !== run.ID ? f.baselineKpi : null;
  const sf = f.shortfall || {};
  const u = sf.unit || 'units';
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const name = run.version_name || run.version_id;
  const build = (n) => [
    `Summarise the exceptions of ${name} for a planner: the most severe ones, why they occur and the actions that clear them; then the overall sales order fulfilment.`,
    exceptionsLine(f, n),
    `App figures: ${num(sf.ordersTotal ?? k.orders)} sales order items, ${num(k.order_qty)} ${u} requested; on time ${Number(k.on_time_fill_rate_pct || 0).toFixed(1)}% (${num(k.on_time_qty)} ${u}), late ${num(k.late_qty)} ${u}, unconfirmed ${num(k.unconfirmed_qty)} ${u}; ${num(sf.ordersNotOnTime)} orders not on time.`,
    b && `Base Version for comparison: on time ${Number(b.on_time_fill_rate_pct || 0).toFixed(1)}%, late ${num(b.late_qty)} ${u}, unconfirmed ${num(b.unconfirmed_qty)} ${u}.`,
    sf.byProductLocation?.length && `Most affected product at location (late + unconfirmed ${u}, orders): ` +
      sf.byProductLocation.slice(0, n).map((p) => `${p.product} at ${p.location} ${num(p.lateQty + p.unconfirmedQty)} (${p.orders})`).join('; ') + '.',
    sf.mostLoadedResources?.length && `Most loaded resources (peak week): ` +
      sf.mostLoadedResources.slice(0, n).map((r) => `${r.resource} at ${r.location} ${Math.round(r.utilizationPct)}% (week of ${r.weekOf}, ${num(r.loadHours)} of ${num(r.availableHours)} h)`).join('; ') + '.',
    sf.byCustomer?.length && `Most affected customers: ` +
      sf.byCustomer.slice(0, n).map((c) => `${c.customer} ${num(c.lateQty + c.unconfirmedQty)} ${u} (${c.orders} orders)`).join('; ') + '.',
    sf.largestOpenOrders?.length && `Largest open sales orders: ` +
      sf.largestOpenOrders.slice(0, n).map((o) => `${o.order} (${o.product} at ${o.location}, requested ${o.requestedDate}, ${num(o.openQty)} ${u} open${o.constraint ? `, limited by ${o.constraint}` : ''})`).join('; ') + '.',
    run.not_planned && `Not planned by IBP yet (no confirmation from a planning run, left out of the figures): ${run.not_planned.split(', ').slice(0, n * 2).join(', ')}.`,
    expl.rootCauses?.length && `Constraints found by the app: ` +
      expl.rootCauses.slice(0, Math.min(n, 3)).map((r) => `${String(r.type).toLowerCase().replace('_', ' ')} on ${r.object}${r.location ? ` at ${r.location}` : ''}`).join('; ') + '.',
  ].filter(Boolean).join('\n');
  for (const n of [5, 3, 2, 1]) { // shorten the lists until context + question fit
    const q = build(n);
    if (message(q, ctx).length <= maxChars()) return q;
  }
  return build(1);
}

/** resource request for a version from IBP: load profile and traced orders as entry points (same reason as above) */
function capacityQuestion(expl, run, ctx) {
  const f = expl.facts || {};
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const weeks = (f.profile || []).filter((w) => Number(w.avail) > 0)
    .map((w) => ({ ...w, pct: (100 * Number(w.load)) / Number(w.avail) })).sort((a, b) => b.pct - a.pct);
  const build = (n) => [
    `Explain to a planner why resource ${expl.subjectId} is overloaded in ${run.plan_type === 'TS' ? `the time-series plan "${run.name}"` : run.version_name || run.version_id}, which products and orders load it, and what can be done.`,
    `App figures: ${expl.headline}`,
    weeks.length && `Most loaded weeks (load of available hours): ` +
      weeks.slice(0, n).map((w) => `${w.weekOf ? `week of ${w.weekOf}` : `W${w.week}`} ${num(w.load)} of ${num(w.avail)} h (${Math.round(w.pct)}%)`).join('; ') + '.',
    expl.rootCauses?.length && `Late orders traced to it: ` + expl.rootCauses.slice(0, n).map((r) => r.driver).join('; ') + '.',
    ...(() => { // what loads it in its peak week (capacity trace)
      const t = f.peakWeekTrace;
      if (!t) return [];
      const head = `Peak week of ${t.weekOf}: ${num(t.loadHours)} of ${num(t.availableHours)} h` + (t.scrapHours ? ` (incl. ${t.scrapHours} h assembly scrap)` : '') +
        (t.orders ? `, for ${t.orders} sales orders (${t.lateOrShort} late or short${t.notPlanned?.length ? `, ${t.notPlanned.length} not planned by IBP yet: ${t.notPlanned.slice(0, 3).join(', ')}` : ''}${Number.isFinite(t.minSlackDays) ? `, at least ${t.minSlackDays} days before their requested dates` : ''})` : '') +
        (t.forecastHours ? `; ${Number(t.forecastHours).toFixed(1)} h for open forecast (demand without sales orders yet${t.forecastByProduct?.length ? `: ${t.forecastByProduct.map((x) => `${x.key} ${x.hours.toFixed(1)} h`).join(', ')}` : ''})` : '') + '.';
      return [head,
        t.byCustomer?.length && 'By customer: ' + t.byCustomer.slice(0, n).map((x) => `${x.key} ${x.hours.toFixed(1)} h`).join('; ') + '.',
        t.topOrders?.length ? 'Largest sales orders: ' + t.topOrders.slice(0, n).map((o) => `${o.order} (${o.customer}, ${o.product}, requested ${o.requested}, ${o.hours} h)`).join('; ') + '.'
          : t.byProduct?.length && 'By product: ' + t.byProduct.slice(0, n).map((x) => `${x.key} ${x.hours.toFixed(1)} h`).join('; ') + '.'];
    })(),
  ].filter(Boolean).join('\n');
  for (const n of [6, 4, 2, 1]) { const q = build(n); if (message(q, ctx).length <= maxChars()) return q; }
  return build(1);
}

/** time-series run summary: coverage, gaps, stock and capacity as entry points (same reason as runSummaryQuestion) */
function tsRunQuestion(expl, run, ctx) {
  const f = expl.facts || {};
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const c = f.coverage || {};
  const build = (n) => [
    `Summarise the exceptions of the time-series supply plan "${run.name}" for a planner: the most severe ones, why they occur and the actions that clear them; then how much demand is covered.`,
    exceptionsLine(f, n),
    `App figures: consensus demand ${num(c.demand)}, covered ${num(c.covered)} (${c.pct}%), not covered ${num(c.uncovered)}; ${c.fullyCoveredPct}% of product-customer pairs fully covered.`,
    f.comparison && `Compared with ${f.comparison.with}: ${f.comparison.coveragePct}% covered there (${f.comparison.deltaPts >= 0 ? '+' : ''}${f.comparison.deltaPts} pts here)` +
      (f.comparison.biggestProductChanges?.length ? `; biggest changes: ${f.comparison.biggestProductChanges.slice(0, n).map((x) => `${x.product} ${num(x.baselineUncovered)} → ${num(x.uncovered)} not covered`).join('; ')}` : '') + '.',
    f.mostUncoveredProducts?.length && 'Most uncovered products: ' + f.mostUncoveredProducts.slice(0, n).map((p) => `${p.key} ${num(p.uncovered)} of ${num(p.demand)}${p.firstShort ? ` (from week of ${p.firstShort})` : ''}`).join('; ') + '.',
    f.mostAffectedCustomers?.length && 'Most affected customers: ' + f.mostAffectedCustomers.slice(0, n).map((x) => `${x.key} ${num(x.uncovered)} not covered`).join('; ') + '.',
    f.stockBelowSafetyStock?.length && 'Projected stock below safety stock: ' + f.stockBelowSafetyStock.slice(0, n).map((x) => `${x.product} at ${x.location} ${x.weeksBelowSafety} wk from ${x.firstWeekOf}`).join('; ') + '.',
    f.mostLoadedResources?.length && 'Most loaded resources: ' + f.mostLoadedResources.slice(0, n).map((x) => `${x.resource} ${Math.round(x.utilizationPct)}% (week of ${x.weekOf})`).join('; ') + '.',
  ].filter(Boolean).join('\n');
  for (const n of [5, 3, 2, 1]) { const q = build(n); if (message(q, ctx).length <= maxChars()) return q; }
  return build(1);
}

/** time-series run: one product's coverage week by week, with stock per location */
function coverageQuestion(expl, run, ctx) {
  const f = expl.facts || {};
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const build = (n) => [
    `Explain to a planner why demand for ${expl.subjectId} is not fully covered in the time-series plan "${run.name}", and what can be done.`,
    `App figures: ${expl.headline}`,
    f.weekly?.length && 'Weeks (demand / covered): ' + f.weekly.filter((w) => w.uncovered > 0).slice(0, n * 2).map((w) => `week of ${w.weekOf} ${num(w.demand)} / ${num(w.covered)}`).join('; ') + '.',
    f.forecast?.length && 'Statistical forecast (Base Version): ' + f.forecast.slice(0, n).map((x) => `${x.customer}: ${x.algorithm || 'no algorithm'}, ${x.timeSeriesProperty || 'no property'}${x.mapePct != null ? `, MAPE ${x.mapePct}%` : ''}`).join('; ') + '.',
    f.customersMostShort?.length && 'Customers most short: ' + f.customersMostShort.slice(0, n).map((c) => `${c.customer} ${num(c.uncovered)}`).join('; ') + '.',
    f.stockByLocation?.length && 'Stock by location: ' + f.stockByLocation.slice(0, n).map((l) => `${l.location}: safety stock ${num(l.safetyStock)}, lowest projected ${num(l.lowestProjected)}, ${l.weeksBelowSafety} wk below safety, receipts ${num(l.receipts)}`).join('; ') + '.',
  ].filter(Boolean).join('\n');
  for (const n of [5, 3, 2, 1]) { const q = build(n); if (message(q, ctx).length <= maxChars()) return q; }
  return build(1);
}

/**
 * Order request: the request line, then the order's IBP attributes that demand prioritization rules use (delivery
 * priority, sold-to, customer group, sales organization, channel, order type, net value), so the agent can say why the
 * order was served before or after others. Figures line: left out for typed questions (Flag T), like other app figures.
 */
function orderQuestion(expl, run) {
  const a = expl.facts?.order?.attributes;
  if (!a) return defaultQuestion(expl, run);
  const parts = [a.deliveryPriority != null && `delivery priority ${a.deliveryPriority}`, a.soldTo && `sold-to ${a.soldTo}`,
    a.customerGroup && `customer group ${a.customerGroup}`, a.salesOrg && `sales organization ${a.salesOrg}`,
    a.distributionChannel && `distribution channel ${a.distributionChannel}`, a.orderType && `order type ${a.orderType}`,
    a.netValue != null && `net value ${Number(a.netValue).toLocaleString('en-US')} ${a.currency || ''}`.trim()].filter(Boolean);
  return [defaultQuestion(expl, run), parts.length && `Order attributes in IBP (as demand prioritization uses them): ${parts.join(', ')}.`].filter(Boolean).join('\n');
}

/** forecast request: the request line, then the app's figures (weeks late / not covered, full resources); Flag T: request only */
function forecastQuestion(expl, run) {
  const f = expl.facts || {};
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const weeks = (f.weeksWithIssues || []).slice(0, 8).map((w) => `${w.weekOf} late ${num(w.late)}${w.notCovered > 0.5 ? ` not covered ${num(w.notCovered)}` : ''} of ${num(w.open)}`).join('; ');
  return [defaultQuestion(expl, run),
    `App figures: open forecast ${num(f.openForecast)}, on time ${num(f.onTime)}, late ${num(f.late)}, not covered ${num(f.notCovered)}.` + (weeks ? ` Weeks (forecast week): ${weeks}.` : ''),
    (f.fullResources || []).length && `Resources making it at full capacity before then: ${f.fullResources.slice(0, 3).map((r) => `${r.resource} (${r.weeks.length} weeks from ${r.weeks[0].weekOf})`).join('; ')}.`,
  ].filter(Boolean).join('\n');
}

/** the agent's briefing: what to do first, why, what to watch; the app's recommendations as the figures */
function briefingQuestion(expl) {
  const f = expl.facts || {}, c = f.counts || {};
  const who = f.role ? `the ${f.role} planner` : 'the planners';
  const lines = [`Write a short briefing for ${who} (4–6 sentences, no tables): what needs a decision today and in which order, why in planner terms, ` +
    'the expected effect of each action, then what to keep an eye on. Do not repeat figures the planner can see in IBP; focus on decisions and recommendations.'];
  if (f.recommendations?.length) lines.push(`Recommended actions (${c.open} open): ${f.recommendations.map((r, i) => `${i + 1}. [${r.severity}] ${r.action} (why: ${r.why}; effect: ${r.impact})`).join(' ')}`);
  else lines.push('No action is recommended right now.');
  if (f.watch?.length) lines.push(`To watch (${c.watch}): ${f.watch.map((w) => `[${w.severity}] ${w.title} (${w.detail})`).join('; ')}.`);
  return lines.join('\n');
}

/** demand plan request: the request line, then the app's figures from IBP's demand plan (Flag T: request only) */
function demandQuestion(expl, run) {
  const f = expl.facts || {};
  const num = (x) => Math.round(Number(x || 0)).toLocaleString('en-US');
  const sg = (x) => (x == null ? 'n/a' : `${x > 0 ? '+' : ''}${x}%`);
  const lines = [defaultQuestion(expl, run)];
  if (f.totals) {
    const t = f.totals;
    lines.push(`App figures (demand plan ${f.from} to ${f.to}, segment ${f.abcXyz}): consensus ${num(t.consensus)}, statistical forecast ${num(t.statistical)} (consensus ${sg(f.consensusVsStatisticalPct)}), ` +
      `sales input ${num(t.sales)} (${sg(f.salesVsStatisticalPct)}), marketing input ${num(t.marketing)} (${sg(f.marketingVsStatisticalPct)}), planner adjustments ${num(t.adjustment)}, final demand plan ${num(t.finalPlan)}, ` +
      `supply input (CONSENSUSDEMAND) ${num(t.supplyInput)}; MAPE ${f.accuracy?.mapePct ?? 'n/a'}%, bias ${f.accuracy?.bias ?? 'n/a'}` +
      `${f.outlierCorrectionVsActualsPct != null ? `; outlier-corrected history ${sg(f.outlierCorrectionVsActualsPct)} vs actuals` : ''}.`);
  } else if (f.kpis) {
    const k = f.kpis;
    lines.push(`App figures (demand plan ${f.from} to ${f.to}): ${k.products} products, consensus ${num(k.consensus)}, statistical forecast ${num(k.statistical)}, final demand plan ${num(k.finalPlan)}, ` +
      `planner adjustments ${num(k.adjustment)}, average MAPE ${k.avgMape ?? 'n/a'}%, ${k.biased} product(s) with notable bias; ABC/XYZ segments ${Object.entries(k.segments || {}).map(([s, c]) => `${s} ${c}`).join(', ')}.`);
    if (f.largestConsensusVsStatistical?.length) lines.push(`Largest consensus vs statistical: ${f.largestConsensusVsStatistical.map((p) => `${p.product} (${p.abcXyz}) ${sg(p.pct)}`).join('; ')}.`);
    if (f.highestMape?.length) lines.push(`Highest MAPE: ${f.highestMape.map((p) => `${p.product} (${p.abcXyz}) ${p.mapePct}%`).join('; ')}.`);
    const ex = exceptionsLine(f, 4);
    if (ex) lines.push(ex);
  }
  return lines.join('\n');
}

/** what a typed question is about, in words, e.g. "sales order 249983" or "product HU-IVI-15 for customer 0003000050" */
function aboutText(expl) {
  const id = String(expl.subjectId || '');
  if (expl.subjectType === 'ORDER') return `sales order ${id.replace(/^0+/, '')}`;
  if (expl.subjectType === 'COVERAGE') { const [p, c] = id.split(' / '); return `product ${p}${c ? ` for customer ${c}` : ''}`; }
  if (expl.subjectType === 'CAPACITY') return `resource ${id}`;
  if (expl.subjectType === 'DEMAND') return id === 'all products' ? 'the demand plan' : `the demand plan of product ${id}`;
  if (expl.subjectType === 'FORECAST') { const [p, l] = id.split(' @ '); return `the forecast of product ${p} at location ${l}`; }
  if (expl.subjectType === 'SHORTAGE') return `component ${id}`;
  return null; // the run
}

/**
 * A typed question replaces the request line of the subject's message; what the question is about and the app's
 * figures for it stay, so the agent knows which order / product "this" is. Trailing lines go first when it is too long.
 */
function withQuestion(question, built, expl, ctx, generic, sendFigures = SEND_APP_FIGURES) {
  const about = aboutText(expl);
  const figures = !sendFigures ? [] : generic ? [expl.headline && `App figures: ${expl.headline}`, ...built.split('\n').slice(1)] : built.split('\n').slice(1);
  const lines = [question, about && `About: ${about}`, ...figures].filter(Boolean);
  while (lines.length > 1 && message(lines.join('\n'), ctx).length > maxChars()) lines.pop();
  return lines.join('\n');
}

// questions about the statistical forecast: how / why IBP chose the algorithm or the time-series property
const FORECAST_QUESTION = /forecast|algorithm|algo\b|propert|croston|smoothing|intermittent|seasonal|\bmape\b|best.?fit/i;

/**
 * IBP forecast facts for a forecast question on a product (time-series run, Demand not covered): the algorithm, property
 * and MAPE IBP stored, and the pattern of the weekly sales history behind them (see ibp-timeseries forecastHistory).
 * Sent with the IBP context, independent of SEND_APP_FIGURES (IBP data and figures computed from it, not app results).
 * Lines are dropped from the end while context + question do not fit; null when not a forecast question or nothing read.
 */
async function forecastContext(expl, question, run, ctx) {
  if (run?.plan_type !== 'TS' || expl.subjectType !== 'COVERAGE' || !FORECAST_QUESTION.test(question || '')) return null;
  const [product, customer] = String(expl.subjectId || '').split(' / ');
  const profiles = expl.facts?.forecast || [];
  const customers = customer ? [customer] : profiles.map((x) => x.customer).filter(Boolean).slice(0, 2);
  let hist;
  try {
    hist = await require('./ibp-timeseries').forecastHistory(run.planning_area, product, customers);
  } catch (e) {
    LOG.warn(`Forecast history for ${product} not read:`, e.message);
    return null;
  }
  const n2 = (x) => (x == null ? 'n/a' : Number(x).toFixed(2));
  const lines = hist.slice(0, 2).map((h) => {
    const p = profiles.find((x) => x.customer === h.customer);
    const ibp = p ? ` IBP: algorithm ${p.algorithm || 'not set'}, property ${p.timeSeriesProperty || 'not set'}${p.mapePct != null ? `, MAPE ${p.mapePct}%` : ''}.` : '';
    if (!h.salesWeeks) return `${product} / ${h.customer}:${ibp} No sales in the last 156 weeks (new or inactive).`;
    return `${product} / ${h.customer}:${ibp} History ${h.weeks} wk from ${h.from}, ${h.salesWeeks} with sales (${h.zeroPct}% without); ` +
      `ADI ${n2(h.adi)} wk; CV² ${n2(h.cv2)}; trend ${h.trendPctPerYear >= 0 ? '+' : ''}${h.trendPctPerYear}%/yr; ` +
      `same weeks last year ${h.yearMatch == null ? 'n/a (under 2 years)' : n2(h.yearMatch)}; ` +
      `${h.outlierWeeks == null ? '' : `${h.outlierWeeks} wk outlier-corrected; `}ex-post MAPE ${h.expostMapePct == null ? 'n/a' : `${h.expostMapePct}%`}; ` +
      `last 8 wk ${h.last.join(' ')}.`;
  });
  if (!lines.length) return null;
  const head = 'Forecast history from IBP (weekly ACTUALSQTY, 156 weeks before this week; ADI = average weeks between sales, ' +
    'CV² = variability of weeks with sales; common rule, not SBPDEMO\'s cut-offs: ADI ≥ 1.32 intermittent, CV² ≥ 0.49 erratic/lumpy):';
  const room = maxChars() - message(question, ctx).length - 120; // keep room for the question and its About line
  while (lines.length && [head, ...lines].join('\n').length + 1 > room) lines.pop();
  return lines.length ? [head, ...lines].join('\n') : null;
}

/**
 * The agent message of an explanation: { q (request or question with the app's figures), ctx (IBP context) }; the
 * same for a blocking answer (narrate) and a streamed one (agent-stream.js).
 */
async function prepare(expl, question, run, flag = 'B', range = null) {
  let ctx = ibpContext(run, expl.scenario, range);
  const fc = agentConfigured() ? await forecastContext(expl, question, run, ctx) : null;
  if (fc) ctx = `${ctx}\n${fc}`;
  const builder = run?.plan_type === 'TS' && expl.subjectType === 'RUN' ? tsRunQuestion
    : expl.subjectType === 'COVERAGE' && run ? coverageQuestion
    : run?.version_id && expl.subjectType === 'RUN' ? runSummaryQuestion
    : run && expl.subjectType === 'CAPACITY' ? capacityQuestion
    : expl.subjectType === 'ORDER' ? orderQuestion
    : expl.subjectType === 'FORECAST' ? forecastQuestion
    : expl.subjectType === 'DEMAND' ? demandQuestion
    : expl.subjectType === 'BRIEFING' ? briefingQuestion : null;
  const full = builder ? builder(expl, run, ctx) : defaultQuestion(expl, run);
  // typed questions (Flag T) never carry app figures: the question, what it is about and the IBP context only
  const sendFigures = SEND_APP_FIGURES && flag !== 'T';
  const built = sendFigures ? full : full.split('\n')[0]; // without app figures: the request line only
  const q = question ? withQuestion(question, built, expl, ctx, !builder || builder === orderQuestion || builder === forecastQuestion || builder === demandQuestion, sendFigures) : built;
  return { q, ctx };
}

async function narrate(expl, question, run, flag = 'B', range = null) {
  const { q, ctx } = await prepare(expl, question, run, flag, range);
  if (!agentConfigured()) return { narrative: template(expl), generatedBy: 'template (agent not configured)' };
  try {
    const { content } = await chat(q, ctx, agentUser(), flag);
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
    DEMAND: expl.subjectId === 'all products'
      ? 'Summarise the exceptions of the demand plan for a demand planner: the most severe ones (forecast accuracy, bias, consensus vs statistical forecast, missing forecasts, demand not covered), why they occur and what to do, by ABC/XYZ segment; then how consensus demand compares with the statistical forecast.'
      : `Explain the demand plan of product ${expl.subjectId} for a demand planner: how consensus demand compares with the statistical forecast, sales and marketing inputs and the planner's adjustments, the forecast accuracy and bias, and what to review.`,
    FORECAST: `Why is the forecast of ${String(expl.subjectId).replace(' @ ', ' at location ')} confirmed late or not covered in ${run?.version_name || run?.version_id || 'this run'}, and what can I do?`,
    CAPACITY: `Why is ${expl.subjectId} overloaded?`,
    BRIEFING: 'Brief the planner: what needs a decision today, why, and what to watch.',
    RUN: `Why did planning scenario ${expl.subjectId} produce this result compared with baseline?`,
  }[expl.subjectType] || 'Explain this planning result.';
}

module.exports = { ibpContext, narrate, prepare, message, template, agentConfigured, agentDestination, agentPath, maxChars, agentUser, chat, sendMessage, sendMessageStream };
