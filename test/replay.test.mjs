import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/spec.mjs';
import { createLayer } from '../src/layers.mjs';
import { replay } from '../src/replay.mjs';

const one = (layer) => normalizeConfig({ name: 'x', layers: [layer] }).layers[0];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Primary path: one stateful object per layer, decisions in time order.
function primaryDecisions(specs, times) {
  const layers = specs.map(createLayer);
  return times.map((t) => layers.every((l) => {
    if (!l.wouldAdmit(t)) return false;
    l.admit(t);
    return true;
  }));
}

test('两条独立实现在 500 组随机调度上逐个请求一致（令牌桶：GCRA vs 计数）', () => {
  const rnd = mulberry32(11);
  for (let round = 0; round < 500; round += 1) {
    const ratePerSec = [0.5, 1, 2, 3.5, 10][Math.floor(rnd() * 5)];
    const burst = 1 + Math.floor(rnd() * 6);
    const spec = one({ id: 'a', algorithm: 'token_bucket', ratePerSec, burst });
    const n = 1 + Math.floor(rnd() * 25);
    const times = [];
    for (let i = 0; i < n; i += 1) times.push(Math.floor(rnd() * 1200));
    times.sort((a, b) => a - b);
    const mine = primaryDecisions([spec], times);
    const theirs = replay([spec], times).decisions.map((d) => d.admitted);
    assert.deepEqual(theirs, mine, `token_bucket ${ratePerSec}/s burst ${burst} 在 ${JSON.stringify(times)} 上不一致`);
  }
});

test('两条独立实现在 400 组随机调度上逐个请求一致（固定窗口：滚动计数 vs 桶映射）', () => {
  const rnd = mulberry32(22);
  for (let round = 0; round < 400; round += 1) {
    const windowMs = [7, 10, 50, 100][Math.floor(rnd() * 4)];
    const limit = 1 + Math.floor(rnd() * 4);
    const spec = one({ id: 'a', algorithm: 'fixed_window', limit, windowMs });
    const n = 1 + Math.floor(rnd() * 25);
    const times = [];
    for (let i = 0; i < n; i += 1) times.push(Math.floor(rnd() * 400));
    times.sort((a, b) => a - b);
    assert.deepEqual(
      replay([spec], times).decisions.map((d) => d.admitted),
      primaryDecisions([spec], times),
      `fixed_window ${limit}/${windowMs} 在 ${JSON.stringify(times)} 上不一致`,
    );
  }
});

test('两条独立实现在 400 组随机调度上逐个请求一致（滑窗日志：线性回扫 vs 二分）', () => {
  const rnd = mulberry32(33);
  for (let round = 0; round < 400; round += 1) {
    const windowMs = [7, 10, 50, 100][Math.floor(rnd() * 4)];
    const limit = 1 + Math.floor(rnd() * 4);
    const spec = one({ id: 'a', algorithm: 'sliding_window_log', limit, windowMs });
    const n = 1 + Math.floor(rnd() * 25);
    const times = [];
    for (let i = 0; i < n; i += 1) times.push(Math.floor(rnd() * 400));
    times.sort((a, b) => a - b);
    assert.deepEqual(
      replay([spec], times).decisions.map((d) => d.admitted),
      primaryDecisions([spec], times),
      `sliding_window_log ${limit}/${windowMs} 在 ${JSON.stringify(times)} 上不一致`,
    );
  }
});

test('两条独立实现在 400 组随机调度上逐个请求一致（滑窗计数器：增量状态 vs 桶映射）', () => {
  const rnd = mulberry32(44);
  for (let round = 0; round < 400; round += 1) {
    const windowMs = [10, 50, 100][Math.floor(rnd() * 3)];
    const limit = 2 + Math.floor(rnd() * 5);
    const spec = one({ id: 'a', algorithm: 'sliding_window_counter', limit, windowMs });
    const n = 1 + Math.floor(rnd() * 25);
    const times = [];
    for (let i = 0; i < n; i += 1) times.push(Math.floor(rnd() * 500));
    times.sort((a, b) => a - b);
    assert.deepEqual(
      replay([spec], times).decisions.map((d) => d.admitted),
      primaryDecisions([spec], times),
      `sliding_window_counter ${limit}/${windowMs} 在 ${JSON.stringify(times)} 上不一致`,
    );
  }
});

test('复放给出拒绝方归因，而不是只回一个布尔', () => {
  const specs = [
    one({ id: 'slow', algorithm: 'token_bucket', ratePerSec: 1, burst: 1 }),
    one({ id: 'window', algorithm: 'fixed_window', limit: 5, windowMs: 1000 }),
  ];
  const r = replay(specs, [0, 0]);
  assert.equal(r.decisions[0].admitted, true);
  assert.equal(r.decisions[1].admitted, false);
  assert.deepEqual(r.decisions[1].rejectedBy, ['slow']);
});

test('复放空调度返回 0，而不是报错', () => {
  const spec = one({ id: 'a', algorithm: 'fixed_window', limit: 1, windowMs: 10 });
  const r = replay([spec], []);
  assert.equal(r.admitted, 0);
  assert.deepEqual(r.decisions, []);
});

test('复放能识别出假的见证（时间戳超量）', () => {
  const spec = one({ id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 100 });
  const r = replay([spec], [0, 0, 0]);
  assert.equal(r.admitted, 2);
  assert.equal(r.decisions[2].admitted, false);
});
