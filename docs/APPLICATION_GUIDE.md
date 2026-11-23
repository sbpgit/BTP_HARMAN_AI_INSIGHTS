# IBP Planning Explainer – Application Guide

**What it is.** A SAP BTP application that reads the results of SAP IBP planning runs, works out *why* the plan looks the way it does, and has an AI agent explain it in planner language. It answers questions that today take a planner hours of navigation across IBP apps, planning views and S/4 documents:
- Which orders are late, and where does the delay start?
- Which capacity is binding, and for whom?
- Which run is better, and where is demand lost?

**Scope of the proof of concept.**

| Planning area | Planning type | Runs explained |
|---|---|---|
| **OBP7F** | Order-based planning (supply planning run, finite heuristic, profile BP_SUPPLY_03) | Base Version and other versions with sales orders (e.g. Test Version PV0003) |
| **SBPDEMO** | Time-series S&OP supply planning | S&OP Operator 101 (infinite heuristic), 106 (finite heuristic), 102 (optimizer), each planning in its own scenario (S_INFINITE, S_FINITE, S_Optimize) for planning unit SUB_PoC |

Figures in this guide are from IBP on 11–16 Nov 2026 (OBP7F Base Version: planning run of 13 Nov).

---

## 1. How it works

```
SAP S/4HANA ──(integration)──► SAP IBP ──(standard APIs, read-only)──► BTP app ──► AI agent
 sales orders, PDS,             planning runs write                       analysis,        explanation
 transfers, purchases           confirmations, orders,                    pegging,         in plain
                                key figures                               traces           language
```

1. **Read.** The app reads the run's results from IBP through standard, read-only APIs:
   - sales orders with IBP confirmations;
   - production, purchase and transfer orders;
   - stock;
   - capacity key figures;
   - time-series key figures;
   - master data (production data structures, production resources, locations, customers);
   - application jobs (which run produced the data, with which parameters).
2. **Analyse.** The app computes, deterministically and without AI:
   - lateness per order;
   - a multi-level pegging;
   - the cause of each delay;
   - load per resource and what drives it;
   - demand coverage per product and customer;
   - comparisons between runs.
3. **Explain.** For each question it sends the AI agent the IBP context (planning area, version, scenario, planning run) plus the app's figures. The agent writes the explanation and can look further into IBP itself.
4. **Show.** One screen: results at a glance, lists of problems, and traces you can click through.

Nothing is written back to IBP or S/4.

---

## 2. The screen, part by part

```
┌────────────────────────────────────────────────────────────────────────────┐
│ Order Based Planning / Time Series Planning              [Planning area ▾] │
│ Planning runs: [Base Version · 100% on time · run … ] [Test Version · …]   │  ← run chips, best first
├────────────────────────────────────────────────────────────────────────────┤
│ 100.0% on-time fill rate · $0 at risk · 0 units late · 0 unconfirmed       │  ← results of the selected run
│ 1 sales order not planned by IBP yet …: 249983                             │
├───────────────────────────────────────────────┬────────────────────────────┤
│ [Ask a question ……………………………] [Explain]        │ Orders not on time /       │
│ About: HU-IVI-15 / 0003000050 ×                │ Demand not covered         │
│ Summarise this planning run · …                │  (filter, search, rows)    │
│ ┌───────────────────────────────────────────┐ │                            │
│ │ AI explanation                            │ │ Capacity constraints       │
│ └───────────────────────────────────────────┘ │  work centers, then        │
│ Pegging trace  /  Capacity trace              │  supplier capacities       │
└───────────────────────────────────────────────┴────────────────────────────┘
```

