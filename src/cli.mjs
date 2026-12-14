import { readFileSync } from 'node:fs';
import { normalizeConfig, parseWindows, defaultWindows, SpecError } from './spec.mjs';
import { analyzeWindows } from './search.mjs';
import { evaluate, counterDrift } from './verdict.mjs';
import { replay } from './replay.mjs';
import { renderText, renderJson, renderEnvelope, renderRules, renderVerify } from './report.mjs';
import { RULES } from './rules.mjs';

const FLAGS = {
  analyze: ['format', 'windows', 'tolerance', 'phases', 'fail-on'],
  envelope: ['format', 'windows', 'phases'],
  verify: ['witness', 'window'],
  rules: ['format'],
};

export function run(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === undefined || cmd === '--help' || cmd === '-h') return { code: 0, output: usage() };
    if (!FLAGS[cmd]) {
      return { code: 2, output: `用法错误（SPEC_USAGE）：未知命令 ${cmd}\n\n${usage()}\n退出码 2 —— 命令不存在` };
    }
    const { positional, flags } = parseArgs(rest, FLAGS[cmd]);
    if (cmd === 'analyze') return cmdAnalyze(positional, flags);
    if (cmd === 'envelope') return cmdEnvelope(positional, flags);
    if (cmd === 'verify') return cmdVerify(positional, flags);
    return cmdRules(flags);
  } catch (err) {
    if (err instanceof SpecError) {
      const at = err.path ? ` @ ${err.path}` : '';
      return { code: 2, output: `用法错误（${err.code}）：${err.message}${at}\n退出码 2 —— 配置或参数不合法` };
    }
    throw err;
  }
}

function usage() {
  return [
    '用法：ratelimitproof <命令> [参数]',
    '',
    '命令：',
    '  analyze <config.json>   判定限流栈：包络表 + 规则发现 + 退出码',
    '  envelope <config.json>  只输出包络表（描述型，恒退出 0）',
    '  verify <config.json> --witness <file>  用独立实现复放一份见证调度',
    '  rules                   列出规则表',
    '',
    'analyze 参数：--format text|json  --windows 1,2,1000  --tolerance 0.05  --phases 256  --fail-on warning|error|never',
    'envelope 参数：--format text|json  --windows 1,2,1000  --phases 256',
  ].join('\n');
}

function parseArgs(argv, allowed) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (!allowed.includes(name)) {
        throw new SpecError('SPEC_FLAG', `未知参数 --${name}`, `--${name}`);
      }
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) {
        throw new SpecError('SPEC_FLAG_VALUE', `参数 --${name} 缺少取值`, `--${name}`);
      }
      flags[name] = v;
      i += 1;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function loadConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new SpecError('SPEC_IO', `读不到配置文件 ${path}`, path);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new SpecError('SPEC_JSON', `配置不是合法 JSON：${e.message}`, path);
  }
  return normalizeConfig(raw);
}

function parseTolerance(text) {
  const v = Number(text);
  if (!Number.isFinite(v) || v < 0 || v >= 1) {
    throw new SpecError('SPEC_TOLERANCE', '--tolerance 必须是 [0,1) 的小数', 'tolerance');
  }
  return v;
}

function parsePhases(text) {
  if (!/^[0-9]+$/.test(text)) throw new SpecError('SPEC_PHASES', '--phases 必须是正整数', 'phases');
  const n = Number(text);
  if (n < 1 || n > 4096) throw new SpecError('SPEC_PHASES', '--phases 必须在 1..4096', 'phases');
  return n;
}

function ladder(config, flags) {
  const windows = flags.windows ? parseWindows(flags.windows) : defaultWindows(config);
  if (config.intent && !windows.includes(config.intent.windowMs)) {
    windows.push(config.intent.windowMs);
    windows.sort((a, b) => a - b);
  }
  return windows;
}

