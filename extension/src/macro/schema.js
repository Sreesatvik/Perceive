// Macro schema v1 + strict validation. A macro is ONLY a planning shortcut:
// it stores how to re-find things and where values come from, never a value.
//
// Design rules enforced here (not just documented):
//   * closed schema — unknown keys anywhere are rejected;
//   * no field can carry raw text of any kind: names/labels/tasks are keyed
//     hashes (64 hex chars), values are references (token slot / task word
//     span / bounded number);
//   * bounded: steps, sizes, string lengths, ordinals;
//   * origin-scoped and integrity-checked (see canonicalJson / macroBody).

export const SCHEMA_VERSION = 1;

export const LIMITS = Object.freeze({
  MAX_STEPS: 20,               // matches RETRY_CONFIG.MAX_STEPS: a longer run couldn't complete anyway
  MAX_POST_PER_STEP: 3,
  MAX_MACRO_BYTES: 32 * 1024,
  MAX_MACROS_PER_ORIGIN: 20,
  MAX_ORIGINS: 50,
  MAX_WORD_INDEX: 500,
  MAX_WAIT_MS: 5000,
  MAX_PATHNAME: 200,
  UNUSED_TTL_MS: 90 * 24 * 60 * 60 * 1000,
  QUARANTINE_AFTER_FAILURES: 3,
});

export const STEP_TYPES = Object.freeze(['click', 'type', 'select_custom', 'scroll', 'wait']);
export const STATUSES = Object.freeze(['active', 'quarantined']);
export const SENSITIVITY_TYPES = Object.freeze(['PASSWORD', 'CARD_NUMBER', 'AADHAAR', 'OTP', 'NAME', 'AMOUNT', 'EMAIL', 'PHONE', 'IFSC', 'UNKNOWN']);
export const TOKEN_SLOT_TYPES = SENSITIVITY_TYPES.filter((t) => t !== 'UNKNOWN');
export const POST_KINDS = Object.freeze(['field_filled', 'select_shows', 'pathname_is', 'element_appeared', 'element_gone', 'expanded_state']);

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/;
const IDENT = /^[A-Za-z0-9_:.\-]{1,80}$/;
const TAG = /^[a-z][a-z0-9-]{0,19}$/;
const ROLE = /^[a-z][a-z-]{0,29}$/;
const PATH = /^\/[A-Za-z0-9._~:/%@+\-]*$/;

export const isValidOrigin = (o) => typeof o === 'string' && o.length <= 200 && ORIGIN.test(o);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isStr = (v, re) => typeof v === 'string' && re.test(v);
const nullable = (v, ok) => v === null || ok(v);

function exactKeys(obj, allowed, path, errs) {
  if (!isObj(obj)) { errs.push(`${path}: not an object`); return false; }
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errs.push(`${path}.${k}: unknown key`);
  for (const k of allowed) if (!(k in obj)) errs.push(`${path}.${k}: missing`);
  return true;
}

function checkDescriptor(d, path, errs) {
  if (!exactKeys(d, ['tag', 'role', 'input_type', 'name_attr', 'stable_id', 'name_hmac', 'ctx', 'sensitivity'], path, errs)) return;
  if (!isStr(d.tag, TAG)) errs.push(`${path}.tag`);
  if (!isStr(d.role, ROLE)) errs.push(`${path}.role`);
  if (!nullable(d.input_type, (v) => isStr(v, TAG))) errs.push(`${path}.input_type`);
  if (!nullable(d.name_attr, (v) => isStr(v, IDENT))) errs.push(`${path}.name_attr`);
  if (!nullable(d.stable_id, (v) => isStr(v, IDENT))) errs.push(`${path}.stable_id`);
  if (!nullable(d.name_hmac, (v) => isStr(v, HEX64))) errs.push(`${path}.name_hmac`);
  if (exactKeys(d.ctx, ['form_hmac', 'landmark_role', 'landmark_hmac'], `${path}.ctx`, errs)) {
    if (!nullable(d.ctx.form_hmac, (v) => isStr(v, HEX64))) errs.push(`${path}.ctx.form_hmac`);
    if (!nullable(d.ctx.landmark_role, (v) => isStr(v, ROLE))) errs.push(`${path}.ctx.landmark_role`);
    if (!nullable(d.ctx.landmark_hmac, (v) => isStr(v, HEX64))) errs.push(`${path}.ctx.landmark_hmac`);
  }
  if (exactKeys(d.sensitivity, ['is_sensitive', 'type'], `${path}.sensitivity`, errs)) {
    if (typeof d.sensitivity.is_sensitive !== 'boolean') errs.push(`${path}.sensitivity.is_sensitive`);
    if (!nullable(d.sensitivity.type, (v) => SENSITIVITY_TYPES.includes(v))) errs.push(`${path}.sensitivity.type`);
  }
  // An element needs >= 2 independent anchors to be re-found safely (see macro/descriptor.js).
  const anchors = [d.name_hmac, d.name_attr, d.stable_id, d.ctx && d.ctx.form_hmac, d.ctx && d.ctx.landmark_hmac].filter((v) => v !== null && v !== undefined).length;
  if (anchors < 2) errs.push(`${path}: weak identity (needs >= 2 anchors)`);
}

