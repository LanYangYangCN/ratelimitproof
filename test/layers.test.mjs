import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/spec.mjs';
import { createLayer, createStack } from '../src/layers.mjs';

const one = (layer) => normalizeConfig({ name: 'x', layers: [layer] }).layers[0];

function admitAll(spec, times) {
  const layer = createLayer(spec);
  const out = [];
  for (const t of times) {
    const ok = layer.wouldAdmit(t);
    if (ok) layer.admit(t);
    out.push(ok);
  }
  return out;
}

test('令牌桶：突发额度一次花完，之后按速率补充', () => {
  const spec = one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 3 });
  assert.deepEqual(admitAll(spec, [0, 0, 0, 0, 500, 999, 1000, 1000]), [
    true, true, true, false, false, false, true, false,
  ]);
});

test('令牌桶：空闲后补满但不超过 burst', () => {
  const spec = one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 2 });
  // 空闲 10 秒也只攒回 2 个
  assert.deepEqual(admitAll(spec, [0, 0, 10000, 10000, 10000]), [true, true, true, true, false]);
});

test('令牌桶：0.5/s 的速率真的是一秒半个 token', () => {
  const spec = one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 0.5, burst: 1 });
  assert.deepEqual(admitAll(spec, [0, 1999, 2000, 3999, 4000]), [true, false, true, false, true]);
});

test('固定窗口：计数在桶边界重置，同一瞬间可以多次放行', () => {
  const spec = one({ id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 100 });
  assert.deepEqual(admitAll(spec, [99, 99, 99, 100, 100, 100]), [true, true, false, true, true, false]);
});

test('滑动窗口日志：拒绝不看桶边界，看真实时间窗', () => {
  const spec = one({ id: 'a', algorithm: 'sliding_window_log', limit: 2, windowMs: 100 });
  // t=0 两次占满；窗口是 [t-99, t]，t=99 时 0 仍在窗内，t=100 时已经滑出
  assert.deepEqual(admitAll(spec, [0, 0, 0, 99, 100]), [true, true, false, false, true]);
});

test('滑动窗口计数器：上一个桶满时，新桶开头几乎放不进', () => {
  const spec = one({ id: 'a', algorithm: 'sliding_window_counter', limit: 5, windowMs: 1000 });
  const out = admitAll(spec, [999, 999, 999, 999, 999, 1000, 1200, 1400]);
  assert.deepEqual(out.slice(0, 5), [true, true, true, true, true]);
  assert.equal(out[5], false); // 新桶 e=0，prev 满权重，加权估计 5 已到顶
  assert.equal(out[6], true); // e=200 时权重降到 0.8，够放 1 个
});

test('nextPossible 返回的是下界：更早的时刻一定仍然被拒', () => {
  const specs = [
    one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 2, burst: 3 }),
    one({ id: 'a', algorithm: 'fixed_window', limit: 2, windowMs: 40 }),
    one({ id: 'a', algorithm: 'sliding_window_log', limit: 2, windowMs: 40 }),
    one({ id: 'a', algorithm: 'sliding_window_counter', limit: 2, windowMs: 40 }),
  ];
  for (const spec of specs) {
    for (let prefix = 0; prefix < 6; prefix += 1) {
      const times = [];
      for (let i = 0; i < prefix; i += 1) times.push(i * 3);
      const probe = 3 * prefix + 1;
      const layer = createLayer(spec);
      for (const t of times) if (layer.wouldAdmit(t)) layer.admit(t);
      if (layer.wouldAdmit(probe)) continue;
      const next = layer.nextPossible(probe);
      if (!Number.isFinite(next)) continue;
      assert.ok(next > probe, `${spec.algorithm}: nextPossible 必须严格前进`);
      for (let t = probe + 1; t < next; t += 1) {
        const fresh = createLayer(spec);
        for (const x of times) if (fresh.wouldAdmit(x)) fresh.admit(x);
        assert.equal(fresh.wouldAdmit(t), false, `${spec.algorithm}: ${t} < nextPossible=${next} 却可以放行`);
      }
    }
  }
});

test('零速率令牌桶：只给突发，之后永不放行', () => {
  const spec = one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 0, burst: 2 });
  assert.deepEqual(admitAll(spec, [0, 0, 0, 1000000]), [true, true, false, false]);
  const layer = createLayer(spec);
  layer.admit(0);
  layer.admit(0);
  assert.equal(layer.nextPossible(0), Infinity);
});

test('createStack 保持顺序，便于把拒绝归因到具体的层', () => {
  const specs = normalizeConfig({
    name: 'x',
    layers: [
      { id: 'first', algorithm: 'fixed_window', limit: 1, windowMs: 10 },
      { id: 'second', algorithm: 'token_bucket', ratePerSec: 1, burst: 1 },
    ],
  }).layers;
  const stack = createStack(specs);
  assert.deepEqual(stack.map((l) => l.id), ['first', 'second']);
  assert.equal(stack[0].describe(), 'fixed_window 1/10ms');
  assert.equal(stack[1].describe(), 'token_bucket 1/s burst 1');
});
