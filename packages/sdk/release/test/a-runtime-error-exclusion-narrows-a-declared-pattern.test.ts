import { describe, expect, test } from 'bun:test';
import { RuntimeErrorSignalsSchema } from '../src/contract/project-cache-schema.ts';
import { assertRuntimeErrorPatterns } from '../src/contract/runtime-error-signals.ts';

describe('a runtime error exclusion', () => {
  test('is accepted beside the patterns it narrows', () => {
    const declared = {
      errorLog: ['Error:'],
      combinedLog: ['Error:'],
      errorLogExclusions: ['known'],
      combinedLogExclusions: ['known'],
    };
    expect(RuntimeErrorSignalsSchema.parse(declared)).toEqual(declared);
  });

  test('without a pattern in its own field narrows nothing and is refused', () => {
    for (const declared of [
      { combinedLog: ['Error:'], errorLogExclusions: ['known'] },
      { errorLog: ['Error:'], combinedLogExclusions: ['known'] },
    ]) {
      const parsed = RuntimeErrorSignalsSchema.safeParse(declared);
      expect(parsed.error?.message).toContain('runtime-error-exclusion-narrows-nothing');
    }
  });

  test('is optional, and an empty list needs no pattern', () => {
    expect(
      RuntimeErrorSignalsSchema.safeParse({
        errorLog: ['Error:'],
        combinedLogExclusions: [],
      }).success,
    ).toBe(true);
  });

  test('that does not compile is refused like a pattern', () => {
    expect(() => assertRuntimeErrorPatterns(['('], 'combined log exclusion')).toThrow(
      'Invalid combined log exclusion pattern: (',
    );
  });
});
