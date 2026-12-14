import { padTo, padStartTo, displayWidth } from './text.mjs';
import { RULES } from './rules.mjs';

const SEVERITY_LABEL = { error: '错误', warning: '警告', info: '提示' };
const VERDICT_LABEL = {
  over: '放大',
  under: '偏严',
  within: '相符',
  unresolved: '无法判定',
  absent: '未声明',
};
const ENVELOPE_LABEL = {
  TIGHT: '全部窗口双向相等（精确）',
  INTERVAL: '存在窗口只有区间 [可达, 上界]',
  EMPTY: '无可判定层',
};

function table(rows, headers, numeric) {
  const cols = headers.length;
  const width = [];
  for (let i = 0; i < cols; i += 1) {
    let w = displayWidth(headers[i]);
    for (const r of rows) w = Math.max(w, displayWidth(r[i]));
    width.push(w);
  }
  const line = (cells) =>
    cells
      .map((c, i) => (numeric[i] ? padStartTo(c, width[i]) : padTo(c, width[i])))
      .join('  ')
      .replace(/[ ]+$/, '');
  const sep = headers.map((h, i) => '-'.repeat(width[i]));
  return [line(headers), line(sep), ...rows.map(line)].join('\n');
}

export function renderEnvelope(envelope) {
  const rows = envelope.map((e) => [String(e.W), String(e.upper), String(e.lower), e.tight ? '是' : '否', e.binding.join(',')]);
  return table(rows, ['窗口(ms)', '上界', '可达', '紧致', '约束层'], [true, true, true, false, false]);
}

export function renderText(analysis) {
  const { config, envelope, findings, exitCode, exitReason, envelopeVerdict, intentVerdict, tolerance } = analysis;
  const out = [];
  out.push(`限流栈 ${config.name}：${config.layers.length} 层`);
  if (config.intent) {
    out.push(`意图：${config.intent.limit} 次 / ${config.intent.windowMs} ms（容差 ${Math.round(tolerance * 100)}%）`);
  } else {
    out.push('意图：未声明（跳过意图判定，只输出包络）');
  }
  out.push('');
  if (envelope.length > 0) {
    out.push(renderEnvelope(envelope));
    out.push('');
  }
  out.push(`意图判定：${VERDICT_LABEL[intentVerdict]}`);
  out.push(`包络判定：${ENVELOPE_LABEL[envelopeVerdict]}`);
  out.push('');
  if (findings.length === 0) {
    out.push('发现 0 项：没有规则被触发');
  } else {
    out.push(`发现 ${findings.length} 项：`);
    for (const f of findings) {
      out.push(`${f.code} [${SEVERITY_LABEL[f.severity]}] ${f.title}`);
      out.push(`      ${f.message}`);
      if (f.witness && f.witness.times) {
        out.push(`      见证：起点 ${f.witness.start}，${f.witness.times.length} 个时间戳（verify 可复放）`);
      }
    }
  }
  out.push('');
  out.push(`退出码 ${exitCode} —— ${exitReason}`);
  return out.join('\n');
}

export function renderJson(analysis) {
  const { config, envelope, findings, exitCode, exitReason, envelopeVerdict, intentVerdict, tolerance, failOn } = analysis;
  return JSON.stringify(
    {
      config: { name: config.name, layers: config.layers, intent: config.intent },
      tolerance,
      failOn,
      envelope: envelope.map((e) => ({
        windowMs: e.W,
        upper: e.upper,
        achievable: e.lower,
        tight: e.tight,
        boundKind: e.boundKind,
        binding: e.binding,
        phases: e.phases,
        partial: e.partial,
        witness: e.witness,
      })),
      envelopeVerdict,
      intentVerdict,
      findings,
      exitCode,
      exitReason,
    },
    null,
    2,
  );
}

export function renderRules() {
  const rows = RULES.map((r) => [r.code, SEVERITY_LABEL[r.severity], r.title, r.when]);
  return table(rows, ['规则', '级别', '标题', '触发条件'], [false, false, false, false]);
}

export function renderVerify(result) {
  const out = [];
  const where = result.windowMs ? `窗口 ${result.windowMs} ms、起点 ${result.start}：` : '';
  out.push(`${where}复放 ${result.total} 个时间戳，通过 ${result.admitted}，被拒 ${result.total - result.admitted}`);
  if (result.total === result.admitted) {
    out.push('见证成立：每个时间戳都被所有层放行，可达次数是真的');
    out.push('退出码 0 —— 见证复放全部通过');
  } else {
    const first = result.decisions.find((d) => !d.admitted);
    out.push(`见证不成立：第一个被拒的时间戳 ${first.t}，拒绝方 ${first.rejectedBy.join(',')}`);
    out.push('退出码 1 —— 见证复放出现拒绝，说明生成的调度不是可达的');
  }
  return out.join('\n');
}
