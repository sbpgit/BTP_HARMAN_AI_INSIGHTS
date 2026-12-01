'use strict';
/**
 * Builds docs/IBP_Planning_Agents_Rules.docx: every rule the app applies, what it checks, when it is high, the agent's
 * action and why. Keep it in step with the code: when a rule, threshold or action changes (srv/lib/exceptions.js,
 * weekly-bias.js, ibp-supply-checks.js, ibp-deployment.js, recommendations.js, supply-actions.js, products.js), change
 * the text below, add a line to CHANGES, raise VERSION and run `npm run docs:rules`.
 */
const fs = require('fs');
const path = require('path');
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, ShadingType, BorderStyle, HeadingLevel,
  AlignmentType, PageOrientation, LevelFormat, Footer, PageNumber, TableLayoutType,
} = require('docx');

const VERSION = '1.6';
const UPDATED = '30 Nov 2026';
/** change log: newest first — [date, version, what changed] */
const CHANGES = [
  ['30 Nov 2026', '1.6', 'Capacity actions (time series) sized on the demand not covered, in the weeks it is lost, with units covered and other full resources named; IBP capacity alerts shown inside their capacity items; Network and Run comparison views removed (run figures in the Scenario list); likely cause and effect above every chart; new: what changed since the last run (new, worse, resolved), cause chains across planners, value at risk where prices exist (IBP has no prices for the real products yet). The planner workspaces load the order-based run without IBP\'s detailed pegging (rebuilt pegging); the detailed view asks for it.'],
  ['27 Nov 2026', '1.5', 'Outliers now come from the history cleansing of the OBP agent service (/demand/cleansing, weekly per customer and location) instead of the app\'s own monthly rule; one item per product, customer and location, with the promotion-like pattern; setting the outlier markers is a placeholder write-back for now.'],
  ['27 Nov 2026', '1.4', 'History cleansing: outlier and promotion months shaded in the chart; Check more outliers replaces Ask why on outlier items (months 2 standard deviations or more from the 24-month average, checked by the agent). Safety stock explanations show the weekly calculation and the weeks below it.'],
  ['27 Nov 2026', '1.3', 'New rule: promotion checks of the forecast service (PROMO_CHECK) under History cleansing & promotions; only promotions IBP does not fully correct are listed (x of y weeks corrected), plus promotions without a lift; correction is a placeholder write-back for now. Model change recommendations now include 2382, 2390 and 2393 (only successors -NEW / _NEW left out). Time-series coverage now counted from each run\'s planning week.'],
  ['27 Nov 2026', '1.2', 'Ask why: the AI answer is structured as The data, If you don\'t act, Check first, from the item\'s figures and the checks suggested per rule; without an agent the app writes the three parts itself.'],
  ['27 Nov 2026', '1.1', 'New rule: forecast model change recommendations of the IBP time-series forecast service (MODEL_CHANGE), shown in Model review; recorded only, no write-back; new products left out. They replace the app\'s own model review for the same product. New button: Agree the model change.'],
  ['27 Nov 2026', '1.0', 'First version: all rules of the planner workspaces, including the weekly lag-4 bias per customer, the new products 2382, 2390 and 2393 kept, and auto-approve writing the same months and customer scope as the planner.'],
];

