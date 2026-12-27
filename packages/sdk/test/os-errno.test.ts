import { describe, expect, test } from 'bun:test';
import { errnoCodeOf } from '../src/os-errno.ts';

describe('os-errno', () => {
  test('errnoCodeOf extracts string POSIX error codes and ignores everything else', () => {
    const withCode = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const withNumericCode = Object.assign(new Error('numeric'), { code: 42 });
    expect(errnoCodeOf(withCode)).toBe('ENOENT');
    expect(errnoCodeOf(withNumericCode)).toBeUndefined();
    expect(errnoCodeOf(new Error('plain'))).toBeUndefined();
    expect(errnoCodeOf({ code: 'ENOENT' })).toBeUndefined();
    expect(errnoCodeOf(null)).toBeUndefined();
    expect(errnoCodeOf('ENOENT')).toBeUndefined();
  });
});
