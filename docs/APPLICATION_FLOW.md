# IBP Planning Explainer – Application Flow and APIs

The IBP Planning Explainer is a SAP BTP app (CAP Node.js, HTML5 UI) that loads planning results from SAP IBP, analyses them, and has an AI agent explain them to planners.

It covers two kinds of planning:

| Planning area | Kind | What the app explains |
|---|---|---|
| **OBP7F** | Order-based planning (OBP) | Sales orders that are late or short, why (pegging down to components and resources), capacity constraints and the sales orders behind them |
| **SBPDEMO** | Time-series supply planning (S&OP operator runs) | Demand not covered per product and customer, comparison of the infinite heuristic, finite heuristic and optimizer runs, capacity constraints and the products behind them, the statistical forecast behind the demand |

Status: 16 Nov 2026. IBP tenant `my308633-api.scmibp1.ondemand.com`.

---

## 1. Architecture

```
Browser (planner)
   │  SAP Build Work Zone / launchpad
   ▼
Managed approuter ── HTML5 app "ibpplanexplainer" (app/explainer/index.html, from the HTML5 Application Repository)
   │  route /odata  → destination hx-explainer-srv-api (forwards the XSUAA token)
   ▼
CAP service "hx-explainer-srv"  (Node.js, /odata/v4/explain)
   ├─ HANA (HDI)  ← loaded runs, analysis results, explanations
   ├─ destination IBPExternal       → IBP order, planning data, master data and scenario APIs
   ├─ destination IBPExternal_JOBS  → IBP application job API
   └─ destination AI_Agent_Harman   → AI agent (POST /chat)
```

| Part | Where | Notes |
|---|---|---|
| UI | `app/explainer/index.html` | One page: planning area picker, run chips, KPIs, question box, explanation, pegging trace, capacity trace, order / coverage list, capacity constraints |
| Service | `srv/explain-service.cds`, `srv/explain-service.js` | OData V4 service `ExplainService` at `/odata/v4/explain` |
| IBP order-based load | `srv/lib/ibp-connector.js` | `syncOrdersFromIBP`: sales, supply, stock, capacity, pegging, causes, capacity trace |
| IBP time-series load | `srv/lib/ibp-timeseries.js` | `syncTimeSeriesFromIBP`: operator runs, coverage, stock, capacity, forecast profile, product breakdown |
| Names | `srv/lib/ibp-names.js` | Customer and location names from IBP master data |
| Pegging | `srv/lib/ibp-pegging.js` | Reconstructed multi-level pegging and delay causes |
| Analysis | `srv/lib/rootcause.js`, `srv/lib/repo.js` | Figures and causes for runs, orders, products, resources |
| Agent messages | `srv/lib/narrator.js` | Builds the message to the agent, calls it, falls back to a template |
| Data model | `db/schema.cds` | Tables listed in section 6 |
| Deployment | `mta.yaml`, `xs-security.json` | MTA with service, DB deployer, HTML5 content, destinations |

Database: SQLite in memory when run locally (`cds watch`), so it is empty after every restart. On BTP it is HANA, so loaded runs stay until the next load.

---

## 2. Application flow

### 2.1 Opening the app

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as CAP service
  participant I as IBP
  B->>S: GET /Scenarios, /ScenarioKPIs, /MasterNames (runs already loaded, results, names)
  B->>S: GET /ibpSettings(), /ibpScenarios() (planning areas for the picker)
  B->>S: GET /ibpVersions(planningArea='OBP7F') (versions with sales orders)
  B->>S: POST /syncOrdersFromIBP {OBP7F, __BASELINE}  (every page load)
  S->>I: order, planning data, master data and job APIs (section 3.1)
  S-->>B: load result (orders, left out, not planned, KPIs)
  B->>S: GET /explainRun(...,narrate=true) for the best run
  Note over B: explanation area: "The AI agent is writing the summary of …" (page stays usable)
  S->>I: (agent reads IBP itself)
  S-->>B: AI summary
