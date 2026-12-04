import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../src/engine/outcome-schema.ts';
import { ProductReleaseSchema } from '../src/product/product-release-contract.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { loopbackReleasePlan } from './fixtures/loopback-host.ts';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const DIGEST_A = '1'.repeat(64);
export const DIGEST_B = '2'.repeat(64);
export const NOW_ISO = '2026-12-03T12:00:00.000Z';

export function sampleRelease(version: string, sha: string, targets = ['app']) {
  return ProductReleaseSchema.parse({
    schema: 'product-release/v1',
    unit: {
      id: 'fixture-app',
      kind: 'application',
      manifest: 'package.json',
      tagPrefix: 'v',
      changelog: 'CHANGELOG.md',
      shippingPaths: ['src'],
      targets,
      members: [],
      versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
    },
    version,
    tag: `v${version}`,
    identity: computeReleaseIdentity({ sha, buildInputFingerprints: {} }),
    shippingDigest: DIGEST_A,
    notes: 'Deliver the fixture release.',
    impact: { kind: 'patch', audience: [], migration: '' },
  });
}

export function sampleArtifact(target: string, sha: string, digest = DIGEST_A) {
  return {
    target,
    platform: { os: 'linux', arch: 'x64', runtime: 'bun@1.4.5' },
    outputs: { dist: { sha, digest } },
  };
}

export function sampleAttempt(
  overrides: Partial<ReturnType<typeof ReleaseAttemptSchema.parse>> = {},
) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: '11111111-1111-4111-8111-111111111111',
    invocationId: '22222222-2222-4222-8222-222222222222',
    observation: null,
    command: 'auto',
    sha: SHA_A,
    previousSha: null,
    currentSha: null,
    status: 'failed',
    stage: 'preflight',
    startedAt: NOW_ISO,
    finishedAt: '2026-12-03T12:00:10.000Z',
    transitionAt: '2026-12-03T12:00:10.000Z',
    transitionOrdinal: 2,
    failureCount: 1,
    failureKind: 'Error',
    failureDetail: 'preflight failed',
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    ...overrides,
  });
}

export function sampleReceipt(sha: string) {
  return ReleaseLifecycleReceiptSchema.parse({
    schemaVersion: 3,
    attemptId: '33333333-3333-4333-8333-333333333333',
    invocationId: null,
    observation: null,
    command: 'auto',
    sha,
    previousSha: null,
    status: 'verified',
    availability: {
      status: 'unavailable',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
      reason: 'fixture',
    },
    candidateDigest: DIGEST_A,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: loopbackReleasePlan,
    gateEvidence: { mode: 'executed', reason: 'fixture', gates: [] },
    processActivation: null,
    stages: [
      {
        id: 'verify',
        startedAt: NOW_ISO,
        finishedAt: NOW_ISO,
        durationMs: 1,
      },
    ],
    cleanup: {
      inspectedReleases: 1,
      retainedReleases: 1,
      removedReleases: 0,
      interruptedCandidatesRemoved: 0,
      temporaryLinkRemoved: false,
      operations: [
        { id: 'inventory', durationMs: 0 },
        { id: 'release-removal', durationMs: 0 },
        { id: 'interrupted-candidates', durationMs: 0 },
        { id: 'temporary-link', durationMs: 0 },
      ],
    },
    freshVerification: {
      sha,
      startedAt: NOW_ISO,
      finishedAt: NOW_ISO,
      durationMs: 1,
    },
    verificationReport: {
      sha,
      verifiedAt: NOW_ISO,
      logWindow: 'activation',
      runtime: { name: 'bun', version: '1.4.5', lockfileSha256: DIGEST_A },
      capabilities: { database: 'not-configured' },
      processes: {},
      processActions: {},
      processDecisions: {},
      processBindings: {},
      processActivation: null,
      plan: loopbackReleasePlan,
      probes: {},
      operations: [],
    },
    verifiedAt: NOW_ISO,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
  });
}

export async function writeAttemptFile(runtimeRoot: string, name: string, body: unknown) {
  const dir = path.join(runtimeRoot, 'state', 'runtime', 'attempts');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), `${JSON.stringify(body, null, 2)}\n`);
}
