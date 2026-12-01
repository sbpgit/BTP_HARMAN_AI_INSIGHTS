'use strict';
const cds = require('@sap/cds');
const repo = require('./lib/repo');
const { RootCauseEngine } = require('./lib/rootcause');
const { narrate, prepare, message, template, agentConfigured, agentDestination, maxChars, agentUser, sendMessage } = require('./lib/narrator');
const agentStream = require('./lib/agent-stream');
const ibp = require('./lib/ibp-connector');
const ibpTs = require('./lib/ibp-timeseries');
const { syncNames } = require('./lib/ibp-names');
const ibpDemand = require('./lib/ibp-demand');
const whatIf = require('./lib/ibp-whatif');
const exceptions = require('./lib/exceptions');
const { excludedProduct, excludedResource } = require('./lib/products');
const wsp = require('./lib/workspace');
const valuation = require('./lib/valuation');
const deployment = require('./lib/ibp-deployment');
const recommend = require('./lib/recommendations');
const supplyChecks = require('./lib/ibp-supply-checks');
const roles = require('./lib/roles');
const forecast = require('./lib/forecast');
const supplyActions = require('./lib/supply-actions');
const weekly = require('./lib/weekly-bias');
const modelRecs = require('./lib/model-recommendations');
const cleansing = require('./lib/cleansing');
const changes = require('./lib/changes');

