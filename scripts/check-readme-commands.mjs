#!/usr/bin/env node
// README 里的每条命令都实跑，输出逐字节比对。
//
// 为什么必须逐字节：手抄的示例"看起来对"是常态，而示例里的一个错数字比没有示例更糟 ——
// 读者会照着它做容量规划。所以这里不允许模糊匹配，也不允许"输出非空即通过"。
//
// 另有一条自引用闸：README 里不能出现 `npm run check:readme` 的命令块。
// 那会让这个脚本调用自己，无限递归（踩过一次，跑满 2 分 12 秒）。

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const README = join(ROOT, 'README.md');
const md = readFileSync(README, 'utf8');

// ── 解析 console 块 ───────────────────────────────────────────────
const blocks = [];
const fence = /^```console[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
let m;
while ((m = fence.exec(md)) !== null) {
  const lines = m[1].replace(/\n$/, '').split('\n');
  blocks.push({ first: lines[0], body: lines.slice(1).join('\n'), index: blocks.length + 1 });
}

const problems = [];
const results = [];

if (blocks.length < 5) {
  problems.push(`只找到 ${blocks.length} 个 console 块：少于 5 个就说明文档里的示例被删了，这项检查会真空通过`);
}

for (const b of blocks) {
  if (!b.first.startsWith('$ ')) {
    problems.push(`第 ${b.index} 个 console 块第一行不是 "$ 命令"：${b.first}`);
    continue;
  }
  const command = b.first.slice(2).trim();
  if (command.includes('check:readme')) {
    problems.push(`第 ${b.index} 个块在文档里调用 check:readme —— 会无限递归，禁止`);
    continue;
  }
  const args = tokenize(command);
  if (args[0] !== 'node') {
    problems.push(`第 ${b.index} 个块的命令不是 node 开头，无法脱离 shell 复跑：${command}`);
    continue;
  }
  const rest = args.slice(1);
  const r = spawnSync(process.execPath, rest, { cwd: ROOT, encoding: 'utf8' });
  const actual = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\n+$/, '');
  const expected = b.body.replace(/\n+$/, '');
  const same = actual === expected;

  // 屏幕上的退出码必须与进程真的返回的码一致：找不到那一行本身就是问题。
  // 只看最后一行：规则表的"触发条件"列里也会出现"退出码 3"这种字样，全局匹配会抓错。
  const lastLine = actual.split('\n').pop() ?? '';
  const printed = /退出码 (\d+)/.exec(lastLine);
  let codeOk = true;
  let codeNote = '';
  if (printed) {
    codeOk = Number(printed[1]) === r.status;
    codeNote = `打印 ${printed[1]} / 实际 ${r.status}`;
  } else if (r.status !== 0) {
    codeOk = false;
    codeNote = `输出里没有"退出码"行，但进程返回 ${r.status}`;
  }

  results.push({ index: b.index, command, same, codeOk, codeNote, actual, expected });
  if (!same) problems.push(`第 ${b.index} 个块的输出与文档不一致：${command}`);
  if (!codeOk) problems.push(`第 ${b.index} 个块的退出码对不上：${codeNote}`);
}

function tokenize(s) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (cur !== '') {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}

// ── 报告 ──────────────────────────────────────────────────────────
console.log('README 命令实跑');
console.log('-'.repeat(72));
for (const r of results) {
  const flag = r.same && r.codeOk ? 'ok  ' : 'FAIL';
  console.log(`${flag}  [${r.index}] ${r.command}`);
  if (!r.same) {
    console.log('      输出不一致：');
    const a = r.actual.split('\n');
    const e = r.expected.split('\n');
    const n = Math.max(a.length, e.length);
    for (let i = 0; i < n; i += 1) {
      if (a[i] !== e[i]) {
        console.log(`      第 ${i + 1} 行`);
        console.log(`        文档: ${JSON.stringify(e[i] ?? '<缺行>')}`);
        console.log(`        实际: ${JSON.stringify(a[i] ?? '<缺行>')}`);
        break;
      }
    }
  }
  if (!r.same || !r.codeOk) continue;
  if (r.codeNote) console.log(`      ${r.codeNote}`);
}
console.log('');
if (problems.length === 0) {
  console.log(`${results.length} 条命令全部实跑通过，输出逐字节一致`);
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  console.log(`${problems.length} 个问题：`);
  for (const p of problems) console.log(`  ${p}`);
  console.log('退出码 1');
  process.exitCode = 1;
}
