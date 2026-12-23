import { expect, test } from 'bun:test';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { recoverDeploymentReservations } from '../src/deployment/reservation-recovery.ts';
import { DeploymentReservationRecoveryReceiptSchema } from '../src/deployment/reservation-recovery-contract.ts';
import {
  readReservationRecoveryJournal,
  reservationRecoveryJournalFile,
} from '../src/deployment/reservation-recovery-journal.ts';
import { deploymentReservationRecoveryReceiptFile } from '../src/deployment/reservation-recovery-receipt.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { nodeReleaseObservationStateRoot } from '../src/node/observation/release-exporter.ts';
import { readState } from '../src/node/observation/release-state.ts';
import { withNodeStateLock } from '../src/node/state-lock.ts';
import { portNativeFixture } from './port-native-fixture.ts';
import { reservationRecoveryArgs, runPortNative } from './port-native-runner.ts';

test('native recovery corrects both ports atomically and retries without runtime or original evidence changes', async () => {
  const f = await portNativeFixture();
  await writeFileExactMode(f.environmentFile, 'NODE_ENV=production\n', { mode: 0o600 });
  const paths = [
    path.join(f.runtimeRoot, 'releases', f.sha, '.release.json'),
    path.join(f.runtimeRoot, 'state/runtime/attempt.json'),
    f.environmentFile,
    f.config.snapshotsFile,
    f.config.eventsFile,
  ];
  const before = await Promise.all(paths.map((p) => readFile(p, 'utf8')));
  const first = await runPortNative(f, reservationRecoveryArgs(f));
  if (first.code !== 0) throw new Error(first.stderr);
  expect(first.code).toBe(0);
  const receipt = DeploymentReservationRecoveryReceiptSchema.parse(
    JSON.parse(first.stdout.trim().split('\n').at(-1) ?? '')
      .deploymentReservationRecovery,
  );
  expect(receipt.changes).toEqual([
    { variable: 'API_PORT', from: 41000, to: 3066 },
    { variable: 'PORT', from: 41001, to: 3065 },
  ]);
  const registry = await readDeploymentReservations(f.stateRoot);
  expect(registry.revision).toBe(3);
  expect(registry.reservations.map((e) => e.port).sort()).toEqual([3065, 3066]);
  expect(registry.quarantined.map((e) => e.port)).toEqual([41000, 41001]);
  expect(Object.keys(registry).sort()).toEqual(Object.keys(JSON.parse(f.bytes)).sort());
  expect(
    (await readReservationRecoveryJournal(f.stateRoot, f.request.requestId))?.phase,
  ).toBe('committed');
  expect(
    JSON.parse(
      await readFile(
        deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId),
        'utf8',
      ),
    ),
  ).toEqual(receipt);
  const corrected = await readFile(f.file, 'utf8');
  expect(await f.recover()).toEqual(receipt);
  expect(await readFile(f.file, 'utf8')).toBe(corrected);
  expect(await Promise.all(paths.map((p) => readFile(p, 'utf8')))).toEqual(before);
}, 120_000);

test('a conflicting delivery file refuses before the registry correction', async () => {
  const f = await portNativeFixture();
  const file = deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId);
  await mkdirExactMode(path.dirname(file), { recursive: true, mode: 0o750 });
  await writeFile(file, '{"foreign":true}\n');
  await expect(f.recover()).rejects.toThrow('receipt-conflict');
  expect(await readFile(f.file, 'utf8')).toBe(f.bytes);
  expect(await readFile(file, 'utf8')).toBe('{"foreign":true}\n');
}, 120_000);

test('queued correction observes a concurrent registry writer and refuses its stale snapshot', async () => {
  const f = await portNativeFixture();
  let recovery: Promise<unknown> | undefined;
  await withNodeStateLock(
    { stateRoot: f.stateRoot, name: 'deployment-reservations' },
    async () => {
      recovery = f.recover();
      const registry = await readDeploymentReservations(f.stateRoot);
      // Replaced whole, as every writer of the registry does: the queued request reads it before
      // it takes the lock, and a file truncated in place would be a corrupt one to it.
      await writeFile(
        `${f.file}.next`,
        JSON.stringify({ ...registry, revision: registry.revision + 1 }),
      );
      await rename(`${f.file}.next`, f.file);
    },
  );
  if (!recovery) throw new Error('queued request missing');
  await expect(recovery).rejects.toThrow('stale-registry');
  expect(
    (await readDeploymentReservations(f.stateRoot)).reservations.map((e) => e.port),
  ).toEqual([41000, 41001]);
}, 120_000);