/* ---------- content ---------- */
const GENERAL = [
  ['Test data left out', 'Products FG126 and TG0011, products starting with IBP, 0000, VEH, VH or SBP, and resources RE01 and RE02 are left out everywhere (excludeProducts, excludeProductPrefixes, excludeResources).', 'Template and test objects in IBP would inflate exceptions and value at risk and point planners at things nobody plans.'],
  ['New products kept', 'Products 2382, 2390 and 2393 are always kept, with or without leading zeros (SBPDEMO stores them as 000000000000002382 …) (keepProducts).', 'They are real new products; the 0000 prefix rule would otherwise drop them.'],
  ['Severity', 'Each item is high or medium; high is listed first.', 'Planners have limited time: high marks what hurts customers or money soonest.'],
  ['Ranking', 'Severity, then value at risk (units × price), then size.', 'Money at stake is the fairest common yardstick across products.'],
  ['Action or watch', 'An item gets a proposed action only where the data supports a specific one; otherwise it is a watch item.', 'Nobody should approve a guess.'],
  ['One owner', 'Each item belongs to one planner role; another planner\'s action that already solves an item is shown on it ("being handled").', 'Avoids two planners acting on the same thing.'],
  ['Decisions kept', 'A decision (approved, written back, dismissed) is kept per item until someone reopens it, and logged with user, time and note.', 'IBP data reloads daily; a dismissed item must not come back every morning, and decisions must be traceable.'],
];