| Element | What it shows | IBP origin |
|---|---|---|
| **Heading** | "Order Based Planning" for OBP7F, "Time Series Planning" for SBPDEMO | Configured planning areas |
| **Planning area** | OBP7F, SBPDEMO and other areas with scenarios | Configuration, Scenario API |
| **Run chips** | Each loaded run: version or run name, result %, IBP scenario, planning run job, finish time. **Sorted best first**; the best run opens first. Dashed chips = versions not loaded yet (click to load). | Versions with sales orders; application jobs (OBP supply planning run; S&OP Operator 101/106/102) |
| **Result line (KPIs)** | OBP: on-time fill rate, units late, units unconfirmed, change vs Base Version. TS: % of consensus demand covered, demand, covered, not covered, change vs the infinite heuristic. Notes on orders not planned yet. | Confirmations vs requested quantities; CONSENSUSDEMAND vs CONSTRAINEDDEMAND |
| **Question box** | Free questions to the agent. After clicking a row, the question is "About" that order or product. | – |
| **Suggested questions** | "Summarise this planning run", "Which orders are not confirmed on time?" / "Which products are not covered?" | – |
| **Explanation** | The agent's answer (text, tables). If the agent is unavailable, the app's own analysis, clearly labelled. | IBP via the agent + the app's figures |
| **Pegging trace** | For a late or short order: the multi-level supply chain behind it and the link where the delay starts (section 3.3) | Sales, production, purchasing documents, stock |
| **Capacity trace** | For a capacity constraint: load per week, and for a week the sales orders (OBP) or products (TS) behind the load (section 3.4) | Capacity key figures, PDS / production resources, production orders, pegging |
| **Orders not on time** (OBP) | Late and short sales orders: customer, product, ship-from plant, requested date, quantities on time / late / unconfirmed, limiting constraint, status in the Base Version. Filter by customer, search, 100 per page. | Sales orders, confirmations |
| **Demand not covered** (TS) | Product × customer: coverage %, quantity not covered, weeks short, first short week, and the statistical forecast behind it (algorithm, time-series property, MAPE) | Demand key figures, forecast attributes |
| **Capacity constraints** | Work centers by peak weekly load (with weeks at or over 100%), then supplier capacities (labelled). Only resources the selected run actually loads. | Capacity key figures |
| **Names** | "ID · Name" for plants and customers where IBP holds a name | Location / customer master data |

---

## 3. Insights, one by one

For each insight: the question it answers, how the app derives it, a current example, and how to check it in IBP.

### 3.1 Run result and run comparison

| | Order-based (OBP7F) | Time series (SBPDEMO) |
|---|---|---|
| **Question** | How well does this version serve customer orders, and compared with the Base Version? | How much consensus demand does each run cover, and which run is best? |
| **How** | Each sales order line's requested quantity and date are compared with IBP's confirmations, first in first out. Fill rate = quantity confirmed on time ÷ requested. | Covered = CONSTRAINEDDEMAND, not covered = CONSENSUSDEMAND − CONSTRAINEDDEMAND, per product × customer × week, for the run's planning unit and horizon. |
| **Example** | Base Version: 1,522 orders, **100%** on time. Test Version: **91.7%** (14,874 EA late, 987 EA unconfirmed). | Infinite **100%**, Finite **85.7%** (−14.3 pts), Optimizer **85.2%** of 1,014,082 EA (CW46 2026 – CW24 2028). |
| **Check in IBP** | OBP order views / confirmation key figures of the version | Planning view: CONSENSUSDEMAND, CONSTRAINEDDEMAND per scenario |

**Run chips are ranked by this result,** so the best run is always first and opens first.

### 3.2 Orders not on time and demand not covered

**Order-based:** each late or short order shows:
- quantity on time, late and unconfirmed;
- delay in weeks;
- the limiting constraint;
- in other versions, how the same order looked in the Base Version (e.g. "In Base Version: on time").

**Time series:** each product × customer shows:
- coverage %, quantity not covered, weeks short and the first short week;
- the **statistical forecast behind the demand**: algorithm picked, time-series property and model error.

Example: TCU-5G-NEW carries **94,814 EA** (65%) of the Finite heuristic's 144,749 EA gap. AMP-16CH for customer 0001000050 is forecast with **Croston (intermittent demand), MAPE 90.6%**, a weak forecast feeding the supply plan.

**Check in IBP:** ZFCSTALG, TIMESERIESPROPERTY and FORECASTMAPE in a Base Version planning view, at product × customer × location level.

### 3.3 Why an order is late: pegging trace

**Question:** where in the supply chain does this order's delay start?

**How:** IBP's APIs don't return pegging, so the app rebuilds it from IBP's documents:
1. **Date order:** sales order lines are taken earliest requested date first.
2. **Stock first:** each line uses stock first, then the earliest transfers, production and purchases of that product and location.
3. **Down the levels:** the need passes from transfers to the source plant, from production to the components (in proportion), down to purchases or stock.
4. **Released S/4 documents** are taken as fixed.

Every link whose supply arrives after it's needed is late. The **cause** is the deepest late link that still explains the order's delay.

| Cause type | Meaning | Typical lever |
|---|---|---|
| MATERIAL | A component has no or too little supply | Expedite or add a purchase, use a substitute |
| LEAD_TIME | Supply exists but arrives too late | Expedite, change the source, shorten lead time |
| CAPACITY | A late production order whose work center is ≥ 100% loaded in the week it's needed | Overtime, another production version, level load |
| PAST_DUE | Supply dated in the past and never received (e.g. an open STR) | Clean up or reschedule the document in S/4 |

