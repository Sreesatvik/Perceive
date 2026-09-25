// Resource-adaptive pacing for the expensive vision pass (OCR + face
// detection). Pure logic: the clock is injected, nothing here touches the
// DOM, the network, the cache, redaction or policy.
//
// WHAT THIS IS — and is not
//   It decides how long to wait BEFORE the next fresh vision pass may start.
//   It can never skip a pass or make the caller reuse an older result: every
//   payload still gets vision on its own, freshly captured frame (skipping
//   that would let a new face/PII slip past redaction). The only thing
//   pressure changes is spacing between passes. Redaction, tokenization, the
//   leakage audit, server policy and action validation are outside this
//   file's reach by construction.
//
// SIGNALS (only ones Chrome really gives us)
//   - durationMs : how long OUR vision pass took (performance.now delta).
//   - timedOut   : a vision engine hit its own timeout (the existing
//                  VISION_TIMEOUT_MS guard) during that pass.
//   - lagMs      : optional event-loop delay (setTimeout drift) — a main-
//                  thread-busy indicator. NOT a CPU percentage; Chrome does
//                  not expose one to extensions and none is invented here.
//   - cacheHit   : the frame was unchanged so no inference ran; says nothing
//                  about cost, so it never moves the state.
//
// UNCERTAINTY: a missing/malformed sample, or no usable clock, never
// suppresses vision. Unknown samples don't escalate, don't count as
// "recovered" either, and after a few in a row the state relaxes toward
// NORMAL (more frequent perception).

export const PRESSURE = Object.freeze({
  NORMAL: 'NORMAL',
  MODERATE: 'MODERATE_PRESSURE',
  HIGH: 'HIGH_PRESSURE',
});

// Every threshold is in terms of Perceive's OWN observed vision latency.
export const SCHEDULER_CONFIG = Object.freeze({
  // Minimum gap between the START of two fresh passes is a DUTY-CYCLE rule
  // in terms of our own recent pass duration: gap >= duration x factor, so
  // vision may use at most ~1/(factor) of wall time (MODERATE 1/2, HIGH 1/4).
  // A fixed interval was tried first and proved a near no-op: a step already
  // spends longer than a few seconds (vision + LLM round trip), so it was
  // usually satisfied for free. Scaling with duration means the heavier the
  // pass, the more breathing room the page gets. NORMAL adds no gap at all —
  // a healthy machine is never slowed down. The floors keep a very fast but
  // "pressured" (lag-flagged) pass from getting a near-zero gap.
  INTERVAL_MS: Object.freeze({ NORMAL: 0, MODERATE_PRESSURE: 2000, HIGH_PRESSURE: 5000 }), // floors
  DUTY_FACTOR: Object.freeze({ NORMAL: 0, MODERATE_PRESSURE: 2, HIGH_PRESSURE: 4 }),
  // Durations feeding the rule are averaged over the last few passes and
  // capped, so one 30 s timeout can't schedule a multi-minute gap.
  DURATION_WINDOW: 3,
  DURATION_CAP_MS: 10000,
  // A pass this slow counts as a "slow sample". Sits well above a warm
  // OCR+face pass on a page but far below VISION_TIMEOUT_MS (30 s), so it
  // catches degradation long before a timeout does.
  SLOW_MS: 3000,
  // At or below this a pass is "fast" (recovery evidence). Deliberately lower
  // than SLOW_MS: the gap is the hysteresis band, so a pass near the
  // threshold neither escalates nor recovers and the state can't flap.
  FAST_MS: 1500,
  // Event-loop delay above this marks a sample slow (main thread saturated).
  LAG_SLOW_MS: 300,
  // Rolling window of recent (non-cache-hit) samples that escalation looks at.
  WINDOW: 5,
  // NORMAL -> MODERATE when this many of the last 3 samples were slow.
  MODERATE_SLOW_OF_LAST_3: 2,
  // MODERATE -> HIGH when this many of the last 4 samples were slow ...
  HIGH_SLOW_OF_LAST_4: 3,
  // ... or when this many consecutive samples timed out (jumps straight
  // from NORMAL too: repeated timeouts are unambiguous).
  HIGH_CONSECUTIVE_TIMEOUTS: 2,
  // Consecutive fast samples needed to step DOWN one level.
  RECOVER_FAST_RUNS: 3,
  // Consecutive unknown/malformed samples after which we relax one level
  // toward NORMAL (fail toward MORE perception).
  UNKNOWN_RELAX_RUNS: 3,
  // Cold start (WASM/model download on the first pass) is legitimately slow
  // and says nothing about steady-state pressure, so a pass counts as
  // "warmup" for this many samples unless it timed out.
  WARMUP_SAMPLES: 1,
  // Hard ceiling on any single wait the caller is asked to perform, so
  // pacing can delay a step but never stall a task.
  MAX_WAIT_MS: 8000,
});

