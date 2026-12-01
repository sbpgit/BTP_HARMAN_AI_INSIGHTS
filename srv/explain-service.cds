using hx.ibp.explain as db from '../db/schema';

@path: '/odata/v4/explain'
@requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'Viewer', 'Planner', 'PlanningAdmin']
service ExplainService {

  @readonly entity Scenarios          as projection on db.Scenarios;
  @readonly entity ScenarioKPIs       as projection on db.ScenarioKPIs;
  @readonly entity ScenarioChanges    as projection on db.ScenarioChanges;
  /**
   * Sales orders of a run, each with the same order in the run's baseline (Scenarios.baseline, e.g. the Base Version
   * for another IBP version): base_* are null when the run is its own baseline or the order is not in it.
   */
  @readonly entity Orders as select from db.OrderFulfillment as o
    left join db.Scenarios as s on s.ID = o.scenario
    left join db.OrderFulfillment as b on b.scenario = s.baseline and b.order_id = o.order_id and s.baseline <> o.scenario
  {
    key o.scenario, key o.order_id, o.item, o.customer, o.priority, o.product, o.location, o.req_week, o.req_date,
        o.order_qty, o.uom, o.confirmed_on_time, o.confirmed_late, o.unconfirmed, o.max_delay_weeks, o.status,
        o.primary_constraint_type, o.primary_constraint_object, o.revenue_at_risk_usd, o.schedule_lines,
        o.sold_to, o.customer_group, o.sales_org, o.distr_channel, o.order_type, o.net_value, o.currency,
        b.scenario        as base_scenario,
        b.status          as base_status,
        b.confirmed_late  as base_confirmed_late,
        b.unconfirmed     as base_unconfirmed,
        b.max_delay_weeks as base_max_delay_weeks
  };
  @readonly entity ConstraintEvents   as projection on db.ConstraintEvents;
  @readonly entity ComponentShortages as projection on db.ComponentShortages;
  @readonly entity CapacityLoad       as projection on db.CapacityLoad;
  @readonly entity Pegging            as projection on db.Pegging;
  @readonly entity PlanRuns           as projection on db.PlanRuns;
  @readonly entity Explanations       as projection on db.Explanations;
  @readonly entity DemandCoverage     as projection on db.DemandCoverage;
  @readonly entity CoverageGaps       as projection on db.CoverageGaps;
  @readonly entity ForecastFulfillment as projection on db.ForecastFulfillment;
  @readonly entity ForecastElements   as projection on db.ForecastElements;
  @readonly entity WhatIfChanges      as projection on db.WhatIfChanges;
  @readonly entity ExceptionStatus    as projection on db.ExceptionStatus;

  /** What-if (order-based): write a capacity change to a version (the one selected in the app, Base Version included;
      empty: the configured what-if version, e.g. PV0003); weeks: JSON [{ weekOf, hours }] (change in hours per week,
      spread over the week's working days). Returns JSON. */
  @requires: ['SupplyPlanner', 'Admin', 'PlanningAdmin']
  action   applyCapacity(planningArea : String, resource : String, weeks : LargeString, version : String) returns LargeString;
  /** Undo a what-if change: the days get their previous values back. Returns JSON. */
  @requires: ['SupplyPlanner', 'DemandPlanner', 'Admin', 'PlanningAdmin']
  action   undoCapacity(id : String) returns LargeString;
  /** Start the supply planning run on the changed version (settings of the Base Version's latest run) for the products
      that load the changed resource; the stored run is kept as it was (snapshot) to compare with. Returns JSON
      { started, jobName, jobCount, products, snapshot } or { started: false, reason } when IBP does not allow it. */
  @requires: ['SupplyPlanner', 'Admin', 'PlanningAdmin']
  action   runWhatIfPlan(planningArea : String, changeId : String, version : String) returns LargeString;
  /** Remove a run the app kept before a what-if planning run (ID ending in _BEFORE) from the app; IBP is not changed. */
  @requires: ['SupplyPlanner', 'Admin', 'PlanningAdmin']
  action   removeKeptRun(scenario : String) returns LargeString;
  /** Exceptions of a run (resources at full capacity, late / short orders, forecast not on time, shortages; time series:
      demand not covered, stock below safety stock), ranked, each with the actions that clear it; role: the planner role's
      exceptions only (supply, deployment, transport, demand; empty: all). Returns JSON { total, role, exceptions }. */
  function runExceptions(scenario : String, role : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns LargeString;

  /** Status of a started planning run job (S scheduled, R running, F finished, A aborted). Returns JSON. */
  function whatIfJobStatus(jobName : String, jobCount : String) returns LargeString;
  @readonly entity MasterNames        as projection on db.MasterNames;
  @readonly entity CapacityDrivers    as projection on db.CapacityDrivers;

  type RootCause {
    rank        : Integer;
    type        : String;   // MATERIAL | CAPACITY | LEAD_TIME | ALLOCATION | BACKLOG
    object      : String;
    location    : String;
    bomLevel    : Integer;
    week        : Integer;
    impactFgQty : Decimal(15, 2);
    impactUsd   : Decimal(17, 2);
    driver      : String;   // what changed / why the constraint binds
    evidence    : String;   // IDs of supply elements, resources, scenario changes
  }

  type Recommendation {
    lever             : String;
    detail            : String;
    quantifiedBenefit : String;
    feasibility       : String;
  }

  type Explanation {
    explanationId   : UUID;
    subjectType     : String;
    subjectId       : String;
    scenario        : String;
    headline        : String;
    narrative       : LargeString;
    rootCauses      : many RootCause;
    recommendations : many Recommendation;
    facts           : LargeString;   // JSON evidence (pegging chain, loads, balances)
    generatedBy     : String;
    streamId        : String;        // the agent's answer is streamed: POST /odata/v4/agent-stream/<streamId> (asked with header X-Agent-Stream: 1)
  }

  /** Why is this sales order late / short? Walks pegging to the root constraint. */
  function explainOrder(scenario : String, orderId : String, narrate : Boolean)            returns Explanation;

  /** Time-series planning area: the demand plan of the Base Version per product and month (actuals, statistical forecast,
      sales / marketing input, adjustments, final plan, consensus), accuracy and ABC/XYZ segment, read live from IBP (JSON) */
  function demandPlan(planningArea : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns LargeString;

  /** Why does the demand plan (one product, or all when product is empty) look like this; question: typed by the user (Flag T) */
  action   explainDemand(planningArea : String, product : String, question : String, flag : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String, scenario : String, proposePct : Decimal) returns Explanation;

  /** Demand override (Approve and write back of a demand exception): the product's final demand plan per month in the
      Base Version (override key figure ADJDEMANDPLANNINGQTY, spread over its customers and locations); months: JSON
      [{ month: 'YYYY-MM-01', final }]. Undo: undoCapacity with the returned id. Returns JSON. */
  /** promotion correction: placeholder write-back (recorded; nothing sent to IBP yet) */
  @requires: ['DemandPlanner', 'Admin', 'PlanningAdmin']
  action   applyPromoCorrection(planningArea : String, product : String, customer : String, location : String, promotion : String, weeks : LargeString) returns LargeString;
  @requires: ['DemandPlanner', 'Admin', 'PlanningAdmin']
  action   applyDemand(planningArea : String, product : String, months : LargeString, version : String, customer : String, location : String) returns LargeString;

  /** What a planner did with an exception (scope: run ID or DP:<planning area>; key: the exception's key): OPEN,
      APPROVED (proposal accepted, nothing written), WRITTEN (written back; changeId), DISMISSED (note: why). */
  @requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'PlanningAdmin']
  action   setExceptionStatus(scope : String, key : String, status : String, note : String, changeId : String, title : String, value : Decimal, currency : String) returns LargeString;
  /** The agent's recommendations for a run (view run, scenario) or a demand plan (view demand, planningArea), for the
      planner role and the filters: actions (add capacity, move stock, adjust the demand plan) with why, impact and the
      exceptions they clear; the other exceptions to watch; counts (JSON). */
  function briefing(view : String, scenario : String, planningArea : String, role : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns LargeString;
  /** The agent's briefing on these recommendations (narrative; streamed with header X-Agent-Stream: 1) */
  action   explainBriefing(view : String, scenario : String, planningArea : String, role : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;
  /** Write-back log: changes written to IBP, planning runs started, undos and planners' decisions, newest first (JSON). */
  function writeBackLog() returns LargeString;
  @readonly entity AutoApproveRules as projection on db.AutoApproveRules;
  /** Auto-approve rules with the learning statistics (planners' decisions so far per action type) and whether the
      user may change them (Admin): JSON { canChange, rules: [{ kind, label, planner, enabled, threshold, stats }] } */
  function autoApproveRules() returns LargeString;
  /** Admin: switch a rule on / off and set its threshold (80–99 %); when on, the open recommendations of that type at or
      above it are approved now (demand plan adjustments written to IBP). Returns JSON { approved: [...], failed: [...] } */
  @requires: ['Admin', 'PlanningAdmin']
  action   setAutoApprove(kind : String, enabled : Boolean, threshold : Integer) returns LargeString;
  /** Model simulation (demand planner): back-test forecast models on a product's monthly sales history from IBP:
      JSON { product, months, history, ibpMape, results: [{ model, name, short { mape, bias }, long { mape, bias } }], bestShort, bestLong } */
  function simulateModels(planningArea : String, product : String, alpha : Decimal) returns LargeString;
  /** Adopt models from a simulation: recorded as the product's model assignment (pending in IBP, it is master data),
      logged, and the product's model review approved. */
  @requires: ['DemandPlanner', 'Admin', 'PlanningAdmin']
  action   adoptModels(planningArea : String, product : String, modelShort : String, modelLong : String, alpha : Decimal) returns LargeString;
  @readonly entity ModelAssignments as projection on db.ModelAssignments;
  /** History cleansing proposal of a product (spike / promotion months): JSON { product, months: [{ month, actual, cleansed, proposed }], basis } */
  function cleansingProposal(planningArea : String, product : String) returns LargeString;
  /** Write the cleansed history of a product to IBP (Base Version, cleansed key figure, spread over customers and
      locations); months: JSON [{ month, value }]. Undo: undoCapacity with the returned id. Returns JSON. */
  @requires: ['DemandPlanner', 'Admin', 'PlanningAdmin']
  action   applyCleansing(planningArea : String, product : String, months : LargeString) returns LargeString;
  /** The signed-in user's planner roles: { id, planners: [demand | supply | deployment | transport], admin, readOnly, roles } */
  function whoami() returns LargeString;
  /** Integrated view of both planning areas per agent (demand, supply, deployment, transport): found, waiting,
      approved, written back, value at risk, top exceptions, and the write-back log (JSON); role: only that planner's
      agent (demand, supply, deployment, transport; empty: all); the filters apply to the lists of area (the planning
      area they were chosen in), as in its exception lists; with a role, only that area counts (roles are per area);
      scenario: the run shown (counts for its area instead of the Base Version / reference run). */
  function overview(role : String, area : String, scenario : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns LargeString;
  /** a planner workspace: ws = demand | supply | deployment; area (supply) = ts | obp; items with action and card, runs, network */
  function workspace(ws : String, area : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String, scenario : String) returns LargeString;

  /** Time-series planning area: exceptions of the demand plan (forecast accuracy, bias, consensus vs statistical, no
      forecast, AZ segment; demand not covered in a stored supply run: scenario, else the reference run), the planner
      role's only (supply: not covered / no forecast; empty or demand: all). Returns JSON { total, role, run, exceptions }. */
  function demandExceptions(planningArea : String, role : String, scenario : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns LargeString;

  /** Order-based run: why is the forecast of this product at this location confirmed late or not covered? */
  function explainForecast(scenario : String, product : String, location : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** Why is this component short, which finished goods and customers does it hit? */
  function explainShortage(scenario : String, product : String, location : String, narrate : Boolean) returns Explanation;

  /** Why is this resource overloaded, and how much is backlog (bow-wave) vs new demand? */
  function explainCapacity(scenario : String, resource : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** Why did this planning run produce this result compared with the baseline run?
      fromDate / toDate (optional, inclusive): only the date range selected in the app (orders by requested date, weekly data by week) */
  function explainRun(scenario : String, baseline : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** Natural-language question, routed to the right analysis and grounded in facts.
      flag (sent to the agent as Flag): T = typed by the user (default), B = a suggested question clicked in the app.
      orderId / product + customer: the order or product selected in the app; the question is about it unless it names another */
  action   ask(scenario : String, question : String, flag : String, orderId : String, product : String, customer : String, resource : String, location : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** KPIs of a planning area's runs within a date range (fromDate / toDate inclusive; orders by requested date, weekly data by week) */
  function rangeKpis(planningArea : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String)                       returns many ScenarioKPIs;

  /** Time-series run: demand not covered per product × customer within a date range */
  function rangeGaps(scenario : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String)                           returns many CoverageGaps;

  /** Products and locations of the planning area's stored runs (for the product / location filters).
      The functions above take the selection as fProduct / fLocation: one or more values, comma-separated */
  function filterValues(planningArea : String)                                            returns { products : many String; locations : many String; demandLocations : many String; supplyLocations : many String };

  /** First and last date the planning area's stored runs have data for (for the date range filter) */
  function dateBounds(planningArea : String)                                              returns { fromDate : Date; toDate : Date };

  type ChatAnswer {
    answer      : LargeString;
    generatedBy : String;
  }

  /** Free-text message passed straight to the agent (no planning analysis), e.g. "Which planned orders exist for FG126?".
      userName is used only when no user is signed in (local dev); otherwise the signed-in user is sent. */
  action   chat(message : String, userName : String, flag : String)                          returns ChatAnswer;

  /** Full multi-level pegging tree of an order as nested JSON */
  function peggingTree(scenario : String, orderId : String)                                 returns LargeString;

  /** Push results of an IBP / OBP planning run (e.g. from an SAP Integration Suite iFlow) */
  @requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'Viewer', 'Planner', 'PlanningAdmin']
  action   ingestPlanRun(run : {
    scenario : String; planningArea : String; runType : String;
  }, payload : LargeString)                                                                 returns String;

  type IBPScenario {
    ID             : String;
    name           : String;
    description    : String;
    planningArea   : String;
    state          : String;
    owner          : String;
    lastModifiedOn : Timestamp;
  }

  /** Scenarios defined in IBP (API_SCENARIO via the IBP destination); planningArea is optional */
  function ibpScenarios(planningArea : String)                                               returns many IBPScenario;

  type OrderSyncResult {
    scenario              : String;
    orders                : Integer;
    excluded              : Integer;   // sales order items left out: not updated in IBP since the cut-off
    cutoff                : Date;      // newest order update in the version minus updatedWithinDays, null = none
    notPlanned            : Integer;   // sales order items IBP has not planned yet (no confirmation from a planning run), left out
    notPlannedOrders      : String;    // their order numbers
    changedAfterRun       : Integer;   // sales order items changed in S/4 after the planning run: left out until the next run
    changedAfterRunOrders : String;    // their order numbers
    keptFromStore         : Integer;   // reload of the same run: sales order items kept with their stored values
    confirmationSource    : String;
    order_qty             : Decimal(17, 2);
    on_time_qty           : Decimal(17, 2);
    late_qty              : Decimal(17, 2);
    unconfirmed_qty       : Decimal(17, 2);
    on_time_fill_rate_pct : Decimal(6, 2);
    orders_on_time_pct    : Decimal(6, 2);
    fromStore             : Boolean;   // same planning run as stored (or no run job found): the stored data, nothing read from IBP
    reason                : String;    // why the stored data was kept: same-run | no-run-job | job-check-failed | ibp-not-reachable
    removed               : Boolean;   // the version is no longer in IBP and was removed from the app
    planningRun           : String;    // planning run job (job text)
    runFinishedAt         : Timestamp;
  }

  /** Pull OBP sales orders (API_SALES) of a planning area / version from IBP as one run, with lateness and KPIs */
  @requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'Viewer', 'Planner', 'PlanningAdmin']
  /** detailedPegging: false = without IBP's detailed pegging (the rebuilt pegging; the planner workspaces); default: with it */
  action   syncOrdersFromIBP(planningArea : String, versionId : String, simulationVersionId : Integer, detailedPegging : Boolean) returns OrderSyncResult;

  type ScenarioStatus {
    scenarioId          : String;
    planningArea        : String;
    run                 : String;     // latest confirmation run in the scenario (job text)
    runSummary          : String;
    runFinishedAt       : Timestamp;
    simulationVersionId : Integer;    // P_SIMVE of that run
    salesOrders         : Integer;    // rows IBP's order APIs return for that simulation version
    productionOrders    : Integer;
    purchaseItems       : Integer;
  }

  /** Live check of an IBP scenario: its latest order-based planning run and the order data IBP exposes for it */
  function ibpScenarioStatus(planningArea : String, scenarioId : String)                     returns ScenarioStatus;

  type IBPVersion {
    planningArea        : String;
    versionId           : String;    // e.g. __BASELINE, PV0003
    versionName         : String;    // e.g. Base Version, Test Version
    simulationVersionId : Integer;
    salesOrders         : Integer;   // sales order items in IBP
    run                 : String;    // latest confirmation run in the version (job text)
    runFinishedAt       : Timestamp;
    planningData        : Boolean;   // planning data API has sales orders for the version (false: treated as deleted)
  }

  /** Versions of a planning area that hold order-based planning sales orders in IBP */
  function ibpVersions(planningArea : String)                                                returns many IBPVersion;

  /** IBP connection settings the UI needs (configured planning area) */
  function ibpSettings()                                                                     returns { planningArea : String; destination : String; timeSeriesArea : String; planners : LargeString };

  type TsRunResult {
    code         : String;   // configured run, e.g. FIN
    label        : String;   // e.g. Finite heuristic
    scenario     : String;   // run in the app, e.g. SBPDEMO_FIN
    loaded       : Boolean;
    reason       : String;   // why it was not loaded
    jobText      : String;   // e.g. S&OP Operator - 106
    simulation   : String;
    scenarioName : String;   // IBP scenario, e.g. S_FINITE
    finishedAt   : Timestamp;
    coveragePct  : Decimal(6, 2);
    fromStore    : Boolean;  // same run as stored (or no run found): the stored data, nothing read from IBP
  }

  /** Load the time-series supply runs (cds.requires.ibp.timeSeries.runs) of a planning area from IBP: all, or one by code */
  @requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'Viewer', 'Planner', 'PlanningAdmin']
  action   syncTimeSeriesFromIBP(planningArea : String, run : String)                         returns { planningArea : String; runs : many TsRunResult };

  /** Time-series run: why is demand for this product (optionally one customer) not covered? */
  function explainCoverage(scenario : String, product : String, customer : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** Pull key figures / order data for a scenario from IBP via the IBP destination */
  @requires: ['DemandPlanner', 'SupplyPlanner', 'DeploymentPlanner', 'TransportPlanner', 'Admin', 'Viewer', 'Planner', 'PlanningAdmin']
  action   syncFromIBP(scenario : String, planningArea : String, versionId : String)         returns String;
}
