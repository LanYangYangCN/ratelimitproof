import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, defaultWindows, parseWindows, SpecError, ALGORITHMS } from '../src/spec.mjs';

const base = (layers, extra = {}) => ({ name: 'x', layers, ...extra });

test('四种算法都能归一化', () => {
  assert.deepEqual(ALGORITHMS.sort(), ['fixed_window', 'sliding_window_counter', 'sliding_window_log', 'token_bucket']);
  const cfg = normalizeConfig(
    base([
      { id: 'a', algorithm: 'token_bucket', ratePerSec: 2, burst: 20 },
      { id: 'b', algorithm: 'fixed_window', limit: 60, windowMs: 60000 },
      { id: 'c', algorithm: 'sliding_window_log', limit: 10, windowMs: 1000 },
      { id: 'd', algorithm: 'sliding_window_counter', limit: 5, windowMs: 1000 },
    ]),
  );
  assert.equal(cfg.layers.length, 4);
  assert.equal(cfg.intent, null);
});

test('ratePerSec 支持最多三位小数，并折算成整数 rateMicro', () => {
  const cfg = normalizeConfig(base([{ id: 'a', algorithm: 'token_bucket', ratePerSec: 0.5, burst: 10 }]));
  assert.equal(cfg.layers[0].rateMicro, 500);
  const cfg2 = normalizeConfig(base([{ id: 'a', algorithm: 'token_bucket', ratePerSec: 0.001, burst: 1 }]));
  assert.equal(cfg2.layers[0].rateMicro, 1);
});

test('未知字段被拒绝而不是被静默忽略', () => {
  assert.throws(
    () => normalizeConfig(base([{ id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 1, burstTken: 5 }])),
    (e) => e instanceof SpecError && e.code === 'SPEC_UNKNOWN_KEY',
  );
  assert.throws(() => normalizeConfig({ name: 'x', layers: [], layerz: [] }), (e) => e.code === 'SPEC_UNKNOWN_KEY');
});

test('层 id 重复被拒绝', () => {
  assert.throws(
    () => normalizeConfig(base([
      { id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 10 },
      { id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 10 },
    ])),
    (e) => e.code === 'SPEC_DUPLICATE_ID',
  );
});

test('参数越界被拒绝，并带上出错路径', () => {
  const cases = [
    [{ id: 'a', algorithm: 'token_bucket', ratePerSec: -1, burst: 1 }, 'SPEC_RATE'],
    [{ id: 'a', algorithm: 'token_bucket', ratePerSec: 0.0001, burst: 1 }, 'SPEC_RATE'],
    [{ id: 'a', algorithm: 'token_bucket', ratePerSec: 2000, burst: 1 }, 'SPEC_RATE'],
    [{ id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 0 }, 'SPEC_BURST'],
    [{ id: 'a', algorithm: 'fixed_window', limit: 0, windowMs: 10 }, 'SPEC_LIMIT'],
    [{ id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 0 }, 'SPEC_WINDOW'],
    [{ id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 8 * 24 * 3600 * 1000 }, 'SPEC_WINDOW'],
  ];
  for (const [layer, code] of cases) {
    assert.throws(() => normalizeConfig(base([layer])), (e) => e.code === code, `${JSON.stringify(layer)} 应报 ${code}`);
  }
  try {
    normalizeConfig(base([{ id: 'a', algorithm: 'fixed_window', limit: 0, windowMs: 10 }]));
  } catch (e) {
    assert.equal(e.path, 'layers[0].limit');
  }
});

test('未知算法与缺 id 都报结构错误', () => {
  assert.throws(() => normalizeConfig(base([{ id: 'a', algorithm: 'leaky_bucket', limit: 1, windowMs: 1 }])), (e) => e.code === 'SPEC_ALGORITHM');
  assert.throws(() => normalizeConfig(base([{ algorithm: 'fixed_window', limit: 1, windowMs: 1 }])), (e) => e.code === 'SPEC_LAYER_ID');
  assert.throws(() => normalizeConfig(base([null])), (e) => e.code === 'SPEC_LAYER_SHAPE');
  assert.throws(() => normalizeConfig([]), (e) => e.code === 'SPEC_SHAPE');
  assert.throws(() => normalizeConfig(null), (e) => e.code === 'SPEC_SHAPE');
});

test('缺 name 时用 unnamed，而不是报错', () => {
  const cfg = normalizeConfig({ layers: [] });
  assert.equal(cfg.name, 'unnamed');
  assert.deepEqual(cfg.layers, []);
});

test('intent 必须同时给出 limit 与 windowMs', () => {
  const layer = [{ id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 10 }];
  assert.throws(() => normalizeConfig(base(layer, { intent: { limit: 5 } })), (e) => e.code === 'SPEC_INTENT_WINDOW');
  assert.throws(() => normalizeConfig(base(layer, { intent: { windowMs: 5 } })), (e) => e.code === 'SPEC_INTENT_LIMIT');
  assert.throws(() => normalizeConfig(base(layer, { intent: { limit: 5, windowMs: 5, extra: 1 } })), (e) => e.code === 'SPEC_UNKNOWN_KEY');
});

test('默认窗口梯包含意图窗口与每一层的窗口', () => {
  const cfg = normalizeConfig(
    base([{ id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 7000 }], { intent: { limit: 3, windowMs: 30000 } }),
  );
  const w = defaultWindows(cfg);
  assert.ok(w.includes(30000));
  assert.ok(w.includes(7000));
  assert.deepEqual(w, [...w].sort((a, b) => a - b));
});

test('parseWindows 去重排序并拒绝垃圾输入', () => {
  assert.deepEqual(parseWindows('1000,10,10'), [10, 1000]);
  assert.throws(() => parseWindows(''), (e) => e.code === 'SPEC_WINDOWS');
  assert.throws(() => parseWindows('10,,20'), (e) => e.code === 'SPEC_WINDOWS');
  assert.throws(() => parseWindows('10,abc'), (e) => e.code === 'SPEC_WINDOWS');
  assert.throws(() => parseWindows('0'), (e) => e.code === 'SPEC_WINDOWS');
});
