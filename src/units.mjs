// Integer helpers. Time is always integer milliseconds, tokens are integer milli-tokens,
// so every decision in this tool is exact integer arithmetic (no floats anywhere).
export function gcd(a, b) {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function lcm(a, b) {
  if (a === 0 || b === 0) return 0;
  return (a / gcd(a, b)) * b;
}

// ceil(a / b) for a >= 0, b >= 1, in integers.
export function ceilDiv(a, b) {
  return Math.floor((a + b - 1) / b);
}

export function isPosInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

export function isNonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export function clampInt(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}
