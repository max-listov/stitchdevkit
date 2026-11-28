import { describe, expect, test } from 'bun:test';
import {
  catalogRowDetail,
  missingDeclarationDetail,
} from '../src/doctor-operational-checks.ts';

describe('a project declaration check', () => {
  test('a module that loaded and lacks the declaration says it is missing', () => {
    expect(missingDeclarationDetail('runtime manifest declaration', true)).toBe(
      'runtime manifest declaration is missing from scripts/release/project-config.ts',
    );
  });

  test('a module that did not load says nothing could be checked, not that the declaration is missing', () => {
    const detail = missingDeclarationDetail('runtime manifest declaration', false);
    expect(detail).toContain('cannot be checked');
    expect(detail).not.toContain('is missing');
  });
});

describe('a node catalog check', () => {
  const cause = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

  test('a catalog that cannot be read is named with its reason', () => {
    expect(
      catalogRowDetail({ read: { status: 'unavailable', cause }, valid: false }),
    ).toBe('the node catalog cannot be read (EACCES: permission denied)');
  });

  test('a catalog that was read and is not a catalog is not "no row"', () => {
    expect(
      catalogRowDetail({ read: { status: 'ok', value: '{' }, valid: false }),
    ).toContain('not a valid catalog');
  });

  test('a catalog that is absent, or valid and without the deployment, has no row', () => {
    expect(catalogRowDetail({ read: { status: 'absent' }, valid: false })).toBe(
      'active deployment has no node catalog row',
    );
    expect(catalogRowDetail({ read: { status: 'ok', value: '{}' }, valid: true })).toBe(
      'active deployment has no node catalog row',
    );
  });
});
