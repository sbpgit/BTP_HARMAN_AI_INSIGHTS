'use strict';
const cds = require('@sap/cds');
const repo = require('./lib/repo');
const { RootCauseEngine } = require('./lib/rootcause');
const { narrate, agentConfigured, agentDestination, maxChars, agentUser, sendMessage } = require('./lib/narrator');
const ibp = require('./lib/ibp-connector');
const ibpTs = require('./lib/ibp-timeseries');
const { syncNames } = require('./lib/ibp-names');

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
    const finish = async (req, expl, { narrateIt = true, question, flag = 'B' } = {}) => {
      const range = rangeOf(req.data);
      // the run's IBP identifiers (planning area, version, simulation) tell the agent where to look
      const run = narrateIt ? await own(req, () => repo().scenario(expl.scenario)) : null;
      const { narrative, generatedBy } = narrateIt
        ? await narrate(expl, question, run, flag, range)
        : { narrative: null, generatedBy: 'engine only' };
      const explanationId = cds.utils.uuid();
      await own(req, () => repo().saveExplanation({
        ID: explanationId, scenario: expl.scenario, subject_type: expl.subjectType, subject_id: expl.subjectId,
        question: question || null, headline: expl.headline, narrative, facts: JSON.stringify(expl.facts),
        generated_by: generatedBy,
      }));
      return { explanationId, ...expl, narrative, facts: JSON.stringify(expl.facts), generatedBy };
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
      return finish(req, await own(req, async () => ((await repo().scenario(scenario))?.plan_type === 'TS'
        ? eng.explainTsRun(scenario, baseline) : eng.explainRun(scenario, baseline))), { narrateIt: want(nar) });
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
      const { scenario = 'BASE', question = '', flag, orderId, product, customer, resource } = req.data;
      const expl = await own(req, async () => {
        const eng = engine(rangeOf(req.data));
        const r = repo();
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
        if (resource) return eng.explainCapacity(scenario, resource); // the resource selected in the app
        return eng.explainRun(scenario, (await r.scenario(scenario))?.baseline || 'BASE');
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
      return { products: [...new Set([...p1, ...p2])].sort(), locations: [...new Set([...l1, ...l2, ...l3])].sort() };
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
      const key = `${data.planningArea || ''}|${data.versionId || '__BASELINE'}|${data.simulationVersionId ?? ''}`;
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
      const { planningArea, destination, timeSeries } = cds.env.requires.ibp || {};
      return { planningArea, destination, timeSeriesArea: timeSeries?.planningArea ?? null };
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
  if (String(id).includes('/')) return String(id); // multi-item IBP order: "<order>/<item>"
  const digits = String(id).replace(/\D/g, '');
  return digits.padStart(10, '0');
}