test('a committed correction can materialize its receipt after an interrupted delivery', async () => {
  const f = await portNativeFixture();
  const receipt = await f.recover();
  await rm(deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId));
  const bytes = await readFile(f.file, 'utf8');
  expect(await f.recover()).toEqual(receipt);
  expect(await readFile(f.file, 'utf8')).toBe(bytes);
  expect(
    JSON.parse(
      await readFile(
        deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId),
        'utf8',
      ),
    ),
  ).toEqual(receipt);
  await expect(
    recoverDeploymentReservations({
      project: f.project,
      request: { ...f.request, expectedDigest: 'e'.repeat(64) },
      nodeContext: f.nodeContext,
    }),
  ).rejects.toThrow('idempotency-conflict');
}, 120_000);

async function interruptedJournal(f: Awaited<ReturnType<typeof portNativeFixture>>) {
  const receipt = await f.recover();
  await rm(deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId));
  await mkdirExactMode(
    path.dirname(
      reservationRecoveryJournalFile(f.stateRoot, 'prepared', f.request.requestId),
    ),
    { recursive: true, mode: 0o750 },
  );
  await rename(
    reservationRecoveryJournalFile(f.stateRoot, 'committed', f.request.requestId),
    reservationRecoveryJournalFile(f.stateRoot, 'prepared', f.request.requestId),
  );
  return receipt;
}

test('a prepared correction interrupted before the registry replacement resumes the same request', async () => {
  const f = await portNativeFixture();
  const receipt = await interruptedJournal(f);
  const corrected = await readFile(f.file, 'utf8');
  await writeFile(f.file, f.bytes);
  expect(
    (await readReservationRecoveryJournal(f.stateRoot, f.request.requestId))?.phase,
  ).toBe('prepared');
  expect(await f.recover()).toEqual(receipt);
  expect(await readFile(f.file, 'utf8')).toBe(corrected);
}, 120_000);

test('a prepared correction interrupted after the registry replacement proves its commit on retry', async () => {
  const f = await portNativeFixture();
  const receipt = await interruptedJournal(f);
  const corrected = await readFile(f.file, 'utf8');
  expect(await f.recover()).toEqual(receipt);
  expect(await readFile(f.file, 'utf8')).toBe(corrected);
  expect(
    (await readReservationRecoveryJournal(f.stateRoot, f.request.requestId))?.phase,
  ).toBe('committed');
}, 120_000);

test('a later registry writer settles the interrupted commit before advancing its exact byte witness', async () => {
  const f = await portNativeFixture();
  const receipt = await interruptedJournal(f);
  await declareExternalOccupant({
    stateRoot: f.stateRoot,
    occupant: {
      name: 'independent',
      port: 5000,
      reason: 'another node service',
      permanence: 'permanent',
    },
  });
  const bytes = await readFile(f.file, 'utf8');
  expect(JSON.parse(bytes).revision).toBe(4);
  expect(
    (await readReservationRecoveryJournal(f.stateRoot, f.request.requestId))?.phase,
  ).toBe('committed');
  expect(await f.recover()).toEqual(receipt);
  expect(await readFile(f.file, 'utf8')).toBe(bytes);
}, 120_000);

test('an unproven interrupted commit refuses after non-cooperative registry drift', async () => {
  const f = await portNativeFixture();
  await interruptedJournal(f);
  const registry = await readDeploymentReservations(f.stateRoot);
  await writeFile(
    f.file,
    JSON.stringify({ ...registry, revision: registry.revision + 1 }),
  );
  const bytes = await readFile(f.file, 'utf8');
  await expect(f.recover()).rejects.toThrow('stale-registry');
  expect(await readFile(f.file, 'utf8')).toBe(bytes);
  expect(
    (await readReservationRecoveryJournal(f.stateRoot, f.request.requestId))?.phase,
  ).toBe('prepared');
}, 120_000);