function checkValueSource(v, path, errs) {
  if (!isObj(v)) { errs.push(`${path}: not an object`); return; }
  if (v.kind === 'token_slot') {
    exactKeys(v, ['kind', 'type', 'ordinal'], path, errs);
    if (!TOKEN_SLOT_TYPES.includes(v.type)) errs.push(`${path}.type`);
    if (!isInt(v.ordinal, 1, 9)) errs.push(`${path}.ordinal`);
  } else if (v.kind === 'task_span') {
    exactKeys(v, ['kind', 'w0', 'w1'], path, errs);
    if (!isInt(v.w0, 0, LIMITS.MAX_WORD_INDEX) || !isInt(v.w1, 1, LIMITS.MAX_WORD_INDEX) || !(v.w0 < v.w1)) errs.push(`${path}.span`);
  } else if (v.kind === 'literal_ms') {
    exactKeys(v, ['kind', 'ms'], path, errs);
    if (!isInt(v.ms, 0, LIMITS.MAX_WAIT_MS)) errs.push(`${path}.ms`);
  } else {
    errs.push(`${path}.kind`);
  }
}

function checkPost(p, path, errs) {
  if (!isObj(p) || !POST_KINDS.includes(p.kind)) { errs.push(`${path}.kind`); return; }
  switch (p.kind) {
    case 'field_filled':
    case 'select_shows':
      exactKeys(p, ['kind'], path, errs); break;
    case 'pathname_is':
      exactKeys(p, ['kind', 'pathname'], path, errs);
      if (!isStr(p.pathname, PATH) || p.pathname.length > LIMITS.MAX_PATHNAME) errs.push(`${path}.pathname`);
      break;
    case 'element_appeared':
    case 'element_gone':
      exactKeys(p, ['kind', 'role', 'tag', 'name_hmac'], path, errs);
      if (!isStr(p.role, ROLE)) errs.push(`${path}.role`);
      if (!isStr(p.tag, TAG)) errs.push(`${path}.tag`);
      if (!isStr(p.name_hmac, HEX64)) errs.push(`${path}.name_hmac`);
      break;
    case 'expanded_state':
      exactKeys(p, ['kind', 'expanded'], path, errs);
      if (typeof p.expanded !== 'boolean') errs.push(`${path}.expanded`);
      break;
    default: break;
  }
}

