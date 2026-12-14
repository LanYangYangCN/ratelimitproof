import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upperBound, domination } from '../src/bounds.mjs';
import { normalizeConfig } from '../src/spec.mjs';
import { createLayer } from '../src/layers.mjs';
import { analyzeWindow } from '../src/search.mjs';

const one = (layer) => normalizeConfig({ name: 'x', layers: [layer] }).layers[0];

// A tiny deterministic PRNG so every failure is reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('token bucket 的闭式：突发额度 + 剩余跨度里能攒出的整数个 token', () => {
  const l = one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 2, burst: 20 });
  assert.equal(upperBound(l, 1).value, 20);
  assert.equal(upperBound(l, 500).value, 20); // 499ms * 2/1000 = 0.998 个 token，不够 1
  assert.equal(upperBound(l, 501).value, 21);
  assert.equal(upperBound(l, 1001).value, 22);
  assert.equal(upperBound(l, 1).kind, 'exact');
});

test('fixed window 的闭式：窗口能压到几个对齐桶上', () => {
  const l = one({ id: 'a', algorithm: 'fixed_window', limit: 60, windowMs: 60000 });
  assert.equal(upperBound(l, 1).value, 60); // 单个瞬间只落在一个桶里
  assert.equal(upperBound(l, 2).value, 120); // 跨桶边界，两个桶都能满
  assert.equal(upperBound(l, 60000).value, 120);
  assert.equal(upperBound(l, 60001).value, 120);
  assert.equal(upperBound(l, 60002).value, 180);
});

test('sliding window log 的闭式：按 ceil(W/窗口) 分块', () => {
  const l = one({ id: 'a', algorithm: 'sliding_window_log', limit: 10, windowMs: 1000 });
  assert.equal(upperBound(l, 1).value, 10);
  assert.equal(upperBound(l, 1000).value, 10);
  assert.equal(upperBound(l, 1001).value, 20);
  assert.equal(upperBound(l, 2500).value, 30);
});

test('滑动窗口计数器：单瞬间只受 limit 约束，跨边界才到 2*limit-1', () => {
  const l = one({ id: 'a', algorithm: 'sliding_window_counter', limit: 100, windowMs: 60000 });
  assert.equal(upperBound(l, 1).value, 100);
  assert.equal(upperBound(l, 2).value, 199);
  assert.equal(upperBound(l, 60000).value, 199);
  assert.equal(upperBound(l, 60001).value, 398);
  assert.equal(upperBound(l, 2).kind, 'ceiling');
});

test('上界对随机调度是可靠的：随机塞 U+3 个请求，被放行的绝不超过 U', () => {
  const specs = [
    one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 3, burst: 4 }),
    one({ id: 'a', algorithm: 'fixed_window', limit: 3, windowMs: 20 }),
    one({ id: 'a', algorithm: 'sliding_window_log', limit: 3, windowMs: 20 }),
    one({ id: 'a', algorithm: 'sliding_window_counter', limit: 3, windowMs: 20 }),
  ];
  const rnd = mulberry32(20261213);
  for (const spec of specs) {
    for (const W of [1, 2, 5, 20, 41]) {
      const U = upperBound(spec, W).value;
      for (let round = 0; round < 60; round += 1) {
        const layer = createLayer(spec);
        const times = [];
        const n = U + 3;
        for (let i = 0; i < n; i += 1) times.push(Math.floor(rnd() * W));
        times.sort((a, b) => a - b);
        let admitted = 0;
        for (const t of times) {
          if (layer.wouldAdmit(t)) {
            layer.admit(t);
            admitted += 1;
          }
        }
        assert.ok(admitted <= U, `${spec.algorithm} W=${W}: 放行 ${admitted} 超过上界 ${U}`);
      }
    }
  }
});

test('单层的上界是可达的：搜索能把每个精确闭式打满', () => {
  const specs = [
    one({ id: 'a', algorithm: 'token_bucket', ratePerSec: 2, burst: 5 }),
    one({ id: 'a', algorithm: 'fixed_window', limit: 4, windowMs: 50 }),
    one({ id: 'a', algorithm: 'sliding_window_log', limit: 4, windowMs: 50 }),
  ];
  for (const spec of specs) {
    for (const W of [1, 2, 7, 50, 51, 130]) {
      const e = analyzeWindow([spec], W, { phases: 256 });
      assert.equal(e.lower, e.upper, `${spec.algorithm} W=${W}: 可达 ${e.lower} != 上界 ${e.upper}`);
      assert.equal(e.tight, true);
    }
  }
});

test('支配判定只在可证的方向上成立', () => {
  const a = one({ id: 'a', algorithm: 'fixed_window', limit: 60, windowMs: 60000 });
  const b = one({ id: 'b', algorithm: 'fixed_window', limit: 120, windowMs: 60000 });
  assert.ok(domination(a, b)); // 同窗口更小 limit
  assert.equal(domination(b, a), null);
  const c = one({ id: 'c', algorithm: 'fixed_window', limit: 60, windowMs: 120000 });
  assert.ok(domination(c, a)); // 同 limit 更大窗口
  const d = one({ id: 'd', algorithm: 'token_bucket', ratePerSec: 1, burst: 10 });
  assert.equal(domination(a, d), null); // 跨算法不给证明
  const e = one({ id: 'e', algorithm: 'token_bucket', ratePerSec: 1, burst: 5 });
  assert.ok(domination(e, d));
  assert.equal(domination(d, e), null);
});

test('支配理由里带的是真的那两个数', () => {
  const a = one({ id: 'a', algorithm: 'fixed_window', limit: 60, windowMs: 60000 });
  const b = one({ id: 'b', algorithm: 'fixed_window', limit: 120, windowMs: 60000 });
  const reason = domination(a, b);
  assert.match(reason, /limit 60<=120/);
  assert.match(reason, /60000ms/);
});

test('未归一化的层不会被悄悄当成 0 参与比较', () => {
  assert.throws(
    () => upperBound({ id: 'a', algorithm: 'token_bucket', ratePerSec: 1, burst: 1 }, 10),
    /not normalized|rateMicro/,
  );
});
