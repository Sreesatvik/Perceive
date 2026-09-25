// Deterministic SIMULATION of adaptive vision pacing vs. none. NOT a browser
// measurement: it replays a fixed, made-up sequence of per-pass vision costs
// on a virtual clock through the real scheduler. Run: node tests/bench-vision-scheduler.mjs
import { createVisionScheduler, SCHEDULER_CONFIG } from '../src/vision/visionScheduler.js';

const OTHER_MS = 3000; // assumed non-vision time per step (LLM round trip + action settle)
// [count, costMs, timedOut] phases: cold start, healthy, a heavy page, timeouts, recovery.
const PHASES = [[1, 6000, false], [7, 900, false], [12, 4200, false], [4, 5200, false], [2, 30000, true], [4, 900, false]];
const passes = PHASES.flatMap(([n, cost, timedOut]) => Array.from({ length: n }, () => ({ cost, timedOut })));

function run(adaptive) {
  const clock = { t: 0 };
  const sched = createVisionScheduler({ now: () => clock.t });
  const starts = [];
  let waited = 0;
  for (const p of passes) {
    if (adaptive) {
      const d = sched.decide();
      if (!d.shouldRefresh) { clock.t += d.waitMs; waited += d.waitMs; }
    }
    sched.markStarted();
    starts.push(clock.t);
    clock.t += p.cost;
    sched.record({ durationMs: p.cost, timedOut: p.timedOut });
    clock.t += OTHER_MS;
  }
  const total = passes.reduce((a, p) => a + p.cost, 0);
  // Overall figures are dominated by the healthy phase (where pacing is off
  // by design), so also report the heavy-page phase on its own: the passes
  // whose cost is at least SLOW_MS.
  const heavy = passes.map((p, i) => (p.cost >= SCHEDULER_CONFIG.SLOW_MS ? i : -1)).filter((i) => i >= 0);
  const heavyStarts = heavy.map((i) => starts[i]);
  const heavyGaps = heavy.slice(1).map((i, k) => starts[i] - starts[heavy[k]]).filter((g, k) => heavy[k + 1] - heavy[k] === 1);
  let heavyPeak = 0;
  for (const st of heavyStarts) heavyPeak = Math.max(heavyPeak, heavyStarts.filter((x) => x >= st && x < st + 30000).length);
  return {
    refreshes: passes.length,
    total_vision_ms: total,
    avg_vision_ms: Math.round(total / passes.length),
    task_latency_ms: clock.t,
    added_wait_ms: waited,
    heavy_phase_min_gap_ms: Math.min(...heavyGaps),
    heavy_phase_avg_gap_ms: Math.round(heavyGaps.reduce((a, b) => a + b, 0) / heavyGaps.length),
    heavy_phase_peak_per_30s: heavyPeak,
  };
}

const base = run(false);
const adapt = run(true);
console.log('SIMULATION (virtual clock, injected costs) — not a browser measurement\n');
console.table({ baseline: base, adaptive: adapt });
