import { RULE_BY_CODE, sortFindings } from './rules.mjs';
import { domination } from './bounds.mjs';
import { analyzeWindow } from './search.mjs';

const ABSTAIN_CODES = new Set(['RL004', 'RL010']);

function fmt(x) {
  return Number.isInteger(x) ? String(x) : x.toFixed(3);
}

export function evaluate(config, envelope, opts = {}) {
  const tolerance = opts.tolerance ?? 0.05;
  const failOn = opts.failOn ?? 'warning';
  const findings = [];
  const push = (code, fields) => {
    const rule = RULE_BY_CODE.get(code);
    if (!rule) throw new Error(`unknown rule code: ${code}`);
    findings.push({ code, severity: rule.severity, title: rule.title, ...fields });
  };

  if (config.layers.length === 0) {
    push('RL009', { message: 'layers 为空：没有可判定的限流层，空输入不算通过' });
    // Empty stack means empty envelope, whatever the caller computed: one vacuous
    // row per window would otherwise be summarised as INTERVAL, i.e. "we have numbers".
    return finish(config, [], findings, { tolerance, failOn, intentVerdict: 'absent' });
  }

  // Findings produced by callers that need their own search (RL008 counter drift).
  for (const extra of opts.preFindings ?? []) findings.push(extra);

  let intentVerdict = 'absent';
  if (config.intent) {
    const limit = config.intent.limit;
    const entry = envelope.find((e) => e.W === config.intent.windowMs);
    if (!entry) {
      throw new Error(`intent window ${config.intent.windowMs} missing from the window ladder`);
    }
    const lower = entry.lower;
    const upper = entry.upper;
    const factor = lower / limit;
    if (lower > limit * (1 + tolerance)) {
      intentVerdict = 'over';
      const code = factor > 2 ? 'RL001' : 'RL002';
      push(code, {
        windowMs: entry.W,
        message: `${entry.W} ms 内可达 ${lower} 次，意图 ${limit} 次，放大 ${fmt(factor)}×`,
        layers: entry.binding,
        witness: entry.witness,
      });
    } else if (upper < limit * (1 - tolerance)) {
      intentVerdict = 'under';
      push('RL003', {
        windowMs: entry.W,
        message: `${entry.W} ms 内的上界只有 ${upper} 次，够不到意图 ${limit} 次（差 ${limit - upper} 次）`,
        layers: entry.binding,
        witness: entry.witness,
      });
    } else if (!(lower >= limit * (1 - tolerance) && upper <= limit * (1 + tolerance))) {
      intentVerdict = 'unresolved';
      push('RL004', {
        windowMs: entry.W,
        message: `${entry.W} ms 内可达 ${lower} 次、上界 ${upper} 次，意图 ${limit} 次落在区间内：两个方向都没坐实`,
        layers: entry.binding,
      });
    } else {
      intentVerdict = 'within';
    }
  }

  // Proven domination: a layer that can never be the binding one, for any W.
  const dominated = new Set();
  for (const strict of config.layers) {
    for (const loose of config.layers) {
      if (strict.id === loose.id) continue;
      if (dominated.has(loose.id)) continue;
      const reason = domination(strict, loose);
      if (reason) {
        dominated.add(loose.id);
        push('RL005', {
          layers: [loose.id],
          message: `层 ${loose.id} 被 ${strict.id} 完全支配（${reason}），它永远不会成为约束`,
        });
      }
    }
  }

  // Existential statement, scoped to the queried ladder on purpose.
  const everBinding = new Set();
  for (const e of envelope) for (const id of e.binding) everBinding.add(id);
  for (const layer of config.layers) {
    if (everBinding.has(layer.id) || dominated.has(layer.id)) continue;
    push('RL006', {
      layers: [layer.id],
      message: `层 ${layer.id} 在本次查询的 ${envelope.length} 个窗口上都不是约束（仅对这批窗口成立，不推广到任意窗口）`,
    });
  }

  // A ceiling window that the search already met is not "only a ceiling" any more:
  // the witness turned it into a number. Reporting it would contradict `tight: true`.
  const ceilingWindows = envelope.filter((e) => e.boundKind === 'ceiling' && !e.tight).map((e) => e.W);
  if (ceilingWindows.length > 0) {
    const ids = new Set();
    for (const e of envelope) if (e.boundKind === 'ceiling' && !e.tight) for (const id of e.binding) ids.add(id);
    push('RL007', {
      layers: [...ids].sort(),
      message: `窗口 ${ceilingWindows.join(', ')} ms 的约束层是近似算法，上界只是天花板；精确值需要可达次数与上界相等才算证明`,
    });
  }

  const partialWindows = envelope.filter((e) => e.partial).map((e) => e.W);
  if (partialWindows.length > 0) {
    push('RL010', {
      message: `窗口 ${partialWindows.join(', ')} ms 的搜索预算用尽：可达次数只是下界`,
    });
  }

  return finish(config, envelope, findings, { tolerance, failOn, intentVerdict });
}

function finish(config, envelope, findings, meta) {
  const sorted = sortFindings(findings);
  const firstError = sorted.find((f) => f.severity === 'error');
  const firstWarning = sorted.find((f) => f.severity === 'warning');
  const firstAbstain = sorted.find((f) => ABSTAIN_CODES.has(f.code));

  let exitCode = 0;
  let exitReason = '没有错误级发现，且意图窗口已被判定';
  if (firstError) {
    exitCode = 1;
    exitReason = `由 ${firstError.code}（错误级）决定`;
  } else if (firstWarning && meta.failOn === 'warning') {
    exitCode = 1;
    exitReason = `由 ${firstWarning.code}（警告级，--fail-on warning）决定`;
  } else if (firstAbstain) {
    exitCode = 3;
    exitReason = `由 ${firstAbstain.code} 决定：证据不足，不落进「没问题」`;
  }

  const allTight = envelope.length > 0 && envelope.every((e) => e.tight);
  const envelopeVerdict = envelope.length === 0 ? 'EMPTY' : allTight ? 'TIGHT' : 'INTERVAL';

  return {
    config,
    envelope,
    findings: sorted,
    exitCode,
    exitReason,
    envelopeVerdict,
    intentVerdict: meta.intentVerdict,
    tolerance: meta.tolerance,
    failOn: meta.failOn,
  };
}

// Sliding window counter is the one algorithm whose own contract can be beaten.
// The check is a witness, not a bound: run the layer alone over its own window.
export function counterDrift(layer, opts = {}) {
  if (layer.algorithm !== 'sliding_window_counter') return null;
  const entry = analyzeWindow([layer], layer.windowMs, { ...opts, phases: Math.min(opts.phases ?? 64, 8) });
  if (entry.lower <= layer.limit) return null;
  return {
    layer: layer.id,
    windowMs: layer.windowMs,
    admitted: entry.lower,
    limit: layer.limit,
    witness: entry.witness,
  };
}
