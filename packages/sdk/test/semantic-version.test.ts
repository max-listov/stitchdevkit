import { expect, test } from 'bun:test';
import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../src/semantic-version.ts';

test('SemVer precedence is exact across core, numeric and textual prereleases', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
  ];
  for (const [index, current] of ordered.entries()) {
    expect(compareSemanticVersions(current, current)).toBe(0);
    const next = ordered[index + 1];
    if (next) {
      expect(compareSemanticVersions(current, next)).toBe(-1);
      expect(compareSemanticVersions(next, current)).toBe(1);
    }
  }
  expect(compareSemanticVersions('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1);
  expect(
    compareSemanticVersions('1.0.0-9007199254740993', '1.0.0-9007199254740992'),
  ).toBe(1);
  expect(compareSemanticVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
  for (const invalid of ['1.0', '01.0.0', '1.0.0-01', '1.0.0-', '1.0.0+']) {
    expect(SemanticVersionSchema.safeParse(invalid).success).toBe(false);
    expect(() => compareSemanticVersions(invalid, '1.0.0')).toThrow();
  }
});
