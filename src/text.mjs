// Display-width aware padding. A CJK glyph occupies two terminal columns, so
// String#padEnd aligns nothing useful for a mixed table. Every table in this
// project goes through padTo so the columns line up in a real terminal.
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;

export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += WIDE.test(ch) ? 2 : 1;
  return w;
}

export function padTo(s, width) {
  const text = String(s);
  const gap = width - displayWidth(text);
  return gap > 0 ? text + ' '.repeat(gap) : text;
}

export function padStartTo(s, width) {
  const text = String(s);
  const gap = width - displayWidth(text);
  return gap > 0 ? ' '.repeat(gap) + text : text;
}