function cmdAnalyze(positional, flags) {
  if (positional.length !== 1) throw new SpecError('SPEC_USAGE', 'analyze 需要正好一个配置文件路径');
  const config = loadConfig(positional[0]);
  const windows = ladder(config, flags);
  const phases = flags.phases ? parsePhases(flags.phases) : 256;
  const tolerance = flags.tolerance ? parseTolerance(flags.tolerance) : 0.05;
  const failOn = flags['fail-on'] ?? 'warning';
  if (!['warning', 'error', 'never'].includes(failOn)) {
    throw new SpecError('SPEC_FAILON', '--fail-on 必须是 warning / error / never', 'fail-on');
  }

  const envelope = config.layers.length > 0 ? analyzeWindows(config.layers, windows, { phases }) : [];
  const drift = [];
  for (const layer of config.layers) {
    const d = counterDrift(layer, { phases });
    if (d) {
      drift.push({
        code: 'RL008',
        severity: 'warning',
        title: '近似计数器越过自己的限额',
        layer: d.layer,
        windowMs: d.windowMs,
        message: `层 ${d.layer}（sliding_window_counter）在自身 ${d.windowMs} ms 窗口内可放入 ${d.admitted} 次，超过它自己的 limit ${d.limit}`,
        witness: d.witness,
      });
    }
  }

  const analysis = evaluate(config, envelope, { tolerance, failOn, preFindings: drift });
  const output = (flags.format ?? 'text') === 'json' ? renderJson(analysis) : renderText(analysis);
  return { code: analysis.exitCode, output };
}

function cmdEnvelope(positional, flags) {
  if (positional.length !== 1) throw new SpecError('SPEC_USAGE', 'envelope 需要正好一个配置文件路径');
  const config = loadConfig(positional[0]);
  if (config.layers.length === 0) {
    return { code: 0, output: '限流栈为空：没有可判定的层\n退出码 0 —— envelope 是描述型命令，空栈在这里只表示没有内容可打印' };
  }
  const windows = ladder(config, flags);
  const phases = flags.phases ? parsePhases(flags.phases) : 256;
  const envelope = analyzeWindows(config.layers, windows, { phases });
  if ((flags.format ?? 'text') === 'json') {
    return { code: 0, output: JSON.stringify({ config: config.name, envelope }, null, 2) };
  }
  return { code: 0, output: `${renderEnvelope(envelope)}\n退出码 0 —— envelope 是描述型命令，不继承判定退出码` };
}

function cmdVerify(positional, flags) {
  if (positional.length !== 1) throw new SpecError('SPEC_USAGE', 'verify 需要一个配置文件路径');
  if (!flags.witness) throw new SpecError('SPEC_USAGE', 'verify 需要 --witness <file>');
  const config = loadConfig(positional[0]);
  let raw;
  try {
    raw = JSON.parse(readFileSync(flags.witness, 'utf8'));
  } catch (e) {
    throw new SpecError('SPEC_JSON', `见证文件读不了或不是 JSON：${e.message}`, flags.witness);
  }
  const wantWindow = flags.window === undefined ? null : Number(flags.window);
  if (wantWindow !== null && (!Number.isSafeInteger(wantWindow) || wantWindow < 1)) {
    throw new SpecError('SPEC_WINDOW_SELECT', '--window 必须是正整数毫秒', 'window');
  }
  const picked = pickWitness(raw, wantWindow);
  if (!picked) {
    throw new SpecError('SPEC_WITNESS', `见证里没有${wantWindow === null ? '' : ` ${wantWindow} ms 窗口的`}合法 times`, flags.witness);
  }
  const result = replay(config.layers, picked.times);
  const text = renderVerify({
    ...result,
    total: picked.times.length,
    windowMs: picked.windowMs,
    start: picked.start,
  });
  return { code: result.admitted === picked.times.length ? 0 : 1, output: text };
}

function pickWitness(raw, wantWindow) {
  if (raw && Array.isArray(raw.times)) {
    const ok = raw.times.every((t) => Number.isSafeInteger(t) && t >= 0);
    return ok ? { times: raw.times, windowMs: raw.windowMs ?? null, start: raw.start ?? null } : null;
  }
  if (!raw || !Array.isArray(raw.envelope)) return null;
  const usable = raw.envelope.filter((e) => e && e.witness && Array.isArray(e.witness.times) && e.witness.times.length > 0);
  if (usable.length === 0) return null;
  let pick;
  if (wantWindow !== null) {
    pick = usable.find((e) => e.windowMs === wantWindow);
    if (!pick) return null;
  } else {
    // Default to the longest window: that is the claim operators quote.
    pick = usable.reduce((best, e) => (e.windowMs > best.windowMs ? e : best), usable[0]);
  }
  const ok = pick.witness.times.every((t) => Number.isSafeInteger(t) && t >= 0);
  return ok ? { times: pick.witness.times, windowMs: pick.windowMs, start: pick.witness.start } : null;
}

function cmdRules(flags) {
  if ((flags.format ?? 'text') === 'json') {
    return { code: 0, output: JSON.stringify({ rules: RULES }, null, 2) };
  }
  return { code: 0, output: `${renderRules()}\n退出码 0 —— rules 是描述型命令` };
}