```

1. **Planning area picker:** lists the configured areas (OBP7F, SBPDEMO) and areas that have IBP scenarios. The heading changes with the area: "Order Based Planning" for OBP7F, "Time Series Planning" for SBPDEMO.
2. **Run check on open:** the first time an area is shown after the page loads, the service checks each stored run against IBP's latest planning run job (job text and finish time): the Base Version and the other stored versions for OBP7F, the three operator runs for SBPDEMO. The **Reload … from IBP** link runs the same check.
   - **Same run:** the stored run is shown; IBP's planning data is not read (about 2 s). Values changed in IBP without a new run (capacity, sales orders, master data) stay as they were at the first load after the run; sales orders changed after the run are left out even at that first load (see below).
   - **New run** (other finish time, or another simulation version / scenario): only that run's stored data is deleted and loaded again from IBP.
   - **The run as IBP planned it (order-based):** IBP keeps receiving S/4 changes after a run (requested dates, quantities, new or deleted orders); they show in the app only after the next planning run.
     - **Changed after the run:** sales order items whose data changed in IBP after the run finished (`IBPSlsStateRefDateTime` later than the job's finish time) are left out of the lists, KPIs, pegging trace and explanations, listed under the KPIs ("N sales orders changed in S/4 after this planning run; shown after the next run") and stored with the run (`changed_after_run`). In the capacity trace they stay (their production loads the resource), marked "changed in S/4 after the run", without the changed date; in the rebuilt pegging their demand is what the run confirmed for them.
     - **Reload of the same run** (stored by an older app version, incomplete load): sales orders already stored keep their stored values, also when S/4 changed or deleted them since; only orders not stored yet come from IBP (and are left out when they changed after the run).
     - The updated-within cutoff (`updatedWithinDays`) counts from the newest change up to the run, so later S/4 updates do not move it.
     - **Order attributes:** each sales order item is stored with the attributes OBP demand prioritization rules sort by, from IBP's sales order field catalog (`_IBPSlsDocFieldCatalog`): delivery priority (`priority`), sold-to, customer group, sales organization, distribution channel, order type, net value and currency. They are shown under each order in Orders not on time and sent to the agent with an order request ("Order attributes in IBP (as demand prioritization uses them): …"; not with typed questions, Flag T). The prioritization rules themselves are not readable: the planning run job names only the planning profile (e.g. BP_SUPPLY_03), and no IBP service for the rules is open to the app's communication users.
     - Not locked: capacity, stock, planned and production orders and purchasing documents. IBP's APIs have no change time for them, so a load reads them as they are at that moment; the earlier the first load after the run, the closer they are to the run.
   - **No run job found** (e.g. the run is older than the job look-back, 60 days for OBP and 30 for time series, or another job template), or the job check fails: the stored run is kept. With nothing stored, it is loaded once.
   - **Incomplete load:** when capacity, production data structures, supplier lanes, stock or forecast could not be read (or capacity / production data structures came back empty), or a time-series shared read failed or a run has no capacity, the run is stored as incomplete (load_version 0, PlanRuns status INCOMPLETE with what was not read) and loaded again on the next open, even without a new planning run. Zero consumed capacity in IBP is data, not an incomplete load.
   - **Planning start (reference day):** an order-based run plans from its planning date moved by its reference day (`P_REFDAY`: TOD = that day, NWEEK = next week's first day `P_WDAY`, NMONTH = next month); stored as `planning_start` / `reference_day`, shown in the run description and sent to the agent (`Planning start: …`). Nothing is confirmed before it: an order requested earlier whose supply is there (e.g. stock on hand) gets the cause "requested before the planning run starts; supply is available" instead of no cause, and the pegging trace says so. The run scope (weeks, production) starts with that week.
   - **Version or scenario no longer in IBP:** removed from the app (OBP: versions without sales orders in `ibpVersions`; time series: the run's scenario is missing from the Scenario API). Nothing is removed when IBP does not answer.
   - Customer and location names are refreshed on every check.
   Showing the area again in the same session reuses the result.
3. **Shared loads:** if several users open the app at the same moment, they share one load.
   **Date range filter** (next to the planning area; one per area, remembered in the browser), like IBP's Time Settings in the Excel add-in, fixed periods (no rolling): time level Week / Month / Quarter / Year (no Day: IBP's capacity, demand and stock are weekly), From and To periods labelled as in IBP (W47 2026, NOV 2026, Q4 2026, 2026), listed for the dates the area's runs have data for (`dateBounds`), the current period in bold. Changing the level keeps the dates and widens them to whole periods; From after To is swapped; × shows all dates again.
   - Sales orders count by **requested date**; weekly data (capacity, capacity trace, demand coverage, stock) by week: a week belongs to the period that holds its Thursday (most of its days, ISO rule), so a week crossing a month or quarter end counts in one period only.
   - **Capacity trace per period:** with time level Month, Quarter or Year the trace shows one bar per period (the weeks added up, e.g. JAN 2027 (4 weeks)), and picking a period lists the sales orders (time series: products) summed over its weeks; "x of y" and the rest line are per period ("rest: 65 in MAR 2027"). With Week the bars are weeks (IBP's capacity is weekly).
   - KPIs, run chips (ranking and %), Orders not on time, Demand not covered (`rangeGaps`, calculated from the weekly coverage), capacity constraints and capacity trace follow the range; so do the explanations (`fromDate` / `toDate` on `explainRun`, `explainCapacity`, `explainCoverage`, `ask`).
   - The agent gets `Date range: <from> to <to> (CWxx – CWyy)` in the IBP context; for time-series runs it replaces the planning horizon line.
   - Not changed by the range: the pegging trace of an order, and the list of orders not planned by IBP yet (no stored dates). Nothing is read from IBP when the range changes.
   **Product and location filter** (next to the date range; **multiple selection**: checkboxes with a search, "All" by default; with or without dates; remembered with the range). The lists hold the products and locations of the area's stored runs (`filterValues`). The button shows All, the one value or "3 products"; the selection applies with Apply or when the list closes (click outside), Escape discards it.
   - **Products:** sales orders (OBP) or demand coverage (TS) of the selected products; KPIs and run chips are recalculated for them. Capacity constraints keep the resources that make one of the products or one of their components (capacity trace rows). In the capacity trace the selected products' rows are shown and the rest of the period's load is one **Other products** row, so the rows still add up to the resource's load. Stock lists keep the products.
   - **Locations:** sales orders by ship-from location, resources and stock at the selected locations.
   - The explanations get the filter (`fProduct` / `fLocation`, comma-separated), and the agent gets `Filter: products <X>, <Y>; location <Z>` in the IBP context. Changing the filter reads nothing from IBP.
4. **IBP unreachable:** the app shows the run as last loaded and says so.
5. **Waiting:** a full-page overlay is shown while the check runs (about 2 s) and while a new run loads from IBP (OBP7F ~8 s, SBPDEMO ~10 s). While the AI agent works (30–60 s), the explanation area says what it is preparing, with a timer and Cancel; the rest of the page stays usable.
6. **Run chips:** sorted by result, best first (on-time fill rate for OBP, demand coverage for time series), each with its percentage. The best run is selected. Dashed chips are IBP versions not loaded yet; clicking one loads it.

### 2.2 Loading an order-based version (OBP7F)

`POST /syncOrdersFromIBP {planningArea, versionId}`:

1. **Sales orders** with schedule lines and IBP confirmations (`IBPSlsDocItem`). IBP's OData V4 APIs are read 1,000 rows per request (250 for sales orders with expanded items), 4 requests at a time, checked against `$count`.
2. **Lateness per order:** confirmations are matched against requested schedule lines, first in, first out, giving quantity on time, late and unconfirmed, and the delay in weeks. Dates are converted from UTC to plant time (`timeZone`).
3. **Orders left out:**
   - Orders whose data has not changed in IBP within `updatedWithinDays` (30) of the newest change, e.g. orders S/4 still sends as open but has not updated for a year.
   - Orders IBP has **not planned yet** (no confirmation from a planning run, lateness type 0). They are named in a note instead.
4. **Read in parallel:**
   - **Planning run:** the latest finished OBP run of the version (job API), incl. its planning date (`P_DATE`).
   - **Version name.**
   - **Supply:** production orders and components, purchase / transfer / subcontracting documents.
   - **Stock on hand:** `STOCKINIT`.
   - **Capacity:** weekly consumption vs **Capacity Available Final** (`CAPACITYAVAILABLEFIN`, incl. planners' adjustments), in hours or pieces.
   - **Production data structure resources** (`BP8PDSRES`) and **supplier-capacity lanes** (`BP8TLANERESOURCE`).
   - **Confirmed forecast:** `FORECASTCONSTREXT`.
5. **Pegging** (section 4.1): sales order → transfers → production → components → purchases / stock. The confirmed forecast is pegged too, after the sales orders.
6. **Causes:** for every late or short order, the link where the delay starts: MATERIAL, LEAD_TIME, CAPACITY or PAST_DUE.
7. **Run scope for capacity** (section 4.2): products of the orders shown and their supply chain; resources the run planned on; weeks from the planning date.
8. **Capacity trace** (section 4.2): for work centers at 95% or more in some week, which sales orders, forecast or unpegged production their load serves.
9. **Planning run name:** "Order-Based Planning: Supply Planning Run" and its finish time.
10. **Store:** orders, pegging (late and short orders only), causes, capacity, capacity drivers, KPIs, run. Rows are written in batches of 2,000.
11. **Names:** customer and location names are refreshed from IBP master data.

### 2.3 Loading the time-series runs (SBPDEMO)

`POST /syncTimeSeriesFromIBP {planningArea}`:

1. **Find the runs:** for each configured run (`timeSeries.runs`: S&OP Operator 101 / 106 / 102), the latest finished job is read from the job API. Its parameters give:
   - the scenario's simulation ID (`S_SIMUL`);
   - the version (`S_VERS`);
   - the planning unit (`S_PL_UNT` = SUB_PoC).
2. **Once per load, shared by all runs:**
   - the statistical forecast profile (algorithm, time-series property, MAPE) from the Base Version;
   - the capacity usage of the Base Version without scenario (load from planning outside the runs);
   - production resources and sources (which products load which resource, consumption per unit).
3. **Per run,** from its scenario, weekly from `fromDate` (CW46 2026) to `toDate` (CW24 2028):
   - **Demand coverage:** consensus demand vs constrained demand per product and customer. Not covered = demand − covered.
   - **Supply and stock:** per product and location, only the planning unit's products and locations (`PLUNITID`).
   - **Capacity:** only resources at the planning unit's locations whose usage the run changed. Converted from seconds to hours.
   - **Capacity drivers:** for resources at 95% or more, the products produced on them each week.
   - **KPIs:** demand covered %. Runs are compared with the reference run (Infinite heuristic).
4. **Names:** refreshed as for OBP.

### 2.4 Explanations (AI)

Every explanation follows the same path:

```
UI click or question ─► service: analysis from the app's tables (rootcause.js)
                        ─► message: IBP context + request + app figures (narrator.js, ≤ 2,000 characters)
                        ─► POST /chat to the agent (destination AI_Agent_Harman, waits up to 180 s)
                        ─► answer shown; stored in Explanations (facts + text + who generated it)
