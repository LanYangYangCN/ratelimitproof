#!/usr/bin/env node
// 端到端演示：把库按真实用法拼一遍，每个场景都断言到具体的数，而不是"跑通了"。
//
// 这里的断言故意用绝对值（120、39、9），因为它们就是这个工具的输出契约：
// 哪天公式改了，这个脚本会红，而不是安静地继续打印漂亮表格。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeConfig } from '../src/spec.mjs';
import { analyzeWindow, analyzeWindows } from '../src/search.mjs';
import { evaluate, counterDrift } from '../src/verdict.mjs';
import { replay } from '../src/replay.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;

function section(title) {
  console.log('');
  console.log(`── ${title}`);
}
function ok(label, detail) {
  console.log(`  ok    ${label}${detail === undefined ? '' : `  ${detail}`}`);
}
function eq(label, actual, expected) {
  if (actual === expected) {
    ok(label, String(actual));
  } else {
    console.log(`  FAIL  ${label}：期望 ${expected}，实际 ${actual}`);
    failed += 1;
  }
}
function truthy(label, cond, detail) {
  if (cond) ok(label, detail);
  else {
    console.log(`  FAIL  ${label}${detail === undefined ? '' : `  ${detail}`}`);
    failed += 1;
  }
}
function load(name) {
  return normalizeConfig(JSON.parse(readFileSync(join(ROOT, 'examples', name), 'utf8')));
}
function judge(config, opts = {}) {
  const windows = opts.windows ?? [1, 2, 10, 100, 1000, 60000];
  const envelope = config.layers.length === 0 ? [] : analyzeWindows(config.layers, windows, { phases: 256 });
  const preFindings = [];
  for (const layer of config.layers) {
    const d = counterDrift(layer, { phases: 64 });
    if (d) {
      preFindings.push({
        code: 'RL008',
        severity: 'warning',
        title: '近似计数器越过自己的限额',
        layer: d.layer,
        windowMs: d.windowMs,
        message: `层 ${d.layer} 越过限额`,
        witness: d.witness,
      });
    }
  }
  return evaluate(config, envelope, { tolerance: 0.05, failOn: 'warning', preFindings, ...opts });
}

console.log('ratelimitproof demo —— 八个场景，每个都断言到具体的数');

// ── 1. 单层固定窗口的 2 倍突发 ────────────────────────────────────
section('1. 单层固定窗口 60/60000：观察窗口能横跨两个桶');
{
  const config = load('window-burst.json');
  const one = analyzeWindow(config.layers, 1, { phases: 256 });
  const full = analyzeWindow(config.layers, 60000, { phases: 256 });
  eq('1 ms 窗口只落在一个桶里', one.lower, 60);
  eq('60000 ms 窗口横跨两个桶', full.lower, 120);
  eq('两个窗口都被证明（可达 == 上界）', full.tight && one.tight, true);
  const a = judge(config);
  eq('裁决：放大 2 倍触发 RL002', a.findings[0].code, 'RL002');
  eq('裁决：退出码', a.exitCode, 1);
}

// ── 2. 同一叠层，不同窗口由不同层约束 ─────────────────────────────
section('2. 三层栈：约束层随窗口长度切换');
{
  const config = load('edge-stack.json');
  const small = analyzeWindow(config.layers, 100, { phases: 256 });
  const big = analyzeWindow(config.layers, 60000, { phases: 256 });
  eq('100 ms 的约束层', small.binding.join(','), 'burst-log');
  eq('60000 ms 的约束层', big.binding.join(','), 'edge-counter');
  eq('100 ms 可达', small.lower, 10);
  eq('60000 ms 可达', big.lower, 120);
  const a = judge(config);
  truthy('从未成为约束的层被点出来', a.findings.some((f) => f.code === 'RL006'));
}

// ── 3. 栈比宣称更严：上界都够不到意图 ─────────────────────────────
section('3. 令牌桶 0.5/s burst 10 拖住了 60 次/分钟');
{
  const config = load('under-delivery.json');
  const e = analyzeWindow(config.layers, 60000, { phases: 256 });
  eq('60000 ms 的上界', e.upper, 39);
  eq('上界就是可达（这个上界是紧的）', e.lower, 39);
  const a = judge(config);
  truthy('RL003 报"够不到"', a.findings.some((f) => f.code === 'RL003'));
  eq('意图判定', a.intentVerdict, 'under');
}

// ── 4. 近似计数器越过自己的限额 ───────────────────────────────────
section('4. 滑窗计数器 5/1000：它自己会放进 9 次');
{
  const config = load('counter-drift.json');
  const d = counterDrift(config.layers[0], { phases: 64 });
  truthy('漂移检查给出了见证', d !== null);
  eq('自身窗口内可达', d.admitted, 9);
  eq('它自己的 limit', d.limit, 5);
  const e = analyzeWindow(config.layers, 1000, { phases: 256 });
  eq('闭式上界只是天花板（2*limit-1）', e.upper, 9);
  truthy('上界恰好被见证打满', e.tight);
}

// ── 5. 证据不足 → 退出码 3 ────────────────────────────────────────
section('5. 意图落进区间：两个方向都没坐实');
{
  const config = load('unresolved.json');
  const a = judge(config, { failOn: 'error', windows: [1, 2, 10, 100, 1000] });
  eq('意图判定', a.intentVerdict, 'unresolved');
  eq('退出码（--fail-on error 下）', a.exitCode, 3);
  const entry = a.envelope.find((e) => e.W === 100);
  eq('100 ms 可达', entry.lower, 5);
  eq('100 ms 上界', entry.upper, 9);
}

// ── 6. 空输入不是通过 ─────────────────────────────────────────────
section('6. 空栈：真空通过要退 1，不是 0');
{
  const config = load('empty.json');
  const a = judge(config);
  eq('只有一条发现', a.findings.length, 1);
  eq('发现编号', a.findings[0].code, 'RL009');
  eq('退出码', a.exitCode, 1);
  eq('包络判定', a.envelopeVerdict, 'EMPTY');
}

// ── 7. 见证由独立实现复放 ─────────────────────────────────────────
section('7. 见证交给另一套实现复放');
{
  const config = load('window-burst.json');
  const e = analyzeWindow(config.layers, 60000, { phases: 256 });
  const r = replay(config.layers, e.witness.times);
  eq('见证长度', e.witness.times.length, 120);
  eq('复放通过数', r.admitted, 120);
  eq('复放拒绝数', r.decisions.filter((d) => !d.admitted).length, 0);

  // 反向：把见证塞成 121 个（多一个同一瞬间的请求），独立实现必须拒。
  const tooMany = [...e.witness.times, e.witness.times[0]];
  const bad = replay(config.layers, tooMany);
  eq('多塞一个就有一票否决', bad.admitted, 120);
  truthy('拒绝方被归因到具体的层', bad.decisions.some((d) => !d.admitted && d.rejectedBy.length > 0));
}

// ── 8. 支配：解析可证，不是抽样 ───────────────────────────────────
section('8. 同窗口下 limit 120 的层被 limit 60 的层完全支配');
{
  const config = load('dominated.json');
  const a = judge(config);
  const f = a.findings.find((x) => x.code === 'RL005');
  truthy('RL005 触发', Boolean(f));
  truthy('理由里带的是真的那两个数', /limit 60<=120/.test(f.message), f.message.slice(0, 40));
}

console.log('');
if (failed === 0) {
  console.log('八个场景全部通过：包络、归因、弃权、复放、支配都对上了');
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  console.log(`${failed} 处断言失败`);
  console.log('退出码 1');
  process.exitCode = 1;
}
