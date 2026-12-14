// Independent replay path, used by `verify` and by the cross-check test.
//
// Deliberately written against different state than src/layers.mjs:
//   token_bucket          virtual scheduling (GCRA / TAT) instead of a token counter
//   fixed_window          per-bucket map instead of a single rolling counter
//   sliding_window_log    binary search on a sorted array instead of a backward scan
//   sliding_window_counter per-bucket map instead of incremental prev/cur
// If the two paths disagree on one request, one of them is wrong — that is the point.

function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function gcraAccepts(spec, times) {
  // Virtual scheduling. Scaling by rateMicro keeps everything integer:
  // one token is 1e6 units of virtual time, so T*rateMicro === 1e6.
  const rate = spec.rateMicro;
  const tau = (spec.burst - 1) * 1000000;
  let tat = 0;
  const out = [];
  for (const t of times) {
    const now = t * rate;
    const ok = now >= tat - tau;
    if (ok) tat = (tat > now ? tat : now) + 1000000;
    out.push(ok);
  }
  return out;
}

function fixedWindowAccepts(spec, times) {
  const counts = new Map();
  const out = [];
  for (const t of times) {
    const b = Math.floor(t / spec.windowMs);
    const c = counts.get(b) ?? 0;
    const ok = c < spec.limit;
    if (ok) counts.set(b, c + 1);
    out.push(ok);
  }
  return out;
}

function slidingLogAccepts(spec, times) {
  const accepted = [];
  const out = [];
  for (const t of times) {
    const lo = t - spec.windowMs + 1;
    const n = accepted.length - lowerBound(accepted, lo);
    const ok = n < spec.limit;
    if (ok) accepted.push(t);
    out.push(ok);
  }
  return out;
}

function slidingCounterAccepts(spec, times) {
  const counts = new Map();
  const out = [];
  for (const t of times) {
    const b = Math.floor(t / spec.windowMs);
    const e = t - b * spec.windowMs;
    const cur = counts.get(b) ?? 0;
    const prev = counts.get(b - 1) ?? 0;
    const num = (cur + 1) * spec.windowMs + prev * (spec.windowMs - e);
    const ok = num <= spec.limit * spec.windowMs;
    if (ok) counts.set(b, cur + 1);
    out.push(ok);
  }
  return out;
}

const ACCEPTORS = {
  token_bucket: gcraAccepts,
  fixed_window: fixedWindowAccepts,
  sliding_window_log: slidingLogAccepts,
  sliding_window_counter: slidingCounterAccepts,
};

export function replay(layerSpecs, times) {
  const perLayer = new Map();
  for (const spec of layerSpecs) {
    perLayer.set(spec.id, ACCEPTORS[spec.algorithm](spec, times));
  }
  const decisions = times.map((t, i) => {
    const rejectedBy = [];
    for (const spec of layerSpecs) {
      if (!perLayer.get(spec.id)[i]) rejectedBy.push(spec.id);
    }
    return { t, admitted: rejectedBy.length === 0, rejectedBy };
  });
  const admitted = decisions.filter((d) => d.admitted).length;
  return { decisions, admitted, rejectedByLayer: perLayer };
}
