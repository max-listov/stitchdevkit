import { expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, writeFileExactMode } from 'stitchdevkit';
import { HostAppsProfileSchema } from '../packages/sdk/release/src/host-apps/profile.ts';
import {
  declareInternalReleaseJob,
  InternalReleaseJobRequestSchema,
} from '../packages/sdk/release/src/node/job/internal-release-job.ts';
import { resolveNodeJobArgv } from '../packages/sdk/release/src/node/job/node-job-contract.ts';
import {
  RELEASE_TRANSACTION_STAGES,
  ReleaseOwnerProfileSchema,
  ReleaseTransactionStateSchema,
} from '../scripts/release-transaction/contract.ts';
import { runInternalReleaseOperator } from '../scripts/release-transaction/operator.ts';
import { withInternalReleaseJob } from '../scripts/release-transaction/operator-install.ts';
import {
  readOwnerProfile,
  readReleaseOperatorState,
} from '../scripts/release-transaction/owner-profile.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const profile = ReleaseOwnerProfileSchema.parse({
  schemaVersion: 2,
  repositoryRoot: '/opt/example-source',
  originRoot: '/srv/example-origin',
  stateRoot: '/var/lib/example/transactions',
  publicKeyPath: '/etc/example/public.pem',
  privateKeyPath: '/etc/example/private.pem',
  gateUser: 'builder',
  channel: 'stable',
  producerId: 'example',
  taggerName: 'Release',
  taggerEmail: 'release@example.test',
  candidateSha: 'a'.repeat(40),
  version: '1.2.3',
  sealedAt: '2026-09-28T00:00:00.000Z',
  expiresAt: '2026-09-29T00:00:00.000Z',
  retentionUntil: '2026-10-28T00:00:00.000Z',
  mirror: { enabled: false, remote: 'origin' },
});
const request = { action: 'start', 'profile-revision': canonicalDigest(profile) };
const job = declareInternalReleaseJob({
  name: 'publish-internal-release',
  command: '/opt/example/bin/release-operator',
  profileRevision: canonicalDigest(profile),
  limits: { timeoutMs: 60_000, reserveMemoryMb: 64, resourceClass: 'heavy' },
});
const state = ReleaseTransactionStateSchema.parse({
  plannedStages: RELEASE_TRANSACTION_STAGES,
  schemaVersion: 1,
  invocationId: crypto.randomUUID(),
  version: profile.version,
  candidateSha: profile.candidateSha,
  intentDigest: 'b'.repeat(64),
  state: 'gates-running',
  sealedAt: profile.sealedAt,
  updatedAt: profile.sealedAt,
  tagObject: null,
  suiteDigest: null,
  releaseDigest: null,
  receiptDigest: null,
  channelStatementDigest: null,
  channelRevision: null,
  verificationAt: null,
  transitionRevision: 1,
  transitionDigest: 'c'.repeat(64),
  previousTransitionDigest: null,
});

test('owner profile and state use bounded owned files and only an absent state means not started', async () => {
  const root = await tempRoot('release-operator-state-');
  const uid = process.getuid?.() ?? 0;
  const file = path.join(root, 'profile.json');
  const declared = { ...profile, stateRoot: root };
  await writeFileExactMode(file, JSON.stringify(profile), { mode: 0o600 });
  expect(await readOwnerProfile(file, uid)).toEqual(profile);
  expect(await readReleaseOperatorState(declared, uid)).toBeNull();
  await mkdir(path.join(root, profile.version));
  const stateFile = path.join(root, profile.version, 'state.json');
  await writeFileExactMode(stateFile, JSON.stringify(state), { mode: 0o600 });
  expect(await readReleaseOperatorState(declared, uid)).toEqual(state);
  await writeFile(stateFile, 'not json');
  await expect(readReleaseOperatorState(declared, uid)).rejects.toThrow();
  await rm(stateFile);
  await symlink(file, stateFile);
  await expect(readReleaseOperatorState(declared, uid)).rejects.toThrow();
});

test('the compiled operator refuses malformed caller input before reading host policy', async () => {
  const root = await tempRoot('release-operator-cli-');
  const executable = path.join(root, 'operator');
  const { exitCode: exit, stderr: output } = await runProcess(
    [
      process.execPath,
      'build',
      '--compile',
      path.resolve(import.meta.dir, '../scripts/release-operator-cli.ts'),
      '--outfile',
      executable,
    ],
    process.cwd(),
    { timeoutMs: 120_000 },
  );
  expect({ exit, output }).toMatchObject({ exit: 0 });
  for (const args of [[], ['start', 'invalid-revision']]) {
    const { exitCode: code, stderr } = await runProcess(
      [executable, ...args],
      process.cwd(),
    );
    expect(code).toBe(1);
    expect(stderr).toContain(
      process.getuid?.() === 0
        ? args.length === 0
          ? 'Usage:'
          : 'profile-revision'
        : 'release-operator-requires-root',
    );
    expect(stderr).not.toContain('ENOENT');
  }
});

