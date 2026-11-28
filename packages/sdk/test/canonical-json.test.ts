import { expect, test } from 'bun:test';
import { canonicalDigest, sha256Hex } from '../src/canonical-json.ts';
import { canonicalDigest as webDigest } from '../src/canonical-json-web.ts';
import {
  canonicalJson,
  canonicalJson as portableJson,
} from '../src/canonical-serialization.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const ZHE = String.fromCodePoint(0x0416);

test('native and browser SHA-256 preserve a fixed canonical byte vector and key-order independence', async () => {
  const expected = '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862';
  expect(canonicalJson({ a: 1 })).toBe('{"a":1}');
  expect(canonicalDigest({ a: 1 })).toBe(expected);
  expect(await webDigest({ a: 1 })).toBe(expected);
  const input = { z: [true, null, ZHE], a: { y: 1, x: 2 }, omitted: undefined };
  const reordered = { a: { x: 2, y: 1 }, z: [true, null, ZHE] };
  const contents = `{"a":{"x":2,"y":1},"z":[true,null,"${ZHE}"]}`;
  expect(canonicalJson(input)).toBe(contents);
  expect(portableJson(reordered)).toBe(contents);
  expect(canonicalDigest(input)).toBe(canonicalDigest(reordered));
  expect(await webDigest(reordered)).toBe(canonicalDigest(input));
  expect(canonicalDigest({ ...input, z: [null, true, ZHE] })).not.toBe(
    canonicalDigest(input),
  );
});

test('unsupported canonical values fail in both digest runtimes instead of becoming a signed empty value', async () => {
  for (const value of [undefined, Symbol('invalid'), 1n, [undefined]]) {
    expect(() => canonicalDigest(value)).toThrow();
    await expect(webDigest(value)).rejects.toThrow();
  }
});

test('explicit envelope budget preserves UTF-16 golden bytes beyond upstream defaults', async () => {
  expect(portableJson({ 2: 2, 10: 10, '\uE000': 'bmp', '\u{10000}': 'pair' })).toBe(
    '{"10":10,"2":2,"\u{10000}":"pair","\uE000":"bmp"}',
  );
  const value = {
    text: 'x'.repeat(2 * 1024 * 1024),
    nodes: Array.from({ length: 100_001 }, () => 1),
  };
  expect(portableJson(value).length).toBeGreaterThan(2 * 1024 * 1024);
  expect(await webDigest(value)).toBe(canonicalDigest(value));
});

test('invalid signed envelopes refuse before accessor execution or lossy numeric conversion', () => {
  let invoked = false;
  const accessor = {
    get field() {
      invoked = true;
      return 1;
    },
  };
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  for (const value of [
    -0,
    NaN,
    Infinity,
    accessor,
    cycle,
    new Date(),
    [undefined],
    Array(1),
  ])
    expect(() => portableJson(value)).toThrow();
  expect(invoked).toBe(false);
});

test('sha256Hex hashes a string as its UTF-8 bytes and equals the digest of the same bytes', () => {
  expect(sha256Hex('')).toBe(
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  expect(sha256Hex(ZHE)).toBe(sha256Hex(new TextEncoder().encode(ZHE)));
  expect(sha256Hex(canonicalJson({ a: 1 }))).toBe(canonicalDigest({ a: 1 }));
});