```

| Trigger | Service call | What the agent gets |
|---|---|---|
| Run selected / area opened | `explainRun` | Run summary request with KPIs, most affected products, customers, largest open orders, constraints (OBP) or coverage, comparison, uncovered products, stock below safety, resources (TS) |
| Sales order clicked | `explainOrder` | The order, its cause and pegging facts |
| "Demand not covered" row clicked | `explainCoverage` | Product × customer coverage per week, stock per location, forecast algorithm / property / MAPE |
| Capacity constraint clicked | `explainCapacity` | Load per week, the peak week's sales orders or products, slack, assembly scrap |
| Question typed (Explain) | `ask` | The question, plus the selected order or product ("About: …") and its figures |
| Suggested question clicked | `ask` | The question, about the whole run |

- **IBP context:** every message starts with planning area, version, scenario / simulation and planning run job, so the agent can look things up in IBP itself. Time-series runs also get the planning horizon.
- **Forecast questions** (time-series run, a product in Demand not covered, question mentions forecast, algorithm, property, MAPE, …): the app reads the product's weekly sales history from IBP and adds to the IBP context, per customer (at most two):
  - the algorithm (ZFCSTALG), time-series property and MAPE stored in IBP;
  - history pattern for the 156 weeks before this week (ACTUALSQTY, summed over locations): weeks since the first sale, share of weeks without sales, ADI (average weeks between sales), CV² (variability of weeks with sales), trend % per year, match with the same weeks a year earlier, outlier-corrected weeks (ZACTUALSQTYOUTLIERCORRECTED), ex-post MAPE recomputed by week (STATISTICALEXPOSTFORECASTQTY), last 8 weeks;
  - the common demand-class rule (ADI ≥ 1.32 intermittent, CV² ≥ 0.49 erratic/lumpy), marked as not SBPDEMO's own cut-offs.

  This is sent regardless of `SEND_APP_FIGURES`. It adds one IBP read (about 2 s); if the read fails the question is sent without it. The forecast model's settings (candidate algorithms, thresholds, deciding error measure) cannot be read by API.
- **App figures:** sent only for clicks (Flag `B`). A typed question (Flag `T`) carries the IBP context, the question and what it is about (About), without the app's figures.
- **Request body:** `{message, userName, Flag}`.
  - `userName` is the signed-in user's e-mail address, or the logon name if the token has no e-mail.
  - `Flag` is `B` for a click and `T` for a typed question.
- **Fallback:** if the agent fails or exceeds the time limit, the app shows its own template text and says so.

### 2.5 Lists and panels

| UI element | OBP7F | SBPDEMO |
|---|---|---|
| KPIs | On-time fill rate, revenue at risk, units late, units unconfirmed, note on orders not planned yet | Demand covered % (vs reference run), consensus demand, covered, not covered |
| Right column, top | **Orders not on time**: customer filter, search, paging (100), comparison with the Base Version | **Demand not covered**: product × customer with coverage %, weeks short, forecast algorithm · property · MAPE |
| Right column, below | **Capacity constraints**: work centers by peak load, then supplier capacities (labelled) | **Capacity constraints**: the run's resources by peak load |
| Pegging trace | Tree for a late / short order (section 4.1) | – |
| Capacity trace | Week bars + sales orders of the selected week (section 4.2) | Week bars + products of the selected week |
| Names | "ID · Name" for customers and locations where IBP has a real name | Same |

---

## 3. IBP APIs

**Host:** `https://my308633-api.scmibp1.ondemand.com`

