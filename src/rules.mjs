// Every rule must have a witness: a fixture (or a mutation) that really makes it
// fire. scripts/check-rules-sync.mjs runs the fixtures and asserts each one does.
export const RULES = [
  {
    code: 'RL001',
    severity: 'error',
    title: '意图被放大超过 2 倍',
    when: '意图窗口内可达次数 > 意图上限 × (1+容差)，且倍数 > 2',
    witness: { kind: 'fixture', file: 'examples/intent-blowup.json' },
  },
  {
    code: 'RL002',
    severity: 'warning',
    title: '意图被放大（突发容忍的固有部分）',
    when: '倍数在 1+容差 与 2 之间：任何带突发额度的设计都会这样，数字本身是结论',
    witness: { kind: 'fixture', file: 'examples/window-burst.json' },
  },
  {
    code: 'RL003',
    severity: 'warning',
    title: '栈比宣称更严',
    when: '意图窗口的上界 < 意图上限 × (1-容差)：连上界都够不到，用户会提前被 429',
    witness: { kind: 'fixture', file: 'examples/under-delivery.json' },
  },
  {
    code: 'RL004',
    severity: 'info',
    title: '意图窗口无法判定',
    when: '可达次数 ≤ 上限 但上界 ≥ 上限：两个方向都没坐实，退出码 3',
    witness: { kind: 'fixture', file: 'examples/unresolved.json' },
  },
  {
    code: 'RL005',
    severity: 'warning',
    title: '层被完全支配',
    when: '另一层对任意窗口长度都不更松（解析可证，不是抽样）',
    witness: { kind: 'fixture', file: 'examples/dominated.json' },
  },
  {
    code: 'RL006',
    severity: 'info',
    title: '层在查询梯上从未成为约束',
    when: '只对本次查询的窗口集合成立，不推广到任意窗口',
    witness: { kind: 'fixture', file: 'examples/edge-stack.json' },
  },
  {
    code: 'RL007',
    severity: 'info',
    title: '只有保守上界',
    when: '约束层是近似算法且该窗口未达紧致：上界仍然成立，但不声称精确',
    witness: { kind: 'fixture', file: 'examples/approximate.json' },
  },
  {
    code: 'RL008',
    severity: 'warning',
    title: '近似计数器越过自己的限额',
    when: '滑动窗口计数器在自身窗口长度内可放入 limit+ 次，见证可复放',
    witness: { kind: 'fixture', file: 'examples/counter-drift.json' },
  },
  {
    code: 'RL009',
    severity: 'error',
    title: '空栈（真空通过）',
    when: 'layers 为空：没有可判定的对象，空输入不算通过，错误级退出码 1',
    witness: { kind: 'fixture', file: 'examples/empty.json' },
  },
  {
    code: 'RL010',
    severity: 'info',
    title: '搜索预算用尽',
    when: '该窗口的步数超过上限，可达次数只是下界，退出码 3',
    witness: { kind: 'mutation', id: 'M09' },
  },
];

export const RULE_BY_CODE = new Map(RULES.map((r) => [r.code, r]));

export const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };

export function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const s = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (s !== 0) return s;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    return (a.windowMs ?? 0) - (b.windowMs ?? 0);
  });
}
