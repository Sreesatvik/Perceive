// Resource-adaptive vision scheduler. Fully deterministic: a fake clock and
// injected measurements — no real CPU load, no sleeps, no GPU.
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createVisionScheduler, measureLoopLagMs, PRESSURE, SCHEDULER_CONFIG as C } from '../src/vision/visionScheduler.js';
import { getVisionResultCached, clearVisionCache } from '../src/vision/visionCache.js';
import { assertSafeToSend } from '../../dev2/leakage-auditor.js';
import { detectPII } from '../../dev2/pii-patterns.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
console.log('=== RUNNING VISION SCHEDULER TEST SUITE ===\n');
let n = 0;
async function t(name, fn) {
  n++;
  try { await fn(); console.log(`[PASS] Test ${n}: ${name}`); }
  catch (e) { console.error(`[FAIL] Test ${n}: ${name}\n  ${e.stack || e.message}`); throw e; }
}

function make(extra = {}) {
  const clock = { t: 1000 };
  const events = [];
  const s = createVisionScheduler({ now: () => clock.t, onDecision: (e) => events.push(e), ...extra });
  const pass = (durationMs, more = {}) => { s.markStarted(); clock.t += durationMs; return s.record({ durationMs, ...more }); };
  return { s, clock, events, pass };
}
// Expected duty-cycle interval: max(floor, mean(last durations, capped) x factor).
const expectedInterval = (state, durs) => Math.max(C.INTERVAL_MS[state], Math.round(durs.map((d) => Math.min(d, C.DURATION_CAP_MS)).reduce((a, b) => a + b, 0) / durs.length * C.DUTY_FACTOR[state]));
const WARM = { durationMs: 5000 }; // first pass is cold start: must be ignored
function warmed(m) { m.pass(WARM.durationMs); return m; }

// ------------------------------------------------------------- NORMAL
await t('NORMAL: fresh refresh allowed immediately, no interval, reason "normal"', async () => {
  const { s, pass } = make();
  assert.deepStrictEqual(s.decide(), { shouldRefresh: true, waitMs: 0, reason: 'normal', intervalMs: 0, state: PRESSURE.NORMAL });
  pass(800); pass(900); pass(700);
  assert.strictEqual(s.getState(), PRESSURE.NORMAL);
  const d = s.decide();
  assert.deepStrictEqual([d.shouldRefresh, d.waitMs], [true, 0], 'a healthy machine is never slowed down');
});

await t('cold start: a slow FIRST pass (model/WASM load) does not count as pressure', async () => {
  const m = make();
  m.pass(20000);
  m.pass(900);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
});

await t('a lone slow pass in an otherwise healthy run does not escalate', async () => {
  const m = warmed(make());
  m.pass(800); m.pass(4000); m.pass(800); m.pass(800); m.pass(4000); m.pass(800); m.pass(800); m.pass(4000); m.pass(800);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL, 'isolated slow passes (never 2 of any 3) are noise');
  m.pass(4000); m.pass(800); m.pass(4000); // slow, fast, slow = 2 of the last 3
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE, 'but that pattern IS the defined trigger');
});

// ------------------------------------------------------------- MODERATE
await t('MODERATE: two slow passes of the last three raise the interval; emits telemetry', async () => {
  const m = warmed(make());
  m.pass(900);
  m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  m.pass(C.SLOW_MS + 500);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  const want = expectedInterval(PRESSURE.MODERATE, [900, C.SLOW_MS + 1, C.SLOW_MS + 500]);
  assert.ok(want > C.INTERVAL_MS.MODERATE_PRESSURE, 'the duty-cycle rule (not just the floor) is what sets the gap');
  assert.strictEqual(m.s.getIntervalMs(), want);
  assert.deepStrictEqual(m.events, [{
    event: 'vision_schedule_decision', previous_interval_ms: 0, new_interval_ms: want,
    recent_processing_ms: C.SLOW_MS + 500, pressure_state: PRESSURE.MODERATE, reason: 'slow_processing',
  }]);
});

