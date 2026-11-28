import { expect, test } from 'bun:test';
import { readPm2Environment } from '../src/adapters/pm2-environment.ts';

test('ecosystem scalars preserve the environment seen by the process', () => {
  expect(readPm2Environment({ PORT: 3080, FEATURE: false, ZERO: 0, TEXT: '' })).toEqual({
    PORT: '3080',
    FEATURE: 'false',
    ZERO: '0',
    TEXT: '',
  });
  expect(readPm2Environment({ PORT: 3080 })).toEqual(
    readPm2Environment({ PORT: '3080' }),
  );
});

test.each(
  [null, undefined, {}, [], Number.NaN, Number.POSITIVE_INFINITY].map((value) => ({
    value,
  })),
)('non-environment values fail instead of being silently serialized: %j', ({ value }) => {
  expect(() => readPm2Environment({ INVALID: value })).toThrow();
});
