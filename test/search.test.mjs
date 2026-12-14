import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/spec.mjs';
import { analyzeWindow, analyzeWindows, simulate, candidatePhases } from '../src/search.mjs';
import { replay } from '../src/replay.mjs';

const stack = (layers) => normalizeConfig({ name: 'x', layers }).layers;

test('固定窗口 60/60000 在 60000ms 内可达 120：双向相等才算证明', () => {
  const layers = stack([{ id: 'fw', algorithm: 'fixed_window', limit: 60, windowMs: 60000 }]);
  const e = analyzeWindow(layers, 60000, { phases: 256 });
  assert.equal(e.upper, 120);
  assert.equal(e.lower, 120);
  assert.equal(e.tight, true);
  assert.deepEqual(e.binding, ['fw']);
  assert.equal(e.boundKind, 'exact');
});

test('单瞬间只落在一个桶里：1ms 窗口只有 60', () => {
  const layers = stack([{ id: 'fw', algorithm: 'fixed_window', limit: 60, windowMs: 60000 }]);
  const e = analyzeWindow(layers, 1, { phases: 256 });
  assert.equal(e.upper, 60);
  assert.equal(e.lower, 60);
});

test('三层真实栈：小窗口由滑窗日志约束，大窗口由计数层约束', () => {
  const layers = stack([
    { id: 'edge', algorithm: 'fixed_window', limit: 60, windowMs: 60000 },
    { id: 'tenant', algorithm: 'token_bucket', ratePerSec: 2, burst: 20 },
    { id: 'burst', algorithm: 'sliding_window_log', limit: 10, windowMs: 1000 },
  ]);
  const small = analyzeWindow(layers, 100, { phases: 256 });
  assert.deepEqual(small.binding, ['burst']);
  assert.equal(small.lower, 10);
  const big = analyzeWindow(layers, 60000, { phases: 256 });
  assert.deepEqual(big.binding, ['edge']);
  assert.equal(big.lower, 120);
  assert.equal(big.tight, true);
});

test('见证是一份真调度：时间戳有序、落在窗口内、数量等于可达次数', () => {
  const layers = stack([
    { id: 'edge', algorithm: 'fixed_window', limit: 60, windowMs: 60000 },
    { id: 'burst', algorithm: 'sliding_window_log', limit: 10, windowMs: 1000 },
  ]);
  const W = 60000;
  const e = analyzeWindow(layers, W, { phases: 256 });
  assert.equal(e.witness.times.length, e.lower);
  const sorted = [...e.witness.times].sort((a, b) => a - b);
  assert.deepEqual(e.witness.times, sorted);
  for (const t of e.witness.times) {
    assert.ok(t >= e.witness.start && t <= e.witness.start + W - 1, `时间戳 ${t} 落在窗口外`);
  }
});

test('见证用独立实现复放必须全部通过（否则「可达」是假的）', () => {
  const layers = stack([
    { id: 'edge', algorithm: 'fixed_window', limit: 60, windowMs: 60000 },
    { id: 'tenant', algorithm: 'token_bucket', ratePerSec: 2, burst: 20 },
    { id: 'burst', algorithm: 'sliding_window_log', limit: 10, windowMs: 1000 },
  ]);
  for (const W of [1, 10, 1000, 60000]) {
    const e = analyzeWindow(layers, W, { phases: 256 });
    const r = replay(layers, e.witness.times);
    assert.equal(r.admitted, e.witness.times.length, `W=${W} 的见证复放被拒了`);
  }
});

test('可达次数永远不超过上界', () => {
  const layers = stack([
    { id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 5 },
    { id: 'b', algorithm: 'fixed_window', limit: 4, windowMs: 50 },
    { id: 'c', algorithm: 'sliding_window_log', limit: 3, windowMs: 20 },
  ]);
  for (let W = 1; W <= 120; W += 7) {
    const e = analyzeWindow(layers, W, { phases: 64 });
    assert.ok(e.lower <= e.upper, `W=${W}: 可达 ${e.lower} > 上界 ${e.upper}`);
  }
});

test('相位枚举在 LCM 很小时是精确穷举', () => {
  const layers = stack([{ id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 10 }]);
  assert.deepEqual(candidatePhases(layers, 64), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // 预算恰好等于周期时也必须穷举：`<` 与 `<=` 的差别只在这个边界上暴露。
  assert.deepEqual(candidatePhases(layers, 10), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('相位枚举在 LCM 很大时优先给桶边界，而不是均匀网格', () => {
  const layers = stack([
    { id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 10 },
    { id: 'b', algorithm: 'fixed_window', limit: 5, windowMs: 1000 },
  ]);
  const phases = candidatePhases(layers, 32);
  assert.equal(phases.length, 32);
  assert.ok(phases.includes(9), '必须包含 10ms 桶的最后一个瞬间');
  assert.ok(phases.includes(999), '必须包含 1000ms 桶的最后一个瞬间');
  assert.ok(phases.includes(89), '细窗口的边界也要有代表，不是只取最小的几个');

  // 预算很小时轮转才看得出价值：拼接会让第一个组吃满预算，粗窗口一个代表都没有。
  const tiny = candidatePhases(layers, 8);
  assert.equal(tiny.length, 8);
  assert.ok(tiny.includes(999), '预算只有 8 时，1000ms 桶的边界仍然必须有一个代表');
  assert.ok(tiny.includes(9), '10ms 桶的边界同样必须有代表');
});

test('步数预算用尽时标记 partial，而不是静默给一个偏小的数', () => {
  const layers = stack([{ id: 'fw', algorithm: 'fixed_window', limit: 50, windowMs: 60000 }]);
  const r = simulate(layers, 60000, 0, { maxSteps: 5 });
  assert.equal(r.partial, true);
  assert.ok(r.count <= 5);
});

test('空栈不产生任何可达请求，也不花掉步数预算', () => {
  // 没有层的时候"每个时刻都放行"，搜索会一直放行到步数上限：
  // 40 万步、40 万个假时间戳，而调用方看到的是一个漂亮的数字。
  const r = simulate([], 1000, 0);
  assert.equal(r.count, 0);
  assert.equal(r.times.length, 0);
  assert.equal(r.steps, 0);
  assert.equal(r.partial, false);

  const e = analyzeWindow([], 1000);
  assert.equal(e.lower, 0);
  assert.equal(e.tight, false, '空栈不能被说成"已证明"');
  assert.equal(e.phases, 0);
  assert.equal(e.witness.times.length, 0);
});

test('analyzeWindows 保持窗口顺序并逐个返回', () => {
  const layers = stack([{ id: 'fw', algorithm: 'fixed_window', limit: 2, windowMs: 10 }]);
  const out = analyzeWindows(layers, [1, 10, 100], { phases: 16 });
  assert.deepEqual(out.map((e) => e.W), [1, 10, 100]);
  assert.deepEqual(out.map((e) => e.upper), [2, 4, 22]);
});
