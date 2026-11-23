'use strict';
/**
 * Temporary memory log for loads from IBP (env MEMORY_LOG=true): one line per load step, a sample every second while a
 * load runs, and the load's peak at the end. Cloud Foundry kills a process over its memory limit without warning, so
 * the last line before a crash shows the step that made memory grow. Only step names, counts and memory figures.
 */
const cds = require('@sap/cds');
const LOG = cds.log('mem');

const on = () => process.env.MEMORY_LOG === 'true';
const mb = (x) => Math.round(x / 1048576);
let running = 0;

function snapshot() {
  const m = process.memoryUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers };
}
const fmt = (m) => `rss ${mb(m.rss)} MB  heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} MB  ext ${mb(m.external)} MB  buffers ${mb(m.arrayBuffers)} MB`;

/** start(label) -> { step(name, detail?), end() }; does nothing unless MEMORY_LOG=true */
function start(label) {
  if (!on()) return { step() {}, end() {} };
  running++;
  const t0 = Date.now();
  let peak = snapshot().rss, last = 'start';
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
  const line = (what) => { const m = snapshot(); peak = Math.max(peak, m.rss); LOG.info(`${label} ${secs()}s ${what.padEnd(42)} ${fmt(m)}`); };
  line(`start (loads running: ${running})`);
  const timer = setInterval(() => line(`  … during "${last}"`), 1000);
  timer.unref?.();
  return {
    step(name, detail) { last = name; line(detail != null ? `${name} (${detail})` : name); },
    end() {
      clearInterval(timer);
      running--;
      line(`end: peak rss ${mb(peak)} MB (loads still running: ${running})`);
    },
  };
}

module.exports = { start };
