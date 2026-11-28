import { describe, expect, test } from 'bun:test';
import { ProcessActivationEvidenceSchema } from '../src/process/process-activation.ts';
import {
  ActivationSetIdentitySchema,
  createActivationSetIdentity,
  type ReleaseProcessBinding,
} from '../src/process/process-binding.ts';

const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);

function binding(sha: string, name: string): ReleaseProcessBinding {
  return {
    sha,
    releaseRoot: `/srv/reference/releases/${sha}`,
    outputs: { [name]: sha.repeat(2).slice(0, 64) },
  };
}

describe('activation set identity', () => {
  test('names a mixed binding matrix independently of object insertion order', () => {
    const first = createActivationSetIdentity({
      logicalReleaseSha: shaB,
      bindings: {
        backend: binding(shaB, 'backend'),
        frontend: binding(shaA, 'frontend'),
      },
    });
    const reordered = createActivationSetIdentity({
      logicalReleaseSha: shaB,
      bindings: {
        frontend: binding(shaA, 'frontend'),
        backend: binding(shaB, 'backend'),
      },
    });
    expect(first.digest).toBe(reordered.digest);
    expect(first.logicalReleaseSha).toBe(shaB);
    expect(first.bindings.frontend?.sha).toBe(shaA);
  });

  test('rejects digest or binding substitution', () => {
    const identity = createActivationSetIdentity({
      logicalReleaseSha: shaB,
      bindings: { backend: binding(shaB, 'backend') },
    });
    expect(
      ActivationSetIdentitySchema.safeParse({ ...identity, digest: '0'.repeat(64) })
        .success,
    ).toBe(false);
    expect(
      ActivationSetIdentitySchema.safeParse({
        ...identity,
        bindings: { backend: binding(shaA, 'backend') },
      }).success,
    ).toBe(false);
  });

  test('keeps v1 historical evidence readable and requires identity from v2', () => {
    const base = {
      planDigest: 'c'.repeat(64),
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [],
      actions: {},
      decisions: {},
      bindings: {},
      before: {},
      after: {},
      operations: [],
      activatedAt: new Date().toISOString(),
    };
    expect(
      ProcessActivationEvidenceSchema.safeParse({ ...base, schemaVersion: 1 }).success,
    ).toBe(true);
    expect(
      ProcessActivationEvidenceSchema.safeParse({ ...base, schemaVersion: 2 }).success,
    ).toBe(false);
    expect(
      ProcessActivationEvidenceSchema.safeParse({
        ...base,
        schemaVersion: 2,
        activationSet: createActivationSetIdentity({
          logicalReleaseSha: shaB,
          bindings: {},
        }),
      }).success,
    ).toBe(true);
  });
});