// [rule, what it checks, high when, agent's action, why]
const DEMAND = [
  ['Orders vs plan (ORDERS_ABOVE)', 'Open sales orders above 1.05 × the lower of the final demand plan and the consensus, in any of the next 6 months.', 'Orders above the consensus.', 'Raise the final plan to the orders in those months (written to IBP, Undo). Confidence 90%.', 'Orders in hand are firm demand; a plan below them under-supplies known customers. 5% ignores rounding.'],
  ['Phase-in / phase-out (SUCCESSOR)', 'A product ending in -NEW / _NEW without sales repeats its predecessor\'s consensus in 2 or more of the next 6 months.', 'Always.', 'Flag for S&OP.', 'Supply would plan the same demand twice. Needs sales, marketing and product management, hence S&OP.'],
  ['Release to supply (RELEASE)', 'Consensus in the next 6 months but no demand for supply planning.', 'Always.', 'Flag: release it, or confirm it is planned elsewhere.', 'Agreed demand never reaches supply planning: a broken handover.'],
  ['Forecast bias, 12 months (FORECAST_UNDER / OVER)', 'Monthly forecast vs actual sales of the product over the last 12 months off by ±10% or more.', '±20% or more, or an A product.', 'Adjust the final plan by the measured bias (at most ±30%). Confidence 50–98% from how often the forecast missed in the same direction and the tracking signal (±4 persistent, ±2 noise).', 'Under-forecast causes shortages, over-forecast excess. 12 months covers a season; the cap stops one bad year swinging the plan.'],
  ['Forecast bias, weekly lag 4 (WEEKLY_BIAS)', 'Per product, customer and location: the forecast made 4 weeks earlier vs weekly actual sales over the last 8 complete weeks, off by ±10% or more in total and in the same direction in 6 or more of the 8 weeks. IBP keeps no lag snapshot, so the forecast is rebuilt from weekly actuals with the model family IBP picked (ZFCSTALG), its smoothing fitted only on weeks known 4 weeks before the first checked week. Zero weeks in a regular series and weeks above 2.5 × the median are left out; intermittent combinations (Croston, or 30%+ zero weeks) are not assessed.', '±20% or more.', 'Change that customer\'s and location\'s final plan by 100 / (1 + bias) − 100% (at most ±30%) for the next 6 months; only their plan is written (Undo). Confidence 90% (8 of 8 weeks), 85% (7), 75% (6).', 'Catches a recent shift at one customer that the 12-month product total dilutes, at the horizon supply acts on (4 weeks). Rebuilding with data of that time keeps the check honest.'],
  ['Promotion check (PROMO_CHECK)', 'From the forecast service, per promotion of a product, customer and location: the lift in its weeks and the dip in the 2 weeks after, against a normal week (median of weeks 2–6 before and after; lift / dip at ±15%), and whether IBP\'s outlier correction already takes those weeks out. Listed only when IBP does not fully correct them ("x of y weeks corrected"), or when the promotion showed no lift. Replaces the app\'s own promotion rule for the products the service covers.', 'No week corrected in IBP.', 'Correct the weeks IBP does not correct (placeholder write-back for now: recorded, nothing sent to IBP; Undo). No lift: watch item, check with Sales whether it ran.', 'Promotion lifts and the dips after them teach the forecast demand that is not normal; checking against IBP\'s own correction avoids correcting twice.'],
  ['Outliers (OUTLIER_CHECK)', 'From the history cleansing of the OBP agent service, weekly per product, customer and location: spikes 15% or more above a normal week (median of the 6 weeks either side without the week and its neighbours) and the dips in the 2 weeks after, outside the promotion calendar, that IBP\'s outlier correction did not (fully) clean; plus promotion-like patterns (repeated spike and dip). One item per product, customer and location. Replaces the app\'s own monthly outlier rule.', 'A spike of +100% or more not corrected, or a promotion-like pattern.', 'Set the proposed outlier markers on those weeks (placeholder write-back for now: recorded, nothing sent to IBP; Undo). Check more outliers asks the agent about further weeks and customers.', 'One-off demand and unrecognised promotions teach the forecast demand that won\'t return; the weekly, per-customer check finds what a monthly product total hides.'],
  ['Promotions in the monthly history (PROMOTION)', 'Promotion months (ex-post event impact) whose uplift is still in the corrected history, and dips after them, for products the forecast service does not cover.', '—', 'Cleanse the history (written to IBP, Undo).', 'Promotion uplift and the dip after it distort the baseline.'],
  ['Model review (MODEL_REVIEW, PATTERN_CHANGE)', 'Forecast error (MAPE) 20% or more; or the demand level shifted 25% or more in the last 6 months vs the 9+ months before, on 5 of the 6 months, while the forecast lags.', 'Error 40% or more, a shift of 40% or more, or an A product.', 'Watch item with the model simulation.', 'High error or a level the model hasn\'t caught up with suggests a poor fit; a model change needs a test first.'],
  ['Model change recommendation (MODEL_CHANGE)', 'From the IBP time-series forecast service (changes only), per product, customer and location after IBP\'s latest forecast run: switch = another algorithm is clearly better on both MASE and IBP\'s own error measure; review = better on one measure only. Successors (-NEW / _NEW) are left out. Replaces the app\'s own model review of the same product.', 'Switch with an accuracy gain of 5 points or more.', 'Switch: agree the model change (recorded; the planner sets the model assignment in IBP, nothing is written). Review: watch item, check with the planner. Model simulation available for comparison.', 'The service tests every IBP algorithm on the combination\'s own history against IBP\'s run; requiring both measures for a switch avoids changing a model on one metric. A model change always needs a planner.'],
  ['Model simulation', 'Four models (single, double, triple exponential smoothing, 3-month moving average) back-tested on the product\'s own history: months 1–3 trained up to 3 months ago, months 4–9 up to 9 months ago; compared with IBP\'s forecast today.', '—', 'Adopt the best pair (recorded; the model assignment is set in IBP). Advises keeping IBP\'s model when IBP does better in both horizons.', 'Back-testing on held-out months is the fair comparison; short and long horizons often need different models.'],
  ['Consensus check (CONSENSUS_GAP)', 'Consensus more than ±20% from the statistical forecast.', '—', 'Align the plan toward the statistical forecast, only when that forecast had no bias over 12 months; else watch.', 'A large gap means an override; pulling toward a proven unbiased forecast is safe, toward a biased one is not.'],
  ['Coverage (COVERAGE, NO_FORECAST, SEGMENT)', 'Demand not covered by the supply run; sales in the history but no forecast ahead; AZ products (high value, erratic).', 'Under 90% covered, or no forecast.', 'Watch item.', 'The demand planner should know what won\'t be supplied; a missing forecast is usually an error; AZ products need attention and safety stock.'],
];

