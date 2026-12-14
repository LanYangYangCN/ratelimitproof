import { lcm } from './units.mjs';
import { createStack } from './layers.mjs';
import { upperBound } from './bounds.mjs';

const DEFAULT_MAX_STEPS = 400000;

// Greedy earliest schedule for one observation window [start, start+W-1].
// Requests may share a timestamp, so the inner loop drains every layer at each
// instant before time advances. Rejections never consume budget, so probing is free.
export function simulate(layerSpecs, W, start, opts = {}) {
  // An empty stack admits everything, forever: without this guard the loop below
  // would happily spend the whole step budget and return 400k fake timestamps.
  if (layerSpecs.length === 0) return { count: 0, times: [], partial: false, steps: 0 };
  const stack = createStack(layerSpecs);
  const end = start + W - 1;
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const times = [];
  let t = start;
  let steps = 0;
  let partial = false;

  while (t <= end) {
    let here = 0;
    for (;;) {
      steps += 1;
      if (steps > maxSteps) {
        partial = true;
        break;
      }
      let all = true;
      for (const l of stack) {
        if (!l.wouldAdmit(t)) {
          all = false;
          break;
        }
      }
      if (!all) break;
      for (const l of stack) l.admit(t);
      times.push(t);
      here += 1;
    }
    if (partial) break;
    if (here > 0) {
      t += 1;
      continue;
    }
    let jump = -Infinity;
    for (const l of stack) {
      if (l.wouldAdmit(t)) continue;
      const n = l.nextPossible(t);
      if (n > jump) jump = n;
    }
    if (!Number.isFinite(jump)) break;
    t = jump > t + 1 ? jump : t + 1;
  }

  return { count: times.length, times, partial, steps };
}

// Phases to try. A window start is a phase, and the periodic part of the model is
// the LCM of the aligned windows, so a small LCM is enumerated exactly.
//
// For larger LCMs the useful phases are not a uniform grid: the count is piecewise
// constant in the phase and only changes when a window boundary crosses the start,
// i.e. at k*windowMs-1 and at pairwise sums of those. A uniform grid misses exactly
// those points, so the priority list below is boundaries first, grid never.
export function candidatePhases(layerSpecs, budget = 256) {
  const periods = [...new Set(layerSpecs.filter((l) => l.windowMs).map((l) => l.windowMs))].sort((a, b) => a - b);
  let P = periods.length ? periods.reduce((a, b) => lcm(a, b), 1) : 1;
  if (!Number.isSafeInteger(P) || P > 1e12) P = 0;

  if (P > 0 && P <= budget) {
    const all = [];
    for (let s = 0; s < P; s += 1) all.push(s);
    return all;
  }

  // Groups are round-robined so the coarse windows (few boundaries, each one valuable)
  // never get crowded out by the fine ones (many boundaries, mostly redundant).
  const groups = [];
  const pair = [];
  const head = periods.slice(0, 4);
  for (let i = 0; i < head.length; i += 1) {
    for (let j = i + 1; j < head.length; j += 1) {
      for (let a = 1; a <= 8; a += 1) {
        for (let b = 1; b <= 8; b += 1) {
          const v = a * head[i] + b * head[j] - 1;
          pair.push(P > 0 ? v % P : v);
        }
      }
    }
  }
  if (pair.length > 0) groups.push(pair);
  for (const p of [...periods].sort((a, b) => b - a)) {
    const cap = Math.min(P > 0 ? Math.ceil(P / p) : 64, 256);
    const g = [];
    for (let k = 1; k <= cap; k += 1) g.push(k * p - 1);
    groups.push(g);
  }

  const seen = new Set([0]);
  const ordered = [0];
  let round = 0;
  while (ordered.length < budget) {
    let added = false;
    for (const g of groups) {
      if (round >= g.length) continue;
      const v = g[round];
      if (!seen.has(v) && Number.isSafeInteger(v) && v >= 0) {
        seen.add(v);
        ordered.push(v);
        added = true;
        if (ordered.length >= budget) break;
      }
    }
    if (!added && round > 512) break;
    round += 1;
  }
  if (ordered.length < budget && P > 0) {
    const gap = Math.max(1, Math.floor(P / Math.max(1, budget - ordered.length)));
    for (let s = 0; s < P && ordered.length < budget; s += gap) {
      if (!seen.has(s)) {
        seen.add(s);
        ordered.push(s);
      }
    }
  }
  return ordered.sort((a, b) => a - b);
}

// One window length: ceiling from closed form, floor from a verified schedule.
// `tight` is only true when the two sides meet — that is the whole point of the tool.
export function analyzeWindow(layerSpecs, W, opts = {}) {
  // Nothing to judge. `tight` stays false on purpose: an empty stack proves nothing,
  // and claiming `tight: true` here would turn "no layers" into "proven exact".
  if (layerSpecs.length === 0) {
    return {
      W,
      upper: 0,
      lower: 0,
      tight: false,
      binding: [],
      boundKind: 'exact',
      phases: 0,
      partial: false,
      witness: { start: 0, times: [] },
    };
  }
  const bounds = layerSpecs.map((l) => ({ id: l.id, ...upperBound(l, W) }));
  let upper = Infinity;
  let binding = [];
  for (const b of bounds) {
    if (b.value < upper) {
      upper = b.value;
      binding = [b.id];
    } else if (b.value === upper) {
      binding.push(b.id);
    }
  }
  const boundKind = bounds.some((b) => binding.includes(b.id) && b.kind === 'ceiling') ? 'ceiling' : 'exact';

  const phases = candidatePhases(layerSpecs, opts.phases ?? 64);
  let best = { count: -1, start: phases[0] ?? 0, times: [] };
  let partial = false;
  for (const p of phases) {
    const r = simulate(layerSpecs, W, p, opts);
    if (r.partial) partial = true;
    if (r.count > best.count) best = { count: r.count, start: p, times: r.times };
  }

  return {
    W,
    upper,
    lower: best.count,
    tight: best.count === upper,
    binding,
    boundKind,
    phases: phases.length,
    partial,
    witness: { start: best.start, times: best.times },
  };
}

export function analyzeWindows(layerSpecs, windows, opts = {}) {
  return windows.map((W) => analyzeWindow(layerSpecs, W, opts));
}
