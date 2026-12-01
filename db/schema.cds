namespace hx.ibp.explain;

using { cuid, managed } from '@sap/cds/common';

// ---------------------------------------------------------------------------
// Planning runs / scenarios (IBP scenario or version, or OBP planning run)
// ---------------------------------------------------------------------------
entity Scenarios {
  key ID          : String(30);
      name        : String(80);
      description : String(1000);
      baseline      : String(30);   // run to compare against; null = BASE
      planning_area : String(20);   // IBP planning area the run belongs to
      run_job       : String(120);  // IBP planning run job that produced the data (job text, e.g. #OBP004)
      run_finished_at : Timestamp;  // when that job finished
      version_id    : String(20);   // IBP version (e.g. __BASELINE, PV0003)
      version_name  : String(80);   // its name in IBP (e.g. Base Version, Test Version)
      simulation_version : Integer; // IBP SimulationVersionID of the version (e.g. -4685)
      plan_type     : String(10);   // OBP = order-based, TS = time-series supply run
      simulation    : String(40);   // time-series run: scenario / simulation ID it planned in (job parameter S_SIMUL)
      scenario_name : String(80);   // time-series run: IBP scenario name (e.g. S_FINITE)
      not_planned   : String(500);  // order-based run: sales orders IBP has not planned yet (no confirmation from a planning run), left out
      forecast_info : String(500);  // order-based run: why forecast fulfilment is not available (IBP could not provide it), null = read
      changed_after_run : LargeString; // order-based run: sales orders changed in S/4 after the planning run, left out until the next run
      load_version  : Integer;      // order-based run: version of what the load stored (see OBP_LOAD_VERSION); older runs are loaded again
      planning_start : Date;        // order-based run: first day the run plans from (planning date moved by the reference day)
      reference_day  : String(10);  // order-based run: reference day of the run (TOD, NWEEK, NMONTH)
}

entity PlanRuns : cuid, managed {
  scenario      : String(30);
  planning_area : String(20);   // e.g. SAPIBP1 (time-series) or the OBP planning area
  run_type      : String(20);   // TS_HEURISTIC | TS_OPTIMIZER | OBP_PRIORITY | SIMULATOR
  source        : String(20);   // IBP | CPI | SIMULATOR
  status        : String(20);
  started_at    : Timestamp;
  finished_at   : Timestamp;
  note          : String(500);
}

/** What changed in a scenario versus baseline (drivers for explanations) */
entity ScenarioChanges {
  key ID             : String(20);
      scenario       : String(30);
      object_type    : String(30);   // PURCHASE_ORDER | RESOURCE | SALES_ORDER | ...
      object_id      : String(60);
      product        : String(40);
      location       : String(20);
      attribute      : String(40);
      base_value     : Decimal(15, 2);
      scenario_value : Decimal(15, 2);
      reason         : String(200);
}

// ---------------------------------------------------------------------------
// Planning results
// ---------------------------------------------------------------------------
entity OrderFulfillment {
  key scenario                  : String(30);
  key order_id                  : String(20);
      item                      : String(6);
      customer                  : String(20);
      priority                  : Integer;
      product                   : String(40);
      location                  : String(20);
      req_week                  : Integer;
      req_date                  : Date;
      order_qty                 : Decimal(15, 2);
      uom                       : String(10);   // unit of measure (IBP ProductBaseUnit, e.g. PC)
      confirmed_on_time         : Decimal(15, 2);
      confirmed_late            : Decimal(15, 2);
      unconfirmed               : Decimal(15, 2);
      max_delay_weeks           : Integer;
      status                    : String(10);   // ON_TIME | LATE | SHORT
      primary_constraint_type   : String(20);
      primary_constraint_object : String(80);
      revenue_at_risk_usd       : Decimal(17, 2);
      schedule_lines            : String(200);
      // order attributes from IBP (sales order field catalog), as OBP demand prioritization rules use them;
      // priority above = IBP delivery priority
      sold_to                   : String(20);
      customer_group            : String(10);
      sales_org                 : String(10);
      distr_channel             : String(4);
      order_type                : String(10);
      net_value                 : Decimal(17, 2);
      currency                  : String(5);
}

