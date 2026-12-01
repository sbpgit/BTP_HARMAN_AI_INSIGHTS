'use strict';
/**
 * Forecast model simulation (from the IBP planning agents app, for monthly demand history): single, double and triple
 * exponential smoothing (Holt-Winters, season 12) and a moving average, back-tested on the product's own history.
 *  - short horizon (months 1–3): trained on the history up to 3 months ago, tested on the last 3 months;
 *  - long horizon (months 4–9): trained up to 9 months ago, its months 4–9 tested on the last 6 months.
 * Error = MAPE; bias = forecast vs actual, %. Compact reference models to compare model choice; the statistical
 * forecast itself runs in IBP (the model assignment is IBP master data).
 */
const SEASON = 12;

function ses(t, h, a) { let l = t[0]; for (const x of t) l = a * x + (1 - a) * l; return Array(h).fill(l); }
function holt(t, h, a) {
  let l = t[0], b = 0; const be = 0.1;
  for (let i = 1; i < t.length; i++) { const lp = l; l = a * t[i] + (1 - a) * (l + b); b = be * (l - lp) + (1 - be) * b; }
  return Array.from({ length: h }, (_, k) => Math.max(0, l + (k + 1) * b));
}
function hw(t, h, a) {
  const m = SEASON, g = 0.3, be = 0.05;
  let l = t.slice(0, m).reduce((x, y) => x + y, 0) / m, b = 0;
  const s = t.slice(0, m).map((x) => x - l);
  for (let i = m; i < t.length; i++) {
    const lp = l; l = a * (t[i] - s[i - m]) + (1 - a) * (l + b);
    b = be * (l - lp) + (1 - be) * b; s[i] = g * (t[i] - l) + (1 - g) * s[i - m];
  }
  return Array.from({ length: h }, (_, k) => Math.max(0, l + (k + 1) * b + s[t.length - m + (k % m)]));
}
function ma(t, h) { const w = t.slice(-3); const v = w.reduce((x, y) => x + y, 0) / w.length; return Array(h).fill(v); }

const MODELS = {
  ses: { name: 'Single exponential smoothing', f: ses, min: 3 },
  holt: { name: 'Double exponential smoothing (trend)', f: holt, min: 4 },
  hw: { name: 'Triple exponential smoothing (trend and season)', f: hw, min: SEASON + 3 },
  ma: { name: 'Moving average, 3 months', f: ma, min: 3 },
};
const mape = (f, a) => { const p = f.map((v, i) => [v, a[i]]).filter(([, x]) => x > 0); return p.length ? (p.reduce((s, [v, x]) => s + Math.abs(v - x) / x, 0) / p.length) * 100 : null; };
const bias = (f, a) => { const fa = f.reduce((x, y) => x + y, 0), aa = a.reduce((x, y) => x + y, 0); return aa ? ((fa - aa) / aa) * 100 : null; };
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

/** one model's back-test on monthly history y (oldest first): short and long horizon error and bias, and its forecasts */
function metrics(y, model, alpha = 0.3) {
  const M = MODELS[model], n = y.length;
  if (!M || n < 9 || n - 9 < M.min) return null; // too little history for the long horizon
  const fs = M.f(y.slice(0, n - 3), 3, alpha), fl = M.f(y.slice(0, n - 9), 9, alpha).slice(3);
  const as = y.slice(n - 3), al = y.slice(n - 6);
  return { model, name: M.name, short: { mape: r1(mape(fs, as)), bias: r1(bias(fs, as)), forecast: fs.map(Math.round) },
    long: { mape: r1(mape(fl, al)), bias: r1(bias(fl, al)), forecast: fl.map(Math.round) },
    // for the chart: the back-test over the last 9 months (trained up to 9 months ago) and the next 9 months (trained on all)
    backtest: M.f(y.slice(0, n - 9), 9, alpha).map(Math.round), future: M.f(y, 9, alpha).map(Math.round) };
}

/** all models' back-tests and the best one per horizon (lowest error) */
function simulate(y, alpha = 0.3, models = Object.keys(MODELS)) {
  const results = models.map((m) => metrics(y, m, alpha)).filter(Boolean);
  const best = (h) => results.filter((r) => r[h].mape != null).reduce((a, b) => (!a || b[h].mape < a[h].mape ? b : a), null)?.model || null;
  return { results, bestShort: best('short'), bestLong: best('long') };
}

module.exports = { MODELS, metrics, simulate, SEASON };