test('sealing updates only its own job, never invents caller grants or replaces another command', () => {
  const original = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-alpha',
    environment: 'production',
    stateRoot: '/var/lib/example',
    jobs: [{ ...job, name: 'another-job' }],
    runtimeOwnerService: {
      nodeConfigFile: '/etc/example/transport.json',
      callers: [{ caller: 'reader', scopes: ['runtime-read'], targets: ['all'] }],
    },
  });
  const first = withInternalReleaseJob(original, job.command, 'a'.repeat(64));
  expect(first.jobs).toHaveLength(2);
  expect(first.jobs?.[0]).toEqual(original.jobs?.[0]);
  expect(first.runtimeOwnerService).toEqual(original.runtimeOwnerService);
  expect(withInternalReleaseJob(first, job.command, 'a'.repeat(64))).toEqual(first);
  expect(
    withInternalReleaseJob(first, job.command, 'b'.repeat(64)).jobs?.[1]?.parameters[1]
      ?.values,
  ).toEqual(['b'.repeat(64)]);
  expect(() =>
    withInternalReleaseJob(first, '/opt/another-owner', 'a'.repeat(64)),
  ).toThrow('internal-release-job-name-collision');
});

test('only exact sealed profile revision and three named actions reach fixed argv', () => {
  expect(resolveNodeJobArgv({ job, arguments: request })).toEqual({
    status: 'ok',
    argv: ['start', canonicalDigest(profile)],
  });
  expect(
    resolveNodeJobArgv({
      job,
      arguments: { ...request, 'profile-revision': 'd'.repeat(64) },
    }).status,
  ).toBe('invalid');
  for (const name of ['command', 'path', 'key', 'version', 'host-root']) {
    const injected = { ...request, [name]: 'injected' };
    expect(InternalReleaseJobRequestSchema.safeParse(injected).success).toBe(false);
    expect(resolveNodeJobArgv({ job, arguments: injected }).status).toBe('invalid');
  }
});

test('start delegates unchanged policy to the canonical publisher, never another implementation', async () => {
  let called = 0;
  const outcome = await runInternalReleaseOperator(request, {
    profile: async () => profile,
    state: async () => null,
    run: async (selected) => {
      expect(selected).toEqual(profile);
      called += 1;
      return { status: 'fenced', version: selected.version, channel: selected.channel };
    },
  });
  expect(called).toBe(1);
  expect(outcome.status).toBe('fenced');
});

test('a queued request cannot follow resealing, or start over an existing attempt', async () => {
  let called = 0;
  const dependencies = {
    profile: async () => profile,
    state: async () => state,
    run: async () => {
      called += 1;
      throw new Error('must not publish');
    },
  };
  expect(
    await runInternalReleaseOperator(
      { ...request, 'profile-revision': 'd'.repeat(64) },
      dependencies,
    ),
  ).toEqual({ status: 'refused', reason: 'stale-profile' });
  expect(await runInternalReleaseOperator(request, dependencies)).toEqual({
    status: 'refused',
    reason: 'already-started',
  });
  expect(
    await runInternalReleaseOperator(
      { ...request, action: 'resume' },
      { ...dependencies, state: async () => null },
    ),
  ).toEqual({ status: 'refused', reason: 'not-started' });
  expect(
    await runInternalReleaseOperator(
      { ...request, action: 'retry' },
      {
        ...dependencies,
        state: async () => ({ ...state, candidateSha: 'f'.repeat(40) }),
      },
    ),
  ).toEqual({ status: 'refused', reason: 'state-identity-mismatch' });
  expect(called).toBe(0);
});

test.each(['retry', 'resume'])(
  '%s re-enters the same persisted transaction',
  async (action) => {
    const outcome = await runInternalReleaseOperator(
      { ...request, action },
      {
        profile: async () => profile,
        state: async () => state,
        run: async () => ({
          status: 'fenced',
          version: profile.version,
          channel: profile.channel,
        }),
      },
    );
    expect(outcome.status).toBe('fenced');
  },
);