/** One row per binding constraint detected at the requested date of an order */
entity ConstraintEvents {
  key event_id                : String(60);
      scenario                : String(30);
      order_id                : String(20);
      customer                : String(20);
      fg_product              : String(40);
      fg_location             : String(20);
      req_week                : Integer;
      fg_shortfall_qty        : Decimal(15, 2);
      is_primary              : Boolean;
      constraint_type         : String(20);   // MATERIAL | CAPACITY | LEAD_TIME
      constraint_object       : String(80);
      constraint_product      : String(40);
      constraint_location     : String(20);
      constraint_week         : Integer;
      bom_level               : Integer;
      component_shortfall_qty : Decimal(15, 2);
      supplier                : String(20);
      root_cause_path         : String(1000);
      detail                  : String(500);  // what happened, from the data (e.g. receipt date vs need date)
}

/** Time-phased requirement vs supply for purchased components (TS view) */
entity ComponentShortages {
  key scenario          : String(30);
  key product           : String(40);
  key location          : String(20);
  key week              : Integer;
      bom_level         : Integer;
      supplier          : String(20);
      week_date         : Date;
      requirement_qty   : Decimal(15, 2);
      supply_qty        : Decimal(15, 2);
      cum_requirement   : Decimal(17, 2);
      cum_supply        : Decimal(17, 2);
      projected_balance : Decimal(17, 2);
      shortage_flag     : Boolean;
      safety_stock      : Decimal(17, 2); // time-series runs: shortage = projected stock below safety stock
}

/** Time-series runs: consensus demand vs constrained (covered) demand per product, customer and week */
/**
 * Order-based run: open forecast per product, location and week of the forecast, and how the run fulfils it (IBP key
 * figures summed over the forecast priority classes): on time, late, and not covered (open − on time − late)
 */
entity ForecastFulfillment {
  key scenario      : String(30);
  key product       : String(40);
  key location      : String(20);
  key week_date     : Date;
      week          : Integer;
      open_qty      : Decimal(15, 2);
      on_time_qty   : Decimal(15, 2);
      late_qty      : Decimal(15, 2);
      uncovered_qty : Decimal(15, 2);
}

/**
 * Order-based run: IBP's forecast elements (forecast orders) of the products and locations with forecast not on time,
 * from IBP's detailed pegging: the day each is pegged to (IBP keeps no other date for an element), the quantity its
 * first-level supply covers and that supply. Their pegging traces are in Pegging (order_id 'FC#<element_id>').
 */
entity ForecastElements {
  key scenario    : String(30);
  key element_id  : String(20);
      product     : String(40);
      location    : String(20);
      pegged_date : Date;
      week_date   : Date;
      week        : Integer;
      qty         : Decimal(15, 2);
      supply      : String(80);
}

entity DemandCoverage {
  key scenario      : String(30);
  key product       : String(40);
  key customer      : String(40);
  key week          : Integer;
      week_date     : Date;
      demand_qty    : Decimal(15, 2);
      covered_qty   : Decimal(15, 2);
      uncovered_qty : Decimal(15, 2);
}

/** Time-series runs: demand coverage per product and customer over the horizon (the run's "late orders" list) */
entity CoverageGaps {
  key scenario              : String(30);
  key product               : String(40);
  key customer              : String(40);
      demand_qty            : Decimal(17, 2);
      covered_qty           : Decimal(17, 2);
      uncovered_qty         : Decimal(17, 2);
      coverage_pct          : Decimal(6, 1);
      first_short_week_date : Date;
      weeks_short           : Integer;
      // statistical forecast of the product for the customer (Base Version): picked algorithm, time-series property,
      // model fit error; several locations with different values are joined with " / "
      forecast_algorithm    : String(120);
      ts_property           : String(160);
      forecast_mape         : Decimal(8, 2);
}

entity CapacityLoad {
  key scenario                 : String(30);
  key resource                 : String(40);
  key week                     : Integer;
      location                 : String(20);
      week_date                : Date;
      available_hours          : Decimal(10, 2);
      constrained_load_hours   : Decimal(10, 2);
      unconstrained_load_hours : Decimal(10, 2);
      utilization_pct          : Decimal(6, 1);
      overload_hours           : Decimal(10, 2);
      unit                     : String(10);  // H = hours (work centers); EA etc. = pieces (supplier capacity)
      scrap_hours              : Decimal(10, 2); // order-based: part of the load for assembly scrap (ordered above good quantity)
}

