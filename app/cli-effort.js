// Shared reasoning-effort normalization and per-harness CLI argument translation.
// Centralizes how `effort` (plus legacy `<model>-<effort>` suffixes) maps onto Codex, Claude Code, AGY and OpenCode
// so CLI flag changes stay in one place.
'use strict';

const EFFORT_LEVELS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const EFFORT_SET = new Set(EFFORT_LEVELS);
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max|ultra)$/i;
const CLEAN_MODEL_RE = /^[A-Za-z0-9._:/#-]{1,120}$/;

function cleanModelId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s && CLEAN_MODEL_RE.test(s) ? s : '';
}

function normalizeEffort(raw) {
  if (typeof raw !== 'string') return '';
  const v = raw.trim().toLowerCase();
  return EFFORT_SET.has(v) ? v : '';
}

function isValidEffortInput(raw) {
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return !v || EFFORT_SET.has(v);
}

// Split a `<base>-<effort>` suffix from `model`; an explicit `effort` always takes precedence over the suffix.
function splitModelEffort(model, explicitEffort = '') {
  const cleanM = cleanModelId(model);
  const explicit = normalizeEffort(explicitEffort);
  const m = cleanM ? EFFORT_SUFFIX_RE.exec(cleanM) : null;
  const baseModel = m ? m[1] : cleanM;
  const suffixEffort = m ? m[2].toLowerCase() : '';
  return {
    baseModel,
    effort: explicit || suffixEffort,
    fromSuffix: !explicit && Boolean(suffixEffort),
  };
}

// Codex CLI: `--model <base>` + `-c model_reasoning_effort="<effort>"` (works even when only `effort` is given).
function codexModelEffortArgs(model, explicitEffort = '') {
  const { baseModel, effort } = splitModelEffort(model, explicitEffort);
  const args = [];
  if (baseModel) args.push('--model', baseModel);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  return args;
}

// Claude Code CLI: `--model <model>` + `--effort <low|medium|high|xhigh|max>`.
function claudeModelEffortArgs(model, explicitEffort = '') {
  const cleanM = cleanModelId(model);
  const raw = normalizeEffort(explicitEffort);
  const mapped = raw === 'ultra' ? 'max' : (raw === 'none' ? '' : raw);
  const args = [];
  if (cleanM) args.push('--model', cleanM);
  if (mapped) args.push('--effort', mapped);
  return args;
}

// AGY CLI: `--model <slug>` + `--effort <none|low|medium|high|xhigh|max>`.
// When `model` already carries an effort suffix (e.g. a pool candidate like `gemini-4-carbon-medium`) and an explicit
// non-none `effort` overrides it, align the suffix too so the slug does not fight `--effort`.
function agyModelEffortArgs(model, explicitEffort = '') {
  const cleanM = cleanModelId(model);
  const raw = normalizeEffort(explicitEffort);
  const mapped = raw === 'ultra' ? 'max' : raw;
  let effectiveModel = cleanM;
  if (cleanM && mapped && mapped !== 'none' && EFFORT_SUFFIX_RE.test(cleanM)) {
    effectiveModel = cleanM.replace(EFFORT_SUFFIX_RE, `$1-${mapped}`);
  }
  const args = [];
  if (effectiveModel) args.push('--model', effectiveModel);
  if (mapped) args.push('--effort', mapped);
  return args;
}

// OpenCode session model ref: `provider/model#variant` (`app/opencode.js` parseModel).
function opencodeModelWithEffort(model, explicitEffort = '') {
  const cleanM = cleanModelId(model);
  if (!cleanM) return '';
  const raw = normalizeEffort(explicitEffort);
  if (!raw || raw === 'none') return cleanM;
  const hash = cleanM.indexOf('#');
  const base = hash < 0 ? cleanM : cleanM.slice(0, hash);
  return `${base}#${raw}`;
}

function cliModelEffortArgs(tool, model, explicitEffort = '') {
  const t = String(tool || 'claude').trim().toLowerCase();
  if (t === 'codex') return codexModelEffortArgs(model, explicitEffort);
  if (t === 'agy') return agyModelEffortArgs(model, explicitEffort);
  if (t === 'claude') return claudeModelEffortArgs(model, explicitEffort);
  const cleanM = cleanModelId(model);
  return cleanM ? ['--model', cleanM] : [];
}

module.exports = {
  EFFORT_LEVELS,
  EFFORT_SUFFIX_RE,
  cleanModelId,
  normalizeEffort,
  isValidEffortInput,
  splitModelEffort,
  codexModelEffortArgs,
  claudeModelEffortArgs,
  agyModelEffortArgs,
  opencodeModelWithEffort,
  cliModelEffortArgs,
};
