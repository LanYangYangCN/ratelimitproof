import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gcd, lcm, ceilDiv, isPosInt, isNonNegInt, clampInt } from '../src/units.mjs';
import { displayWidth, padTo, padStartTo } from '../src/text.mjs';

test('gcd 与 lcm 在已知值上正确', () => {
  assert.equal(gcd(12, 18), 6);
  assert.equal(gcd(17, 5), 1);
  assert.equal(gcd(0, 7), 7);
  assert.equal(lcm(10, 1000), 1000);
  assert.equal(lcm(4, 6), 12);
  assert.equal(lcm(0, 5), 0);
});

test('lcm 不会被除零或浮点误差带偏', () => {
  assert.equal(lcm(60000, 1000), 60000);
  assert.equal(lcm(7, 11), 77);
  assert.ok(Number.isInteger(lcm(3, 5)));
});

test('ceilDiv 对 0 与非整除都给出整数上取整', () => {
  assert.equal(ceilDiv(0, 7), 0);
  assert.equal(ceilDiv(1, 7), 1);
  assert.equal(ceilDiv(7, 7), 1);
  assert.equal(ceilDiv(8, 7), 2);
  assert.equal(ceilDiv(1000, 60000), 1);
});

test('整数判定不接受布尔、字符串和 NaN', () => {
  assert.equal(isPosInt(1), true);
  assert.equal(isPosInt(0), false);
  assert.equal(isPosInt('3'), false);
  assert.equal(isPosInt(true), false);
  assert.equal(isPosInt(1.5), false);
  assert.equal(isNonNegInt(0), true);
  assert.equal(isNonNegInt(-1), false);
});

test('clampInt 夹在边界内', () => {
  assert.equal(clampInt(-5, 0, 10), 0);
  assert.equal(clampInt(5, 0, 10), 5);
  assert.equal(clampInt(50, 0, 10), 10);
});

test('displayWidth 把 CJK 记成两列', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('窗口'), 4);
  assert.equal(displayWidth('窗口1'), 5);
  assert.equal(displayWidth(''), 0);
});

test('padTo 让中文表头和 ASCII 列对齐到同一显示宽度', () => {
  assert.equal(displayWidth(padTo('窗口', 10)), 10);
  assert.equal(displayWidth(padTo('window', 10)), 10);
  assert.equal(displayWidth(padStartTo('1', 6)), 6);
  // 内容已经超过目标宽度时原样返回，不截断
  assert.equal(padTo('abcdef', 3), 'abcdef');
});
