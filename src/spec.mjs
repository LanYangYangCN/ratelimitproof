import { isNonNegInt, isPosInt } from './units.mjs';

export class SpecError extends Error {
  constructor(code, message, path) {
    super(message);
    this.name = 'SpecError';
    this.code = code;
    this.path = path;
  }
}

// Unknown keys are rejected on purpose: a typo like "burstTken" would otherwise be
// silently dropped and the tool would then analyse a stack the operator never wrote.
const ALGO_PARAMS = {
  token_bucket: ['ratePerSec', 'burst'],
  fixed_window: ['limit', 'windowMs'],
  sliding_window_log: ['limit', 'windowMs'],
  sliding_window_counter: ['limit', 'windowMs'],
};

export const ALGORITHMS = Object.keys(ALGO_PARAMS);

const TOP_KEYS = new Set(['name', 'layers', 'intent', 'note']);
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function rejectUnknown(obj, allowed, path) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new SpecError('SPEC_UNKNOWN_KEY', `${path} 有未知字段 ${k}`, path === '' ? k : `${path}.${k}`);
    }
  }
}

export function normalizeConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError('SPEC_SHAPE', '配置必须是 JSON 对象');
  }
  rejectUnknown(raw, TOP_KEYS, '');

  const name = raw.name === undefined ? 'unnamed' : raw.name;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new SpecError('SPEC_NAME', 'name 必须是非空字符串', 'name');
  }
  if (!Array.isArray(raw.layers)) {
    throw new SpecError('SPEC_LAYERS', 'layers 必须是数组', 'layers');
  }

  const seen = new Set();
  const layers = raw.layers.map((layer, i) => normalizeLayer(layer, i, seen));

  let intent = null;
  if (raw.intent !== undefined) {
    intent = normalizeIntent(raw.intent);
  }

  return { name, layers, intent };
}

function normalizeLayer(layer, i, seen) {
  const path = `layers[${i}]`;
  if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) {
    throw new SpecError('SPEC_LAYER_SHAPE', `${path} 必须是对象`, path);
  }
  const algo = layer.algorithm;
  if (typeof algo !== 'string' || !ALGO_PARAMS[algo]) {
    throw new SpecError('SPEC_ALGORITHM', `${path}.algorithm 必须是 ${ALGORITHMS.join(' / ')} 之一`, `${path}.algorithm`);
  }
  rejectUnknown(layer, new Set(['id', 'algorithm', 'note', ...ALGO_PARAMS[algo]]), path);

  const id = layer.id;
  if (typeof id !== 'string' || id.trim() === '') {
    throw new SpecError('SPEC_LAYER_ID', `${path}.id 必须是非空字符串`, `${path}.id`);
  }
  if (seen.has(id)) {
    throw new SpecError('SPEC_DUPLICATE_ID', `层 id 重复：${id}`, `${path}.id`);
  }
  seen.add(id);

  const out = { id, algorithm: algo };
  if (algo === 'token_bucket') {
    const r = layer.ratePerSec;
    const scaled = typeof r === 'number' ? r * 1000 : NaN;
    const okRate =
      typeof r === 'number' &&
      Number.isFinite(r) &&
      r >= 0 &&
      r <= 1000 &&
      Number.isFinite(scaled) &&
      Math.abs(scaled - Math.round(scaled)) < 1e-9 &&
      Math.round(scaled) >= 0;
    if (!okRate) {
      throw new SpecError('SPEC_RATE', `${path}.ratePerSec 必须是 0..1000、最多 3 位小数的数（token/秒）`, `${path}.ratePerSec`);
    }
    if (!isPosInt(layer.burst) || layer.burst > 10000000) {
      throw new SpecError('SPEC_BURST', `${path}.burst 必须是 1..10000000 的整数`, `${path}.burst`);
    }
    out.ratePerSec = r;
    out.rateMicro = Math.round(r * 1000);
    out.burst = layer.burst;
  } else {
    if (!isPosInt(layer.limit)) {
      throw new SpecError('SPEC_LIMIT', `${path}.limit 必须是正整数`, `${path}.limit`);
    }
    if (!isPosInt(layer.windowMs) || layer.windowMs > MAX_WINDOW_MS) {
      throw new SpecError('SPEC_WINDOW', `${path}.windowMs 必须是 1..${MAX_WINDOW_MS} 的整数毫秒`, `${path}.windowMs`);
    }
    out.limit = layer.limit;
    out.windowMs = layer.windowMs;
  }
  return out;
}

function normalizeIntent(intent) {
  if (intent === null || typeof intent !== 'object' || Array.isArray(intent)) {
    throw new SpecError('SPEC_INTENT_SHAPE', 'intent 必须是对象', 'intent');
  }
  rejectUnknown(intent, new Set(['limit', 'windowMs']), 'intent');
  if (!isPosInt(intent.limit)) {
    throw new SpecError('SPEC_INTENT_LIMIT', 'intent.limit 必须是正整数', 'intent.limit');
  }
  if (!isPosInt(intent.windowMs) || intent.windowMs > MAX_WINDOW_MS) {
    throw new SpecError('SPEC_INTENT_WINDOW', `intent.windowMs 必须是 1..${MAX_WINDOW_MS} 的整数毫秒`, 'intent.windowMs');
  }
  return { limit: intent.limit, windowMs: intent.windowMs };
}

// The window ladder is derived from the spec, never invented: the intent window,
// every layer window, and one decade of powers of ten below each of them.
export function defaultWindows(config) {
  const set = new Set([1, 2, 10, 100, 1000]);
  if (config.intent) set.add(config.intent.windowMs);
  for (const l of config.layers) {
    if (l.windowMs) set.add(l.windowMs);
  }
  const sorted = [...set].filter((w) => Number.isInteger(w) && w >= 1).sort((a, b) => a - b);
  return sorted;
}

export function parseWindows(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new SpecError('SPEC_WINDOWS', '--windows 需要逗号分隔的正整数毫秒', 'windows');
  }
  const out = [];
  for (const part of text.split(',')) {
    const t = part.trim();
    if (t === '') throw new SpecError('SPEC_WINDOWS', '--windows 里有空项', 'windows');
    if (!/^[0-9]+$/.test(t)) throw new SpecError('SPEC_WINDOWS', `--windows 项不是正整数：${t}`, 'windows');
    const n = Number(t);
    if (!Number.isSafeInteger(n) || n < 1) throw new SpecError('SPEC_WINDOWS', `--windows 项越界：${t}`, 'windows');
    out.push(n);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
