import { ceilDiv } from './units.mjs';

// Primary admission model. Integer-only: milliseconds, and milli-tokens for the
// token bucket, so a decision never depends on floating point rounding.
//
// Contract used by the search:
//   wouldAdmit(t)  may update time-derived state (window roll) but never consumes budget
//   admit(t)       consumes exactly one unit of budget at time t
//   nextPossible(t) a *lower bound* on the earliest t' > t with wouldAdmit(t') === true.
//                   Returning too early only costs time; returning too late would lose
//                   achievable requests, so every branch below is derived, not guessed.

class TokenBucket {
  constructor(spec) {
    this.id = spec.id;
    this.algorithm = spec.algorithm;
    this.ratePerSec = spec.ratePerSec;
    this.rateMicro = spec.rateMicro;
    this.burst = spec.burst;
    this.cost = 1000000;
    this.cap = spec.burst * this.cost;
    this.tok = this.cap;
    this.last = null;
  }

  projected(t) {
    if (this.last === null) return this.cap;
    const refill = (t - this.last) * this.rateMicro;
    const v = this.tok + refill;
    return v > this.cap ? this.cap : v;
  }

  wouldAdmit(t) {
    return this.projected(t) >= this.cost;
  }

  admit(t) {
    this.tok = this.projected(t) - this.cost;
    this.last = t;
  }

  nextPossible(t) {
    if (this.wouldAdmit(t)) return t;
    if (this.rateMicro === 0) return Infinity;
    const deficit = this.cost - this.projected(t);
    return t + ceilDiv(deficit, this.rateMicro);
  }

  describe() {
    return `token_bucket ${this.ratePerSec}/s burst ${this.burst}`;
  }
}

class FixedWindow {
  constructor(spec) {
    this.id = spec.id;
    this.algorithm = spec.algorithm;
    this.limit = spec.limit;
    this.windowMs = spec.windowMs;
    this.bucket = null;
    this.count = 0;
  }

  countAt(t) {
    const b = Math.floor(t / this.windowMs);
    return b === this.bucket ? this.count : 0;
  }

  wouldAdmit(t) {
    return this.countAt(t) < this.limit;
  }

  admit(t) {
    const b = Math.floor(t / this.windowMs);
    if (b !== this.bucket) {
      this.bucket = b;
      this.count = 0;
    }
    this.count += 1;
  }

  nextPossible(t) {
    if (this.wouldAdmit(t)) return t;
    const b = Math.floor(t / this.windowMs);
    return (b + 1) * this.windowMs;
  }

  describe() {
    return `fixed_window ${this.limit}/${this.windowMs}ms`;
  }
}

class SlidingWindowLog {
  constructor(spec) {
    this.id = spec.id;
    this.algorithm = spec.algorithm;
    this.limit = spec.limit;
    this.windowMs = spec.windowMs;
    this.times = [];
  }

  countAt(t) {
    const lo = t - this.windowMs + 1;
    let n = 0;
    for (let i = this.times.length - 1; i >= 0; i -= 1) {
      if (this.times[i] >= lo) n += 1;
      else break;
    }
    return n;
  }

  wouldAdmit(t) {
    return this.countAt(t) < this.limit;
  }

  admit(t) {
    this.times.push(t);
  }

  nextPossible(t) {
    if (this.wouldAdmit(t)) return t;
    const idx = this.times.length - this.limit;
    if (idx < 0) return t + 1;
    const freed = this.times[idx] + this.windowMs;
    return freed > t + 1 ? freed : t + 1;
  }

  describe() {
    return `sliding_window_log ${this.limit}/${this.windowMs}ms`;
  }
}

class SlidingWindowCounter {
  constructor(spec) {
    this.id = spec.id;
    this.algorithm = spec.algorithm;
    this.limit = spec.limit;
    this.windowMs = spec.windowMs;
    this.bucket = null;
    this.prev = 0;
    this.cur = 0;
  }

  roll(t) {
    const b = Math.floor(t / this.windowMs);
    if (this.bucket === null) {
      this.bucket = b;
      this.prev = 0;
      this.cur = 0;
    } else if (b !== this.bucket) {
      this.prev = b === this.bucket + 1 ? this.cur : 0;
      this.cur = 0;
      this.bucket = b;
    }
    return b;
  }

  // Admit iff the weighted estimate *after* this request stays within the limit:
  //   (cur + 1) * windowMs + prev * (windowMs - elapsed) <= limit * windowMs
  wouldAdmit(t) {
    const b = this.roll(t);
    const e = t - b * this.windowMs;
    const num = this.cur * this.windowMs + this.prev * (this.windowMs - e);
    return num + this.windowMs <= this.limit * this.windowMs;
  }

  admit(t) {
    this.roll(t);
    this.cur += 1;
  }

  nextPossible(t) {
    if (this.wouldAdmit(t)) return t;
    const b = this.roll(t);
    const e = t - b * this.windowMs;
    const slack = this.limit - 1 - this.cur;
    if (this.prev === 0 || slack < 0) return (b + 1) * this.windowMs;
    const eMin = this.windowMs - Math.floor((slack * this.windowMs) / this.prev);
    const at = b * this.windowMs + (eMin > e + 1 ? eMin : e + 1);
    return at;
  }

  describe() {
    return `sliding_window_counter ${this.limit}/${this.windowMs}ms`;
  }
}

const REGISTRY = {
  token_bucket: TokenBucket,
  fixed_window: FixedWindow,
  sliding_window_log: SlidingWindowLog,
  sliding_window_counter: SlidingWindowCounter,
};

export function createLayer(spec) {
  const Ctor = REGISTRY[spec.algorithm];
  if (!Ctor) throw new Error(`unknown algorithm: ${spec.algorithm}`);
  return new Ctor(spec);
}

export function createStack(layers) {
  return layers.map(createLayer);
}