const SUPPLY_TS = [
  ['Capacity full (CAPACITY)', 'Resource at 99.5% or more of capacity in a week. The action is sized on the demand the run does not cover: the uncovered quantity of the products made on the resource, per week, × their time per unit on it = hours needed, in the weeks the demand is lost.', '4+ weeks, or a peak above 105%.', 'Build ahead in up to 4 weeks before where there is spare capacity, then extra shifts of 22.5 h in the week itself (at most 4 a week); states how many uncovered units it covers, what still does not fit, and the other full resources the same products need. A full resource without lost demand gets no action (watch). IBP\'s capacity-overload alert on it is shown in the item. Recorded; changed in IBP.', 'Capacity is added where demand is actually lost; the infinite run\'s overload is placed elsewhere by the finite run and is not a shortage.'],
  ['Spare capacity (SPARE_CAP)', 'Average use under 75% while other resources are full.', '—', 'Review moving load to it.', 'Idle capacity next to bottlenecks is a possible quick win, if routings allow it — a planner decision.'],
  ['Orders above plan on a full resource (ORDERS_FULL)', 'A product with orders above plan is made on a full resource.', 'Orders above the consensus.', 'Hand over to the demand planner.', 'Raising the plan won\'t help when the resource can\'t make more: capacity and priorities first.'],
  ['IBP alerts (IBP_ALERT)', 'IBP\'s alert key figures fire in the run (capacity overload, safety stock). A capacity-overload alert on a resource that is a capacity item is shown inside that item, not on its own.', '4+ weeks.', 'Watch item; cleared by the capacity action.', 'Keeps the app consistent with alerts your IBP team defined, without listing the same resource twice.'],
  ['Safety stock never reached (SS_STRUCT)', 'Projected stock below safety stock in 70% or more of the weeks.', '85% or more of the weeks.', 'Review the safety stock target.', 'A target almost never reached is unrealistic or the supply is wrong: structural, and it hides real dips.'],
  ['Below safety stock (STOCK)', 'Projected stock below safety stock in some weeks.', 'Projected stock negative.', 'Watch item.', 'A temporary dip; negative stock is a real shortage.'],
  ['Excess (EXCESS)', 'Projected stock above the maximum, or above 2 × the target, in 2+ of the next 6 months.', '3+ months and above 3 × the target.', 'Cut the excess; the cause is named: over-forecast (measured bias), minimum lot size (if at least half the excess), or supply planned ahead of demand.', 'Excess ties up cash; naming the cause says who fixes it.'],
  ['Missing production lead time (LEAD_TIME)', 'Product produced without a production lead time (PLEADTIME empty or 0).', '—', 'Maintain the lead times (one action for all). Confidence 95%.', 'Without a lead time IBP plans production as instant, so supply is too late in reality.'],
  ['Coverage', 'Demand not covered on time.', 'Under 90% covered.', 'Watch item.', 'The result the supply plan exists for.'],
  ['Run comparison', 'Per run: demand covered on time and resource-weeks at full capacity from this week on, shown in the Scenario list.', '—', '—', 'Decides which run to work with; no separate view.'],
];

const SUPPLY_OBP = [
  ['Capacity full (CAPACITY)', 'Same 99.5% rule.', '4+ weeks, or a peak above 105%.', 'Capacity what-if only when late orders or late forecast trace back to the resource: write capacity, run supply planning for the affected products, compare before / after, Undo.', 'A full resource that delays nobody needs no extra capacity.'],
  ['Components short (STOCK)', 'A component short at a plant.', 'Projected stock negative.', 'Watch item.', 'Missing material stops production regardless of capacity.'],
  ['Excess (EXCESS)', 'Same rule as time series.', 'Same.', 'Watch item.', '—'],
];