/**
 * What loads a capacity constraint (a work center at or above capacityTrace.minUtilizationPct in some week), per week:
 * order-based runs: the sales orders its production orders are pegged to (kind ORDER; production not pegged to a sales
 * order: kind UNPEGGED); time-series runs: the products produced on it (kind PRODUCT). Hours add up to the week's load.
 */
entity CapacityDrivers {
  key scenario          : String(30);
  key resource          : String(40);
  key week              : Integer;
  key driver_id         : String(60);   // sales order, 'FC:<product>@<location>' for open forecast, '#<product>' for production not pegged, or product
      kind              : String(10);   // ORDER | FORECAST | UNPEGGED | PRODUCT
      week_date         : Date;
      order_id          : String(20);
      customer          : String(40);
      product           : String(40);
      location          : String(20);   // order-based: ship-from of the sales order; time series: production location
      req_date          : Date;         // requested date of the sales order; forecast: its earliest week
      status            : String(10);   // the sales order's status (ON_TIME | LATE | SHORT | NOTPLANNED: not planned by IBP yet)
      slack_days        : Integer;      // requested date minus the earliest production in that week
      units             : Decimal(15, 2); // good units produced on the resource for it that week
      ordered_units     : Decimal(15, 2); // order-based: its share of the production orders' ordered quantity (incl. assembly scrap and rounding): what loads the resource
      order_qty         : Decimal(15, 2); // the sales order's quantity (units = the part produced on the resource that week)
      hours             : Decimal(12, 2); // load on the resource for it that week (incl. assembly scrap)
      production_orders : String(500);  // order-based: the production order (one per row)
      receipt_date      : Date;           // order-based: its goods receipt
      po_qty            : Decimal(15, 2); // order-based: its whole ordered quantity (incl. assembly scrap)
      seconds_per_unit  : Decimal(10, 2); // order-based: time per unit on the resource (PDS: CAPACONSUMPTION / CAPACITYBASEQTY)
      rest_of_order     : String(1000);   // order-based: how the rest of the sales order is covered for this component (JSON: np, runWeek, r: [why, product, location, units])
      component         : String(40);   // order-based: the product made on the resource for it (e.g. PCBA-TCU for a TCU-5G order)
      order_units       : Decimal(15, 2); // order-based: sales order (forecast) units this production covers, without scrap of the levels above
}

/** Multi-level pegging: sales order -> FG -> PCBA -> module -> chip supply element */
entity Pegging {
  key peg_id           : String(40);
      scenario         : String(30);
      parent_peg_id    : String(40);
      order_id         : String(20);
      customer         : String(20);
      fg_product       : String(40);
      peg_depth        : Integer;
      bom_level        : Integer;
      product          : String(40);
      location         : String(20);
      need_week        : Integer;
      need_date        : Date;
      supply_type      : String(30);
      supply_element   : String(80);
      supply_week      : Integer;
      supply_date      : Date;
      pegged_qty       : Decimal(15, 2);
      fg_commit_week   : Integer;
      order_req_week   : Integer;
      backlog_recovery : Boolean;
      supplier         : String(20);   // supplier / subcontractor of a purchase receipt
      is_cause         : Boolean;      // the delay of the order starts here
      uom              : String(10);   // base unit of measure of the product
      resource         : String(40);   // production orders: resource they load (PDS), the most loaded one in that week
      resource_hours   : Decimal(12, 2); // hours this order's share needs on that resource
}

entity ScenarioKPIs {
  key scenario              : String(30);
      orders                : Integer;
      order_qty             : Decimal(17, 2);
      on_time_qty           : Decimal(17, 2);
      late_qty              : Decimal(17, 2);
      unconfirmed_qty       : Decimal(17, 2);
      on_time_fill_rate_pct : Decimal(6, 2);
      orders_on_time_pct    : Decimal(6, 2);
      revenue_at_risk_usd   : Decimal(17, 2);
      top_constraints       : String(1000);
}

