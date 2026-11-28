import { describe, expect, test } from 'bun:test';
import { canonicalDigest } from '../../src/canonical-json.ts';
import {
  ManagedApplicationRuntimeDeclarationSchema,
  ManagedApplicationRuntimePassportSchema,
  passportDigest,
  passportMatchesItsSeal,
} from '../src/contract/managed-application-runtime.ts';

describe('the passport a release is sealed with', () => {
  /** The declaration as the engine seals it: parsed, so its defaults are in the bytes the digest names. */
  const declaration = (mode: 'systemd' | 'pm2') =>
    ManagedApplicationRuntimeDeclarationSchema.parse({
      schema: 'managed-application-runtime-declaration/v1',
      applicationId: 'example-worker',
      componentId: 'worker',
      processName: 'example-worker',
      packageRoot: 'apps/worker',
      entrypoint: 'apps/worker/dist/main.js',
      artifactPaths: ['apps/worker/dist'],
      inputs: ['apps/worker'],
      runtime: {
        mode,
        targetId: 'worker',
        ...(mode === 'pm2' ? { processName: 'example-worker' } : {}),
      },
      scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
      readinessProbeId: 'worker-ready',
      stateExporter: 'stitchkit-application-snapshot/v1',
      shutdown: { gracePeriodMs: 5_000, forceTimeoutMs: 10_000 },
    });

  const passport = () => {
    const current = declaration('systemd');
    return ManagedApplicationRuntimePassportSchema.parse({
      schema: 'managed-application-runtime-passport/v2',
      identity: {
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha: 'a'.repeat(40),
      declaration: current,
      declarationSha256: canonicalDigest(current),
    });
  };

  test('is judged by its own declaration, is bound by its own digest, and a tampered one does not match its seal', () => {
    const read = passport();
    expect(passportMatchesItsSeal(read)).toBe(true);
    expect(passportDigest(read)).toBe(canonicalDigest(read));
    expect(passportMatchesItsSeal({ ...read, declarationSha256: '0'.repeat(64) })).toBe(
      false,
    );
  });

  test('a passport of a schema before the current one is refused', () => {
    expect(
      ManagedApplicationRuntimePassportSchema.safeParse({
        ...passport(),
        schema: 'managed-application-runtime-passport/v1',
      }).success,
    ).toBe(false);
  });
});
