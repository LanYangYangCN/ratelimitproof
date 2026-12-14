#!/usr/bin/env node
// 变异测试：把源码改坏，看测试会不会红，而且红在**预期那一行**。
//
// 三条硬约束（都是踩过的坑）：
//   1. 先断言基线全绿 —— 基线本来就红的话，后面每个变异都"被抓"，等于什么都没测；
//   2. 变异必须真的被应用（find 恰好出现一次），应用失败要报"没变异成"，不能静默跳过；
//   3. 会改写源码，所以必须加互斥锁 + 启动快照 + 退出时逐字节比对。
//      finally 不够：进程被 Ctrl-C 或者抛在 finally 之前，源码就留在改坏的状态里。

import { readFileSync, writeFileSync, readdirSync, existsSync, unlinkSync, openSync, closeSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const LOCK = join(ROOT, '.mutate.lock');
const NODE = process.execPath;

const MUTATIONS = [
  {
    id: 'M01',
    file: 'src/bounds.mjs',
    what: '令牌桶上界去掉"剩余跨度里补的 token"',
    find: '      const extra = Math.floor((layer.rateMicro * (W - 1)) / 1000000);\n      return { value: layer.burst + extra, kind: \'exact\' };',
    replace: '      return { value: layer.burst, kind: \'exact\' };',
    test: 'test/bounds.test.mjs',
    expect: /token bucket 的闭式/,
  },
  {
    id: 'M02',
    file: 'src/bounds.mjs',
    what: '固定窗口跨桶数少算一个瞬间',
    find: '      const touched = Math.floor((W + layer.windowMs - 2) / layer.windowMs) + 1;',
    replace: '      const touched = Math.floor((W + layer.windowMs - 1) / layer.windowMs) + 1;',
    test: 'test/bounds.test.mjs',
    expect: /fixed window 的闭式/,
  },
  {
    id: 'M03',
    file: 'src/bounds.mjs',
    what: '滑窗计数器单瞬间也按 2*limit-1 算',
    find: '      if (W === 1) return { value: layer.limit, kind: \'ceiling\' };',
    replace: '      if (W === 1) return { value: 2 * layer.limit - 1, kind: \'ceiling\' };',
    test: 'test/bounds.test.mjs',
    expect: /滑动窗口计数器：单瞬间/,
  },
  {
    id: 'M04',
    file: 'src/layers.mjs',
    what: '令牌桶 nextPossible 晚返回 1ms（会丢掉可达请求）',
    find: '    return t + ceilDiv(deficit, this.rateMicro);',
    replace: '    return t + ceilDiv(deficit, this.rateMicro) + 1;',
    test: 'test/layers.test.mjs',
    expect: /nextPossible 返回的是下界/,
  },
  {
    id: 'M05',
    file: 'src/layers.mjs',
    what: '固定窗口 nextPossible 晚返回 1ms',
    find: '    return (b + 1) * this.windowMs;',
    replace: '    return (b + 1) * this.windowMs + 1;',
    test: 'test/layers.test.mjs',
    expect: /nextPossible 返回的是下界/,
  },
  {
    id: 'M06',
    file: 'src/layers.mjs',
    what: '滑窗计数器跨过空桶时把 prev 也算上',
    find: '      this.prev = b === this.bucket + 1 ? this.cur : 0;',
    replace: '      this.prev = this.cur;',
    test: 'test/replay.test.mjs',
    expect: /两条独立实现在 400 组随机调度上逐个请求一致（滑窗计数器/,
  },
  {
    id: 'M07',
    file: 'src/layers.mjs',
    what: '滑窗计数器放行判据少一个 windowMs（多放一次）',
    find: '    return num + this.windowMs <= this.limit * this.windowMs;',
    replace: '    return num < this.limit * this.windowMs;',
    test: 'test/replay.test.mjs',
    expect: /两条独立实现在 400 组随机调度上逐个请求一致（滑窗计数器/,
  },
  {
    id: 'M08',
    file: 'src/search.mjs',
    what: '相位候选改回分组拼接（成对和会把周期边界挤出去）',
    find: '  const seen = new Set([0]);\n  const ordered = [0];\n  let round = 0;\n  while (ordered.length < budget) {\n    let added = false;\n    for (const g of groups) {\n      if (round >= g.length) continue;\n      const v = g[round];\n      if (!seen.has(v) && Number.isSafeInteger(v) && v >= 0) {\n        seen.add(v);\n        ordered.push(v);\n        added = true;\n        if (ordered.length >= budget) break;\n      }\n    }\n    if (!added && round > 512) break;\n    round += 1;\n  }',
    replace: '  const seen = new Set([0]);\n  const ordered = [0];\n  for (const g of groups) {\n    for (const v of g) {\n      if (ordered.length >= budget) break;\n      if (!seen.has(v) && Number.isSafeInteger(v) && v >= 0) {\n        seen.add(v);\n        ordered.push(v);\n      }\n    }\n  }',
    test: 'test/search.test.mjs',
    expect: /相位枚举在 LCM 很大时优先给桶边界/,
  },
  {
    id: 'M09',
    file: 'src/search.mjs',
    what: '步数预算缩到 5（RL010 的唯一见证）',
    find: 'const DEFAULT_MAX_STEPS = 400000;',
    replace: 'const DEFAULT_MAX_STEPS = 5;',
    test: 'test/search.test.mjs',
    expect: /步数预算用尽时标记 partial/,
  },
  {
    id: 'M10',
    file: 'src/verdict.mjs',
    what: 'RL004 不再算弃权（退出码 3 消失）',
    find: "const ABSTAIN_CODES = new Set(['RL004', 'RL010']);",
    replace: "const ABSTAIN_CODES = new Set(['RL010']);",
    test: 'test/verdict.test.mjs',
    expect: /RL004 让意图落进区间时退 3/,
  },
  {
    id: 'M11',
    file: 'src/verdict.mjs',
    what: 'RL007 把已紧致的窗口也说成"只有天花板"',
    find: "  const ceilingWindows = envelope.filter((e) => e.boundKind === 'ceiling' && !e.tight).map((e) => e.W);",
    replace: "  const ceilingWindows = envelope.filter((e) => e.boundKind === 'ceiling').map((e) => e.W);",
    test: 'test/verdict.test.mjs',
    expect: /RL007 不把已经紧致的窗口/,
  },
  {
    id: 'M12',
    file: 'src/search.mjs',
    what: '去掉空栈守卫（空输入会跑满步数预算）',
    find: '  // An empty stack admits everything, forever: without this guard the loop below\n  // would happily spend the whole step budget and return 400k fake timestamps.\n  if (layerSpecs.length === 0) return { count: 0, times: [], partial: false, steps: 0 };\n',
    replace: '',
    test: 'test/search.test.mjs',
    expect: /空栈不产生任何可达请求/,
  },
  {
    id: 'M13',
    file: 'src/spec.mjs',
    what: '未知字段不再被拒绝（拼错的字段被静默丢弃）',
    find: '    if (!allowed.has(k)) {',
    replace: '    if (false) {',
    test: 'test/spec.test.mjs',
    expect: /未知字段被拒绝/,
  },
  {
    id: 'M14',
    file: 'src/text.mjs',
    what: 'displayWidth 退回 s.length（中文表格列会歪）',
    find: 'export function displayWidth(s) {',
    replace: 'export function displayWidth(s) {\n  return s.length;',
    test: 'test/units.test.mjs',
    expect: /displayWidth 把 CJK 记成两列/,
  },
];

// ── 互斥锁 ────────────────────────────────────────────────────────
function takeLock() {
  if (existsSync(LOCK)) {
    const other = readFileSync(LOCK, 'utf8').trim();
    console.error(`另一个 mutate 正在跑（锁里写着 pid ${other}）。`);
    console.error(`确认没有别的进程后删掉 ${LOCK} 再重试。`);
    process.exit(1);
  }
  const fd = openSync(LOCK, 'wx');
  writeSync(fd, String(process.pid));
  closeSync(fd);
}
function dropLock() {
  try {
    if (existsSync(LOCK) && readFileSync(LOCK, 'utf8').trim() === String(process.pid)) unlinkSync(LOCK);
  } catch {
    /* 退出路径上不抛 */
  }
}

// ── 快照 ──────────────────────────────────────────────────────────
const FILES = readdirSync(SRC).filter((f) => f.endsWith('.mjs')).map((f) => join(SRC, f));
const SNAPSHOT = new Map(FILES.map((f) => [f, readFileSync(f, 'utf8')]));
function restoreAll() {
  for (const [f, text] of SNAPSHOT) writeFileSync(f, text);
}
function verifyRestored() {
  const dirty = FILES.filter((f) => readFileSync(f, 'utf8') !== SNAPSHOT.get(f));
  return dirty;
}

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;

function runTests(files) {
  return spawnSync(NODE, ['--test', ...files], { cwd: ROOT, encoding: 'utf8', env });
}

function counts(out) {
  const pass = /# pass (\d+)/.exec(out);
  const fail = /# fail (\d+)/.exec(out);
  return { pass: pass ? Number(pass[1]) : -1, fail: fail ? Number(fail[1]) : -1 };
}

takeLock();
let exitCode = 0;
try {
  // ── 基线 ────────────────────────────────────────────────────────
  const testFiles = readdirSync(join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => join('test', f));
  const base = runTests(testFiles);
  const bc = counts(base.stdout + base.stderr);
  if (base.status !== 0 || bc.fail !== 0 || bc.pass < 1) {
    console.log(`基线不是全绿：退出码 ${base.status}，pass ${bc.pass}，fail ${bc.fail}`);
    console.log('变异测试没有意义，先修基线。');
    exitCode = 1;
    throw new Error('baseline');
  }

  console.log('变异测试');
  console.log(`基线：${bc.pass} 个用例全绿（${testFiles.length} 个测试文件）`);
  console.log('');

  const rows = [];
  for (const m of MUTATIONS) {
    const path = join(ROOT, m.file);
    const original = SNAPSHOT.get(path);
    if (original === undefined) {
      rows.push({ ...m, ok: false, note: '文件不在快照里' });
      continue;
    }
    const hits = original.split(m.find).length - 1;
    if (hits !== 1) {
      rows.push({ ...m, ok: false, note: `变异锚点出现 ${hits} 次（要求恰好 1 次）` });
      continue;
    }
    let row;
    try {
      writeFileSync(path, original.replace(m.find, m.replace));
      const r = runTests([join(ROOT, m.test)]);
      const out = r.stdout + r.stderr;
      const c = counts(out);
      const red = r.status !== 0 && c.fail >= 1;
      const matched = m.expect.test(out);
      row = {
        ...m,
        ok: red && matched,
        note: !red ? '存活（测试没红）' : !matched ? '红了，但不在预期那一行' : `${c.fail} 个用例红`,
      };
    } finally {
      writeFileSync(path, original);
    }
    rows.push(row);
  }

  for (const r of rows) {
    const flag = r.ok ? 'ok  ' : 'FAIL';
    console.log(`${flag}  ${r.id}  ${r.file.padEnd(16)}  ${r.what}`);
    if (!r.ok) console.log(`        ${r.note}`);
  }

  const survived = rows.filter((r) => !r.ok);
  console.log('');
  if (survived.length === 0) {
    console.log(`${rows.length} 个变异全部被抓住，且都红在预期的那一行`);
    console.log('退出码 0');
  } else {
    console.log(`${survived.length}/${rows.length} 个变异没有被抓住：${survived.map((r) => r.id).join(', ')}`);
    console.log('退出码 1');
    exitCode = 1;
  }
} catch (err) {
  if (err.message !== 'baseline') throw err;
} finally {
  restoreAll();
  const dirty = verifyRestored();
  if (dirty.length > 0) {
    console.error(`源码没有恢复干净：${dirty.join(', ')}`);
    exitCode = 1;
  }
  dropLock();
  process.exitCode = exitCode;
}