**Example:** order 249776 (Test Version, 101 EA TCU-5G for 0003000050) is fully unconfirmed. The delay starts at **past-due stock transfer requisition 1438497** into plant 1310, not in production.

**Shown as:** a tree. Each level shows the document in plain words (e.g. "Stock transfer requisition 1438497, 2510 → 1310"), dates, quantities, the cause badge, and for production orders the work center and hours.

**Check in IBP:** IBP's pegging views / Gating Factors for the order. The split between competing orders may differ (section 6).

### 3.4 Which capacity is binding, and for whom: capacity trace

**Question:** this work center is at or near its limit. What fills it, for which customers, orders or forecast, and how urgent is it?

**How (order-based):**
1. **Products:** the production data structure (PDS) gives the products that load the work center and the time per unit.
2. **Production orders:** those whose goods receipt falls in the week, at the plant's local date.
3. **Load:** **ordered quantity × time per unit.** The ordered quantity includes assembly scrap and rounding, which are shown separately. Rebuilt this way, the load matches IBP's CAPACITYCONS in **all 346 resource-weeks checked**.
4. **Capacity:** **Capacity Available Final** (CAPACITYAVAILABLEFIN): the base capacity, overridden where planners entered an adjustment (CAPACITYAVAILABLEADJ). Load % therefore matches IBP's Capacity Consumption (%).
5. **Split to demand:** each production order's hours are split over what it is pegged to (3.3):
   - **sales orders**, by customer;
   - **forecast demand**: the forecast the run confirmed (Forecast Constrained) that no sales order has consumed yet, pegged only to supply the sales orders leave;
   - **not pegged**: production for neither (lot sizes, rounding, demand beyond the horizon read).

**How (time series):** each product's PRODUCTION in the run × its consumption per unit on the resource. This reproduces IBP's usage exactly. There are no sales orders in time-series planning, so the breakdown is by product.

**Example (order-based):** WFA1_1010_001, final assembly at Queretaro (plant 1010).