await t('throttling spaces out fresh passes, then ALWAYS allows the refresh (wait, never skip)', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  m.s.markStarted();
  m.clock.t += 500;
  const d = m.s.decide();
  const gap = expectedInterval(PRESSURE.MODERATE, [C.SLOW_MS + 1, C.SLOW_MS + 1]);
  assert.deepStrictEqual([d.shouldRefresh, d.reason, d.waitMs], [false, 'throttled_MODERATE_PRESSURE', gap - 500]);
  m.clock.t += d.waitMs;
  const after = m.s.decide();
  assert.deepStrictEqual([after.shouldRefresh, after.reason], [true, 'interval_elapsed']);
});

await t('hysteresis band: passes between FAST and SLOW neither escalate nor recover', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  const mid = (C.FAST_MS + C.SLOW_MS) / 2;
  for (let i = 0; i < 12; i++) m.pass(mid);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  assert.strictEqual(m.events.length, 1);
});

await t('event-loop lag alone (main thread saturated) marks a sample slow', async () => {
  const m = warmed(make());
  m.pass(500, { lagMs: C.LAG_SLOW_MS + 1 });
  m.pass(500, { lagMs: C.LAG_SLOW_MS + 50 });
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
});

// ------------------------------------------------------------- HIGH
await t('HIGH: sustained slow processing escalates MODERATE -> HIGH with a longer interval', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  assert.ok(C.INTERVAL_MS.HIGH_PRESSURE > C.INTERVAL_MS.MODERATE_PRESSURE);
  assert.strictEqual(m.events[1].reason, 'sustained_slow_processing');
});

await t('HIGH: repeated timeouts jump straight to HIGH, even from NORMAL and even on the cold-start pass', async () => {
  const m = make();
  m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL, 'one timeout alone is not enough');
  m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  assert.strictEqual(m.events[0].reason, 'repeated_timeouts');
});

await t('HIGH: refresh frequency really drops (min gap between pass starts grows per state)', async () => {
  const gaps = {};
  for (const [name, slowPasses] of [[PRESSURE.NORMAL, 0], [PRESSURE.MODERATE, 2], [PRESSURE.HIGH, 5]]) {
    const m = warmed(make());
    for (let i = 0; i < slowPasses; i++) m.pass(C.SLOW_MS + 1);
    assert.strictEqual(m.s.getState(), name);
    const starts = [];
    for (let i = 0; i < 4; i++) {
      const d = m.s.decide();
      if (!d.shouldRefresh) m.clock.t += d.waitMs;
      starts.push(m.clock.t);
      m.pass(C.FAST_MS + 100); // inside the hysteresis band: holds the state steady (a FAST pass would trigger recovery)
    }
    gaps[name] = Math.min(...starts.slice(1).map((v, i) => v - starts[i]));
  }
  assert.ok(gaps[PRESSURE.NORMAL] < gaps[PRESSURE.MODERATE] && gaps[PRESSURE.MODERATE] < gaps[PRESSURE.HIGH], JSON.stringify(gaps));
});

await t('duty cycle: the heavier the recent passes, the longer the gap; HIGH allows less duty than MODERATE', async () => {
  const gapFor = (dur, extraSlow) => {
    const m = warmed(make());
    for (let i = 0; i < 2 + extraSlow; i++) m.pass(dur);
    return m.s.getIntervalMs();
  };
  const light = gapFor(C.SLOW_MS + 1, 0);
  const heavy = gapFor(C.SLOW_MS * 2, 0);
  assert.ok(heavy > light, `${heavy} > ${light}`);
  assert.strictEqual(light, expectedInterval(PRESSURE.MODERATE, [C.SLOW_MS + 1, C.SLOW_MS + 1]));
  const m = warmed(make());
  for (let i = 0; i < 5; i++) m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  assert.ok(m.s.getIntervalMs() >= 2 * light, 'HIGH duty factor is double MODERATE');
});