/** Names of customers and locations from IBP master data, shown next to their IDs (no entry = no real name in IBP) */
entity MasterNames {
  key kind : String(10);   // CUSTOMER | LOCATION
  key id   : String(40);
      name : String(120);
}

/** Audit trail of generated explanations (facts + narrative) */
/** What-if changes written to IBP from the app (audit and Undo): one row per change, with the days written and their
    previous values */
entity WhatIfChanges : managed {
  key ID            : UUID;
      planning_area : String(20);
      version       : String(20);    // the version changed: the one selected in the app (e.g. PV0003 or __BASELINE)
      resource      : String(40);
      kind          : String(30);    // ADJUST_CAPACITY
      status        : String(20);    // WRITTEN | REJECTED | UNDONE | UNDO_REJECTED
      changed_by    : String(80);
      undone_by     : String(80);
      weeks         : LargeString;   // the change per week (hours)
      written       : LargeString;   // the days written (before / after)
      originals     : LargeString;   // the days' previous adjustment (null = none), for Undo
      messages      : String(1000);  // IBP's messages
      job_name      : String(40);    // planning run started on the version
      job_count     : String(20);
      snapshot      : String(30);    // the stored run as it was before the planning run (compared with the new run)
}

/**
 * What a planner did with an exception (approve, write back, dismiss, reopen); scope: the run (scenario ID) or the
 * demand plan (DP:<planning area>), key: the exception's stable key (type|object). No row: open.
 */
entity ExceptionStatus : managed {
  key scope      : String(40);
  key ekey       : String(120);
      status     : String(12);    // OPEN | APPROVED | WRITTEN | DISMISSED
      note       : String(500);   // what was approved / why dismissed
      change_id  : String(36);    // the WhatIfChanges entry when written back
      title      : String(200);   // the exception as shown, for the log
      value      : Decimal(15, 2); // value at risk when known
      currency   : String(5);
}

/**
 * Auto-approve rules (Admin): per action type, on / off and the confidence threshold; when on, open recommendations
 * of that type at or above the threshold are approved by the agent (demand plan adjustments written to IBP), logged
 * like a planner's decision. Capacity changes and model reviews are never automatic.
 */
entity AutoApproveRules : managed {
  key kind      : String(12);   // OVERRIDE | CLEANSE | MOVE | MASTERDATA
      enabled   : Boolean default false;
      threshold : Integer default 90;
}

/**
 * Forecast model assignments adopted from a model simulation (demand planner): models for months 1–3 and 4–9, with
 * the back-tested error before (IBP's current forecast error) and after. Model assignment is IBP master data: it is
 * recorded here and applied in IBP (pending).
 */
entity ModelAssignments : cuid, managed {
  planning_area : String(20);
  product       : String(40);
  model_short   : String(10);
  model_long    : String(10);
  alpha         : Decimal(4, 2);
  error_now     : Decimal(6, 1);   // IBP's forecast error (MAPE) today
  error_short   : Decimal(6, 1);   // back-tested, months 1–3
  error_long    : Decimal(6, 1);   // back-tested, months 4–9
  status        : String(12);      // PENDING (to apply in IBP) | APPLIED
}

entity Explanations : cuid, managed {
  scenario     : String(30);
  subject_type : String(20);  // ORDER | SHORTAGE | CAPACITY | RUN | QUESTION
  subject_id   : String(80);
  question     : String(1000);
  headline     : String(500);
  narrative    : LargeString;
  facts        : LargeString; // JSON evidence the narrative was grounded on
  generated_by : String(80);
}

/**
 * What changed since the last run: the issues of a workspace (scope: workspace, planning type and run) as seen in the
 * current run (gen current) and the one before (gen previous); a new run moves current to previous (srv/lib/changes.js).
 */
entity ItemSnapshots {
  key scope    : String(80);
  key gen      : String(10);    // current | previous
  key ekey     : String(200);
      run      : String(60);    // the run (its finish time) or the day (demand plan) the issues belong to
      title    : String(300);
      severity : String(10);
      impact   : Decimal(17, 2);
      seen_at  : Timestamp;
}
