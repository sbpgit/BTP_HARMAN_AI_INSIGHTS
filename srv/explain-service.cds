using hx.ibp.explain as db from '../db/schema';

@path: '/odata/v4/explain'
@requires: ['Planner', 'PlanningAdmin']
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
  }

  /** Why is this sales order late / short? Walks pegging to the root constraint. */
  function explainOrder(scenario : String, orderId : String, narrate : Boolean)            returns Explanation;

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
  action   ask(scenario : String, question : String, flag : String, orderId : String, product : String, customer : String, resource : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** KPIs of a planning area's runs within a date range (fromDate / toDate inclusive; orders by requested date, weekly data by week) */
  function rangeKpis(planningArea : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String)                       returns many ScenarioKPIs;

  /** Time-series run: demand not covered per product × customer within a date range */
  function rangeGaps(scenario : String, fromDate : Date, toDate : Date, fProduct : String, fLocation : String)                           returns many CoverageGaps;

  /** Products and locations of the planning area's stored runs (for the product / location filters).
      The functions above take the selection as fProduct / fLocation: one or more values, comma-separated */
  function filterValues(planningArea : String)                                            returns { products : many String; locations : many String };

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
  @requires: 'PlanningAdmin'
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
  @requires: 'PlanningAdmin'
  action   syncOrdersFromIBP(planningArea : String, versionId : String, simulationVersionId : Integer) returns OrderSyncResult;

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
  function ibpSettings()                                                                     returns { planningArea : String; destination : String; timeSeriesArea : String };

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
  @requires: 'PlanningAdmin'
  action   syncTimeSeriesFromIBP(planningArea : String, run : String)                         returns { planningArea : String; runs : many TsRunResult };

  /** Time-series run: why is demand for this product (optionally one customer) not covered? */
  function explainCoverage(scenario : String, product : String, customer : String, narrate : Boolean, fromDate : Date, toDate : Date, fProduct : String, fLocation : String) returns Explanation;

  /** Pull key figures / order data for a scenario from IBP via the IBP destination */
  @requires: 'PlanningAdmin'
  action   syncFromIBP(scenario : String, planningArea : String, versionId : String)         returns String;
}