await t('a timeout cannot schedule an absurd gap (duration cap)', async () => {
  const m = make();
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getIntervalMs(), C.DURATION_CAP_MS * C.DUTY_FACTOR.HIGH_PRESSURE);
});

await t('wait is capped at MAX_WAIT_MS', async () => {
  const m = warmed(make({ config: { ...C, INTERVAL_MS: { ...C.INTERVAL_MS, HIGH_PRESSURE: 60000 } } }));
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  m.s.markStarted();
  assert.strictEqual(m.s.decide().waitMs, C.MAX_WAIT_MS);
});

// ------------------------------------------------------------- RECOVERY
await t('recovery: HIGH -> MODERATE -> NORMAL one level at a time, after consecutive fast passes', async () => {
  const m = make();
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  for (let i = 0; i < C.RECOVER_FAST_RUNS - 1; i++) m.pass(400);
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH, 'not yet: needs a full run of fast passes');
  m.pass(400);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  for (let i = 0; i < C.RECOVER_FAST_RUNS; i++) m.pass(400);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  assert.deepStrictEqual(m.events.map((e) => e.reason), ['repeated_timeouts', 'recovered', 'recovered']);
  assert.strictEqual(m.s.decide().waitMs, 0);
});

await t('recovery is interrupted by a slow pass (fast run must be CONSECUTIVE)', async () => {
  const m = make();
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  m.pass(400); m.pass(400); m.pass(C.SLOW_MS + 1); m.pass(400); m.pass(400);
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
});

await t('no flapping: right after recovering, one slow pass does not re-escalate', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  for (let i = 0; i < C.RECOVER_FAST_RUNS; i++) m.pass(400);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  m.pass(C.SLOW_MS + 1);
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  assert.strictEqual(m.events.length, 2);
});

// ------------------------------------------------------------- UNCERTAINTY
await t('malformed measurements never escalate and are not counted as recovery', async () => {
  const m = warmed(make());
  for (const bad of [undefined, null, 'x', 5, {}, { durationMs: NaN }, { durationMs: -5 }, { durationMs: '900' }, { durationMs: Infinity }]) {
    assert.doesNotThrow(() => m.s.record(bad));
  }
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  const p = warmed(make());
  p.pass(C.SLOW_MS + 1); p.pass(C.SLOW_MS + 1);
  p.s.record({}); p.s.record({ durationMs: NaN });
  p.pass(400); p.s.record({}); p.pass(400); // unknown samples break the fast run
  assert.strictEqual(p.s.getState(), PRESSURE.MODERATE);
});

await t('fail toward MORE perception: a run of unknown samples relaxes HIGH -> MODERATE -> NORMAL', async () => {
  const m = make();
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  for (let i = 0; i < C.UNKNOWN_RELAX_RUNS; i++) m.s.record(undefined);
  assert.strictEqual(m.s.getState(), PRESSURE.MODERATE);
  for (let i = 0; i < C.UNKNOWN_RELAX_RUNS; i++) m.s.record({ durationMs: 'nope' });
  assert.strictEqual(m.s.getState(), PRESSURE.NORMAL);
  assert.deepStrictEqual(m.events.map((e) => e.reason).slice(1), ['unknown_measurements_relax', 'unknown_measurements_relax']);
});

await t('unusable clock: decide() refreshes now with reason no_timing_signal, even at HIGH', async () => {
  let bad = false;
  const s = createVisionScheduler({ now: () => (bad ? NaN : 1000) });
  s.markStarted();
  s.record({ durationMs: 30000, timedOut: true }); s.record({ durationMs: 30000, timedOut: true });
  assert.strictEqual(s.getState(), PRESSURE.HIGH);
  bad = true;
  assert.deepStrictEqual(s.decide(), { shouldRefresh: true, waitMs: 0, reason: 'no_timing_signal', intervalMs: 0, state: PRESSURE.HIGH });
});

