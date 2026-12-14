#!/usr/bin/env node
// 规则表 ↔ 发射点 ↔ 见证 的双向对账。
//
// 一个"声明了但永远不会出现"的规则比没有规则更糟：读者会以为它在守着什么。
// 所以这里不查文档，只查三件可执行的事实：
//   1. 规则表里的每个编号，在 src/ 里真的有一个 push('RLxxx') 发射点；
//   2. src/ 里出现的每个 RLxxx，都在规则表里（没有幽灵编号）；
//   3. 每条规则声明的见证，真的能让它触发（跑夹具、读 findings）。

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { RULES } from '../src/rules.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const checks = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    checks.push({ name, ok: false, detail: err.message });
  }
}

const allSrcFiles = readdirSync(SRC).filter((f) => f.endsWith('.mjs'));
const srcFiles = allSrcFiles.filter((f) => f !== 'index.mjs');
const srcText = new Map(allSrcFiles.map((f) => [f, readFileSync(join(SRC, f), 'utf8')]));
const emitText = [...srcText.entries()]
  .filter(([f]) => f !== 'rules.mjs')
  .map(([, t]) => t)
  .join('\n');

// ── 1. 编号唯一且连续 ─────────────────────────────────────────────
await check('规则编号唯一且连续（RL001..RL0NN）', () => {
  const codes = RULES.map((r) => r.code);
  assert(new Set(codes).size === codes.length, '有重复编号');
  const sorted = [...codes].sort();
  sorted.forEach((c, i) => {
    const want = `RL${String(i + 1).padStart(3, '0')}`;
    assert(c === want, `编号不连续：期望 ${want}，实际 ${c}`);
  });
  return `${RULES.length} 条`;
});

// ── 2. 每条规则都有发射点 ─────────────────────────────────────────
await check('每条规则在 src/ 里有发射点', () => {
  const missing = RULES.filter((r) => !emitText.includes(`'${r.code}'`)).map((r) => r.code);
  assert(missing.length === 0, `没有发射点：${missing.join(',')}`);
  return `${RULES.length}/${RULES.length}`;
});

// ── 3. 没有幽灵编号 ───────────────────────────────────────────────
await check('src/ 里没有规则表之外的编号', () => {
  const known = new Set(RULES.map((r) => r.code));
  const found = new Set(emitText.match(/RL\d{3}/g) ?? []);
  const ghosts = [...found].filter((c) => !known.has(c));
  assert(ghosts.length === 0, `幽灵编号：${ghosts.join(',')}`);
  return `${found.size} 个编号全部有定义`;
});

// ── 4. 每条规则的标题与级别可渲染 ─────────────────────────────────
await check('每条规则的级别都能被渲染层翻译', () => {
  const report = srcText.get('report.mjs');
  const labels = { error: '错误', warning: '警告', info: '提示' };
  for (const r of RULES) {
    assert(labels[r.severity], `${r.code} 级别 ${r.severity} 没有标签`);
    assert(report.includes(`${r.severity}: '${labels[r.severity]}'`), `report.mjs 缺 ${r.severity} 的标签`);
    assert(r.title.trim() !== '', `${r.code} 标题为空`);
  }
  const titles = RULES.map((r) => r.title);
  assert(new Set(titles).size === titles.length, '有重复标题');
  return `${RULES.length} 条`;
});

// ── 5. 夹具见证文件存在 ───────────────────────────────────────────
const fixtureRules = RULES.filter((r) => r.witness.kind === 'fixture');
await check('夹具见证文件都存在', () => {
  const missing = fixtureRules.filter((r) => !existsSync(join(ROOT, r.witness.file))).map((r) => r.witness.file);
  assert(missing.length === 0, `缺文件：${missing.join(', ')}`);
  return `${fixtureRules.length} 个夹具`;
});

