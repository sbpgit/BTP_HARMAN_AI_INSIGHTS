'use strict';
const cds = require('@sap/cds');
const repo = require('./lib/repo');
const { RootCauseEngine } = require('./lib/rootcause');
const { narrate, agentConfigured, agentDestination, maxChars, agentUser, sendMessage } = require('./lib/narrator');
const ibp = require('./lib/ibp-connector');

module.exports = class ExplainService extends cds.ApplicationService {
  init() {
    const engine = () => new RootCauseEngine(repo());   // per request: fresh master-data cache
    /**
     * DB work in its own short transaction, committed before the agent is called: otherwise the request
     * transaction holds a DB connection for the whole agent call (SQLite has one, so every other request waits).
     */
    const own = (req, fn) => cds.tx({ user: req.user, tenant: req.tenant, locale: req.locale }, fn);

    const finish = async (req, expl, { narrateIt = true, question } = {}) => {
      // the run's IBP identifiers (planning area, version, simulation) tell the agent where to look
      const run = narrateIt ? await own(req, () => repo().scenario(expl.scenario)) : null;
      const { narrative, generatedBy } = narrateIt
        ? await narrate(expl, question, run)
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
      return finish(req, await own(req, () => engine().explainCapacity(scenario, resource)), { narrateIt: want(nar) });
    }));

    this.on('explainRun', guard(async (req) => {
      const { scenario = 'BASE', baseline = 'BASE', narrate: nar } = req.data;
      return finish(req, await own(req, () => engine().explainRun(scenario, baseline)), { narrateIt: want(nar) });
    }));

    this.on('peggingTree', guard(async (req) => {
      const { scenario = 'BASE', orderId } = req.data;
      return JSON.stringify(await engine().peggingTree(scenario, normaliseOrder(orderId)));
    }));

    /** Question routing: detect the subject in the question, run the matching analysis */
    this.on('ask', guard(async (req) => {
      const { scenario = 'BASE', question = '' } = req.data;
      const expl = await own(req, async () => {
        const eng = engine();
        const r = repo();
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
        return eng.explainRun(scenario, (await r.scenario(scenario))?.baseline || 'BASE');
      });
      return finish(req, expl, { question });
    }));

    /** Free-text message straight to the agent; the signed-in user wins over a userName in the body */
    this.on('chat', async (req) => {
      const { message = '', userName } = req.data;
      if (!message.trim()) return req.reject(400, 'message is required');
      if (message.length > maxChars()) return req.reject(400, `message is too long (max ${maxChars()} characters)`);
      if (!agentConfigured()) return req.reject(503, 'Agent is not configured (AGENT_DESTINATION)');
      try {
        const { content } = await sendMessage(message, agentUser(userName));
        return { answer: content, generatedBy: `Agent (${agentDestination()})` };
      } catch (e) {
        return req.reject(502, `Agent call failed: ${e.message}`);
      }
    });

    this.on('ingestPlanRun', (req) => ibp.ingestPlanRun(req.data));
    this.on('syncFromIBP', (req) => ibp.syncFromIBP(req.data));
    this.on('syncOrdersFromIBP', async (req) => {
      try {
        return await ibp.syncOrdersFromIBP(req.data);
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
      const { planningArea, destination } = cds.env.requires.ibp || {};
      return { planningArea, destination };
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