await t('unavailable performance API: default clock degrades to "refresh now"; lag probe returns undefined', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true, writable: true });
  try {
    const s = createVisionScheduler();
    s.markStarted();
    assert.strictEqual(s.decide().shouldRefresh, true);
    assert.strictEqual(s.decide().reason, 'no_timing_signal');
    assert.strictEqual(await measureLoopLagMs(), undefined);
  } finally { Object.defineProperty(globalThis, 'performance', saved); }
  const lag = await measureLoopLagMs();
  assert.ok(lag === undefined || (Number.isFinite(lag) && lag >= 0));
});

await t('clock going backwards never blocks a refresh; force always refreshes', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  m.s.markStarted();
  m.clock.t -= 10000;
  assert.strictEqual(m.s.decide().reason, 'clock_went_backwards');
  m.clock.t += 10000;
  const forced = m.s.decide({ force: true });
  assert.deepStrictEqual([forced.shouldRefresh, forced.waitMs, forced.reason], [true, 0, 'forced']);
});

await t('a throwing telemetry callback cannot break perception', async () => {
  const s = createVisionScheduler({ now: () => 0, onDecision: () => { throw new Error('boom'); } });
  s.record({ durationMs: 30000, timedOut: true });
  assert.doesNotThrow(() => s.record({ durationMs: 30000, timedOut: true }));
  assert.strictEqual(s.getState(), PRESSURE.HIGH);
});

// ------------------------------------------------------------- CACHE
// Mirrors how orchestrator.js composes the scheduler with the EXISTING
// getVisionResultCached (no second cache): pacing wait -> cache lookup ->
// (on a miss only) markStarted + inference + record.
async function visionStep({ scheduler, clock, canvas, compute, waits }) {
  const d = scheduler.decide();
  if (!d.shouldRefresh) { waits.push(d.waitMs); clock.t += d.waitMs; }
  let ran = false;
  const res = await getVisionResultCached('sess', canvas, async () => {
    ran = true;
    scheduler.markStarted();
    const out = await compute();
    clock.t += out.cost;
    scheduler.record({ durationMs: out.cost, timedOut: !!out.timedOut });
    return out.result;
  });
  return { res, ran };
}
const frame = (id) => ({ toDataURL: () => `frame-${id}` });

await t('cache: a valid cached frame skips inference and leaves the scheduler state untouched', async () => {
  clearVisionCache('sess');
  const m = make(); const waits = [];
  let calls = 0;
  const compute = async () => { calls++; return { cost: 30000, timedOut: true, result: { faces: [], ocrLines: [] } }; };
  await visionStep({ scheduler: m.s, clock: m.clock, canvas: frame('A'), compute, waits });
  const stateAfterFirst = m.s.getState();
  for (let i = 0; i < 5; i++) {
    const { ran, res } = await visionStep({ scheduler: m.s, clock: m.clock, canvas: frame('A'), compute, waits });
    assert.strictEqual(ran, false);
    assert.strictEqual(res.skipped, true);
  }
  assert.strictEqual(calls, 1);
  assert.strictEqual(m.s.getState(), stateAfterFirst);
  m.s.record({ cacheHit: true, durationMs: 1 }); // explicit cache-hit sample is ignored too
  assert.strictEqual(m.s.getState(), stateAfterFirst);
});

await t('cache: a CHANGED frame ALWAYS gets fresh vision, even under HIGH pressure (never a stale reuse)', async () => {
  clearVisionCache('sess');
  const m = make(); const waits = [];
  const slow = async () => ({ cost: 30000, timedOut: true, result: { faces: [{ id: 'f' }], ocrLines: [] } });
  await visionStep({ scheduler: m.s, clock: m.clock, canvas: frame(1), compute: slow, waits });
  await visionStep({ scheduler: m.s, clock: m.clock, canvas: frame(2), compute: slow, waits });
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  let fresh = 0;
  for (let i = 3; i < 8; i++) {
    const { ran } = await visionStep({ scheduler: m.s, clock: m.clock, canvas: frame(i), compute: async () => { fresh++; return { cost: 100, result: { faces: [], ocrLines: [] } }; }, waits });
    assert.strictEqual(ran, true, `frame ${i} must not be answered from an older result`);
  }
  assert.strictEqual(fresh, 5);
  assert.ok(waits.length > 0, 'pressure spaced the passes out ...');
  assert.ok(waits.every((w) => w > 0 && w <= C.MAX_WAIT_MS), '... by waiting, not by skipping');
});

