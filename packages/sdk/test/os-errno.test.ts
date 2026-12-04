import { describe, expect, test } from 'bun:test';
import { errnoCodeOf, processAlive } from '../src/os-errno.ts';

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

  test('processAlive rejects non-positive and non-integer PIDs without calling kill', () => {
    let called = false;
    const spy = () => {
      called = true;
    };
    for (const invalid of [0, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(processAlive(invalid, spy)).toBe(false);
    }
    expect(called).toBe(false);
  });

  test('processAlive reports live PIDs, treats EPERM as alive, ESRCH as dead, and rethrows other errors', () => {
    expect(processAlive(process.pid)).toBe(true);

    const calls: Array<[number, number | NodeJS.Signals | undefined]> = [];
    expect(
      processAlive(1234, (pid, signal) => {
        calls.push([pid, signal]);
        return true;
      }),
    ).toBe(true);
    expect(calls).toEqual([[1234, 0]]);

    expect(
      processAlive(1234, () => {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }),
    ).toBe(false);

    expect(
      processAlive(1234, () => {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }),
    ).toBe(true);

    expect(() =>
      processAlive(1234, () => {
        throw Object.assign(new Error('invalid argument'), { code: 'EINVAL' });
      }),
    ).toThrow('invalid argument');
  });
});