test('native prewarm after correction keeps the ports the serving release was sealed with', async () => {
  const f = await portNativeFixture();
  const args = [
    'prewarm',
    '--sha',
    f.sha,
    '--process-mode',
    'supervisor',
    '--node-state-root',
    f.stateRoot,
    '--node-profile-file',
    f.config.nodeProfileFile,
    '--runner-sha256',
    '0'.repeat(64),
    '--transport-run-id',
    'port-native',
  ];
  /* Before the correction the registry names 41000/41001; nothing in the repository disagrees with it. */
  expect(
    (await readDeploymentReservations(f.stateRoot)).reservations
      .map((e) => e.port)
      .sort(),
  ).toEqual([41_000, 41_001]);
  await f.recover();
  const retry = await runPortNative(f, args);
  expect(retry.code).toBe(0);
  expect(
    (await readDeploymentReservations(f.stateRoot)).reservations
      .map((e) => e.port)
      .sort(),
  ).toEqual([3065, 3066]);
}, 120_000);

test('fresh native source-bundle prewarm is issued both ports from the node range before it builds', async () => {
  const f = await portNativeFixture();
  await writeFile(path.join(f.publisherRoot, 'next'), 'new source');
  await git(f.publisherRoot, 'add', 'next');
  await git(f.publisherRoot, 'commit', '-m', 'next source');
  const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  await expect(
    git(f.repositoryRoot, 'cat-file', '-e', `${sha}^{commit}`),
  ).rejects.toThrow();
  const bundle = path.join(f.root, 'next.bundle');
  await git(f.publisherRoot, 'bundle', 'create', bundle, 'main');
  const config = { ...f.config, runtimeRoot: path.join(f.root, 'fresh-runtime') };
  await writeFile(f.configFile, JSON.stringify(config));
  await writeFile(f.config.snapshotsFile, '{}');
  await writeFile(f.config.eventsFile, '');
  const stateRoot = path.join(f.root, 'fresh-node');
  const run = await runPortNative(f, [
    'prewarm',
    '--plan',
    JSON.stringify(f.config.plan),
    '--sha',
    sha,
    '--source-bundle',
    bundle,
    '--node-state-root',
    stateRoot,
    '--node-profile-file',
    f.config.nodeProfileFile,
  ]);
  expect(run.code).toBe(0);
  expect(
    (await readDeploymentReservations(stateRoot)).reservations.map((e) => ({
      variable: e.variable,
      port: e.port,
    })),
  ).toEqual([
    { variable: 'API_PORT', port: 41_000 },
    { variable: 'PORT', port: 41_001 },
  ]);
  expect(run.stdout.match(/→ git fetch --atomic/g)?.length).toBe(1);
  const bootstrap = await runPortNative(f, [
    'bootstrap',
    '--plan',
    JSON.stringify(f.config.plan),
    '--sha',
    sha,
    '--source-bundle',
    bundle,
    '--node-state-root',
    stateRoot,
    '--node-profile-file',
    f.config.nodeProfileFile,
    '--process-mode',
    'supervisor',
    '--runner-sha256',
    '0'.repeat(64),
    '--transport-run-id',
    'fresh-bootstrap',
  ]);
  if (bootstrap.code !== 0) throw new Error(bootstrap.stderr);
  expect(bootstrap.code).toBe(0);
  expect(await git(path.join(config.runtimeRoot, 'current'), 'rev-parse', 'HEAD')).toBe(
    sha,
  );
  const { state } = await readState(path.join(stateRoot, 'node-release-observation'));
  expect(Object.values(state.checkpoints)).toEqual([
    expect.objectContaining({
      identity: f.identity,
      runtimeRoot: config.runtimeRoot,
      accepted: true,
      active: true,
    }),
  ]);
  expect(
    await Bun.file(
      path.join(
        nodeReleaseObservationStateRoot(path.join(f.root, 'ambient-node')),
        'index.json',
      ),
    ).exists(),
  ).toBe(false);
}, 120_000);