| Weeks | Load / Capacity Available Final | Load % |
|---|---|---|
| W47 – W49 2026 | 112.2 h / 112.5 h | **99.6 – 99.8%**: the run fills the work center to its limit |
| W50 2026 (week of 7 Dec) | 116.16 h / **164.05 h** (planners' adjustment) | **70.8%** |
| W51 2026, W02 – W04 2027 | 118.8 h / **166.67 h** (adjusted to 10,000 min) | 71.3% |
| W52, W53 2026, W01 2027 | 71 – 95 h / 166.67 h | 42.7 – 57.0% |
| W05, W06 2027 | 112.2 h / 112.5 h | 99.7% |

**The week of 7 Dec, broken down:**

| | |
|---|---|
| What loads it | 60 planned orders of HU-IVI-12 and HU-IVI-15, 1.8 min per unit |
| Assembly scrap | 10% (master data) = **10.56 h** of the load; rounding to multiples of 4 adds up to ~5 h more |
| For whom | **45 sales orders**; customer 0001000050 = 94.56 h (81%), 0003000041 = 15.0 h, 0003000050 = 6.6 h |
| Urgency | All on time; built **36–101 days** (median 60) before the requested dates |
| Why so early | The S/4 stock transfer requisitions to the shipping plants are dated mid-December |

**Reading:**
- WFA1 runs at its limit wherever capacity is the standard 112.5 h a week.
- For W50 – W04, planners raised capacity (Capacity Available Adjusted = 10,000 min), and the plan uses about 70% of it.
- No week is over capacity.
- The levers to free the full weeks are the dates of the S/4 transfer requisitions, the 10% assembly scrap, and capacity adjustments for further weeks.

**Example, further out (forecast):** WSMT_2510_001 (SMT line, plant 2510), week of 8 Mar 2027, is 100% loaded (112.5 h). All of it is **forecast demand** for TCU-5G: 68.4 h for the forecast at plant 2000 and 44.1 h at plant 1310, through PCBA-TCU and MOD-5G. Hardly any sales orders exist yet that far out. Over the horizon, forecast drives most of the load on the traced work centers (e.g. WFA1: 949 h sales orders, 4,704 h forecast).

**Example (time series):** in the Finite heuristic, SMT 2510001 is full in the week of 7 Dec: PCBA-TCU 64.1 h + MOD-5G 48.4 h = 112.5 h.

**Check in IBP:** in a planning view, CAPACITYCONS, CAPACITYAVAILABLEFIN and Capacity Consumption (%) (OBP), or PCAPAUSAGE / CAPASUPPLY (SBPDEMO); ASSEMBLYSCRAP and PROUNDING in the BP8PDS master data; FORECASTCONSTREXT for the confirmed forecast.

### 3.5 Capacity constraints: only what the run plans

- **OBP7F:** the panel lists work centers by peak weekly load (against Capacity Available Final), with how many weeks they're at or over 100%. **Supplier capacities** (pieces per week on a supplier → plant lane, loaded by purchase requisitions and orders) are listed separately and labelled.
- **Only the run's scope:** products of the sales orders shown and everything their supply uses. Products outside it are left out with their resources: e.g. FG126, whose only orders are stale, and its raw materials.
- **Only resources the run planned on:** at least one planned order or requisition of its own. A supplier capacity loaded only by fixed S/4 purchase orders is not shown (e.g. DRAM-LP5-8G).
- **Only from the run's planning date:** weeks before it aren't shown.
- **Today's Base Version:** 5 work centers (peak 74.7 – 100%) and 20 supplier capacities (peak ≤ 65%); no resource is over 100% in any week.
- **SBPDEMO:** a resource is shown only if the run **changed** its usage compared with the Base Version. Load from planning outside the operator run is left out (e.g. RE01/RE02 at plant 2000). The infinite heuristic shows loads above 100% (it ignores capacity); finite heuristic and optimizer cap at 100%.

### 3.6 Data-quality and process insights

These are often the most valuable for an S/4 / IBP organisation:

| Insight | Example | What it means |
|---|---|---|
| **Order not planned yet** | 249983 (6,502 EA TCU-5G) changed at 11:07 UTC, after the 09:32 run; IBP shows 0 EA confirmed, lateness type 0 | Not in Gating Factors until the next run. The app shows it separately instead of calling it "short". |
| **Orders never planned in a version** | 24 TCU-5G orders in the Test Version since the 30 Oct copy | The version's planning run hasn't been rerun |
| **Stale open orders** | 5 orders unchanged since Dec 2025, still open in S/4 | Left out of the app (`updatedWithinDays` = 30); should be closed in S/4 |
| **Scope of a run** | SBPDEMO runs plan only sub-network SUB_PoC (job parameter S_PL_UNT) | Products outside it (e.g. VEH…, IBP…) have demand but are never planned; the app leaves them out instead of reporting 0% coverage |
| **Master data effects** | 10% assembly scrap and rounding value 4 on HU-IVI-12/15 | Explains load above good quantity |

### 3.7 Run summary (AI)

Selecting a run produces a planner summary. The agent gets the IBP identifiers plus the app's figures:
- **OBP:** fill rate, most affected product-plants and customers, largest open orders, constraints, most loaded work centers, orders not planned yet.
- **TS:** coverage, comparison with the reference run, products and customers most short, stock below safety, most loaded resources.

The agent writes the summary and can look up details in IBP.

### 3.8 Questions

Any question can be typed. After a row is clicked, the question is about that order or product ("About: …"), unless it names another one:
- "Why is this sales order short?"
- "Why is this product not covered?"
- "What loads WFA1_1010_001?"
- "Summarise this planning run"

The agent receives the question, the IBP context and that subject's figures.

---

## 4. The AI part

| Aspect | How it works |
|---|---|
| **Division of labour** | The app computes all figures and causes deterministically from IBP data. The agent turns them into a planner-ready explanation and may consult IBP for more detail. |
| **What the agent receives** | Planning area, version, scenario / simulation, planning run job; the request or the user's question; the app's figures (≤ 2,000 characters) |
| **Who asks** | The signed-in user's e-mail is sent as `userName`; `Flag` = B for a click, T for a typed question |
| **Response time** | Typically 30–60 s; the app waits up to 3 minutes |
| **If the agent fails** | The app shows its own analysis, labelled "Generated by template (agent call failed)" |
| **Audit trail** | Every explanation is stored with the facts it was based on, the text, and who generated it |
| **Current agent limits** | Its own IBP tools read order-based data of the Base Version. For other versions and time-series scenarios it relies on the figures the app sends. |

---

## 5. Data freshness and rules

| Topic | Rule |
|---|---|
| **When data is loaded** | Each planning area is loaded from IBP the first time it's opened after the page loads (Base Version for OBP7F, all three operator runs for SBPDEMO). "Reload … from IBP" loads again on demand. Users opening the app at the same moment share one load. |
| **Load time** | OBP7F about 8 s per version; SBPDEMO about 10 s (all three runs). The AI summary then takes 30–60 s; the page stays usable meanwhile and the explanation area says what is being prepared. |
| **If IBP is unreachable** | The app shows the data as last loaded and says so |
| **OBP order scope** | All sales orders of the version, except orders not updated in IBP for 30 days (stale) and orders not planned yet (listed separately) |
| **OBP capacity scope** | Products of those orders and their supply chain; resources the run planned on; weeks from the run's planning date; capacity = Capacity Available Final |
| **OBP planning run** | The latest finished supply planning run of the version (application jobs) |
| **TS runs** | The latest finished job per operator (101 / 106 / 102) whose scenario the API user can read (scenarios must be shared with the integration user) |
| **TS scope** | The run's planning unit (SUB_PoC): its products and locations |
| **TS horizon** | CW46 2026 – CW24 2028 (fixed for now; the operators plan 99 weeks) |
| **Units** | Quantities in base unit (EA); capacity in hours (SBPDEMO capacity is kept in seconds in IBP) |
| **Dates** | IBP timestamps converted to plant time (Europe/Berlin) |

---

## 6. Accuracy: exact vs reconstructed

| Exact (identical to IBP) | Reconstructed by the app |
|---|---|
| Requested and confirmed quantities and dates, lateness | Which receipt serves which sales order when several orders compete (pegging by date order) |
| Load and capacity per resource and week | Hours per individual sales order in the capacity trace |
| Capacity Available Final (incl. planners' adjustments), confirmed forecast | Which production serves forecast rather than sales orders (forecast is pegged after the sales orders) |
| Demand coverage, production, stock, capacity of time-series runs | The cause link in an order's trace (rule-based) |
| Master data (PDS, scrap, consumption, names) | – |

Totals per resource, per week and per customer don't depend on the pegging split. Exact IBP pegging would need IBP's pegging extraction job (`/IBP/RM_EXTRACT_PEGGING_V2`) feeding the app.

---

## 7. Security and access

| Topic | Implementation |
|---|---|
| Users | BTP login (XSUAA). Role collections: **HX_IBP_Explainer_Planner** (view, explanations) and **HX_IBP_Explainer_Admin** (also loads from IBP) |
| IBP access | Read-only communication users through BTP destinations (planning data integration SAP_COM_0720, order and master data APIs, application jobs) |
| Scenarios | Readable only when shared in IBP with the integration business user |
| Write-back | None: the app never changes IBP or S/4 |
| AI agent | Called through a BTP destination; receives planning identifiers and figures, plus the user's e-mail |

---

## 8. Limits and next steps

| Limit today | Possible next step | Decision needed |
|---|---|---|
| Pegging reconstructed | Feed IBP's pegging extraction into the app | IBP pegging extraction job / data integration |
| Customer names missing in IBP for the PoC customers | Maintain names in IBP master data, or read them from S/4 (Business Partner API) | Source of truth for names |
| Agent can't query time-series scenarios or non-base versions | Extend the agent's IBP tools | Agent backlog |
| Job logs (e.g. optimizer warnings) not available via API | Application-log API, if available on this release | IBP / SAP check |
| Optimizer explanation results not read | Read IBP's optimizer explanation output | IBP / SAP check |
| TS horizon fixed | Take it from each run's job parameters (99 weeks) | Confirm horizon end |
| Read-only | Optional actions (e.g. propose transfer-requisition moves) | Process owner |

---

## 9. Glossary: app terms and IBP terms

| In the app | In IBP / S/4 |
|---|---|
| Run / planning run chip | Version (OBP) or scenario of an S&OP operator job (TS), with the application job that produced it |
| On-time fill rate | Quantity confirmed on the requested date ÷ requested quantity (sales order confirmations) |
| Demand covered | CONSTRAINEDDEMAND ÷ CONSENSUSDEMAND |
| Not planned yet | Sales order item with lateness type 0 / no confirmation from a planning run |
| Pegging trace | Reconstructed multi-level pegging: sales order → STO/STR → production order → components → PR/PO/stock |
| Capacity constraint | Resource with CAPACITYCONS close to or above CAPACITYAVAILABLEFIN (OBP; Final = available incl. planners' adjustments) or PCAPAUSAGE ≥ CAPASUPPLY (TS) |
| Forecast demand (capacity trace) | FORECASTCONSTREXT (Forecast Constrained): open forecast the run confirmed, not yet consumed by sales orders |
| Supplier capacity | Transportation-lane resource (BP8TLANERESOURCE): pieces per week from a supplier to a plant for one component |
| Capacity trace | Where-used of a resource-week: production orders via PDS → sales orders (OBP), production per product (TS) |
| Assembly scrap | ASSEMBLYSCRAP on BP8PDS / BP8LOCATIONPRODUCT (from S/4) |
| Planning unit | Sub-network in job parameter S_PL_UNT, attribute PLUNITID |
| Forecast profile | ZFCSTALG (algorithm picked), TIMESERIESPROPERTY, FORECASTMAPE |
