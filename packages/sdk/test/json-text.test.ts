import { describe, expect, test } from 'bun:test';
import { parseJsonOrNull } from '../src/json-text.ts';

describe('text read for a schema to judge', () => {
  test('JSON text parses to its value', () => {
    expect(parseJsonOrNull('{"a":[1,2]}')).toEqual({ a: [1, 2] });
    expect(parseJsonOrNull('0')).toBe(0);
    expect(parseJsonOrNull('"text"')).toBe('text');
  });

  test('text that is not JSON is null, never a throw and never an empty value', () => {
    for (const text of ['{not json', '', '   ', '{"a":', 'undefined', "{'a':1}"]) {
      expect(parseJsonOrNull(text), JSON.stringify(text)).toBeNull();
    }
  });

  test('a JSON null is the same answer, which is why every caller hands the value to a schema', () => {
    expect(parseJsonOrNull('null')).toBeNull();
  });
});