function checkStep(s, idx, errs) {
  const path = `steps[${idx}]`;
  if (!exactKeys(s, ['i', 'type', 'precondition', 'target', 'value_source', 'post'], path, errs)) return;
  if (s.i !== idx) errs.push(`${path}.i`);
  if (!STEP_TYPES.includes(s.type)) errs.push(`${path}.type`);
  if (exactKeys(s.precondition, ['pathname'], `${path}.precondition`, errs)
      && (!isStr(s.precondition.pathname, PATH) || s.precondition.pathname.length > LIMITS.MAX_PATHNAME)) errs.push(`${path}.precondition.pathname`);

  const needsTarget = s.type !== 'wait';
  if (needsTarget) checkDescriptor(s.target, `${path}.target`, errs);
  else if (s.target !== null) errs.push(`${path}.target: must be null for wait`);

  const needsValue = s.type === 'type' || s.type === 'select_custom' || s.type === 'wait';
  if (needsValue) {
    checkValueSource(s.value_source, `${path}.value_source`, errs);
    if (isObj(s.value_source) && ((s.type === 'wait') !== (s.value_source.kind === 'literal_ms'))) errs.push(`${path}.value_source: kind not allowed for ${s.type}`);
  } else if (s.value_source !== null) errs.push(`${path}.value_source: must be null for ${s.type}`);

  if (!Array.isArray(s.post) || s.post.length > LIMITS.MAX_POST_PER_STEP) { errs.push(`${path}.post`); return; }
  s.post.forEach((p, k) => checkPost(p, `${path}.post[${k}]`, errs));
  // A state-changing step must be verifiable; scroll/wait change no page state.
  if ((s.type === 'click' || s.type === 'type' || s.type === 'select_custom') && s.post.length === 0) errs.push(`${path}.post: state-changing step needs a postcondition`);
  // A type/select step's postcondition must be about the field, never a bare page-diff.
  if (s.type === 'type' && !s.post.some((p) => p.kind === 'field_filled' || p.kind === 'select_shows')) errs.push(`${path}.post: type step needs field_filled/select_shows`);
  if (s.type === 'select_custom' && !s.post.some((p) => p.kind === 'select_shows')) errs.push(`${path}.post: select step needs select_shows`);
}

/** Canonical (sorted-key) JSON — the byte string the integrity HMAC covers. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** The IMMUTABLE core the integrity HMAC covers (stats/status/last_used change over time). */
export function macroBody(m) {
  return { macro_id: m.macro_id, schema_version: m.schema_version, origin: m.origin, task_fp: m.task_fp, created_at: m.created_at, steps: m.steps };
}

/**
 * Strict structural validation. Never throws.
 * @returns {{ ok: true } | { ok: false, reason: 'unsupported_version'|'too_large'|'invalid', errors: string[] }}
 */
export function validateMacro(m) {
  if (!isObj(m)) return { ok: false, reason: 'invalid', errors: ['not an object'] };
  if (m.schema_version !== SCHEMA_VERSION) return { ok: false, reason: 'unsupported_version', errors: [`schema_version ${String(m.schema_version).slice(0, 12)}`] };
  let size = Infinity;
  try { size = new TextEncoder().encode(JSON.stringify(m)).length; } catch (_e) { /* cyclic etc. */ }
  if (size > LIMITS.MAX_MACRO_BYTES) return { ok: false, reason: 'too_large', errors: [`size ${size}`] };

  const errs = [];
  if (!exactKeys(m, ['macro_id', 'schema_version', 'origin', 'task_fp', 'created_at', 'last_used_at', 'status', 'stats', 'steps', 'integrity'], 'macro', errs)) {
    return { ok: false, reason: 'invalid', errors: errs.slice(0, 20) };
  }
  if (!isStr(m.macro_id, UUID)) errs.push('macro_id');
  if (!isStr(m.origin, ORIGIN) || m.origin.length > 200) errs.push('origin');
  if (!isStr(m.task_fp, HEX64)) errs.push('task_fp');
  if (!isInt(m.created_at, 0, 8.64e15)) errs.push('created_at');
  if (!nullable(m.last_used_at, (v) => isInt(v, 0, 8.64e15))) errs.push('last_used_at');
  if (!STATUSES.includes(m.status)) errs.push('status');
  if (!isStr(m.integrity, HEX64)) errs.push('integrity');
  if (exactKeys(m.stats, ['replays', 'successes', 'consecutive_failures'], 'stats', errs)) {
    for (const k of ['replays', 'successes', 'consecutive_failures']) if (!isInt(m.stats[k], 0, 1e9)) errs.push(`stats.${k}`);
  }
  if (!Array.isArray(m.steps) || m.steps.length === 0 || m.steps.length > LIMITS.MAX_STEPS) errs.push('steps: count');
  else m.steps.forEach((s, i) => checkStep(s, i, errs));

  return errs.length ? { ok: false, reason: 'invalid', errors: errs.slice(0, 20) } : { ok: true };
}

/** Validates an in-memory candidate (no id/integrity/stats yet) by filling neutral placeholders. */
export function validateCandidateBody(body) {
  return validateMacro({
    ...body,
    schema_version: SCHEMA_VERSION,
    macro_id: '00000000-0000-4000-8000-000000000000',
    last_used_at: null,
    status: 'active',
    stats: { replays: 0, successes: 0, consecutive_failures: 0 },
    integrity: '0'.repeat(64),
  });
}
