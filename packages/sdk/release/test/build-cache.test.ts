import { describe, expect, test } from 'bun:test';
import type { ReleaseBuildCache } from '../src/contract/adapters.ts';
import { findOverlappingReusedOutput } from '../src/engine/build-cache.ts';

const cache: ReleaseBuildCache = {
  id: 'next-build',
  candidatePath: 'packages/frontend/.next',
  statePath: 'build-cache/frontend',
  keyFiles: ['bun.lock'],
};

describe('build cache reused-output boundary', () => {
  test('matches an exact reused output', () => {
    expect(findOverlappingReusedOutput(cache, ['packages/frontend/.next'])).toBe(
      'packages/frontend/.next',
    );
  });

  test('matches nested cache and output paths in either direction', () => {
    expect(
      findOverlappingReusedOutput(
        { ...cache, candidatePath: 'packages/frontend/.next/cache' },
        ['packages/frontend/.next'],
      ),
    ).toBe('packages/frontend/.next');
    expect(
      findOverlappingReusedOutput({ ...cache, candidatePath: 'packages/frontend' }, [
        'packages/frontend/.next',
      ]),
    ).toBe('packages/frontend/.next');
  });

  test('does not match sibling outputs with a shared prefix', () => {
    expect(
      findOverlappingReusedOutput(cache, ['packages/frontend/.next-cache']),
    ).toBeUndefined();
  });
});