const DEPLOY = [
  ['Runs low (DOS)', 'A location under 7 days of supply in the next 14 days.', '3.5 days or fewer.', 'Move stock from a location above 30 days, only along an IBP transport lane, from today\'s stock, keeping 14 days there; shortest location first, each donor\'s stock used once. Recorded; stock transport order in S/4.', '7 days ≈ one replenishment cycle; lanes only, because a move without a lane can\'t be executed; 14 days protects the donor.'],
  ['No lane (NO_LANE)', 'A location has stock to spare but no lane to the location running low.', '3.5 days or fewer.', 'Add the lane in master data.', 'Stock exists but can\'t be used: fix the master data once.'],
  ['Excess (EXCESS)', 'Above 30 days, after any proposed move.', 'Above 60 days.', 'Watch item.', 'Checked after moves so stock isn\'t counted twice.'],
  ['Dead stock (DEAD_STOCK)', 'Stock at a location with no demand there in 14 days.', '—', 'Review the stock.', 'Clearest candidate to move or write down.'],
  ['Late orders (ORDER)', 'Sales order late or short.', 'Short, or 2+ weeks late.', 'Watch item with its pegging trace.', 'Direct customer impact; 2 weeks usually means a missed customer date.'],
  ['Late forecast (FORECAST)', 'Forecast late or not covered.', 'Some not covered at all.', 'Watch item with the forecast trace.', 'Future orders that will be late unless something changes.'],
  ['Late forecast with a move (LATE_COVER)', 'Forecast late while another location with a lane holds more than 14 days.', 'As the forecast.', 'Move stock.', 'The cheapest fix is often stock elsewhere in the network.'],
  ['Days of supply across locations', 'Shown inside each runs-low and excess item (days of supply per location, next 14 days); no separate network view.', '—', '—', 'The evidence sits with the issue it explains.'],
];

const CONFIDENCE = [
  ['Demand plan adjustment (12-month bias)', '50–98%', 'Consistency of the misses, minus a penalty for very high error, ± tracking signal.'],
  ['Demand plan adjustment (weekly lag-4 bias)', '90 / 85 / 75%', 'Off in the same direction in 8 / 7 / 6 of the 8 weeks.'],
  ['Raise to the orders', '90%', 'Orders are firm demand.'],
  ['History cleansing', '70–97%', 'The further outside the normal range, the surer it is a one-off.'],
  ['Stock move', '92 / 85 / 70%', 'Donor keeps more than target + 7 days / more than target / less.'],
  ['Master data', '95%', 'A missing value is a fact.'],
  ['Model change (forecast service)', 'none', 'Always a planner: the model assignment is changed in IBP.'],
  ['Capacity change, model choice', 'none', 'They write to IBP and start runs, or need judgement: always a planner.'],
];

const BUTTONS = [
  ['Approve and write back', 'Demand plan adjustment', 'Opens the months (editable); Write to IBP after confirmation writes the final demand plan to the Base Version (for a weekly bias only that customer and location); Undo restores it.', 'Yes'],
  ['Cleanse and write back', 'History cleansing', 'Opens the months with a proposed value (editable); Write to IBP writes the outlier-corrected history, with Undo. "Already cleansed in IBP" only records.', 'Yes'],
  ['Open the what-if', 'Order-based capacity', 'Editable hours per week; write capacity, run supply planning for the affected products, compare before / after, Undo.', 'Yes, and starts a planning run'],
  ['Approve', 'Moves, build ahead / shifts, cut excess, hand-over', 'Recorded with the details (quantities, weeks, shifts).', 'No'],
  ['Adjust', 'Moves, shifts', 'Edit the quantity or shifts; the next Approve records the changed values.', 'No'],
  ['Flag for S&OP / Flag for review', 'Phase-in, release; watch items', 'Recorded with a note; nobody is notified.', 'No'],
  ['Mark and write back', 'Outliers (history cleansing)', 'Opens the weeks with the proposed outlier markers; Write to IBP (placeholder) records them with Undo; nothing is sent to IBP yet.', 'Not yet (placeholder)'],
  ['Correct and write back', 'Promotion check', 'Opens the weeks IBP does not correct; Write to IBP (placeholder) records the correction with Undo; nothing is sent to IBP yet.', 'Not yet (placeholder)'],
  ['Agree the model change', 'Model change recommendation (switch)', 'Recorded as agreed with a note; the planner sets the model assignment in IBP.', 'No'],
  ['Mark as reviewed', 'Safety stock, spare capacity, dead stock', 'Recorded as reviewed; the change itself is made in IBP.', 'No'],
  ['Approve master data change', 'Lead times, lanes', 'Recorded (all grouped lead times at once); maintained in IBP.', 'No'],
  ['Check more outliers', 'Outliers, outlier corrections, promotions (monthly)', 'Instead of Ask why: the agent checks the product\'s last 24 months beyond the months found, starting from the months 2 standard deviations or more from the average; answers with Outliers found, Further candidates, What to cleanse. Without an agent the app lists the candidates.', 'No'],
  ['Ask why', 'Any other item', 'The AI agent answers in three parts: The data (what the item\'s figures show), If you don\'t act (the consequence in units, money or weeks), Check first (2–3 points, most important first, starting from the checks suggested for the rule). Without an agent connected, the app writes the three parts from the item\'s data.', 'No'],
  ['Dismiss / Reopen', 'Any item', 'Dismiss records it with an optional reason; Reopen makes it open again.', 'No'],
];