await t('cache: forced refresh bypasses pacing', async () => {
  const m = warmed(make());
  m.pass(C.SLOW_MS + 1); m.pass(C.SLOW_MS + 1);
  m.s.markStarted();
  assert.strictEqual(m.s.decide().shouldRefresh, false);
  assert.strictEqual(m.s.decide({ force: true }).shouldRefresh, true);
});

// ------------------------------------------------------------- SECURITY
await t('security: the leakage firewall still rejects raw PII no matter the pressure state', async () => {
  const m = make();
  m.pass(30000, { timedOut: true }); m.pass(30000, { timedOut: true });
  assert.strictEqual(m.s.getState(), PRESSURE.HIGH);
  const payload = { session_id: 's', task_instruction: 'x', step_number: 1, dom_summary: { url: 'https://a.test', elements: [{ label_text: 'mail jane.doe@corp.com' }] } };
  assert.throws(() => assertSafeToSend(payload, detectPII));
});

await t('security: scheduler is isolated — imports nothing from redaction/policy/leakage/token code', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'vision', 'visionScheduler.js'), 'utf8');
  assert.deepStrictEqual(src.match(/^import .*$/gm) || [], [], 'pure module: no imports at all');
  assert.ok(!/\b(redact|tokeni|policy|leakage|vault|detectPII|document\.|fetch\()/i.test(src.replace(/\/\/.*$/gm, '')), 'no access to page, network or privacy code');
});

await t('security: orchestrator wiring — redaction/tokenization/audit calls are unconditional and outside scheduler logic', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'content', 'orchestrator.js'), 'utf8');
  const lines = src.split('\n');
  const idx = (re) => lines.findIndex((l) => re.test(l));
  // The scheduler is consulted in exactly one place, before capture.
  assert.strictEqual((src.match(/visionScheduler\.decide\(/g) || []).length, 1);
  assert.ok(idx(/await waitForVisionSlot\(\);/) < idx(/const snapshot = captureOverride/));
  // Neither the cache lookup nor redaction/tokenization sits inside a scheduler conditional.
  for (const needle of [/processPageForRedaction\(snapshot/, /tokenizeCredentialsInInstruction\(taskInstruction, vault\)/, /await getVisionResultCached\(/]) {
    const i = idx(needle);
    assert.ok(i > 0, `${needle} present`);
    const window_ = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
    assert.ok(!/visionScheduler|shouldRefresh/.test(window_), `${needle} must not be guarded by the scheduler`);
  }
  // The only thing waitForVisionSlot does with a "not now" answer is wait.
  const fn = src.slice(src.indexOf('async function waitForVisionSlot'), src.indexOf('async function waitForVisionSlot') + 400);
  assert.ok(/await delay\(d\.waitMs\)/.test(fn) && !/return null|throw|skip/i.test(fn.replace(/\/\/.*$/gm, '')));
  // sendToBackend's firewall is untouched (transport.js is not part of this change).
  const tsrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'background', 'transport.js'), 'utf8');
  assert.ok(/assertSafeToSend\(payload, detectPII\)/.test(tsrc));
});

await t('overlay compatibility: the overlay is fed by update(result) only and never calls the vision pipeline or scheduler', async () => {
  const osrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'content', 'overlay', 'overlay.js'), 'utf8');
  assert.ok(!/detectFaces|runOcr|getVisionResultCached|visionScheduler|captureVisibleTab|CAPTURE_TAB_STATE/.test(osrc));
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'content', 'orchestrator.js'), 'utf8');
  assert.ok(/overlay\.update\(result, snapshot\.viewport\)/.test(src), 'latest redaction result still reaches the overlay');
});

console.log(`\n${n}/${n} passed`);
process.exit(0);