const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function defaultNow() {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  } catch (_e) { /* fall through */ }
  return NaN; // no usable clock
}

export function createVisionScheduler({ now = defaultNow, config = SCHEDULER_CONFIG, onDecision = null } = {}) {
  let state = PRESSURE.NORMAL;
  let lastStartAt = null;
  let samples = [];          // { slow, timedOut } for real (non-cache-hit, non-warmup, known) passes
  let seen = 0;              // real passes seen (for warmup)
  let fastRun = 0;
  let unknownRun = 0;
  let consecutiveTimeouts = 0;
  let lastDurationMs = null;
  let durations = [];        // last few known pass durations (capped), feeds the duty-cycle interval

  const intervalFor = (s) => {
    if (s === PRESSURE.NORMAL) return 0;
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
    return Math.max(config.INTERVAL_MS[s], Math.round(avg * config.DUTY_FACTOR[s]));
  };
  const emit = (event) => { if (typeof onDecision === 'function') { try { onDecision(event); } catch (_e) { /* telemetry must never break perception */ } } };

  function setState(next, reason, sample) {
    if (next === state) return;
    const previous = state;
    state = next;
    fastRun = 0;
    unknownRun = 0;
    samples = []; // fresh evidence for the new level: old samples can't instantly re-trigger a move
    // Performance metadata only — never any page content.
    emit({
      event: 'vision_schedule_decision',
      previous_interval_ms: intervalFor(previous),
      new_interval_ms: intervalFor(next),
      recent_processing_ms: lastDurationMs,
      pressure_state: next,
      reason,
    });
  }

  const slowOf = (n) => samples.slice(-n).filter((x) => x.slow).length;

  return {
    /**
     * Should a fresh vision pass start now? Never says "don't do vision":
     * when it says wait, the caller waits `waitMs` and THEN runs the pass.
     */
    decide({ force = false } = {}) {
      const t = now();
      const interval = intervalFor(state);
      if (force) return { shouldRefresh: true, waitMs: 0, reason: 'forced', intervalMs: interval, state };
      if (!Number.isFinite(t)) return { shouldRefresh: true, waitMs: 0, reason: 'no_timing_signal', intervalMs: 0, state };
      if (lastStartAt === null || interval === 0) {
        return { shouldRefresh: true, waitMs: 0, reason: state === PRESSURE.NORMAL ? 'normal' : 'first_pass', intervalMs: interval, state };
      }
      const elapsed = t - lastStartAt;
      if (!(elapsed >= 0)) return { shouldRefresh: true, waitMs: 0, reason: 'clock_went_backwards', intervalMs: interval, state };
      if (elapsed >= interval) return { shouldRefresh: true, waitMs: 0, reason: 'interval_elapsed', intervalMs: interval, state };
      return {
        shouldRefresh: false,
        waitMs: Math.min(Math.ceil(interval - elapsed), config.MAX_WAIT_MS),
        reason: `throttled_${state}`,
        intervalMs: interval,
        state,
      };
    },

    /** Call when a fresh pass actually begins (after any wait). */
    markStarted() {
      const t = now();
      lastStartAt = Number.isFinite(t) ? t : null;
    },

    /**
     * Feed one finished pass. Malformed input is tolerated (treated as an
     * unknown sample), never thrown.
     * @param {{ durationMs?: number, timedOut?: boolean, cacheHit?: boolean, lagMs?: number }} sample
     */
    record(sample) {
      const s = sample && typeof sample === 'object' ? sample : {};
      if (s.cacheHit === true) return state; // no inference ran: no information about cost

      const timedOut = s.timedOut === true;
      const known = isNum(s.durationMs) || timedOut;
      if (!known) {
        // Uncertain: don't escalate, don't call it recovery; relax after a run of them.
        unknownRun++;
        fastRun = 0;
        if (unknownRun >= config.UNKNOWN_RELAX_RUNS && state !== PRESSURE.NORMAL) {
          setState(state === PRESSURE.HIGH ? PRESSURE.MODERATE : PRESSURE.NORMAL, 'unknown_measurements_relax', s);
        }
        return state;
      }
      unknownRun = 0;
      lastDurationMs = isNum(s.durationMs) ? Math.round(s.durationMs) : null;

      seen++;
      const warm = seen <= config.WARMUP_SAMPLES && !timedOut;
      if (warm) return state; // cold-start cost isn't pressure
      if (isNum(s.durationMs)) {
        durations.push(Math.min(s.durationMs, config.DURATION_CAP_MS));
        if (durations.length > config.DURATION_WINDOW) durations.shift();
      }

      const lagSlow = isNum(s.lagMs) && s.lagMs >= config.LAG_SLOW_MS;
      const slow = timedOut || (isNum(s.durationMs) && s.durationMs >= config.SLOW_MS) || lagSlow;
      const fast = !slow && isNum(s.durationMs) && s.durationMs <= config.FAST_MS && !(isNum(s.lagMs) && s.lagMs >= config.LAG_SLOW_MS / 2);
      samples.push({ slow, timedOut });
      if (samples.length > config.WINDOW) samples.shift();
      consecutiveTimeouts = timedOut ? consecutiveTimeouts + 1 : 0;
      fastRun = fast ? fastRun + 1 : 0;

      // Escalation (checked first: pressure evidence outranks recovery).
      const wantHigh = consecutiveTimeouts >= config.HIGH_CONSECUTIVE_TIMEOUTS
        || (state !== PRESSURE.NORMAL && slowOf(4) >= config.HIGH_SLOW_OF_LAST_4);
      if (wantHigh && state !== PRESSURE.HIGH) {
        setState(PRESSURE.HIGH, consecutiveTimeouts >= config.HIGH_CONSECUTIVE_TIMEOUTS ? 'repeated_timeouts' : 'sustained_slow_processing', s);
        return state;
      }
      if (state === PRESSURE.NORMAL && slowOf(3) >= config.MODERATE_SLOW_OF_LAST_3) {
        setState(PRESSURE.MODERATE, 'slow_processing', s);
        return state;
      }

      // Recovery: one level at a time, only after a run of clearly fast passes.
      if (fastRun >= config.RECOVER_FAST_RUNS && state !== PRESSURE.NORMAL) {
        setState(state === PRESSURE.HIGH ? PRESSURE.MODERATE : PRESSURE.NORMAL, 'recovered', s);
      }
      return state;
    },

    getState: () => state,
    getIntervalMs: () => intervalFor(state),
  };
}

/**
 * Event-loop delay: how late a 0ms timer actually fires. A busy main thread
 * makes this large. Returns undefined if it can't be measured — the
 * scheduler treats a missing lag as "no signal", never as pressure.
 */
export async function measureLoopLagMs() {
  try {
    const t0 = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lag = performance.now() - t0;
    return Number.isFinite(lag) && lag >= 0 ? lag : undefined;
  } catch (_e) {
    return undefined;
  }
}