// ── 6. 跑每个夹具，断言该规则真的出现在 findings 里 ───────────────
await check('每条夹具见证都真的让对应规则触发', () => {
  const bad = [];
  for (const r of fixtureRules) {
    const p = spawnSync(
      process.execPath,
      [join(ROOT, 'bin/ratelimitproof.mjs'), 'analyze', join(ROOT, r.witness.file), '--format', 'json'],
      { encoding: 'utf8' },
    );
    let parsed;
    try {
      parsed = JSON.parse(p.stdout);
    } catch {
      bad.push(`${r.code}: 输出不是 JSON（${p.stderr.trim().slice(0, 60)}）`);
      continue;
    }
    const codes = new Set(parsed.findings.map((f) => f.code));
    if (!codes.has(r.code)) bad.push(`${r.code}: 夹具没触发它，实际 [${[...codes].join(',')}]`);
  }
  assert(bad.length === 0, bad.join('；'));
  return `${fixtureRules.length}/${fixtureRules.length}`;
});

// ── 7. 变异见证必须真的写在 mutate.mjs 里 ─────────────────────────
await check('变异见证在 scripts/mutate.mjs 里存在', () => {
  const mutations = RULES.filter((r) => r.witness.kind === 'mutation');
  const mutate = readFileSync(join(ROOT, 'scripts/mutate.mjs'), 'utf8');
  for (const r of mutations) {
    assert(mutate.includes(`id: '${r.witness.id}'`), `${r.code} 的变异 ${r.witness.id} 不在 mutate.mjs 里`);
  }
  return `${mutations.length} 条只靠变异触发（${mutations.map((r) => r.witness.id).join(',')}）`;
});

// ── 8. rules 命令把每一条都打印出来 ───────────────────────────────
await check('rules 命令输出覆盖每一条规则', () => {
  const p = spawnSync(process.execPath, [join(ROOT, 'bin/ratelimitproof.mjs'), 'rules'], { encoding: 'utf8' });
  assert(p.status === 0, `rules 退出码 ${p.status}`);
  for (const r of RULES) assert(p.stdout.includes(r.code), `输出里没有 ${r.code}`);
  const rows = p.stdout.split('\n').filter((l) => /^RL\d{3}/.test(l));
  assert(rows.length === RULES.length, `打印了 ${rows.length} 行，规则表有 ${RULES.length} 条`);
  return `${rows.length} 行`;
});

// ── 9. API 契约面：index.mjs 的每个名字真的从那个模块导出 ─────────
await check('index.mjs 的每个名字都能从对应模块导入', async () => {
  const index = srcText.get('index.mjs');
  const re = /export \{([^}]+)\} from '\.\/([^']+)';/g;
  const declared = [];
  let m;
  while ((m = re.exec(index)) !== null) {
    const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    for (const n of names) declared.push({ name: n, file: m[2] });
  }
  assert(declared.length > 0, 'index.mjs 里没有 export 行');
  const modules = new Map();
  for (const { file } of declared) {
    if (modules.has(file)) continue;
    modules.set(file, await import(pathToFileURL(join(SRC, file)).href));
  }
  const missing = declared.filter(({ name, file }) => !(name in modules.get(file)));
  assert(missing.length === 0, `模块里没有这些名字：${missing.map((x) => `${x.file}#${x.name}`).join(', ')}`);
  return `${declared.length} 个名字 / ${modules.size} 个模块`;
});

// ── 10. 没有孤儿模块（新模块必须进 index） ────────────────────────
await check('src/ 下每个模块都被 index.mjs 引用', () => {
  const index = srcText.get('index.mjs');
  const orphans = srcFiles.filter((f) => !index.includes(`'./${f}'`));
  assert(orphans.length === 0, `没有进 index.mjs：${orphans.join(', ')}`);
  return `${srcFiles.length} 个模块`;
});

const widthOf = (s) => [...s].reduce((n, ch) => n + (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
let width = 0;
for (const c of checks) width = Math.max(width, widthOf(c.name));
const pad = (s) => s + ' '.repeat(Math.max(0, width - widthOf(s)));

console.log('规则同步对账');
console.log('-'.repeat(width + 34));
for (const c of checks) {
  console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${pad(c.name)}  ${c.detail}`);
}
const failed = checks.filter((c) => !c.ok);
console.log('');
if (failed.length === 0) {
  console.log(`${checks.length} 项对账全部通过 —— 规则表、发射点、见证三者一致`);
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  console.log(`${failed.length} 项失败：`);
  for (const f of failed) console.log(`  ${f.name}: ${f.detail}`);
  console.log('退出码 1');
  process.exitCode = 1;
}