**Destinations:**
- `IBPExternal` (Basic, communication user BTPUSER): sections 3.1–3.3.
- `IBPExternal_JOBS` (Basic, communication user BTPINTEG): section 3.4.

Filters are shown readable; send them URL-encoded. Example values are from the current data.

### 3.1 Order-based planning (OBP7F)

| # | What it fetches | URL |
|---|---|---|
| 1 | **Sales orders** with schedule lines (requested dates, quantities, planning-relevant flag) and IBP confirmations (confirmed dates and quantities, lateness type) | `GET /sap/opu/odata4/ibp/api_sales/srvd_a2x/ibp/api_sales/0001/IBPSlsDocItem?$filter=PlanningAreaID eq 'OBP7F' and VersionID eq '__BASELINE'&$expand=_IBPSlsDocScheduleLine,_IBPSlsDocConfirmation` |
| 2 | **Versions with sales orders** (version, simulation version) | `GET …/api_sales/0001/IBPSlsDocItem?$apply=filter(PlanningAreaID eq 'OBP7F')/groupby((VersionID,SimulationVersionID))` |
| 3 | **Production orders** (planned / released): product, plant, production version, planned and goods-receipt date, ordered and receipt quantity | `GET /sap/opu/odata4/ibp/api_production/srvd_a2x/ibp/api_production/0001/IBPProductionDoc?$filter=PlanningAreaID eq 'OBP7F' and VersionID eq '__BASELINE'` |
| 4 | **Production order components** (what each production order consumes, when) | `GET …/api_production/0001/IBPProductionDocComp?$filter=SimulationVersionID eq -4685` |
| 5 | **Purchase, transfer and subcontracting documents** (PO, PR, STO, STR, SPO, SPR) with supplier / ship-from | `GET /sap/opu/odata4/ibp/api_purchasing/srvd_a2x/ibp/api_purchasing/0001/IBPPurgDocItem?$filter=PlanningAreaID eq 'OBP7F' and VersionID eq '__BASELINE'&$select=IBPPurgDocInt,IBPPurgDocType,IBPPurgDocExt,IBPPurgDocItem,IBPPurgSOSShipFromLocationID` |
| 6 | **Their schedule lines** (receipt dates and quantities) | `GET …/api_purchasing/0001/IBPPurgDocSchdLn?$filter=SimulationVersionID eq -4685` |
| 7 | **Subcontracting components** | `GET …/api_purchasing/0001/IBPPurgDocComp?$filter=SimulationVersionID eq -4685` |
| 8 | **Stock on hand** (`STOCKINIT` per product and location, bucket around today) | `GET /sap/opu/odata/IBP/PLANNING_DATA_API_SRV/OBP7F?$select=PRDID,LOCID,PERIODID3_TSTAMP,STOCKINIT&$filter=PERIODID3_TSTAMP ge datetime'<today−62d>T00:00:00' and PERIODID3_TSTAMP lt datetime'<today+32d>T00:00:00' and VERSIONID eq '__BASELINE'&$format=json` |
| 9 | **Weekly capacity per resource**: Capacity Available Final (incl. planners' adjustments), consumed, display unit (MIN, STD, EA) | `GET /sap/opu/odata/IBP/PLANNING_DATA_API_SRV/OBP7F?$select=RESID,LOCID,CAPACITYUNITDISP,PERIODID4_TSTAMP,CAPACITYAVAILABLEFIN,CAPACITYCONS&$filter=PERIODID4_TSTAMP ge datetime'<today−8w>T00:00:00' and PERIODID4_TSTAMP lt datetime'<today+60w>T00:00:00' and VERSIONID eq '__BASELINE'&$format=json` |
| 10 | **Version name** (e.g. PV0003 → Test Version) | `GET /sap/opu/odata/IBP/PLANNING_DATA_API_SRV/OBP7F?$select=VERSIONID,VERSIONNAME,SALESORDERREQUEST&$filter=PERIODID3_TSTAMP ge datetime'2000-01-01T00:00:00' and VERSIONID eq 'PV0003'&$top=1&$format=json` |
| 11 | **Production data structure resources** (which resource a product / production version loads, seconds per unit) | `GET /sap/opu/odata/IBP/MASTER_DATA_API_SRV/BP8PDSRES?$select=PlanningAreaID,VersionID,PRDID,LOCID,PRODUCTIONVERSIONID,RESID,CAPACONSUMPTION,CAPACITYBASEQTY&$filter=PlanningAreaID eq 'OBP7F'&$format=json` |
| 11a | **Supplier capacities** (lane: supplier → plant, component, consumption per piece) | `GET /sap/opu/odata/IBP/MASTER_DATA_API_SRV/BP8TLANERESOURCE?$select=VersionID,RESID,LOCFR,LOCTO,PRDID,CAPACONSUMPTION,CAPACITYBASEQTY&$filter=PlanningAreaID eq 'OBP7F'&$format=json` |
| 11b | **Confirmed forecast** (Forecast Constrained) per product, location and week | `GET /sap/opu/odata/IBP/PLANNING_DATA_API_SRV/OBP7F?$select=PRDID,LOCID,FORECASTCONSTREXT,PERIODID4_TSTAMP&$filter=PERIODID4_TSTAMP ge datetime'<today−8w>T00:00:00' and PERIODID4_TSTAMP lt datetime'<today+60w>T00:00:00' and VERSIONID eq '__BASELINE'&$format=json` |

Related master data, not read by the app but useful when explaining a load: `BP8PDS` and `BP8LOCATIONPRODUCT` hold `ASSEMBLYSCRAP` (e.g. 10% for HU-IVI-12/15 at 1010), `OUTPUTCOEFFICIENT` and `PROUNDING` (rounding value, e.g. 4).

### 3.2 Time-series planning (SBPDEMO)

`SCENARIOID` is the run's simulation ID (job parameter `S_SIMUL`); the examples use S_FINITE (`FA163E8F52331FD1B5F9B43B51D3AF9A`). The horizon is CW46 2026 – CW24 2028.

| # | What it fetches | URL |
|---|---|---|
| 12 | **Scenarios of the planning area** (S_INFINITE, S_FINITE, S_Optimize) | `GET /sap/opu/odata4/ibp/api_scenario/srvd_a2x/ibp/api_scenario/0001/Scenario?$select=IBPScenarioID,IBPScenarioName,IBPScenarioDescription,PlanningAreaID,ScenarioState,OwnerUserID,LastModifiedOn&$filter=PlanningAreaID eq 'SBPDEMO'&$orderby=IBPScenarioName` |
| 13 | **Demand coverage**: consensus vs constrained (covered) demand per product, customer, week | `GET /sap/opu/odata/IBP/PLANNING_DATA_API_SRV/SBPDEMO?$select=PRDID,CUSTID,CONSENSUSDEMAND,CONSTRAINEDDEMAND,PERIODID4_TSTAMP&$filter=PERIODID4_TSTAMP ge datetime'2026-11-09T00:00:00' and PERIODID4_TSTAMP lt datetime'2028-06-19T00:00:00' and UOMTOID eq 'EA' and VERSIONID eq '__BASELINE' and SCENARIOID eq 'FA163E8F52331FD1B5F9B43B51D3AF9A'&$format=json` |
| 14 | **Supply and stock** per product and location (production, receipts, dependent demand, projected stock, safety stock), only planning unit SUB_PoC | `GET …/PLANNING_DATA_API_SRV/SBPDEMO?$select=PRDID,LOCID,PRODUCTION,TOTALRECEIPT,DEPENDENTDEMAND,PROJECTEDINVENTORY,SAFETYSTOCK,PERIODID4_TSTAMP&$filter=<period, UOMTOID, VERSIONID, SCENARIOID as in 13> and PLUNITID eq 'SUB_PoC'&$format=json` |
| 15 | **Capacity of the run**: supply vs usage per resource and week (seconds) | `GET …/PLANNING_DATA_API_SRV/SBPDEMO?$select=RESID,LOCID,CAPASUPPLY,PCAPAUSAGE,PERIODID4_TSTAMP&$filter=<as in 13>&$format=json` |
| 16 | **Capacity usage outside the runs** (Base Version, no scenario), to keep only resources the run changed | Same as 15 without `SCENARIOID` |
| 17 | **Forecast profile**: algorithm picked (`ZFCSTALG`), time-series property, MAPE. IBP keeps them in the current week; the app reads 4 weeks back to 2 ahead and uses the newest week with values | `GET …/PLANNING_DATA_API_SRV/SBPDEMO?$select=PRDID,CUSTID,LOCID,ZFCSTALG,TIMESERIESPROPERTY,FORECASTMAPE,PERIODID4_TSTAMP&$filter=PERIODID4_TSTAMP ge datetime'2026-11-09T00:00:00' and PERIODID4_TSTAMP lt datetime'2026-11-16T00:00:00' and UOMTOID eq 'EA' and VERSIONID eq '__BASELINE'&$format=json` |
| 18 | **Production resources** (source → resource, consumption per unit) | `GET /sap/opu/odata/IBP/MASTER_DATA_API_SRV/SBPPRODUCTIONRESOURCE?$select=SOURCEID,RESID,CAPACONSUMPTION&$filter=PlanningAreaID eq 'SBPDEMO'&$format=json` |
| 19 | **Production sources** (source → product, location) | `GET /sap/opu/odata/IBP/MASTER_DATA_API_SRV/SBPSOURCEPRODUCTION?$select=SOURCEID,PRDID,LOCID&$filter=PlanningAreaID eq 'SBPDEMO'&$format=json` |

### 3.3 Names (master data)

| # | What it fetches | URL |
|---|---|---|
| 20 | **Plant names** of OBP7F (e.g. 1010 = Queretaro Head-Unit Final Assembly) | `GET /sap/opu/odata/IBP/MASTER_DATA_API_SRV/BP8LOCATION?$select=LOCID,LOCNAME&$filter=PlanningAreaID eq 'OBP7F'&$format=json` |
| 21 | **Location names** of SBPDEMO (e.g. MF00 = Manufacturing Location) | `GET …/MASTER_DATA_API_SRV/SBPLOCATION?$select=LOCID,LOCDESCR&$filter=PlanningAreaID eq 'SBPDEMO'&$format=json` |
| 22 | **Customer names** (only where IBP has a real name; the PoC's customers currently carry their ID as name) | `GET …/MASTER_DATA_API_SRV/SBPCUSTOMER?$select=CUSTID,CUSTDESCR&$filter=PlanningAreaID eq 'SBPDEMO'&$format=json` |

### 3.4 Application jobs (`IBPExternal_JOBS`)

`JobListGet` needs every parameter in the URL, unused ones empty (`''`). In tools that do not encode it, write `&` in a job text as `%26`.

| # | What it fetches | URL |
|---|---|---|
| 23 | **Time-series operator runs** in a time window (per configured job text) | `GET /sap/opu/odata/sap/BC_EXT_APPJOB_MANAGEMENT;v=0002/JobListGet?JobText='S&OP Operator - 106'&CreationTimeFrom=datetime'2026-10-14T00:00:00'&CreationTimeTo=datetime'2026-11-13T00:00:00'&TemplateName=''&JobCreator=''&Report=''&Variant=''&JobName=''&$format=json` |
| 24 | **OBP supply planning runs** (latest run per version, template /IBP/RM_CONFIRMATION_RUN_V2) | `GET …/JobListGet?JobText='*'&CreationTimeFrom=datetime'…'&CreationTimeTo=datetime'…'&TemplateName='/IBP/RM_CONFIRMATION_RUN_V2'&JobCreator=''&Report=''&Variant=''&JobName=''&$format=json` |
| 25 | **Job parameters**. OBP: `P_AREA`, `P_SIMVE`, `P_PRF`, `P_DATE`, `P_ALGO`. Time series: `S_VERS`, `S_SIMUL`, `S_PL_UNT`, `P_FRPID`, `P_TOPID` | `GET …/JobParamValuesStructGet?JobName='FA163E8F52331FD1B7B18E23999ACFA1'&JobCount='iRIMnjZi'&$format=json` |
| 26 | **Job steps**: what the job ran (e.g. `/IBP/OP_SCM_EXPL` S&OP Optimizer Explanation) and how many logs it has. Log contents are not available through this API. | `GET …/JobStepSet?$filter=JobName eq '…' and JobRunCount eq '…'&$format=json` |

### 3.5 Rules of the planning data API

These apply to `PLANNING_DATA_API_SRV`; breaking one gives HTTP 400.
- **A number key figure in `$select`:** always select at least one number key figure. Text attributes such as `ZFCSTALG` or `TIMESERIESPROPERTY` alone are refused.
- **A period filter:** always filter on a period (`PERIODID3_TSTAMP` monthly, `PERIODID4_TSTAMP` weekly).
- **SBPDEMO needs a unit:** `UOMTOID eq 'EA'`.
- **Scenario with version:** a `SCENARIOID` filter needs a `VERSIONID` filter too.
- **Shared scenarios only:** a scenario can only be read once it is shared with the business user of the SAP_COM_0720 arrangement (SBP Techteam).

---

## 4. Pegging and traces

### 4.1 Pegging trace of a late or short order

IBP's API does not return pegging, so the app reconstructs it on every OBP load (`buildPegging`):

1. **Date order:** sales order lines are taken earliest requested date first.
2. **Stock first:** each line takes stock on hand at its location first, then the earliest receipts (transfers, production, purchases) of that product and location.
3. **Down the levels:** a transfer passes the need to its source plant. A production order passes it to its components in proportion, down to purchases or stock.
4. **No supply:** demand without supply becomes "No planned receipt". Released S/4 documents are taken as fixed; their past components are not traced again.

**Finding the cause:**
- **Late links:** each link whose supply arrives after it is needed is marked late.
- **Following the delay down:** the trace goes down from the sales order while a component is at least as late as its parent. The deepest such link is the **cause**.
- **Kind of constraint:**
  - MATERIAL: no or too little supply.
  - LEAD_TIME: supply too late.
  - CAPACITY: a late production order whose work center is ≥ 100% loaded in the week it was needed.
  - PAST_DUE: supply dated in the past and never received.

**In the UI and storage:**
- Clicking a late or short order shows the tree, with documents in plain words, dates, quantities, the cause badge, and resource / hours for planned orders. In-house production from IBP (INHPLANORD, PRODORD) is always shown as **Planned order <number>**; the app never says "production order".
- Stored only for late and short orders.

### 4.2 Capacity trace (where-used)

**For order-based runs** (work centers at `capacityTrace.minUtilizationPct`, 95% or more, in some week):
1. **Products:** the production data structure gives the products that load the resource and the seconds per unit.
2. **Production orders:** those for these products whose goods-receipt date (plant time) falls in the week. This bucketing matches IBP's `CAPACITYCONS` exactly.
3. **Load:** ordered quantity × time per unit. The ordered quantity includes assembly scrap, which is shown separately as `scrap_hours`.
4. **Split to demand:** each production order's hours are split over what it is pegged to (4.1):
   - **sales orders**;
   - **forecast demand**: the confirmed forecast `FORECASTCONSTREXT` not yet consumed by sales orders, which takes only supply the sales orders leave; one row per product and location, its earliest week as date;
   - the rest is **"not pegged to a sales order or forecast"**.

**Run scope (order-based):**
- **Products:** the products of the sales orders shown, and everything their supply uses level by level, are the run's scope.
- **Out of scope:** production of other products (e.g. FG126) is subtracted from work-center load. Supplier capacities of out-of-scope components are left out.
- **Shown:** only resources the run planned on (a planned order or requisition that isn't fixed), from the week of its planning date.
- **Capacity:** Capacity Available Final.
5. **Result:** stored in `CapacityDrivers` per resource, week and sales order, with customer, requested date, status, slack, units and hours.

**For time-series runs:** the run's production per product and week × consumption per unit (`SBPPRODUCTIONRESOURCE`), per product. This reproduces `PCAPAUSAGE`.

**In the UI:** clicking a capacity constraint shows week bars and the selected week's sales orders (OBP) or products (TS). An order in that list can be explained.

- **Sales orders not planned by IBP yet** (changed after the run) stay in the week table, because the production that loads the resource is real: marked "not planned by IBP yet" (status NOTPLANNED, not "short"), without a link (they are not in the order list), with a hover note that their share is the app's reconstruction until IBP plans them, and counted separately ("48 sales orders (0 late or short), 1 not planned by IBP yet"). The agent gets them named in the capacity request.
- **Which production serves which sales order (capacity trace): IBP's own pegging.** On every order-based load the app recalculates its own snapshot definition for the planning area and version (`BTPEXPL_<area>_<version>`, created the first time; Snapshot Management for Stock and Order Data, `/IBP/API_TRANSACTIONAL_SNPSHT`) and reads its rows from the Detailed Pegging Extraction API (`/IBP/API_DETAILEDPEGGING`, communication scenario SAP_COM_0A72): supply document → demand it serves → sales order or forecast at the top, with pegged quantity and the sales order quantity it covers. That is the pegging of *Analyze Supply Usage* (e.g. 250952: planned orders 109 + 4, 249859: planned order of 7 Dec). The production orders' shares per sales order and forecast, "x of y" and the rest lines come from it; forecast load is shown as forecast. A recalculation replaces the snapshot's data (it is readable for about 3 hours; the app reads it right away and stores the result with the run). Snapshots of others (e.g. the AI agent's `OBPAI_…`) are not used. If the snapshot cannot be read, the rebuilt pegging (just in time, same-day orders by number, consecutive slices; `cds.requires.ibp.capacityPegging`) is used and the run is loaded again on the next open. `cds.requires.ibp.detailedPegging.enabled: false` switches IBP's pegging off. The pegging trace of orders not on time comes from the same rows (dates in the planning time zone), and their root causes from IBP's gating factors (`GatingInd`, `GatingFctrTp`, `GatingRsce`): CAPA = capacity of the named resource or supplier capacity, PASTTIME = past due, others as material / lead time; without a gating factor, an order requested before the run's planning start whose supply is there is explained as such. An order IBP has no pegging for keeps the date-order reconstruction. The planned order drill-down of the capacity trace is shown (`SHOW_PRODUCTION_ORDERS = true`; labelled "Planned order" in the app).
- **Week table (time series):** products produced on the resource, by product (ascending): location, time per unit (seconds, SBPPRODUCTIONRESOURCE CAPACONSUMPTION; units produced × time = load), units produced and load, rounded so the rows add up to the total. Time-series production is not pegged to sales orders or customers, so there are no order columns. Time-series runs stored by an older app version (load version below 2) are loaded again once.
- **Week table (order-based):** like the pegging trace, one row per sales order the week's production serves (open forecast and production not pegged to any order too): customer, product, requested date, time per unit on the resource (seconds, from the PDS; components with different times shown as e.g. "72 / 90"), quantity and its load in the week. Quantity is "x of y" when the week's production covers only part of the order, in sales order units (the pegging carries each production order's share of the order down the chain, `order_units`, so BOM quantity and the scrap of the levels above drop out), one line per component made on the resource, and below it exactly where the rest comes from, in sales order units: the other weeks on this resource (up to 4 named, the others summed up), produced before the run's first week, made on another resource, outside the run's scope, from stock of a product at a location, bought, transferred in, subcontracted, already issued by a released order, made without the component, or not covered ("not planned by IBP yet" for orders changed after the run). This comes from a walk over the whole rebuilt pegging (`coverage` in `ibp-pegging.js`); the capacity rows themselves are built from the same uncapped walk (`shares`), so large orders are not cut off by the pegging trace's node limit. ▸ opens the planned orders behind it ("Planned order <number>"): component, goods receipt, the quantity serving that line of the order's whole ordered quantity (incl. assembly scrap) and the load of that share. Hours are rounded so the planned orders add up to the sales order's load and the sales orders to the week's load; load IBP books that no order in the run's scope explains is one line of its own.
- Order-based runs stored by an older app version (load version below 12, the current one; the stored sales orders keep their values, see "The run as IBP planned it") are loaded again once on the next open, even without a new planning run.

### 4.3 Exact vs approximate

| Exact (from IBP) | Approximate (app reconstruction) |
|---|---|
| Dates, quantities, confirmations, lateness | Which receipt serves which sales order when orders compete for the same supply (OBP pegging) |
| Load per resource and week (= IBP key figures) | Hours per individual sales order in the capacity trace |
| Demand coverage, production, capacity of time-series runs | – |

---

## 5. The app's own service (`/odata/v4/explain`)

**Base URL:**
- Local: `http://localhost:4004/odata/v4/explain`
- BTP: through the launchpad, `https://<subaccount>.launchpad.cfapps.us10.hana.ondemand.com/<app path>/odata/v4/explain`, with a CSRF token for POST.

| Call | Role | Description |
|---|---|---|
| `GET /ibpSettings()` | Planner | Configured planning areas (order-based, time series), IBP destination |
| `GET /ibpScenarios(planningArea)` | Planner | Scenarios in IBP (API_SCENARIO) |
| `GET /ibpVersions(planningArea)` | Planner | Versions with sales orders, their latest OBP run |
| `POST /syncOrdersFromIBP` `{planningArea, versionId, simulationVersionId?}` | PlanningAdmin | Loads an order-based version from IBP (2.2). Returns orders, left out, cut-off, not planned, KPIs, run |
| `POST /syncTimeSeriesFromIBP` `{planningArea, run?}` | PlanningAdmin | Loads the time-series runs (2.3). Returns per run: loaded, scenario, job, coverage % |
| `GET /Scenarios`, `/ScenarioKPIs` | Planner | Loaded runs and their results |
| `GET /Orders` | Planner | Sales orders of a run, with the same order in the run's baseline (`base_*`) |
| `GET /CoverageGaps`, `/DemandCoverage` | Planner | Time series: demand not covered per product × customer (with forecast profile), per week |
| `GET /CapacityLoad` | Planner | Load vs capacity per resource and week (hours; supplier capacities in pieces) |
| `GET /CapacityDrivers` | Planner | Capacity trace: sales orders (OBP) or products (TS) per resource and week |
| `GET /ComponentShortages`, `/ConstraintEvents`, `/Pegging` | Planner | Stock balances, causes, pegging of late / short orders |
| `GET /MasterNames` | Planner | Customer and location names |
| `GET /explainRun(scenario, baseline, narrate)` | Planner | Run summary |
| `GET /explainOrder(scenario, orderId, narrate)` | Planner | Why an order is late or short |
| `GET /explainCoverage(scenario, product, customer, narrate)` | Planner | Why a product's demand is not covered |
| `GET /explainCapacity(scenario, resource, narrate)` | Planner | Why a resource is overloaded, and what loads it |
| `GET /explainShortage(scenario, product, location, narrate)` | Planner | Why a component is short |
| `GET /peggingTree(scenario, orderId)` | Planner | Pegging tree of a late / short order (JSON) |
| `POST /ask` `{scenario, question, flag, orderId?, product?, customer?}` | Planner | Question, about the selected order / product unless it names another |
| `POST /chat` `{message, userName?, flag?}` | Planner | Free text straight to the agent |

| `GET /rangeKpis(planningArea, fromDate?, toDate?, fProduct?, fLocation?)` | Planner | KPIs of the area's runs for the filter |
| `GET /rangeGaps(scenario, fromDate?, toDate?, fProduct?, fLocation?)` | Planner | Time series: demand not covered for the filter |
| `GET /dateBounds(planningArea)`, `/filterValues(planningArea)` | Planner | Dates, products and locations for the filters |

`narrate=false` returns the app's analysis without calling the agent; it is useful for testing.
The explain functions and `ask` also take the optional filter (`fromDate`, `toDate`, `fProduct`, `fLocation`), as the page sends it; `fProduct` / `fLocation` hold one or more values, comma-separated.

---

## 6. Data model (`db/schema.cds`)

| Table | Content |
|---|---|
| `Scenarios` | Loaded runs: planning area, version, simulation, scenario, planning run job and time, plan type (OBP / TS), baseline, orders not planned yet |
| `ScenarioKPIs` | Result per run (fill rate / coverage, quantities) |
| `OrderFulfillment` | Sales orders with on time / late / unconfirmed, status, primary cause |
| `Pegging` | Pegging of late and short orders |
| `ConstraintEvents` | Causes of late and short orders |
| `ComponentShortages` | Stock balances (OBP components, TS projected vs safety stock) |
| `CapacityLoad` | Load vs capacity per resource and week, assembly-scrap hours |
| `CapacityDrivers` | Capacity trace (4.2) |
| `DemandCoverage`, `CoverageGaps` | Time-series demand coverage, with forecast algorithm, property, MAPE |
| `MasterNames` | Customer and location names |
| `Explanations` | Every explanation: facts, text, who generated it (agent or template) |
| `PlanRuns` | Log of loads |

---

## 7. Configuration

### 7.1 `package.json` → `cds.requires.ibp`

| Setting | Value | Meaning |
|---|---|---|
| `destination` / `jobDestination` | IBPExternal / IBPExternal_JOBS | BTP destinations |
| `planningArea` | OBP7F | Order-based planning area |
| `salesPath`, `scenarioPath`, `servicePath` | API paths | Section 3 |
| `planningRunTemplate` | /IBP/RM_CONFIRMATION_RUN_V2 | Job template of OBP runs |
| `updatedWithinDays` | 30 | Leave out orders not updated in IBP within 30 days of the newest change |
| `timeZone` | Europe/Berlin | Plant time for dates |
| `capacity.*` | Key figures | OBP capacity key figures and PDS master data type |
| `capacityTrace.minUtilizationPct` | 95 (default) | Work centers traced in the capacity trace |
| `capacity.available` | CAPACITYAVAILABLEFIN | Capacity Available Final: includes planners' adjustments (CAPACITYAVAILABLEADJ) |
| `capacity.supplierResources` | BP8TLANERESOURCE (default) | Supplier capacities (lane resources) |
| `forecast.keyFigure` | FORECASTCONSTREXT (default) | Confirmed forecast pegged after the sales orders in the capacity trace |
| `timeSeries.planningArea` | SBPDEMO | Time-series planning area |
| `timeSeries.fromDate` / `toDate` | 2026-11-09 / 2028-06-18 | Horizon CW46 2026 – CW24 2028 (fixed for now) |
| `timeSeries.filterByPlanningUnit` | true | Only the run's planning unit (`S_PL_UNT`) |
| `timeSeries.runs` | INF / FIN / OPT | Job texts of the S&OP operator runs; INF is the reference |
| `timeSeries.keyFigures` | Key figures | Demand, covered, production, stock, capacity, forecast key figures |
| `timeSeries.capacitySecondsPerUnit` | 1 (default) | SBPDEMO capacity in seconds, shown in hours |

### 7.2 Environment

| Variable | Where | Meaning |
|---|---|---|
| `AGENT_DESTINATION` | `.env`, `mta.yaml` | AI_Agent_Harman |
| `AGENT_TIMEOUT_MS` | `.env`, `mta.yaml` | 180000: wait for the agent up to 3 minutes |
| `AGENT_PATH`, `AGENT_MAX_CHARS` | optional | `/chat`, 2000 |
| `AGENT_DEV_USER` | `.env` | userName when running locally without login |
| `OPTIMIZE_MEMORY` | `mta.yaml` | Node heap sized to the container |

### 7.3 BTP

| Item | Value |
|---|---|
| App memory | 1.5 GB (`hx-explainer-srv`); a full OBP load peaks at about 1.3 GB (measured locally, incl. the in-memory database) |
| Destination `hx-explainer-srv-api` | `HTML5.Timeout` 240000 ms (longer than the agent timeout) |
| Role collections | **HX_IBP_Explainer_Planner** (read, explanations), **HX_IBP_Explainer_Admin** (also loads from IBP) |
| HTML5 app | `ibp.planexplainer` (`ibpplanexplainer`) in the HTML5 Application Repository |

---

## 8. Running locally

```bash
cf login                                              # destinations are read from BTP
cds bind --exec -- cds watch --profile hybrid         # http://localhost:4004/explainer/index.html
DEBUG=narrator cds bind --exec -- cds watch --profile hybrid   # also logs userName / Flag sent to the agent
cds bind --exec -- node scripts/debug-sync.js OBP7F __BASELINE  # one load without the server (debugger)
npm test                                              # unit tests
mbt build -t mta_archives                             # MTA archive for BTP
```

---

## 9. Known limits

- **Pegging:** the app reconstructs it (4.3). IBP's own pegging can only be extracted with the IBP pegging extraction job, not through these APIs.
- **Job logs:** the content of job logs (e.g. warnings of the Optimizer run) is not available through the job API.
- **Customer names:** IBP holds no real names for the PoC's customers (0001000050, 0003000041, 0003000050). The UI shows their IDs until names are maintained in IBP or read from S/4.
- **Agent tools:** the agent's own IBP tools read order-based data of the Base Version. For other versions and for time-series scenarios it relies on the figures the app sends.
- **Time-series horizon:** fixed dates (`fromDate` / `toDate`) for now. The operator jobs' own horizon is 99 weeks (`P_FRPID` / `P_TOPID`).
