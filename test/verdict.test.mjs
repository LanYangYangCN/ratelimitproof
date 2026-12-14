import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/spec.mjs';
import { analyzeWindows } from '../src/search.mjs';
import { evaluate, counterDrift } from '../src/verdict.mjs';
import { RULES, RULE_BY_CODE, sortFindings } from '../src/rules.mjs';

function judge(raw, opts = {}) {
  const config = normalizeConfig(raw);
  const windows = opts.windows ?? [1, 2, 10, 100, 1000, 60000];
  const envelope = analyzeWindows(config.layers, windows, { phases: 64 });
  const preFindings = [];
  for (const layer of config.layers) {
    const d = counterDrift(layer, { phases: 64 });
    if (d) {
      preFindings.push({
        code: 'RL008',
        severity: 'warning',
        title: RULE_BY_CODE.get('RL008').title,
        layer: d.layer,
        windowMs: d.windowMs,
        message: `层 ${d.layer} 越过限额`,
        witness: d.witness,
      });
    }
  }
  return evaluate(config, envelope, { tolerance: 0.05, failOn: 'warning', preFindings, ...opts });
}

const codes = (a) => a.findings.map((f) => f.code);

test('RL001 只在倍数真的超过 2 时触发，2 倍整落在 RL002', () => {
  const blowup = judge({
    name: 'blowup',
    layers: [{ id: 'fw', algorithm: 'fixed_window', limit: 200, windowMs: 60000 }],
    intent: { limit: 60, windowMs: 60000 },
  });
  assert.equal(blowup.findings[0].code, 'RL001');
  assert.match(blowup.findings[0].message, /放大 6\.667×/);
  assert.equal(blowup.exitCode, 1);
  assert.equal(blowup.intentVerdict, 'over');

  const double = judge({
    name: 'double',
    layers: [{ id: 'fw', algorithm: 'fixed_window', limit: 60, windowMs: 60000 }],
    intent: { limit: 60, windowMs: 60000 },
  });
  assert.deepEqual(codes(double), ['RL002']);
  assert.match(double.findings[0].message, /放大 2×/);
});

test('RL003 说的是"够不到"，方向与 RL001 相反', () => {
  const a = judge({
    name: 'strict',
    layers: [{ id: 'tb', algorithm: 'token_bucket', ratePerSec: 0.5, burst: 10 }],
    intent: { limit: 60, windowMs: 60000 },
  });
  assert.ok(codes(a).includes('RL003'));
  assert.equal(a.intentVerdict, 'under');
  const f = a.findings.find((x) => x.code === 'RL003');
  assert.match(f.message, /上界只有 39 次/);
});

test('RL004 让意图落进区间时退 3，而不是退 0', () => {
  const a = judge(
    {
      name: 'unresolved',
      layers: [
        { id: 'hot', algorithm: 'fixed_window', limit: 1, windowMs: 10 },
        { id: 'weighted', algorithm: 'sliding_window_counter', limit: 5, windowMs: 1000 },
      ],
      intent: { limit: 7, windowMs: 100 },
    },
    { failOn: 'error' },
  );
  assert.equal(a.intentVerdict, 'unresolved');
  assert.ok(codes(a).includes('RL004'));
  assert.equal(a.exitCode, 3);
  assert.match(a.exitReason, /证据不足/);
});

test('RL005 对任意窗口成立，RL006 只对本次查询成立', () => {
  const a = judge({
    name: 'dominated',
    layers: [
      { id: 'tight', algorithm: 'fixed_window', limit: 60, windowMs: 60000 },
      { id: 'loose', algorithm: 'fixed_window', limit: 120, windowMs: 60000 },
    ],
    intent: { limit: 60, windowMs: 60000 },
  });
  const f = a.findings.find((x) => x.code === 'RL005');
  assert.ok(f, '同窗口下 limit 更大的一层必须被判为被支配');
  assert.match(f.message, /层 loose 被 tight 完全支配/);
  assert.ok(!codes(a).includes('RL006'), '被支配的层不该同时报"从未成为约束"');

  // 一个只在查询梯上没成为约束、但并未被支配的层：小窗口下它最紧，大窗口下不是。
  const b = judge(
    {
      name: 'scoped',
      layers: [
        { id: 'edge', algorithm: 'fixed_window', limit: 10, windowMs: 1000 },
        { id: 'bulk', algorithm: 'fixed_window', limit: 100, windowMs: 60000 },
      ],
    },
    { windows: [60000] },
  );
  const g = b.findings.find((x) => x.code === 'RL006');
  assert.ok(g);
  assert.match(g.message, /仅对这批窗口成立/);
});

