import { ceilDiv } from './units.mjs';

// Sound upper bounds on "how many requests can this single layer admit inside any
// window of W consecutive milliseconds".
//
// W counts instants, not elapsed time: a window of W instants spans W-1 ms. That
// direction matters — it makes every bound below safe to use as a ceiling, because
// the claim is about a *shorter* span than the operator's mental model.
//
// kind:
//   'exact'   the bound is attained by a schedule the search can build
//   'ceiling' no closed form is proven attainable; the value is still a valid ceiling

export function upperBound(layer, W) {
  switch (layer.algorithm) {
    case 'token_bucket': {
      if (!Number.isFinite(layer.rateMicro)) {
        // A layer that skipped normalizeConfig would silently become rate 0 here,
        // which turns into a "proven" bound of burst — a wrong answer, not an error.
        throw new Error(`layer ${layer.id} is not normalized: rateMicro missing`);
      }
      // burst at one instant, plus one token per 1e6/rateMicro ms of the remaining span
      const extra = Math.floor((layer.rateMicro * (W - 1)) / 1000000);
      return { value: layer.burst + extra, kind: 'exact' };
    }
    case 'fixed_window': {
      // a W-instant window can straddle at most this many aligned buckets
      const touched = Math.floor((W + layer.windowMs - 2) / layer.windowMs) + 1;
      return { value: layer.limit * touched, kind: 'exact' };
    }
    case 'sliding_window_log': {
      // partition the window into ceil(W/windowMs) blocks, each of <= limit
      return { value: layer.limit * ceilDiv(W, layer.windowMs), kind: 'exact' };
    }
    case 'sliding_window_counter': {
      // One instant cannot straddle a boundary: cur <= limit is the only constraint.
      if (W === 1) return { value: layer.limit, kind: 'ceiling' };
      // Straddling a boundary: the suffix of one bucket (<= limit) plus the prefix of
      // the next, which can never exceed limit-1 because the previous bucket is at full
      // weight at elapsed 0. So 2*limit-1 per block, and ceil(W/windowMs) blocks.
      return { value: (2 * layer.limit - 1) * ceilDiv(W, layer.windowMs), kind: 'ceiling' };
    }
    default:
      throw new Error(`unknown algorithm: ${layer.algorithm}`);
  }
}

// Analytic domination, valid for every W >= 1 (not just the queried ladder).
// Returns a reason string when `strict` is never looser than `loose`, else null.
export function domination(strict, loose) {
  if (strict.id === loose.id) return null;
  if (strict.algorithm !== loose.algorithm) return null;
  switch (strict.algorithm) {
    case 'token_bucket':
      if (strict.burst <= loose.burst && strict.ratePerSec <= loose.ratePerSec) {
        return `burst ${strict.burst}<=${loose.burst} 且速率 ${strict.ratePerSec}<=${loose.ratePerSec}，对所有窗口成立`;
      }
      return null;
    case 'fixed_window':
    case 'sliding_window_log':
    case 'sliding_window_counter':
      if (strict.windowMs === loose.windowMs && strict.limit <= loose.limit) {
        return `同窗口 ${strict.windowMs}ms 下 limit ${strict.limit}<=${loose.limit}，对所有窗口成立`;
      }
      if (strict.limit === loose.limit && strict.windowMs >= loose.windowMs) {
        return `同 limit ${strict.limit} 下窗口 ${strict.windowMs}ms>=${loose.windowMs}ms，触达的桶更少，对所有窗口成立`;
      }
      return null;
    default:
      return null;
  }
}
