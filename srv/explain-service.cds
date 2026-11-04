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
  function explainCapacity(scenario : String, resource : String, narrate : Boolean)          returns Explanation;

  /** Why did this planning run produce this result compared with the baseline run? */
  function explainRun(scenario : String, baseline : String, narrate : Boolean)               returns Explanation;

  /** Natural-language question, routed to the right analysis and grounded in facts */
  action   ask(scenario : String, question : String)                                       returns Explanation;

  type ChatAnswer {
    answer      : LargeString;
    generatedBy : String;
  }

  /** Free-text message passed straight to the agent (no planning analysis), e.g. "Which planned orders exist for FG126?".
      userName is used only when no user is signed in (local dev); otherwise the signed-in user is sent. */
  action   chat(message : String, userName : String)                                         returns ChatAnswer;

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
    excluded              : Integer;   // sales order items left out: requested before the cut-off date
    cutoff                : Date;      // requested-date cut-off (orderCutoffDays), null = none
    confirmationSource    : String;
    order_qty             : Decimal(17, 2);
    on_time_qty           : Decimal(17, 2);
    late_qty              : Decimal(17, 2);
    unconfirmed_qty       : Decimal(17, 2);
    on_time_fill_rate_pct : Decimal(6, 2);
    orders_on_time_pct    : Decimal(6, 2);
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
  }

  /** Versions of a planning area that hold order-based planning sales orders in IBP */
  function ibpVersions(planningArea : String)                                                returns many IBPVersion;

  /** IBP connection settings the UI needs (configured planning area) */
  function ibpSettings()                                                                     returns { planningArea : String; destination : String };

  /** Pull key figures / order data for a scenario from IBP via the IBP destination */
  @requires: 'PlanningAdmin'
  action   syncFromIBP(scenario : String, planningArea : String, versionId : String)         returns String;
}