test('RL007 不把已经紧致的窗口说成"只是天花板"', () => {
  const a = judge({
    name: 'counter',
    layers: [{ id: 'w', algorithm: 'sliding_window_counter', limit: 100, windowMs: 60000 }],
    intent: { limit: 100, windowMs: 60000 },
  });
  const f = a.findings.find((x) => x.code === 'RL007');
  assert.ok(f);
  // W=1 与 W=60000 都 tight，不能出现在"只有保守上界"的窗口清单里。
  assert.ok(!/窗口 1[, ]/.test(f.message), 'W=1 已紧致，不该被列为只有上界');
  assert.ok(!/60000 ms 的约束层/.test(f.message), 'W=60000 已紧致，不该被列为只有上界');
  assert.match(f.message, /窗口 2, 10, 100, 1000 ms/);
});

test('RL008 的见证是这一层单独跑自己的窗口跑出来的', () => {
  const a = judge({
    name: 'drift',
    layers: [{ id: 'w', algorithm: 'sliding_window_counter', limit: 5, windowMs: 1000 }],
  });
  const f = a.findings.find((x) => x.code === 'RL008');
  assert.ok(f);
  assert.equal(f.layer, 'w');
  assert.equal(f.windowMs, 1000);
  assert.ok(f.witness.times.length > 5, '见证长度必须真的超过 limit');
});

test('RL009 空栈退 1，不是弃权退 3', () => {
  const a = judge({ name: 'empty', layers: [] });
  assert.deepEqual(codes(a), ['RL009']);
  assert.equal(a.exitCode, 1);
  assert.equal(a.envelopeVerdict, 'EMPTY');
  assert.equal(a.intentVerdict, 'absent');
});

test('退出码优先级：错误 > 警告 > 弃权', () => {
  // 错误级存在时，即使同时有警告与弃权，也退 1 并归因到错误级。
  const a = judge({ name: 'empty', layers: [] }, { failOn: 'error' });
  assert.equal(a.exitCode, 1);
  assert.match(a.exitReason, /RL009/);

  // 只把警告降级为不失败时，弃权才会露出来。
  const b = judge(
    {
      name: 'unresolved',
      layers: [
        { id: 'hot', algorithm: 'fixed_window', limit: 1, windowMs: 10 },
        { id: 'weighted', algorithm: 'sliding_window_counter', limit: 5, windowMs: 1000 },
      ],
      intent: { limit: 7, windowMs: 100 },
    },
    { failOn: 'never' },
  );
  assert.equal(b.exitCode, 3);

  // 干净的形状必须退 0。
  const c = judge(
    {
      name: 'clean',
      layers: [{ id: 'tb', algorithm: 'token_bucket', ratePerSec: 1, burst: 1 }],
      intent: { limit: 1, windowMs: 1000 },
    },
    { windows: [1, 2, 10, 100, 1000] },
  );
  assert.deepEqual(codes(c), []);
  assert.equal(c.exitCode, 0);
  assert.equal(c.envelopeVerdict, 'TIGHT');
});

test('规则表自身：编号唯一、级别合法、每条都有见证', () => {
  const seen = new Set();
  for (const r of RULES) {
    assert.ok(!seen.has(r.code), `规则编号重复：${r.code}`);
    seen.add(r.code);
    assert.ok(['error', 'warning', 'info'].includes(r.severity), `${r.code} 级别非法`);
    assert.ok(r.witness && (r.witness.kind === 'fixture' || r.witness.kind === 'mutation'), `${r.code} 没有见证`);
  }
  assert.equal(RULES.length, 10);
});

test('sortFindings 按级别、编号、窗口稳定排序', () => {
  const rows = sortFindings([
    { code: 'RL007', severity: 'info', windowMs: 10 },
    { code: 'RL002', severity: 'warning', windowMs: 60000 },
    { code: 'RL001', severity: 'error', windowMs: 100 },
    { code: 'RL002', severity: 'warning', windowMs: 1000 },
  ]);
  assert.deepEqual(rows.map((r) => `${r.code}@${r.windowMs}`), ['RL001@100', 'RL002@1000', 'RL002@60000', 'RL007@10']);
});