const ROLES = [
  ['Demand / Supply / Deployment Planner', 'Only the actions of their own workspace.', 'Each change is made by the person accountable for it.'],
  ['Admin', 'Everything, plus the auto-approve rules (threshold 80–99%, default 90%, per action type: demand plan adjustment, cleansing, stock move, master data).', 'Oversight and setup; routine high-confidence actions need no planner time.'],
  ['Viewer', 'Read only.', 'Management and other teams see the state without changing it.'],
];

/* ---------- layout ---------- */
const FONT = 'Arial', W = 14678; // landscape A4 content width at 0.75 in margins (DXA)
const border = { style: BorderStyle.SINGLE, size: 4, color: 'C8CED4' };
const borders = { top: border, bottom: border, left: border, right: border };
const p = (text, o = {}) => new Paragraph({ spacing: { after: o.after ?? 80 }, ...o.par, children: [new TextRun({ text, font: FONT, size: o.size || 20, bold: o.bold, color: o.color })] });
const cell = (text, width, head) => new TableCell({ width: { size: width, type: WidthType.DXA }, borders, margins: { top: 60, bottom: 60, left: 100, right: 100 },
  shading: head ? { fill: '1D2D3E', type: ShadingType.CLEAR, color: 'auto' } : undefined,
  children: [p(text, { size: 18, bold: head, color: head ? 'FFFFFF' : undefined, after: 0 })] });
function table(head, rows, widths) {
  return new Table({ width: { size: W, type: WidthType.DXA }, columnWidths: widths, layout: TableLayoutType.FIXED,
    rows: [new TableRow({ tableHeader: true, children: head.map((h, i) => cell(h, widths[i], true)) }),
      ...rows.map((r) => new TableRow({ cantSplit: true, children: r.map((t, i) => cell(t, widths[i], false)) }))] });
}
const RULE_COLS = [2300, 4000, 1800, 3500, 3078];
const ruleTable = (rows) => table(['Rule', 'What it checks', 'High when', "Agent's action", 'Why'], rows, RULE_COLS);
const h1 = (t) => new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(t)] });
const h2 = (t) => new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun(t)] });
const bullet = (t) => new Paragraph({ numbering: { reference: 'bullets', level: 0 }, spacing: { after: 60 }, children: [new TextRun({ text: t, font: FONT, size: 20 })] });
const gap = () => new Paragraph({ spacing: { after: 120 }, children: [] });