module.exports = class ExplainService extends cds.ApplicationService {
  init() {
    // the date range selected in the app (fromDate / toDate, inclusive), or null: lists, KPIs and explanations are limited to it
    // + product / location filter (fProduct / fLocation: one or more, comma-separated), with or without dates; null: no filter
    const listOf = (s) => { const a = [...new Set(String(s || '').split(',').map((x) => x.trim()).filter(Boolean))]; return a.length ? a : null; };
    const rangeOf = (d) => {
      const dated = Boolean(d?.fromDate && d?.toDate);
      const f = { from: dated ? String(d.fromDate).slice(0, 10) : null, to: dated ? String(d.toDate).slice(0, 10) : null,
        product: listOf(d?.fProduct), location: listOf(d?.fLocation) };
      return dated || f.product || f.location ? f : null;
    };
    const engine = (range = null) => new RootCauseEngine(repo(range));   // per request: fresh master-data cache
    /**
     * DB work in its own short transaction, committed before the agent is called: otherwise the request
     * transaction holds a DB connection for the whole agent call (SQLite has one, so every other request waits).
     */
    const own = (req, fn) => cds.tx({ user: req.user, tenant: req.tenant, locale: req.locale }, fn);

    // Flag for the agent: B = started by a click (default), T = a question the user typed and sent with Explain
    const flagOf = (f, dflt) => (f === 'B' || f === 'T' ? f : dflt);
    const finish = async (req, expl, { narrateIt = true, question, flag = 'B', runInfo = null } = {}) => {
      const range = rangeOf(req.data);
      // the run's IBP identifiers (planning area, version, simulation) tell the agent where to look; runInfo: given
      // directly when the subject is not a stored run (the demand plan)
      const run = narrateIt ? runInfo || await own(req, () => repo().scenario(expl.scenario)) : null;
      const explanationId = cds.utils.uuid();
      // the page asked for a streamed answer (header X-Agent-Stream: 1): the analysis now, the agent's answer through
      // /odata/v4/agent-stream/<streamId> while it is written (agent-stream.js)
      const streamed = narrateIt && agentConfigured() && /^(1|true)$/i.test(String(req.headers?.['x-agent-stream'] || ''));
      let streamId = null;
      if (streamed) {
        const { q, ctx } = await prepare(expl, question, run, flag, range);
        streamId = agentStream.prepareStream({ text: message(q, ctx), userName: agentUser(), flag, user: req.user?.id, explanationId, fallback: template(expl) });
      }
      const { narrative, generatedBy } = streamed ? { narrative: null, generatedBy: `Agent (${agentDestination()}, streaming)` }
        : narrateIt ? await narrate(expl, question, run, flag, range)
          : { narrative: null, generatedBy: 'engine only' };
      await own(req, () => repo().saveExplanation({
        ID: explanationId, scenario: expl.scenario, subject_type: expl.subjectType, subject_id: expl.subjectId,
        question: question || null, headline: expl.headline, narrative, facts: JSON.stringify(expl.facts),
        generated_by: generatedBy,
      }));
      return { explanationId, ...expl, narrative, facts: JSON.stringify(expl.facts), generatedBy, streamId };
    };

    const guard = (fn) => async (req) => {
      try {
        return await fn(req);
      } catch (e) {
        if (e.code === 404) return req.reject(404, e.message);
        throw e;
      }
    };
    const want = (v) => v !== false && v !== 'false';

    this.on('explainOrder', guard(async (req) => {
      const { scenario = 'BASE', orderId, narrate: nar } = req.data;
      return finish(req, await own(req, () => engine().explainOrder(scenario, normaliseOrder(orderId))), { narrateIt: want(nar) });
    }));

    this.on('explainShortage', guard(async (req) => {
      const { scenario = 'BASE', product, location, narrate: nar } = req.data;
      return finish(req, await own(req, () => engine().explainShortage(scenario, product, location)), { narrateIt: want(nar) });
    }));

    this.on('explainCapacity', guard(async (req) => {
      const { scenario = 'BASE', resource, narrate: nar } = req.data;
      return finish(req, await own(req, () => engine(rangeOf(req.data)).explainCapacity(scenario, resource)), { narrateIt: want(nar) });
    }));

    this.on('explainRun', guard(async (req) => {
      const { scenario = 'BASE', baseline = 'BASE', narrate: nar } = req.data;
      const eng = engine(rangeOf(req.data));
      return finish(req, await own(req, async () => {
        const expl = (await repo().scenario(scenario))?.plan_type === 'TS' ? await eng.explainTsRun(scenario, baseline) : await eng.explainRun(scenario, baseline);
        const ex = await exceptions.runExceptions(scenario, rangeOf(req.data)).catch(() => []);
        expl.facts = { ...expl.facts, exceptions: { total: ex.length, high: ex.filter((e) => e.severity === 'high').length,
          top: ex.slice(0, 8).map((e) => ({ severity: e.severity, type: e.type, title: e.title, detail: e.detail, actions: e.actions.map((a) => a.label) })) } };
        return expl;
      }), { narrateIt: want(nar) });
    }));

    /** what-if (order-based): IBP's answer (HTTP error with its message) as a 502 with that message */
    const ibpCall = (fn) => guard(async (req) => {
      try { return await fn(req); } catch (e) {
        if (e.code && Number(e.code) < 500) throw e; // the app's own refusals (400, 403, 404, 409) as they are
        const r = e.response || e.cause?.response; // the Cloud SDK throws the HTTP error itself, other clients wrap it
        const text = r && (r.data?.error?.message?.value || r.data?.error?.message || (typeof r.data === 'string' ? r.data.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''));
        cds.log('ibp').error(`IBP call failed${e.step ? ` (${e.step})` : ''}: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 2000)}` : e.stack}`);
        return req.reject(502, `IBP${e.step ? ` (${e.step})` : ''}: ${r ? `HTTP ${r.status} ${String(text || '').slice(0, 300)}` : e.message}`);
      }
    });
    const userOf = (req) => req.user?.id || 'anonymous';
    this.on('applyCapacity', ibpCall(async (req) => {
      const { planningArea, resource, weeks, version } = req.data;
      return JSON.stringify(await whatIf.applyCapacity(planningArea, resource, JSON.parse(weeks || '[]'), userOf(req), version || null));
    }));
    this.on('undoCapacity', ibpCall(async (req) => {
      // undo belongs to the planner type of the change: demand plan → demand planner, capacity → supply planner
      const c = await cds.tx((tx) => tx.run(SELECT.one.from(cds.entities('hx.ibp.explain').WhatIfChanges).columns('kind').where({ ID: req.data.id })));
      const planner = ['ADJUST_DEMAND', 'CLEANSE_HISTORY', 'PROMO_OUTLIER'].includes(c?.kind) ? 'demand' : 'supply';
      if (c && !roles.canAct(req.user, planner)) return req.reject(403, `Only a ${planner} planner (or Admin) can undo this change`);
      return JSON.stringify(await whatIf.undoCapacity(req.data.id, userOf(req)));
    }));
    this.on('whoami', (req) => JSON.stringify({ ...roles.whoami(req.user), writeBack: whatIf.mode() }));
    /** the planner types that may decide on an exception: those whose lists show its type (exceptions.js roles) */
    const plannersFor = async (scope, key) => {
      const type = String(key).split('|')[0];
      if (String(scope).startsWith('DP:')) return ['demand', ...(exceptions.demandForRole([{ type }], 'supply').length ? ['supply'] : [])];
      const sc = await cds.tx(() => repo().scenario(scope));
      const ts = sc?.plan_type === 'TS';
      return Object.entries(exceptions.ROLE_TYPES).filter(([, v]) => (v[ts ? 'TS' : 'OBP'] || []).includes(type)).map(([p]) => p);
    };
    this.on('runWhatIfPlan', ibpCall(async (req) => {
      const { planningArea: pa, changeId, version: chosen } = req.data;
      const W = cds.entities('hx.ibp.explain');
      const change = changeId ? await cds.tx((tx) => tx.run(SELECT.one.from(W.WhatIfChanges).where({ ID: changeId }))) : null;
      const version = whatIf.whatIfVersion(pa, change?.version || chosen || null);
      const vers = await whatIf.step('planning versions', ibp.ibpVersions({ planningArea: pa }));
      const target = vers.find((v) => v.versionId === version), base = vers.find((v) => v.versionId === '__BASELINE');
      if (!target || !base) return req.reject(400, `Versions not found in IBP (${!target ? version : 'Base Version'})`);
      let params = null; // the Base Version's latest run: its settings for the what-if run
      const baseRun = await whatIf.step('Base Version run settings', ibp.lastPlanningRun(pa, base.simulationVersionId, (p) => { const ok = ibp.jobs.isRunFor(p, pa, base.simulationVersionId); if (ok) params = p; return ok; }));
      if (!params) return req.reject(400, 'No planning run of the Base Version found to take its settings from');
      // the products that load the changed resource in the stored run of the version (none known: all products)
      const scenario = ibp.runs.obpScenarioId(pa, version);
      const products = change?.resource ? [...new Set((await cds.tx((tx) => tx.run(SELECT.distinct.from(W.CapacityDrivers).columns('product')
        .where({ scenario, resource: change.resource })))).map((x) => x.product).filter((x) => x && !excludedProduct(x)))].sort() : [];
      // the run as it is now, to compare the new run with (the version's stored run is replaced when the new run is loaded)
      const snapshot = await whatIf.snapshotRun(scenario, change ? `the what-if on ${change.resource}` : 'the what-if').catch((e) => { cds.log('ibp').warn(`no snapshot of ${scenario}: ${e.message}`); return null; });
      const r = await whatIf.runPlan(pa, { version, baseParams: params, simulationVersion: target.simulationVersionId, jobUser: baseRun?.createdBy, products });
      if (r.started && changeId) await cds.tx((tx) => tx.run(UPDATE(W.WhatIfChanges).set({ job_name: r.jobName, job_count: r.jobCount, snapshot }).where({ ID: changeId })));
      return JSON.stringify({ ...r, scenario, products, snapshot });
    }));
    this.on('removeKeptRun', guard(async (req) => {
      const { scenario } = req.data;
      if (!/_BEFORE$/.test(scenario || '')) return req.reject(400, 'Only runs kept before a what-if (…_BEFORE) can be removed');
      const E = cds.entities('hx.ibp.explain');
      if (!(await cds.tx((tx) => tx.run(SELECT.one.from(E.Scenarios).columns('ID').where({ ID: scenario }))))) return req.reject(404, `Run ${scenario} not found`);
      await ibp.runs.deleteRun(scenario);
      await cds.tx((tx) => tx.run(UPDATE(E.WhatIfChanges).set({ snapshot: null }).where({ snapshot: scenario })));
      return JSON.stringify({ removed: scenario });
    }));
    /**
     * The exceptions of a run as the planner sees them: the app's findings, for an order-based version also the
     * deployment check (days of supply, live from IBP), valued (valuation.js), with what planners did with them
     * (ExceptionStatus), most severe and most valuable first.
     */
    const statusOf = async (scope) => Object.fromEntries((await cds.tx((tx) => tx.run(SELECT.from(cds.entities('hx.ibp.explain').ExceptionStatus).where({ scope }))))
      .map((r) => [r.ekey, r]));
    const finishList = async (list, scope) => {
      const [p, st] = await Promise.all([valuation.prices(ibpGet).catch(() => ({ currency: null, prices: {} })), statusOf(scope)]);
      return exceptions.rankByValue(valuation.valueExceptions(list, p)).map((e) => {
        const x = st[e.key];
        return { ...e, scope, status: x?.status || 'OPEN', statusNote: x?.note || null, statusBy: x?.modifiedBy || null, statusAt: x?.modifiedAt || null, changeId: x?.change_id || null };
      });
    };
    const counts = (list) => ({ found: list.length, open: list.filter((e) => e.status === 'OPEN').length, approved: list.filter((e) => e.status === 'APPROVED').length,
      written: list.filter((e) => e.status === 'WRITTEN').length, dismissed: list.filter((e) => e.status === 'DISMISSED').length,
      valueOpen: list.filter((e) => e.status === 'OPEN' && e.value != null).reduce((t, e) => t + e.value, 0), currency: list.find((e) => e.currency)?.currency || null });
    /** IBP's own reason for a refused read (e.g. "You exceeded the 90% HANA CPU usage limit"), else the error */
    const ibpReason = (e) => { const r = e.response || e.cause?.response; return String(r?.data?.error?.message?.value || r?.data?.error?.message || e.message).slice(0, 200); };
    /**
     * A time-series run's supply actions (supply-actions.js), added to its exceptions: per full resource the capacity
     * plan (the overload of the reference run built ahead or in extra shifts) and the products made on it; per excess
     * the causes (the demand plan's measured bias, the minimum lot size)
     */
    const tsActions = async (sc, list) => {
      const E = cds.entities('hx.ibp.explain');
      const cap = list.filter((e) => e.type === 'CAPACITY');
      if (cap.length) {
        const runs = await cds.tx((tx) => tx.run(SELECT.from(E.Scenarios).columns('ID', 'name', 'scenario_name', 'baseline').where({ planning_area: sc.planning_area, plan_type: 'TS' })));
        const ref = runs.find((r) => r.baseline === r.ID) || sc; // the reference (infinite) run: the load that does not fit
        const lim = { maxWeeks: 12, maxShiftsPerWeek: 4, aheadWeeks: 4, ...(cds.env.requires?.ibp?.capacityProposal || {}) };
        const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // this week's Monday
        // which full resources make which products, and their time per unit (seconds) on each
        const fullRes = cap.map((e) => e.object);
        const rates = await cds.tx((tx) => tx.run(SELECT.from(E.CapacityDrivers).columns('resource', 'product', 'max(seconds_per_unit) as s')
          .where({ scenario: sc.ID, resource: { in: fullRes } }).groupBy('resource', 'product')));
        const from = d.toISOString().slice(0, 10);
        for (const e of cap) {
          const secs = Object.fromEntries(rates.filter((r) => r.resource === e.object && r.product && Number(r.s) > 0).map((r) => [r.product, Number(r.s)]));
          const prods = Object.keys(secs);
          // the capacity this resource needs for the demand the run does not cover (not the reference run's overload: the
          // finite run places much of that elsewhere; the demand lost is what more capacity has to bring back)
          const [own, unc] = await cds.tx((tx) => Promise.all([
            tx.run(SELECT.from(E.CapacityLoad).where({ scenario: sc.ID, resource: e.object })),
            prods.length ? tx.run(SELECT.from(E.DemandCoverage).columns('week_date', 'product', 'sum(uncovered_qty) as qty')
              .where({ scenario: sc.ID, product: { in: prods }, uncovered_qty: { '>': 0 } }).groupBy('week_date', 'product')) : []]));
          const plan = supplyActions.demandCapacityPlan(own, unc, secs, { ...lim, from });
          if (plan) {
            // the same products made on other full resources: more capacity here alone may not bring the demand back
            const also = [...new Set(rates.filter((r) => r.resource !== e.object && plan.products.includes(r.product) && Number(r.s) > 0).map((r) => r.resource))];
            e.capPlan = { ...plan, alsoLimited: also, refName: ref.scenario_name || ref.name || ref.ID };
          }
          e.madeHere = prods;
        }
      }
      const excess = list.filter((e) => e.type === 'EXCESS');
      if (excess.length) {
        const plan = await ibpDemand.demandPlan(sc.planning_area, null, ibpGet).catch(() => null); // cached
        const underOver = cds.env.requires?.ibp?.demandPlanning?.exceptions?.underOverPct ?? 10;
        for (const e of excess) {
          const p = plan?.products.find((x) => x.product === e.product);
          e.causes = supplyActions.excessCauses(e, p ? exceptions.forecastBias(p, plan.thisMonth) : null, underOver);
        }
      }
    };
    const runList = async (scenario, range) => {
      const sc = await cds.tx(() => repo().scenario(scenario));
      const found = await cds.tx(() => exceptions.runExceptions(scenario, range));
      // what could not be checked: the recommendations are then incomplete, and the page says so
      const warnings = [];
      if (sc && sc.load_version === 0) warnings.push(`${sc.version_name || sc.name || scenario} was loaded from IBP incompletely (IBP did not answer every request, e.g. capacity or stock); reload it from IBP`);
      let dos = [];
      if (sc && sc.plan_type !== 'TS' && sc.version_id) { // deployment: days of supply of the run's version
        const E = cds.entities('hx.ibp.explain');
        const finished = new Set((await cds.tx((tx) => Promise.all([tx.run(SELECT.distinct.from(E.OrderFulfillment).columns('product').where({ scenario })),
          tx.run(SELECT.distinct.from(E.ForecastFulfillment).columns('product').where({ scenario }))]))).flat().map((x) => x.product));
        const late = found.filter((e) => e.type === 'FORECAST');
        dos = await deployment.daysOfSupply(sc.planning_area, sc.version_id, ibpGet)
          .then((d) => [...deployment.dosExceptions(d, range, finished), ...deployment.deploymentChecks(d, late, range, finished)])
          .catch((e) => { cds.log('ibp').warn(`days of supply not read for ${scenario}: ${e.message}`); warnings.push(`days of supply not read from IBP (${ibpReason(e)})`); return []; });
      }
      let ts = [];
      if (sc && sc.plan_type === 'TS') { // time series: excess stock and missing production lead times (live from IBP)
        const E = cds.entities('hx.ibp.explain');
        const made = await cds.tx((tx) => tx.run(SELECT.distinct.from(E.CapacityDrivers).columns('product', 'location').where({ scenario })));
        ts = await supplyChecks.supplyChecks(sc.planning_area, ibpGet, range, made.filter((x) => x.product && x.location))
          .catch((e) => { cds.log('ibp').warn(`supply checks not read for ${scenario}: ${e.message}`); warnings.push(`inventory and lead times not read from IBP (${ibpReason(e)})`); return []; });
        // IBP's own alerts of this run (alert key figures in the run's scenario)
        ts.push(...await supplyChecks.runAlerts(sc.planning_area, sc.simulation || null, ibpGet, range)
          .catch((e) => { cds.log('ibp').warn(`IBP alerts not read for ${scenario}: ${e.message}`); warnings.push(`IBP alerts not read (${ibpReason(e)})`); return []; }));
      }
      if (sc && sc.plan_type === 'TS') { // the supply agent's actions: capacity (build ahead, shifts) and why stock is in excess
        await tsActions(sc, [...found, ...ts]).catch((e) => { cds.log('ibp').warn(`supply actions not worked out for ${scenario}: ${e.message}`); warnings.push(`capacity and excess actions not worked out (${e.message})`); });
      }
      if (sc && sc.plan_type === 'TS') { // orders above plan on a resource at full capacity: the supply planner hands over
        const full = found.filter((e) => e.type === 'CAPACITY' && e.madeHere?.length);
        const plan = full.length ? await ibpDemand.demandPlan(sc.planning_area, null, ibpGet).catch(() => null) : null;
        const above = plan ? exceptions.demandExceptions(plan).filter((e) => e.type === 'ORDERS_ABOVE') : [];
        for (const e of full) for (const o of above.filter((x) => e.madeHere.includes(x.product) && (!range?.product || [].concat(range.product).includes(x.product)))) {
          ts.push({ type: 'ORDERS_FULL', key: `ORDERS_FULL|${o.product}@${e.object}`, object: `${o.product} on ${e.object}`, product: o.product, resource: e.object,
            location: e.location, severity: o.severity, impact: o.impact, unit: 'units', valueItems: o.valueItems, months: o.months,
            title: `${o.product}: orders above plan, made on ${e.object} which is full`,
            detail: `${o.detail}; ${e.object} is at full capacity (${e.title.replace(/^\S+ at /, '')}), so the extra orders cannot be produced without more capacity or a decision on priorities`,
            actions: [{ kind: 'HANDOVER', label: `Hand over to the demand planner: agree which orders ${e.object} can serve` }, { kind: 'EXPLAIN', label: 'What the orders need on the resource' }] });
        }
      }
      const cat = (e) => ({ ...e, category: e.category || exceptions.CATEGORY[e.type] || null });
      return { sc, warnings, list: await finishList([...found, ...dos, ...ts].map(cat), scenario) };
    };
    this.on('runExceptions', guard(async (req) => {
      const { scenario, role } = req.data;
      const { sc, list } = await runList(scenario, rangeOf(req.data));
      const mine = exceptions.forRole(list, role || null, sc?.plan_type === 'TS');
      return JSON.stringify({ total: list.length, role: role || null, counts: counts(mine), exceptions: mine });
    }));
    /**
     * The agent's recommendations for what is shown (view run: a stored run; demand: the demand plan of a time-series
     * area), for the planner role and the filters: actions with why and impact, the exceptions they clear, and the
     * exceptions to watch (recommendations.js).
     */
    /** a run's capacity proposals (what-if of each full work center) and the products made on them, for recommend.forRun */
    const capacityProposals = async (req, scenario, list, range) => {
      const E = cds.entities('hx.ibp.explain'), proposals = {}, madeOn = {};
      for (const e of list.filter((x) => x.type === 'CAPACITY' && x.actions?.some((a) => a.kind === 'WHATIF'))) { // all roles: covered-by notes
        const ex = await own(req, () => engine(range).explainCapacity(scenario, e.object)).catch(() => null);
        if (ex?.facts?.proposedAction) proposals[e.object] = ex.facts.proposedAction;
        madeOn[e.object] = (await cds.tx((tx) => tx.run(SELECT.distinct.from(E.CapacityDrivers).columns('product')
          .where`scenario = ${scenario} and resource = ${e.object} and seconds_per_unit > 0 and (component = product or component is null)`))).map((x) => x.product);
      }
      return { proposals, madeOn };
    };
    const computeBriefing = async (req) => {
      const { view, scenario, planningArea, role } = req.data, range = rangeOf(req.data);
      if (view === 'demand') {
        const { run, list: raw } = await demandExceptionsOf(planningArea, range, scenario || null);
        const list = await finishList(raw, `DP:${planningArea}`);
        const plan = await ibpDemand.demandPlan(planningArea, range, ibpGet).catch(() => null); // cached: its read errors
        const warnings = plan?.readErrors?.length ? [`not read from IBP: ${plan.readErrors.join(', ')}`] : [];
        return { view, planningArea, role: role || null, total: list.length, warnings, run: run ? { ID: run.ID, name: run.name } : null, ...recommend.forDemand({ mine: exceptions.demandForRole(list, role || null) }) };
      }
      const { sc, list, warnings } = await runList(scenario, range);
      const mine = exceptions.forRole(list, role || null, sc?.plan_type === 'TS');
      const { proposals, madeOn } = await capacityProposals(req, scenario, list, range);
      return { view: 'run', scenario, planningArea: sc?.planning_area, role: role || null, total: list.length, warnings, ...recommend.forRun({ list, mine, role: role || null, proposals, madeOn }) };
    };
    /**
     * The briefing kept for BRIEF_SECONDS (30) per view, run / area, role and filters: opening a workspace asks for it
     * several times at once (the area counts, the lists, the agent's briefing), which then share one computation, the
     * one still running included. Every action that changes plans or decisions clears it (CHANGES).
     */
    const BRIEF_SECONDS = 30, briefs = new Map();
    const CHANGES = ['applyCapacity', 'undoCapacity', 'runWhatIfPlan', 'removeKeptRun', 'applyDemand', 'setExceptionStatus', 'setAutoApprove',
      'adoptModels', 'applyCleansing', 'ingestPlanRun', 'syncOrdersFromIBP', 'syncTimeSeriesFromIBP', 'syncFromIBP'];
    this.before(CHANGES, () => briefs.clear());
    this.after(CHANGES, () => briefs.clear()); // also what was computed while the change ran
    const briefingOf = (req) => {
      const { view, scenario, planningArea, role } = req.data;
      const key = JSON.stringify([view, scenario || null, planningArea || null, role || null, rangeOf(req.data)]);
      const hit = briefs.get(key);
      if (hit && Date.now() - hit.at < BRIEF_SECONDS * 1000) return hit.p;
      for (const [k, v] of briefs) if (Date.now() - v.at >= BRIEF_SECONDS * 1000) briefs.delete(k); // expired ones
      const p = computeBriefing(req);
      briefs.set(key, { at: Date.now(), p });
      p.catch(() => { if (briefs.get(key)?.p === p) briefs.delete(key); }); // a failure is not kept
      return p;
    };
    this.on('briefing', guard(async (req) => JSON.stringify(await briefingOf(req))));
    /** the agent's briefing on the recommendations (streamed like the other answers) */
    this.on('explainBriefing', guard(async (req) => {
      const b = await briefingOf(req);
      const who = b.role ? `${b.role} planner` : 'planners';
      const top = b.recommendations.filter((r) => r.status === 'OPEN').slice(0, 5);
      const expl = {
        subjectType: 'BRIEFING', subjectId: b.view === 'demand' ? `${b.planningArea} demand plan` : b.scenario,
        scenario: b.view === 'demand' ? `${b.planningArea} demand plan` : b.scenario,
        headline: `${b.counts.open} proposed action(s) for the ${who}; ${b.counts.watch} item(s) on the watchlist.`,
        rootCauses: [], recommendations: top.map((r) => ({ lever: r.title, detail: r.why, quantifiedBenefit: r.impact.text, feasibility: null })),
        facts: { view: b.view, role: b.role, counts: b.counts,
          recommendations: top.map((r) => ({ kind: r.kind, severity: r.severity, action: r.title, why: r.why, impact: r.impact.text,
            ...(r.where ? { where: r.where.top.map((x) => `${x.customer ? `customer ${x.customer}` : 'all customers'}${x.location ? ` at location ${x.location}` : ''} (${x.share}%)`).join(', ') } : {}) })),
          watch: b.watch.filter((e) => e.status === 'OPEN').slice(0, 6).map((e) => ({ severity: e.severity, title: e.title, detail: e.detail })) },
      };
      return finish(req, expl, { runInfo: b.view === 'demand' ? { planning_area: b.planningArea, version_id: '__BASELINE', version_name: 'demand plan', plan_type: 'DP' } : null });
    }));
    /** what a planner did with an exception: APPROVED (proposal accepted), WRITTEN (written back), DISMISSED, OPEN (reopened) */
    this.on('setExceptionStatus', guard(async (req) => {
      const { scope, key, status, note, changeId, title, value, currency } = req.data;
      if (!['OPEN', 'APPROVED', 'WRITTEN', 'DISMISSED'].includes(status)) return req.reject(400, `Unknown status ${status}`);
      if (!scope || !key) return req.reject(400, 'scope and key are needed');
      const allowed = await plannersFor(scope, key);
      if (!roles.isAdmin(req.user) && !allowed.some((p) => roles.canAct(req.user, p))) {
        return req.reject(403, `Only a ${allowed.join(' or ') || 'responsible'} planner (or Admin) can decide on this item`);
      }
      const E = cds.entities('hx.ibp.explain');
      await own(req, async (tx) => { // as the planner (managed: createdBy / modifiedBy)
        await tx.run(DELETE.from(E.ExceptionStatus).where({ scope, ekey: key }));
        await tx.run(INSERT.into(E.ExceptionStatus).entries({ scope, ekey: key, status, note: note ? String(note).slice(0, 500) : null, change_id: changeId || null,
          title: title ? String(title).slice(0, 200) : null, value: value ?? null, currency: currency || null }));
      });
      return JSON.stringify({ scope, key, status });
    }));
    /** the write-back log: changes written to IBP and planners' decisions on exceptions, newest first */
    const writeBackLog = async (limit = 40) => {
      const E = cds.entities('hx.ibp.explain');
      const [ch, st] = await cds.tx((tx) => Promise.all([tx.run(SELECT.from(E.WhatIfChanges).orderBy('createdAt desc').limit(limit)),
        tx.run(SELECT.from(E.ExceptionStatus).where({ status: { '!=': 'OPEN' } }).orderBy('modifiedAt desc').limit(limit))]));
      const ver = (v) => (/^_*BASELINE$/.test(v || '') ? 'Base Version' : v);
      const changes = ch.flatMap((c) => {
        const what = c.kind === 'ADJUST_DEMAND' ? `demand plan of ${c.resource}` : c.kind === 'CLEANSE_HISTORY' ? `cleansed history of ${c.resource}` : c.kind === 'PROMO_OUTLIER' ? `history weeks of ${c.resource}` : `capacity of ${c.resource}`;
        const mock = String(c.messages || '').includes('mock: not sent'), placeholder = c.kind === 'PROMO_OUTLIER';
        const written = (() => { try { return JSON.parse(c.written || '[]'); } catch { return []; } })();
        const detail = placeholder ? written.map((w) => `week of ${w.week}: ${w.sold} sold, normal ${w.normal}`).join(', ')
          : c.kind === 'ADJUST_DEMAND' || c.kind === 'CLEANSE_HISTORY' ? written.map((m) => `${m.month.slice(0, 7)}: ${m.before} → ${m.after}`).join(', ')
          : `${written.length} day values${written.length ? `, ${Math.round(written.reduce((t, d) => t + (d.afterHours - d.beforeHours), 0) * 10) / 10} h` : ''}`;
        const rows = [{ at: c.createdAt, by: c.changed_by, kind: 'WRITE', status: c.status === 'REJECTED' ? 'REJECTED' : 'WRITTEN',
          text: `${c.status === 'REJECTED' ? 'Rejected by IBP' : placeholder ? 'Placeholder write (not sent to IBP yet)' : mock ? 'Mock write (not sent to IBP)' : 'Written to IBP'}: ${what} in ${c.planning_area} ${ver(c.version)} (${detail})${c.messages && !mock && !placeholder ? `; IBP: ${c.messages}` : ''}` }];
        if (c.job_name) rows.push({ at: c.modifiedAt, by: c.changed_by, kind: 'RUN', status: 'STARTED', text: `Planning run started on ${c.planning_area} ${ver(c.version)} (job ${c.job_name})` });
        if (c.status === 'UNDONE' || c.status === 'UNDO_REJECTED') rows.push({ at: c.modifiedAt, by: c.undone_by, kind: 'UNDO', status: c.status, text: `${c.status === 'UNDONE' ? 'Undone' : 'Undo rejected'}: ${what} in ${c.planning_area} ${ver(c.version)}` });
        return rows;
      });
      const models = await cds.tx((tx) => tx.run(SELECT.from(E.ModelAssignments).orderBy('createdAt desc').limit(limit)));
      const assigned = models.map((m) => ({ at: m.createdAt, by: m.createdBy, kind: 'MODEL', status: m.status === 'APPLIED' ? 'WRITTEN' : 'APPROVED',
        text: `Forecast model assignment ${m.status === 'APPLIED' ? 'applied' : 'pending in IBP'}: ${m.product} months 1–3 ${forecast.MODELS[m.model_short]?.name || m.model_short}, months 4–9 ${forecast.MODELS[m.model_long]?.name || m.model_long} (back-tested ${m.error_short ?? '–'}% / ${m.error_long ?? '–'}%${m.error_now != null ? ` vs ${m.error_now}% today` : ''})` }));
      const decisions = st.map((x) => ({ at: x.modifiedAt, by: x.modifiedBy, kind: 'DECISION', status: x.status,
        text: `${{ APPROVED: 'Approved', WRITTEN: 'Approved and written back', DISMISSED: 'Dismissed' }[x.status] || x.status}: ${x.title || x.ekey}${x.note ? ` (${x.note})` : ''}` }));
      return [...changes, ...decisions, ...assigned].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
    };
    this.on('writeBackLog', guard(async () => JSON.stringify(await writeBackLog())));

    /** model simulation: the product's monthly actual sales (before this month, from its first sale) back-tested */
    const historyOf = (plan, product) => {
      const p = plan.products.find((x) => x.product === product);
      if (!p) return null;
      const months = plan.months.filter((m) => m < plan.thisMonth);
      const first = months.findIndex((m) => (p.monthly.actuals?.[m] || 0) > 0);
      const ms = first < 0 ? [] : months.slice(first);
      return { p, months: ms, y: ms.map((m) => Math.round(p.monthly.actuals?.[m] || 0)) };
    };
    this.on('simulateModels', guard(async (req) => {
      const { planningArea, product } = req.data, alpha = Math.min(0.9, Math.max(0.05, Number(req.data.alpha ?? 0.3)));
      const plan = await ibpDemand.demandPlan(planningArea, null, ibpGet);
      const h = historyOf(plan, product);
      if (!h) return req.reject(404, `No demand plan for ${product} in ${planningArea}`);
      const sim = forecast.simulate(h.y, alpha);
      // IBP's forecast today, to compare with: its ex-post forecast over the back-test months and the statistical
      // forecast of the next 9 months (product total)
      const next = plan.months.filter((m) => m >= plan.thisMonth).slice(0, 9), back = h.months.slice(-9);
      const kf = (k, m) => Math.round(h.p.monthly?.[k]?.[m] || 0);
      const ibpNow = { backtest: back.map((m) => kf('expost', m)), future: next.map((m) => kf('statistical', m)) };
      const ib = ibpNow.backtest.some((v) => v > 0) ? (() => { const a = h.y.slice(-9), f = ibpNow.backtest;
        const err = (i0) => { const p = f.slice(i0).map((v, i) => [v, a[i0 + i]]).filter(([, x]) => x > 0); return p.length ? Math.round((p.reduce((t, [v, x]) => t + Math.abs(v - x) / x, 0) / p.length) * 1000) / 10 : null; };
        const bia = (i0) => { const fa = f.slice(i0).reduce((t, v) => t + v, 0), aa = a.slice(i0).reduce((t, v) => t + v, 0); return aa ? Math.round(((fa - aa) / aa) * 1000) / 10 : null; };
        return { short: { mape: err(6), bias: bia(6) }, long: { mape: err(3), bias: bia(3) } }; })() : null;
      return JSON.stringify({ product, alpha, months: h.months, history: h.y, ibpMape: h.p.mape ?? null, futureMonths: next, ibpNow: { ...ibpNow, ...(ib || {}) }, ...sim,
        note: h.y.length < 15 ? 'Less than 15 months of history: triple exponential smoothing (season 12) needs more and is left out.' : null });
    }));
    /** the months of a product's cleansing exceptions (spikes, promotions) with the proposed value: the normal level */
    this.on('cleansingProposal', guard(async (req) => {
      const { planningArea, product } = req.data;
      const plan = await ibpDemand.demandPlan(planningArea, null, ibpGet);
      const h = historyOf(plan, product);
      if (!h) return req.reject(404, `No demand plan for ${product} in ${planningArea}`);
      const ex = exceptions.demandExceptions({ ...plan, products: [h.p] }).filter((e) => e.type === 'OUTLIER' || e.type === 'PROMOTION');
      const months = [...new Set(ex.flatMap((e) => e.months || []))].sort();
      if (!months.length) return req.reject(404, `No spike or promotion months to cleanse for ${product}`);
      const normal = h.months.filter((m) => !months.includes(m)).map((m) => h.p.monthly.actuals?.[m] || 0).filter((v) => v > 0);
      const level = normal.length ? Math.round(normal.reduce((a, b) => a + b, 0) / normal.length) : null;
      return JSON.stringify({ product, level, basis: `proposed: the normal monthly level of ${product} (average of the ${normal.length} months without spikes or promotions)`,
        months: months.map((m) => ({ month: m, actual: Math.round(h.p.monthly.actuals?.[m] || 0), cleansed: Math.round(h.p.monthly.cleansed?.[m] ?? h.p.monthly.actuals?.[m] ?? 0), proposed: level })) });
    }));
    this.on('applyCleansing', ibpCall(async (req) => {
      const { planningArea, product, months } = req.data;
      return JSON.stringify(await whatIf.applyCleansing(planningArea, product, JSON.parse(months || '[]'), userOf(req)));
    }));
    this.on('adoptModels', guard(async (req) => {
      const { planningArea, product, modelShort, modelLong } = req.data, alpha = Number(req.data.alpha ?? 0.3);
      if (!forecast.MODELS[modelShort] || !forecast.MODELS[modelLong]) return req.reject(400, 'Unknown model');
      const plan = await ibpDemand.demandPlan(planningArea, null, ibpGet);
      const h = historyOf(plan, product);
      if (!h) return req.reject(404, `No demand plan for ${product} in ${planningArea}`);
      const a = forecast.metrics(h.y, modelShort, alpha), b = forecast.metrics(h.y, modelLong, alpha);
      const E = cds.entities('hx.ibp.explain'), by = userOf(req);
      const note = `months 1–3 ${forecast.MODELS[modelShort].name}, months 4–9 ${forecast.MODELS[modelLong].name} (alpha ${alpha.toFixed(2)}); ` +
        `back-tested error on the product total ${a?.short.mape ?? '–'}% / ${b?.long.mape ?? '–'}%${h.p.mape != null ? ` (IBP today ${h.p.mape}% per customer and location)` : ''}; to apply in IBP (forecast model assignment)`;
      await own(req, async (tx) => {
        await tx.run(INSERT.into(E.ModelAssignments).entries({ planning_area: planningArea, product, model_short: modelShort, model_long: modelLong, alpha,
          error_now: h.p.mape ?? null, error_short: a?.short.mape ?? null, error_long: b?.long.mape ?? null, status: 'PENDING' }));
        // the product's model review (high error, demand pattern change) is decided
        const scope = `DP:${planningArea}`, found = exceptions.demandExceptions({ ...plan, products: [h.p] }).filter((x) => x.type === 'MODEL_REVIEW' || x.type === 'PATTERN_CHANGE');
        for (const [ekey, title] of found.length ? found.map((x) => [x.key, x.title]) : [[`MODEL_REVIEW|${product}`, `${product}: forecast model to review`]]) {
          await tx.run(DELETE.from(E.ExceptionStatus).where({ scope, ekey }));
          await tx.run(INSERT.into(E.ExceptionStatus).entries({ scope, ekey, status: 'APPROVED', note: `model adopted: ${note}`, title }));
        }
      });
      cds.log('ibp').info(`models adopted for ${product} by ${by}: ${note}`);
      return JSON.stringify({ product, note });
    }));

    /**
     * Auto-approve rules (Admin) and their learning statistics: the planners' decisions so far per action type
     * (approved / written back, dismissed; the agent's own approvals counted apart).
     */
    const RULE_KINDS = {
      OVERRIDE: { label: 'Adjust the demand plan (under / over-forecasted)', planner: 'demand', types: ['FORECAST_UNDER', 'FORECAST_OVER'] },
      CLEANSE: { label: 'Cleanse the history (spikes, promotions)', planner: 'demand', types: ['OUTLIER', 'PROMOTION'] },
      MOVE: { label: 'Move stock between locations', planner: 'deployment', types: ['DOS'] },
      MASTERDATA: { label: 'Maintain missing production lead times', planner: 'supply', types: ['LEAD_TIME'] },
    };
    const AUTO_NOTE = 'auto-approved by rule';
    this.on('autoApproveRules', guard(async (req) => {
      const E = cds.entities('hx.ibp.explain');
      const [rules, st] = await cds.tx((tx) => Promise.all([tx.run(SELECT.from(E.AutoApproveRules)), tx.run(SELECT.from(E.ExceptionStatus).columns('ekey', 'status', 'note'))]));
      const out = Object.entries(RULE_KINDS).map(([kind, k]) => {
        const r = rules.find((x) => x.kind === kind) || {};
        const mine = st.filter((x) => k.types.includes(String(x.ekey).split('|')[0]) && x.status !== 'OPEN');
        const auto = mine.filter((x) => String(x.note || '').startsWith(AUTO_NOTE));
        const human = mine.filter((x) => !String(x.note || '').startsWith(AUTO_NOTE));
        return { kind, label: k.label, planner: k.planner, enabled: !!r.enabled, threshold: r.threshold ?? 90, changedBy: r.modifiedBy || null, changedAt: r.modifiedAt || null,
          stats: { decisions: human.length, approved: human.filter((x) => x.status === 'APPROVED' || x.status === 'WRITTEN').length,
            dismissed: human.filter((x) => x.status === 'DISMISSED').length, auto: auto.length } };
      });
      return JSON.stringify({ canChange: roles.isAdmin(req.user), rules: out });
    }));
    /** the open recommendations of a rule's type across both planning areas (Base Version run, reference run, demand plan) */
    const openRecommendations = async (kind) => {
      const c = cds.env.requires?.ibp || {}, E = cds.entities('hx.ibp.explain');
      const obpArea = c.planningArea || 'OBP7F', tsArea = c.timeSeries?.planningArea || null;
      const stored = await cds.tx((tx) => tx.run(SELECT.from(E.Scenarios).columns('ID', 'baseline', 'plan_type', 'planning_area')));
      const out = [];
      if (kind === 'OVERRIDE' || kind === 'CLEANSE') {
        if (!tsArea) return out;
        const d = await demandExceptionsOf(tsArea, null, null);
        const list = await finishList(d.list, `DP:${tsArea}`);
        out.push(...recommend.forDemand({ mine: list }).recommendations.map((r) => ({ ...r, area: tsArea, plan: d.plan })));
      } else {
        const runs = kind === 'MOVE' ? stored.filter((x) => x.ID === ibp.runs.obpScenarioId(obpArea, '__BASELINE'))
          : stored.filter((x) => x.planning_area === tsArea && x.plan_type === 'TS' && x.baseline === x.ID);
        for (const run of runs) {
          const { list } = await runList(run.ID, null);
          out.push(...recommend.forRun({ list, mine: list, role: null }).recommendations.map((r) => ({ ...r, area: run.planning_area })));
        }
      }
      return out.filter((r) => r.kind === kind && r.status === 'OPEN');
    };
    /** the months of a demand plan override (as the action card proposes them): the next months × (1 + pct) */
    const overrideMonths = (plan, product, pct) => {
      const p = plan.products.find((x) => x.product === product), n = cds.env.requires?.ibp?.demandPlanning?.overrideMonths ?? 6;
      return plan.months.filter((m) => m >= plan.thisMonth && (p?.monthly.finalPlan?.[m] || 0) > 0).slice(0, n)
        .map((m) => ({ month: m, final: Math.round(p.monthly.finalPlan[m] * (1 + pct / 100)) }));
    };
    this.on('setAutoApprove', guard(async (req) => {
      const { kind, enabled } = req.data;
      if (!RULE_KINDS[kind]) return req.reject(400, `Unknown action type ${kind}; one of ${Object.keys(RULE_KINDS).join(', ')}`);
      const threshold = Math.min(99, Math.max(80, Number(req.data.threshold ?? 90)));
      const E = cds.entities('hx.ibp.explain'), by = userOf(req);
      await own(req, async (tx) => { await tx.run(DELETE.from(E.AutoApproveRules).where({ kind })); await tx.run(INSERT.into(E.AutoApproveRules).entries({ kind, enabled: !!enabled, threshold })); });
      const approved = [], failed = [];
      if (enabled) {
        for (const r of (await openRecommendations(kind)).filter((x) => x.confidence != null && x.confidence >= threshold)) {
          const note = `${AUTO_NOTE} (confidence ${r.confidence}% ≥ ${threshold}%, rule set by ${by})`;
          try {
            let status = 'APPROVED', changeId = null;
            if (kind === 'OVERRIDE') { // written to IBP like a planner's approval
              // the months the recommendation proposes (orders above plan, a customer's weekly bias), else the percentage
              const months = r.months?.length ? r.months.map((m) => ({ month: m.month, final: m.proposed })) : overrideMonths(r.plan, r.exception.product, r.pct);
              const ch = await whatIf.applyDemand(r.area, r.exception.product, months, `agent (${by})`, '__BASELINE', r.customer ? { customer: r.customer, location: r.location || null } : null);
              if (ch.status === 'REJECTED') throw new Error(`IBP rejected it: ${ch.messages.join(' ')}`);
              status = 'WRITTEN'; changeId = ch.id;
            }
            for (const x of r.members || [r.exception]) {
              await own(req, async (tx) => {
                await tx.run(DELETE.from(E.ExceptionStatus).where({ scope: x.scope, ekey: x.key }));
                await tx.run(INSERT.into(E.ExceptionStatus).entries({ scope: x.scope, ekey: x.key, status, note, change_id: changeId, title: x.title, value: x.value ?? null, currency: x.currency || null }));
              });
            }
            approved.push({ title: r.title, confidence: r.confidence, status });
          } catch (e) { failed.push({ title: r.title, reason: e.message }); }
        }
      }
      cds.log('ibp').info(`auto-approve ${kind} ${enabled ? `on at ${threshold}%` : 'off'} by ${by}: ${approved.length} approved, ${failed.length} failed`);
      return JSON.stringify({ kind, enabled: !!enabled, threshold, approved, failed });
    }));
    /**
     * Integrated view over both planning areas, per agent: the Base Version run of the order-based area (with the
     * deployment check), the demand plan and the reference run of the time-series area: the agents' recommendations as
     * in each planner's list (open / approved / written back, value at risk they address, exceptions to watch, the top
     * actions); and the write-back log.
     */
    this.on('overview', guard(async (req) => {
      const role = req.data.role || null;
      const c = cds.env.requires?.ibp || {}, E = cds.entities('hx.ibp.explain');
      const obpArea = c.planningArea || 'OBP7F', tsArea = c.timeSeries?.planningArea || null;
      // the filters chosen at the top (dates, products, locations) apply to the planning area they were chosen in,
      // as in its exception lists; the other area's lists are not filtered
      const range = rangeOf(req.data), rangeFor = (area) => (req.data.area === area ? range : null);
      const stored = await cds.tx((tx) => tx.run(SELECT.from(E.Scenarios).columns('ID', 'name', 'baseline', 'plan_type', 'planning_area', 'version_id')));
      // the run shown in the app counts for its area (scenario); else the Base Version (order-based) / reference run
      const shown = stored.find((x) => x.ID === req.data.scenario);
      const obpRun = (shown?.planning_area === obpArea && shown.plan_type !== 'TS' ? shown : null) || stored.find((x) => x.ID === ibp.runs.obpScenarioId(obpArea, '__BASELINE'));
      const tsRun = tsArea ? (shown?.planning_area === tsArea && shown.plan_type === 'TS' ? shown : null) || stored.find((x) => x.planning_area === tsArea && x.plan_type === 'TS' && x.baseline === x.ID) || stored.find((x) => x.planning_area === tsArea && x.plan_type === 'TS') : null;
      // a planner role belongs to the planning area it was chosen in: then only that area counts, so the overview
      // shows the same as the planner's lists; Admin (no role): both areas (integrated view)
      const only = role && req.data.area ? req.data.area : null;
      const useObp = !only || only === obpArea, useTs = !only || only === tsArea;
      const notes = [];
      const safe = (p, what) => p.catch((e) => { notes.push(`${what}: ${e.message}`); return null; });
      const [obp, ts, dp] = await Promise.all([
        !useObp ? null : obpRun ? safe(runList(obpRun.ID, rangeFor(obpArea)), `${obpArea} ${obpRun.version_id === '__BASELINE' ? 'Base Version' : obpRun.name}`) : (notes.push(`${obpArea} Base Version is not loaded yet: open the Deployment or Supply Planner workspace (Order Based) once`), null),
        !useTs ? null : tsRun ? safe(runList(tsRun.ID, rangeFor(tsArea)), `${tsArea} ${tsRun.name}`) : (tsArea && notes.push(`${tsArea} supply runs are not loaded yet: open the Supply Planner workspace (Time Series) once`), null),
        !useTs || !tsArea ? null : safe(demandExceptionsOf(tsArea, rangeFor(tsArea), tsRun?.ID || null).then((d) => finishList(d.list, `DP:${tsArea}`)), `${tsArea} demand plan`),
      ]);
      for (const w of [...(obp?.warnings || []), ...(ts?.warnings || [])]) notes.push(w);
      const tag = (list, area, view) => (list || []).map((e) => ({ ...e, area, view }));
      const o = tag(obp?.list, obpArea, 'run'), t = tag(ts?.list, tsArea, 'run'), d = tag(dp, tsArea, 'demand');
      // the agents' recommendations, as in each planner's Recommendations list (recommendations.js): per run the capacity
      // proposals once, then the actions and watch items of each role
      const agents = [
        { id: 'demand', label: 'Demand Planner' }, { id: 'supply', label: 'Supply Planner' },
        { id: 'deployment', label: 'Deployment' }, // the transport planner's agent is hidden for now ({ id: 'transport', label: 'Transport' })
      ];
      // a planner role: only its agent (totals too); none / unknown: all
      const mine = agents.some((a) => a.id === role) ? agents.filter((a) => a.id === role) : agents;
      const needs = (id) => mine.some((a) => a.id === id);
      const [po, pt] = await Promise.all([
        o.length && (needs('supply') || needs('deployment') || needs('transport')) ? capacityProposals(req, obpRun.ID, o, rangeFor(obpArea)) : { proposals: {}, madeOn: {} },
        t.length && needs('supply') ? capacityProposals(req, tsRun.ID, t, rangeFor(tsArea)) : { proposals: {}, madeOn: {} },
      ]);
      const ofRun = (list, p, r, ts) => recommend.forRun({ list, mine: exceptions.forRole(list, r, ts), role: r, ...p });
      const merge = (...bs) => recommend.finish(bs.flatMap((b) => b.recommendations), bs.flatMap((b) => b.watch));
      const briefs = {
        demand: () => recommend.forDemand({ mine: exceptions.demandForRole(d, 'demand') }),
        supply: () => merge(ofRun(o, po, 'supply', false), ofRun(t, pt, 'supply', true)),
        deployment: () => ofRun(o, po, 'deployment', false),
        transport: () => ofRun(o, po, 'transport', false),
      };
      for (const a of mine) Object.assign(a, briefs[a.id]());
      // totals over the agents shown; an action or watch item seen by two agents counts once
      const uniq = (xs) => { const s = new Set(); return xs.filter((x) => !s.has(`${x.scope}|${x.key}`) && s.add(`${x.scope}|${x.key}`)); };
      const total = recommend.finish(uniq(mine.flatMap((a) => a.recommendations)), uniq(mine.flatMap((a) => a.watch)));
      const found = new Set([...total.recommendations.flatMap((r) => (r.clears || []).map((k) => `${r.scope}|${k}`)), ...total.watch.map((w) => `${w.scope}|${w.key}`)]).size;
      return JSON.stringify({ role: mine.length === 1 ? role : null, filteredArea: range ? req.data.area || null : null, totals: { ...total.counts, exceptionsFound: found }, log: await writeBackLog(15), notes,
        agents: mine.map((a) => ({ id: a.id, label: a.label, ...a.counts,
          // the exceptions behind it: all the agent found (those its actions clear and the others), the open ones to watch
          exceptionsFound: new Set([...a.recommendations.flatMap((r) => r.clears || []), ...a.watch.map((w) => w.key)]).size,
          exceptions: a.watch.filter((w) => w.status === 'OPEN').slice(0, 4).map((w) => ({ title: w.title, severity: w.severity, category: w.category || null,
            value: w.value, currency: w.currency, area: w.area, view: w.view, scope: w.scope, key: w.key })),
          top: a.recommendations.filter((r) => r.status === 'OPEN').slice(0, 4).map((r) => ({ title: r.title, kind: r.kind, severity: r.severity, value: r.impact.value, currency: r.impact.currency,
            area: r.exception?.area, view: r.exception?.view, scope: r.scope, key: r.key })) })),
        sources: { obp: useObp && obpRun ? { area: obpArea, scenario: obpRun.ID, name: obpRun.version_id === '__BASELINE' ? 'Base Version' : obpRun.name } : null,
          ts: useTs && tsRun ? { area: tsArea, scenario: tsRun.ID, name: tsRun.name } : null, demand: useTs ? tsArea : null } });
    }));
    /**
     * A planner workspace (workspace.js): demand (the demand plan of the time-series area), supply (area ts: the default
     * time-series run, e.g. the finite heuristic, with its reference run; obp: the order-based Base Version) or
     * deployment (the order-based Base Version with days of supply): every item (exception) of the planner with the
     * agent's action for it and what its card shows; supply ts also the runs compared, deployment the days-of-supply
     * network. Not loaded yet: { notLoaded: <planning area> } (the page loads it from IBP and asks again). Kept like the
     * briefing (BRIEF_SECONDS, cleared by every change).
     */
    /** what changed since the run before (changes.js): new and worse issues marked, resolved ones listed; unfiltered only */
    const computeWorkspace = async (req) => {
      const d = await computeWorkspaceRaw(req);
      if (!d?.items || d.notLoaded || rangeOf(req.data)) return d;
      const scope = d.ws === 'demand' ? `demand:${d.planningArea}` : `${d.ws}:${d.area}:${d.scenario}`;
      const marker = d.ws === 'demand' ? new Date().toISOString().slice(0, 10) : d.finishedAt ? new Date(d.finishedAt).toISOString() : null;
      const c = await changes.trackChanges(scope, marker, d.items).catch((e) => { cds.log('ibp').warn(`changes not tracked for ${scope}: ${e.message}`); return null; });
      if (!c) return d;
      if (c.first) return { ...d, changes: { first: true } };
      for (const x of d.items) x.change = c.isNew.has(x.key) ? 'new' : c.worse.has(x.key) ? 'worse' : null;
      return { ...d, changes: { since: c.since, kind: d.ws === 'demand' ? 'day' : 'run', newCount: c.isNew.size, worseCount: c.worse.size, gone: c.gone } };
    };
    const computeWorkspaceRaw = async (req) => {
      const { ws, area } = req.data, range = rangeOf(req.data);
      const c = cds.env.requires?.ibp || {}, E = cds.entities('hx.ibp.explain');
      const obpArea = c.planningArea || 'OBP7F', tsArea = c.timeSeries?.planningArea || null;
      const stored = await cds.tx((tx) => tx.run(SELECT.from(E.Scenarios).columns('ID', 'name', 'baseline', 'plan_type', 'planning_area', 'version_id', 'run_finished_at', 'scenario_name')));
      const tsRuns = stored.filter((x) => x.planning_area === tsArea && x.plan_type === 'TS');
      const defLabel = (c.timeSeries?.runs || []).find((r) => r.default)?.label;
      // the time-series run shown: the one chosen in the app (scenario), else the default one (e.g. the finite heuristic)
      const tsRun = (ws === 'supply' && req.data.scenario && tsRuns.find((x) => x.ID === req.data.scenario)) || tsRuns.find((x) => x.name === defLabel) || tsRuns.find((x) => x.baseline !== x.ID) || tsRuns[0] || null;
      const obpRun = stored.find((x) => x.ID === ibp.runs.obpScenarioId(obpArea, '__BASELINE')) || null;
      const from = new Date(); from.setUTCDate(from.getUTCDate() - ((from.getUTCDay() + 6) % 7));
      const monday = from.toISOString().slice(0, 10);
      const build = (list, recs, spec) => {
        const acts = wsp.actionsByKey(recs.recommendations);
        const keys = new Set(list.map((e) => e.key));
        const all = [...list, ...recs.recommendations.map((r) => r.exception).filter((e) => e && !keys.has(e.key))];
        return all.map((e) => wsp.item(e, acts.get(e.key), spec(e)));
      };
      if (ws === 'demand') {
        if (!tsArea) return { ws, items: [], notes: ['No time-series planning area configured'] };
        const { plan, run, list: raw } = await demandExceptionsOf(tsArea, range, tsRun?.ID || null);
        const list = exceptions.demandForRole(await finishList(raw, `DP:${tsArea}`), 'demand');
        const recs = recommend.forDemand({ mine: list });
        // model simulation: the products with sales history, and the model choices recorded so far
        const adopted = await cds.tx((tx) => tx.run(SELECT.from(E.ModelAssignments).columns('product', 'model_short', 'model_long', 'status', 'createdAt', 'createdBy').where({ planning_area: tsArea }).orderBy('createdAt desc')));
        return { ws, planningArea: tsArea, thisMonth: plan.thisMonth, version: plan.version, run: run ? { ID: run.ID, name: run.name } : null,
          products: plan.products.filter((p) => (p.totals?.actualsPast || 0) > 0).map((p) => ({ product: p.product, mape: p.mape ?? null, abc: p.abc || null, xyz: p.xyz || null })),
          adopted, promotions: plan.promotionCounts || null, cleansing: plan.cleansing || null,
          warnings: [...(plan.readErrors?.length ? [`not read from IBP: ${plan.readErrors.join(', ')}`] : []), ...(plan.cleansing?.error ? [plan.cleansing.error] : [])], items: build(list, recs, (e) => wsp.demandSpec(e, plan)) };
      }
      const ts = ws === 'supply' && area !== 'obp';
      const run = ts ? tsRun : obpRun;
      if (!run) return { ws, area: ts ? 'ts' : 'obp', notLoaded: ts ? tsArea : obpArea, items: [] };
      const role = ws === 'deployment' ? 'deployment' : 'supply';
      const { list, warnings } = await runList(run.ID, range);
      const mine = exceptions.forRole(list, role, ts);
      const { proposals, madeOn } = ts ? { proposals: {}, madeOn: {} } : await capacityProposals(req, run.ID, list, range);
      const recs = recommend.forRun({ list, mine, role, proposals, madeOn });
      // IBP's capacity-overload alert on a resource that is a capacity item already: shown in that item, not on its own
      const capBy = new Map(mine.filter((e) => e.type === 'CAPACITY').map((e) => [e.object, e]));
      for (let i = mine.length - 1; i >= 0; i--) {
        const a = mine[i];
        if (a.type !== 'IBP_ALERT' || a.alert !== 'ALRTCAPACITYOVERLOAD' || !capBy.has(a.resource)) continue;
        capBy.get(a.resource).ibpAlert = { weeks: a.weeks?.length || Number(a.impact) || 0, first: a.weeks?.[0] || null };
        mine.splice(i, 1);
      }
      const head = { ws, area: ts ? 'ts' : 'obp', planningArea: run.planning_area, scenario: run.ID, runName: run.version_id === '__BASELINE' && !ts ? 'Base Version' : run.name,
        finishedAt: run.run_finished_at, warnings };
      if (ws === 'deployment') {
        const dos = await deployment.daysOfSupply(run.planning_area, run.version_id, ibpGet).catch(() => null); // cached by runList
        const items = build(mine, recs, (e) => wsp.deploySpec(e, dos));
        return { ...head, items, network: wsp.network(dos, [...new Set(items.filter((x) => ['DOS', 'EXCESS', 'NO_LANE', 'LATE_COVER', 'DEAD_STOCK'].includes(x.type)).map((x) => x.product))]) };
      }
      // supply: capacity per week (own run, and the reference run's load that does not fit), what loads it, average use,
      // projected stock per week for the stock items, the demand plan for orders above plan
      const ref = ts ? stored.find((x) => x.ID === run.baseline && x.ID !== run.ID) || null : null;
      const capRes = [...new Set(mine.filter((e) => e.type === 'CAPACITY').map((e) => e.object))];
      const stockKeys = mine.filter((e) => e.type === 'SS_STRUCT' || e.type === 'STOCK');
      const [own, other, drivers, util, stock] = await cds.tx((tx) => Promise.all([
        capRes.length ? tx.run(SELECT.from(E.CapacityLoad).where({ scenario: run.ID, resource: { in: capRes } })) : [],
        capRes.length && ref ? tx.run(SELECT.from(E.CapacityLoad).where({ scenario: ref.ID, resource: { in: capRes } })) : [],
        capRes.length ? tx.run(SELECT.from(E.CapacityDrivers).columns('resource', 'product', 'sum(units * seconds_per_unit) as secs').where({ scenario: run.ID, resource: { in: capRes } }).groupBy('resource', 'product')) : [],
        tx.run(SELECT.from(E.CapacityLoad).columns('resource', 'avg(utilization_pct) as u').where({ scenario: run.ID }).groupBy('resource')),
        stockKeys.length ? tx.run(SELECT.from(E.ComponentShortages).where({ scenario: run.ID, product: { in: [...new Set(stockKeys.map((e) => e.product))] } }).orderBy('week_date')) : [],
      ]));
      const ctx = { ts, weeks: {}, loads: {}, util: Object.fromEntries(util.map((x) => [x.resource, Math.round(Number(x.u) || 0)])), stock: {} };
      for (const r of capRes) {
        ctx.weeks[r] = wsp.capacityWeeks(own.filter((x) => x.resource === r), other.filter((x) => x.resource === r), monday);
        ctx.loads[r] = drivers.filter((x) => x.resource === r && x.product && Number(x.secs) > 0).map((x) => ({ product: x.product, hours: Number(x.secs) / 3600 })).sort((a, b) => b.hours - a.hours);
      }
      for (const x of stock) if (String(x.week_date) >= monday) (ctx.stock[`${x.product}|${x.location}`] ||= []).push(x);
      if (ts && mine.some((e) => e.type === 'ORDERS_FULL')) ctx.plan = await ibpDemand.demandPlan(run.planning_area, null, ibpGet).catch(() => null);
      const items = build(mine, recs, (e) => wsp.supplySpec(e, ctx));
      if (!ts) return { ...head, items };
      // the time-series runs compared: demand covered on time, resource-weeks at full capacity and hours over capacity from today
      const runs = await cds.tx((tx) => Promise.all(tsRuns.map(async (r) => {
        const [k, l] = await Promise.all([tx.run(SELECT.one.from(E.ScenarioKPIs).columns('on_time_fill_rate_pct').where({ scenario: r.ID })),
          tx.run(SELECT.from(E.CapacityLoad).columns('utilization_pct', 'overload_hours', 'resource').where`scenario = ${r.ID} and week_date >= ${monday}`)]);
        const lx = l.filter((x) => !excludedResource(x.resource));
        return { id: r.ID, name: r.name, finished: r.run_finished_at, reference: r.baseline === r.ID, shown: r.ID === run.ID, coverage: Number(k?.on_time_fill_rate_pct) || 0,
          fullWeeks: lx.filter((x) => Number(x.utilization_pct) >= 99.5).length, overHours: Math.round(lx.reduce((t, x) => t + (Number(x.overload_hours) || 0), 0) * 10) / 10 };
      })));
      return { ...head, reference: ref ? { ID: ref.ID, name: ref.name } : null, items, runs };
    };
    this.on('workspace', guard(async (req) => {
      const key = JSON.stringify(['ws', req.data.ws, req.data.area || null, req.data.scenario || null, rangeOf(req.data)]);
      const hit = briefs.get(key);
      if (hit && Date.now() - hit.at < BRIEF_SECONDS * 1000) return JSON.stringify(await hit.p);
      const p = computeWorkspace(req);
      briefs.set(key, { at: Date.now(), p });
      p.catch(() => { if (briefs.get(key)?.p === p) briefs.delete(key); });
      const d = await p;
      if (d.notLoaded) briefs.delete(key); // asked again once loaded
      return JSON.stringify(d);
    }));
    this.on('whatIfJobStatus', ibpCall(async (req) => JSON.stringify(await whatIf.jobStatus(req.data.jobName, req.data.jobCount))));

    /** time-series planning area: the demand plan of the Base Version, read live from IBP (cached a few minutes) */
    const ibpGet = (u) => ibp.internal.get(u);
    this.on('demandPlan', async (req) => {
      try {
        return JSON.stringify(await ibpDemand.demandPlan(req.data.planningArea, rangeOf(req.data), ibpGet));
      } catch (e) {
        return req.reject(502, `IBP demand plan not read: ${e.cause?.response?.status ? `HTTP ${e.cause.response.status}` : e.message}`);
      }
    });
    /**
     * Exceptions of the demand plan; demand not covered comes from a stored time-series supply run: the given one, else
     * the reference run of the planning area (the one the others are compared with)
     */
    const demandExceptionsOf = async (pa, range, scenario) => {
      const plan = await ibpDemand.demandPlan(pa, range, ibpGet);
      const E = cds.entities('hx.ibp.explain');
      const runs = await cds.tx((tx) => tx.run(SELECT.from(E.Scenarios).columns('ID', 'name', 'baseline').where({ planning_area: pa, plan_type: 'TS' })));
      const run = runs.find((r) => r.ID === scenario) || runs.find((r) => r.baseline === r.ID) || runs[0] || null;
      const gaps = run ? await cds.tx(() => repo(range).coverageGaps(run.ID)).catch(() => []) : [];
      const list = exceptions.demandExceptions(plan, gaps, run);
      // weekly lag-4 bias per customer and location (weekly-bias.js); not read: the monthly checks still count
      const wb = await weekly.weeklyBias(pa, ibpGet, { preview: (product, months, customer, location) => whatIf.demandPreview(pa, product, months, '__BASELINE', { customer, location }) })
        .catch((e) => { cds.log('ibp').warn(`weekly bias not read for ${pa}: ${e.message}`); return null; });
      const prods = range?.product ? [].concat(range.product) : null, locs = range?.location ? [].concat(range.location) : null;
      // model change recommendations of the forecast service, per customer and location; they replace the app's own
      // model review of the same product (product total)
      const mc = (await modelRecs.modelChanges(pa).catch((e) => { cds.log('ibp').warn(`model recommendations not read: ${e.message}`); return []; }))
        .filter((e) => (!prods || prods.includes(e.product)) && (!locs || locs.includes(e.location)));
      if (mc.length) {
        const has = new Set(mc.map((e) => e.product));
        for (let i = list.length - 1; i >= 0; i--) if ((list[i].type === 'MODEL_REVIEW' || list[i].type === 'PATTERN_CHANGE') && has.has(list[i].product)) list.splice(i, 1);
        list.push(...mc.map((e) => ({ ...e, category: exceptions.CATEGORY[e.type] || null })));
      }
      // outliers from the OBP agent service's history cleansing (weekly, per customer and location), not the app's own rule
      for (let i = list.length - 1; i >= 0; i--) if (list[i].type === 'OUTLIER' || list[i].type === 'OUTLIER_CORRECTED') list.splice(i, 1);
      const cl = await cleansing.cleansingChecks(pa, ibpGet, plan.products.map((p) => p.product)).catch((e) => { cds.log('ibp').warn(`history cleansing not read: ${e.message}`); return null; });
      if (cl) list.push(...cl.list.filter((e) => (!prods || prods.includes(e.product)) && (!locs || locs.includes(e.location))).map((e) => ({ ...e, category: exceptions.CATEGORY[e.type] || null })));
      plan.cleansing = cl ? { summary: cl.summary, note: cl.note, counts: cl.counts } : { error: 'History cleansing of the OBP agent service not read' };
      // promotion checks of the forecast service: replace the app's own promotion rule for the products it covers
      const pc = await modelRecs.promotionChecks(pa).catch((e) => { cds.log('ibp').warn(`promotion checks not read: ${e.message}`); return null; });
      if (pc) {
        const has = new Set(pc.list.map((e) => e.product));
        for (let i = list.length - 1; i >= 0; i--) if (list[i].type === 'PROMOTION' && has.has(list[i].product)) list.splice(i, 1);
        list.push(...pc.list.filter((e) => (!prods || prods.includes(e.product)) && (!locs || locs.includes(e.location))).map((e) => ({ ...e, category: exceptions.CATEGORY[e.type] || null })));
        plan.promotionCounts = pc.counts;
      }
      if (wb) list.push(...wb.list.filter((e) => (!prods || prods.includes(e.product)) && (!locs || locs.includes(e.location))).map((e) => ({ ...e, category: exceptions.CATEGORY[e.type] || null })));
      // where each one comes from: the customers and locations that carry most of it (read per customer and location)
      const detail = await ibpDemand.demandDetail(pa, range, ibpGet).catch(() => null);
      if (detail) for (const e of list) e.where ||= exceptions.whereOf(e, detail.get(e.product), plan.thisMonth);
      return { plan, run, list };
    };
    this.on('demandExceptions', guard(async (req) => {
      const { planningArea, role, scenario } = req.data;
      const { run, list: raw } = await demandExceptionsOf(planningArea, rangeOf(req.data), scenario || null);
      const list = await finishList(raw, `DP:${planningArea}`), mine = exceptions.demandForRole(list, role || null);
      return JSON.stringify({ total: list.length, role: role || null, counts: counts(mine), run: run ? { ID: run.ID, name: run.name } : null, exceptions: mine });
    }));
    /** promotion correction (placeholder write-back: recorded, nothing sent to IBP yet); weeks: JSON [{ week, role, sold, normal, ibpUses }] */
    this.on('applyPromoCorrection', guard(async (req) => {
      const { planningArea, product, customer, location, promotion, weeks } = req.data;
      return JSON.stringify(await whatIf.applyPromoCorrection(planningArea, { product, customer, location, promotion, weeks: JSON.parse(weeks || '[]') }, userOf(req)));
    }));
    /** demand override in the Base Version (Approve and write back of a demand exception); months: JSON [{ month, final }] */
    this.on('applyDemand', ibpCall(async (req) => {
      const { planningArea, product, months, version, customer, location } = req.data;
      return JSON.stringify(await whatIf.applyDemand(planningArea, product, JSON.parse(months || '[]'), userOf(req), version || '__BASELINE', customer ? { customer, location: location || null } : null));
    }));
    /** why the demand plan (one product, or all) looks like this; a typed question (Flag T) goes to the agent with it */
    this.on('explainDemand', guard(async (req) => {
      const { planningArea, product, question, flag, narrate: nar, scenario, proposePct } = req.data;
      const plan = await ibpDemand.demandPlan(planningArea, rangeOf(req.data), ibpGet);
      const expl = ibpDemand.explainDemand(plan, product || null);
      if (product && proposePct != null) { // an override proposal (from a demand exception): the next months of the final plan
        const p = plan.products.find((x) => x.product === product), n = cds.env.requires?.ibp?.demandPlanning?.overrideMonths ?? 6;
        const months = plan.months.filter((m) => m >= plan.thisMonth && (p?.monthly.finalPlan?.[m] || 0) > 0).slice(0, n);
        if (months.length) expl.facts = { ...expl.facts, proposedAction: { type: 'ADJUST_DEMAND', planningArea, product, targetVersion: plan.version, pct: Number(proposePct),
          basis: `Proposal: ${Number(proposePct) > 0 ? '+' : ''}${proposePct}% on the final demand plan for the next ${months.length} months (see the exception for why)`,
          months: months.map((m) => ({ month: m, statistical: Math.round(p.monthly.statistical?.[m] || 0), final: Math.round(p.monthly.finalPlan[m]),
            proposed: Math.round(p.monthly.finalPlan[m] * (1 + Number(proposePct) / 100)) })) } };
      }
      if (!product) { // the summary is about the exceptions of the demand plan
        const ex = (await demandExceptionsOf(planningArea, rangeOf(req.data), scenario || null).catch(() => null))?.list;
        if (ex) expl.facts = { ...expl.facts, exceptions: { total: ex.length, high: ex.filter((e) => e.severity === 'high').length,
          top: ex.slice(0, 8).map((e) => ({ severity: e.severity, type: e.type, title: e.title, detail: e.detail, actions: e.actions.filter((a) => a.kind === 'EXPLAIN').map((a) => a.label) })) } };
      }
      return finish(req, expl, { narrateIt: want(nar), question: question || undefined, flag: flagOf(flag, question ? 'T' : 'B'),
        runInfo: { planning_area: planningArea, version_id: plan.version, version_name: 'demand plan', plan_type: 'DP' } });
    }));

    this.on('explainForecast', guard(async (req) => {
      const { scenario, product, location, narrate: nar } = req.data;
      return finish(req, await own(req, () => engine(rangeOf(req.data)).explainForecast(scenario, product, location)), { narrateIt: want(nar) });
    }));

    this.on('explainCoverage', guard(async (req) => {
      const { scenario, product, customer, narrate: nar } = req.data;
      return finish(req, await own(req, () => engine(rangeOf(req.data)).explainCoverage(scenario, product, customer || null)), { narrateIt: want(nar) });
    }));

    this.on('peggingTree', guard(async (req) => {
      const { scenario = 'BASE', orderId } = req.data;
      return JSON.stringify(await engine().peggingTree(scenario, normaliseOrder(orderId)));
    }));

    /** Question routing: detect the subject in the question, run the matching analysis */
    this.on('ask', guard(async (req) => {
      const { scenario = 'BASE', question = '', flag, orderId, product, customer, resource, location } = req.data;
      // what the question is about (order, resource, product …); none found for it (e.g. a number in the question that
      // is a customer, not an order, or a product without forecast there): the run, so the agent still answers
      const pick = async (eng, r) => {
        if ((await r.scenario(scenario))?.plan_type === 'TS') {
          const q = question.toUpperCase();
          const prods = [...new Set((await r.coverageGaps(scenario)).map((g) => g.product))].sort((a, b) => b.length - a.length);
          const hit = prods.find((p) => q.includes(String(p).toUpperCase()));
          if (hit) return eng.explainCoverage(scenario, hit, hit === product ? customer || null : null);
          if (resource) return eng.explainCapacity(scenario, resource); // the resource selected in the app
          if (product) return eng.explainCoverage(scenario, product, customer || null); // the product selected in the app
          const sc = await r.scenario(scenario);
          return eng.explainTsRun(scenario, sc?.baseline || scenario);
        }
        const [resources, products] = await Promise.all([r.resourceIds(scenario), r.shortageProducts(scenario)]);
        const q = question.toUpperCase();
        const orderMatch = q.match(/\b()(\d{6,10})\b/);   // sales order number (test data 1xxxxxxx, IBP e.g. 249259)
        const longestFirst = (ids) => [...ids].sort((a, b) => b.length - a.length).find((id) => q.includes(id.toUpperCase()));
        const resMatch = longestFirst(resources);
        const prodMatch = longestFirst(products);
        if (orderMatch) return eng.explainOrder(scenario, normaliseOrder(orderMatch[2]));
        if (resMatch) return eng.explainCapacity(scenario, resMatch);
        if (prodMatch) {
          const loc = (await SELECT.one.from(cds.entities('hx.ibp.explain').ComponentShortages)
            .columns('location').where({ scenario, product: prodMatch }).orderBy('projected_balance')) || {};
          return eng.explainShortage(scenario, prodMatch, loc.location);
        }
        if (orderId) return eng.explainOrder(scenario, normaliseOrder(orderId)); // the order selected in the app
        if (product && location) return eng.explainForecast(scenario, product, location); // the forecast selected in the app
        if (resource) return eng.explainCapacity(scenario, resource); // the resource selected in the app
        return eng.explainRun(scenario, (await r.scenario(scenario))?.baseline || 'BASE');
      };
      const expl = await own(req, async () => {
        const eng = engine(rangeOf(req.data)), r = repo();
        try { return await pick(eng, r); } catch (e) {
          if (e.code !== 404) throw e;
          const sc = await r.scenario(scenario);
          if (!sc) throw e;
          return sc.plan_type === 'TS' ? eng.explainTsRun(scenario, sc.baseline || scenario) : eng.explainRun(scenario, sc.baseline || 'BASE');
        }
      });
      return finish(req, expl, { question, flag: flagOf(flag, 'T') });
    }));

    /** KPIs of the planning area's runs for a date range (run chips and KPI tiles); without a range as stored */
    this.on('rangeKpis', async (req) => {
      const { planningArea } = req.data;
      const range = rangeOf(req.data);
      const ids = (await SELECT.from('hx.ibp.explain.Scenarios').columns('ID').where(planningArea ? { planning_area: planningArea } : {})).map((x) => x.ID);
      const r = repo(range);
      return (await Promise.all(ids.map((id) => r.kpi(id)))).filter(Boolean);
    });
    /** time-series run: demand not covered per product × customer within a date range (the Demand not covered list) */
    this.on('rangeGaps', async (req) => (await repo(rangeOf(req.data)).coverageGaps(req.data.scenario)).filter((g) => Number(g.uncovered_qty) > 0));
    /** products and locations of the planning area's stored runs, for the filters (orders, demand, capacity, stock) */
    this.on('filterValues', async (req) => {
      const { planningArea } = req.data;
      const E = cds.entities('hx.ibp.explain');
      const ids = (await SELECT.from(E.Scenarios).columns('ID').where({ planning_area: planningArea })).map((x) => x.ID);
      if (!ids.length) return { products: [], locations: [] };
      const distinct = async (entity, col) => (await SELECT.distinct.from(entity).columns(col).where({ scenario: { in: ids } })).map((x) => x[col]).filter(Boolean);
      const [p1, p2, l1, l2, l3] = await Promise.all([distinct(E.OrderFulfillment, 'product'), distinct(E.DemandCoverage, 'product'),
        distinct(E.OrderFulfillment, 'location'), distinct(E.CapacityLoad, 'location'), distinct(E.ComponentShortages, 'location')]);
      // planner defaults: demand side = where sales orders ship from; supply side = plants with capacity (resources)
      return { products: [...new Set([...p1, ...p2])].filter((p) => !excludedProduct(p)).sort(), locations: [...new Set([...l1, ...l2, ...l3])].sort(),
        demandLocations: [...new Set(l1)].sort(), supplyLocations: [...new Set(l2)].sort() };
    });
    /** first and last date the planning area's stored runs have data for: order requested dates and weeks */
    this.on('dateBounds', async (req) => {
      const { planningArea } = req.data;
      const E = cds.entities('hx.ibp.explain');
      const ids = (await SELECT.from(E.Scenarios).columns('ID').where({ planning_area: planningArea })).map((x) => x.ID);
      if (!ids.length) return { fromDate: null, toDate: null };
      const span = (entity, col) => SELECT.one.from(entity).columns(`min(${col}) as lo`, `max(${col}) as hi`).where({ scenario: { in: ids } });
      const parts = await Promise.all([span(E.OrderFulfillment, 'req_date'), span(E.CapacityLoad, 'week_date'), span(E.DemandCoverage, 'week_date')]);
      const los = parts.map((x) => x?.lo).filter(Boolean).sort(), his = parts.map((x) => x?.hi).filter(Boolean).sort();
      return { fromDate: los[0] || null, toDate: his.at(-1) || null };
    });

    /** Free-text message straight to the agent; the signed-in user wins over a userName in the body */
    this.on('chat', async (req) => {
      const { message = '', userName, flag } = req.data;
      if (!message.trim()) return req.reject(400, 'message is required');
      if (message.length > maxChars()) return req.reject(400, `message is too long (max ${maxChars()} characters)`);
      if (!agentConfigured()) return req.reject(503, 'Agent is not configured (AGENT_DESTINATION)');
      try {
        const { content } = await sendMessage(message, agentUser(userName), flagOf(flag, 'T'));
        return { answer: content, generatedBy: `Agent (${agentDestination()})` };
      } catch (e) {
        return req.reject(502, `Agent call failed: ${e.message}`);
      }
    });

    this.on('ingestPlanRun', (req) => ibp.ingestPlanRun(req.data));
    this.on('syncFromIBP', (req) => ibp.syncFromIBP(req.data));
    // one load per planning area / version at a time: users opening the app together share it (each load reads all
    // of the version's orders from IBP and needs a lot of memory)
    const loading = new Map();
    // one load from IBP at a time, across all planning areas and versions: each load holds a lot of data in memory, and
    // two at once crashed the app on BTP (out of memory). Requests for a load already running share it (below).
    let loadQueue = Promise.resolve();
    const oneAtATime = (fn) => {
      const run = loadQueue.then(fn, fn);
      loadQueue = run.catch(() => {});
      return run;
    };
    // customer and location names from IBP master data are refreshed with every load (optional: a failure is logged)
    const withNames = (p) => p.then(async (r) => { await syncNames().catch((e) => cds.log('ibp').warn('names not refreshed:', e.message)); return r; });
    const loadOnce = (data) => {
      const key = `${data.planningArea || ''}|${data.versionId || '__BASELINE'}|${data.simulationVersionId ?? ''}|${data.detailedPegging === false ? 'rebuilt' : 'ibp'}`;
      if (!loading.has(key)) loading.set(key, oneAtATime(() => withNames(ibp.syncOrdersFromIBP(data))).finally(() => loading.delete(key)));
      return loading.get(key);
    };
    this.on('syncOrdersFromIBP', async (req) => {
      try {
        return await loadOnce(req.data);
      } catch (e) {
        if (e.code === 400) return req.reject(400, e.message);
        const r = e.cause?.response ?? e.response;
        return req.reject(502, `IBP sales order API failed: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` : e.message}`);
      }
    });
    this.on('ibpVersions', async (req) => {
      try {
        return await ibp.ibpVersions(req.data);
      } catch (e) {
        const r = e.cause?.response ?? e.response;
        return req.reject(502, `IBP versions not read: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` : e.message}`);
      }
    });
    this.on('ibpScenarioStatus', async (req) => {
      try {
        return await ibp.scenarioStatus(req.data);
      } catch (e) {
        const r = e.cause?.response ?? e.response;
        return req.reject(502, `IBP check failed: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` : e.message}`);
      }
    });
    this.on('ibpSettings', () => {
      const { planningArea, destination, timeSeries, planners } = cds.env.requires.ibp || {};
      // planners (optional): default products / locations per planner role and planning area, e.g.
      // { "supply": { "OBP7F": { "locations": ["1010", "2510"], "products": [] } } }; JSON, the page falls back to the data
      return { planningArea, destination, timeSeriesArea: timeSeries?.planningArea ?? null, planners: planners ? JSON.stringify(planners) : null };
    });
    // same for time-series loads: one per planning area and run selection at a time
    const loadingTs = new Map();
    this.on('syncTimeSeriesFromIBP', async (req) => {
      const key = `${req.data.planningArea || ''}|${req.data.run || ''}`;
      if (!loadingTs.has(key)) loadingTs.set(key, oneAtATime(() => withNames(ibpTs.syncTimeSeriesFromIBP(req.data))).finally(() => loadingTs.delete(key)));
      try {
        return await loadingTs.get(key);
      } catch (e) {
        const r = e.cause?.response ?? e.response;
        return req.reject(502, `IBP time-series read failed: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` : e.message}`);
      }
    });
    this.on('ibpScenarios', async (req) => {
      try {
        return await ibp.ibpScenarios(req.data);
      } catch (e) {
        const r = e.cause?.response ?? e.response;
        return req.reject(502, `IBP scenario API failed: ${r ? `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` : e.message}`);
      }
    });

    return super.init();
  }
};

function normaliseOrder(id = '') {
  if (String(id).includes('/') || String(id).startsWith('FC#')) return String(id); // multi-item IBP order: "<order>/<item>"; forecast element "FC#<n>"
  const digits = String(id).replace(/\D/g, '');
  return digits.padStart(10, '0');
}
