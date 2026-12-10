import { describe, expect, test } from 'bun:test';
import { canonicalDigest } from 'stitchdevkit';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { ReleaseProcessSchema } from '../src/contract/release-process.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const sha = 'b'.repeat(40);

function processWith(stopTimeoutMs?: number) {
  const first = portableProject.processes[0];
  if (!first) throw new Error('Fixture process missing');
  const { stopTimeoutMs: _declared, ...rest } = first;
  return { ...rest, ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }) };
}

function contextWith(stopTimeoutMs?: number): ReleaseProcessContext {
  return {
    project: boundReleaseProject({
      ...portableProject,
      processes: [processWith(stopTimeoutMs)],
    }),
    sha,
    releaseRoot: `/srv/example-service/releases/${sha}`,
    stateRoot: '/srv/example-service/state',
    currentLink: '/srv/example-service/current',
  };
}

describe('the stop window of a process', () => {
  test.each([0, -1, 1.5, 605_001])('refuses a window of %p', (value) => {
    expect(() => ReleaseProcessSchema.parse(processWith(value))).toThrow();
  });

  test('keeps the generation digest of a process that declares no window', () => {
    const undeclared = createRuntimeGeneration(contextWith(), processWith().name);
    expect('stopTimeoutMs' in undeclared.process).toBe(false);
    const declared = createRuntimeGeneration(contextWith(30_000), processWith().name);
    expect(declared.process.stopTimeoutMs).toBe(30_000);
    expect(declared.digest).not.toBe(undeclared.digest);
    const { digest, ...content } = undeclared;
    expect(canonicalDigest(content)).toBe(digest);
  });
});