const doc = new Document({
  creator: 'IBP Planning Agents', title: 'IBP Planning Agents – Rules', description: `Rules of the planner workspaces, version ${VERSION}`,
  styles: {
    default: { document: { run: { font: FONT, size: 20 } } },
    paragraphStyles: [
      { id: 'Title', name: 'Title', basedOn: 'Normal', run: { font: FONT, size: 40, bold: true, color: '1D2D3E' }, paragraph: { spacing: { before: 0, after: 120 }, keepNext: true } },
      { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, size: 30, bold: true, color: '1D2D3E' }, paragraph: { spacing: { before: 320, after: 140 }, keepNext: true, outlineLevel: 0 } },
      { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, size: 24, bold: true, color: '0064D9' }, paragraph: { spacing: { before: 220, after: 100 }, keepNext: true, outlineLevel: 1 } },
    ],
  },
  numbering: { config: [{ reference: 'bullets', levels: [{ level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 240 } } } }] }] },
  sections: [{
    properties: { page: { size: { width: 11906, height: 16838, orientation: PageOrientation.LANDSCAPE }, margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } } },
    footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: `IBP Planning Agents – Rules · version ${VERSION} · ${UPDATED} · page `, font: FONT, size: 16, color: '556B82' }), new TextRun({ children: [PageNumber.CURRENT], font: FONT, size: 16, color: '556B82' })] })] }) },
    children: [
      new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun('IBP Planning Agents – Rules')] }),
      p(`Version ${VERSION} · updated ${UPDATED}`, { color: '556B82' }),
      p('Every rule the app applies to find exceptions and propose actions: what it checks, when it counts as high, what the agent proposes, and why the rule exists. Thresholds are starting defaults, not tuned on SBP data; all can be changed in the app settings (cds.requires.ibp) without code changes and should be reviewed with the planners after a few weeks of use.'),
      h1('1. General rules'),
      table(['Rule', 'What it does', 'Why'], GENERAL, [2600, 6400, 5678]),
      h1('2. Demand Planner (SBPDEMO demand plan, Base Version)'),
      ruleTable(DEMAND),
      h1('3. Supply Planner'),
      h2('3.1 Time series (finite run; the infinite run is the reference)'),
      ruleTable(SUPPLY_TS),
      h2('3.2 Order-based (OBP7F Base Version)'),
      ruleTable(SUPPLY_OBP),
      h1('4. Deployment Planner (OBP7F Base Version, days of supply over the next 14 days)'),
      ruleTable(DEPLOY),
      h1('5. Confidence and auto-approve'),
      table(['Action', 'Confidence', 'Based on'], CONFIDENCE, [4600, 2000, 8078]),
      gap(),
      p('Auto-approve (Admin): per action type a threshold of 80–99% (default 90%). Open actions at or above it are approved by the agent — demand plan adjustments and cleansing are written to IBP exactly as a planner\'s approval would write them (same months, same customer scope); stock moves and master data changes are recorded. Every automatic approval is logged. Capacity changes and model choices always need a planner.'),
      h1('6. What each button does'),
      table(['Button', 'Used for', 'What happens', 'Writes to IBP?'], BUTTONS, [2600, 3300, 6578, 2200]),
      gap(),
      p('Only the demand plan adjustment, history cleansing and the capacity what-if change data in IBP, always after a confirmation; with write-back in mock mode nothing is sent and the log says "Mock write". A Base Version change is not reverted in S/4 by IBP.'),
      h1('7. Who may decide'),
      table(['Role', 'Can do', 'Why'], ROLES, [3600, 6400, 4678]),
      gap(),
      bullet('Every decision (approve, flag, hand over, dismiss, reopen, write back, undo) is logged with user, time and note in the write-back log.'),
      h1('8. Change log'),
      table(['Date', 'Version', 'What changed'], CHANGES, [2000, 1400, 11278]),
    ],
  }],
});

const out = path.join(__dirname, '..', 'IBP_Planning_Agents_Rules.docx');
Packer.toBuffer(doc).then((b) => { fs.writeFileSync(out, b); console.log(`written ${out} (version ${VERSION})`); });
