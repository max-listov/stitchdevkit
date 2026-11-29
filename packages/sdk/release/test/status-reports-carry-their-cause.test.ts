import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ConsumerUpdateOwnerStatusSchema,
  mkdirExactMode,
  writeFileExactMode,
} from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readPm2HostInventory } from '../src/host-apps/pm2/inventory.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { readNodeUpdateStatus } from '../src/node/update/status.ts';
import {
  nodeSurfaceUpdatePath,
  updateNodeSurface,
} from '../src/node/update/surface-update.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
  updateNodeLocation,
} from './fixtures/node-update-origin.ts';

async function stageNodeProfile(targetRoot: string) {
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  await mkdirExactMode(path.dirname(paths.profileFile), { mode: 0o755, recursive: true });
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'fixture-node',
    environment: 'development',
    stateRoot: paths.stateRoot,
    observableWorktreeRoots: ['/owned/tree'],
  });
  await writeFileExactMode(paths.profileFile, `${JSON.stringify(profile)}\n`, {
    mode: 0o600,
  });
}

const tempRoot = temporaryRoots();

const NO_CONSUMER_UPDATES = async () =>
  ConsumerUpdateOwnerStatusSchema.parse({
    schema: 'consumer-update-owner-status/v1',
    capturedAt: new Date().toISOString(),
    proofs: [],
    refusals: [],
  });

test('node status says why verification failed and why the last receipt is unreadable', async () => {
  const machine = await createUpdateNode('1.0.0');
  await stageNodeProfile(machine.targetRoot);
  await writeFile(path.join(machine.stateRoot, 'node-update.json'), '{broken');
  const status = await readNodeUpdateStatus({
    platform: 'linux',
    targetRoot: machine.targetRoot,
    consumerUpdates: NO_CONSUMER_UPDATES,
    verify: async () => {
      throw new Error('service unit drifted', { cause: new Error('unit file missing') });
    },
  });
  expect(status.selfVerification).toBe('failed');
  expect(status.selfVerificationFailure).toBe(
    'service unit drifted <- unit file missing',
  );
  expect(status.lastReceipt).toBe('unreadable');
  expect(status.lastReceiptFailure).toContain('JSON');

  await rm(path.join(machine.stateRoot, 'node-update.json'));
  const healthy = await readNodeUpdateStatus({
    platform: 'linux',
    targetRoot: machine.targetRoot,
    consumerUpdates: NO_CONSUMER_UPDATES,
    verify: async () => {
      throw new Error('service unit drifted');
    },
  });
  expect(healthy.lastReceipt).toBe('missing');
  expect(healthy.lastReceiptFailure).toBeUndefined();
});

test('surface update names the read that threw, and a clean read stays silent', async () => {
  const machine = await createUpdateNode('1.0.0');
  await offerUpdateRelease({ ...machine, version: '2.0.0' });
  await bindUpdateNode(machine);
  await mkdir(path.join(machine.originRoot, 'replica.json'));
  const result = await updateNodeSurface({
    ...updateNodeLocation(machine),
    dryRun: true,
  });
  expect(result.status).toBe('unavailable');
  expect(result.detail).toContain('answers nothing (');
  expect(result.detail).toContain('release-origin-replica-receipt-unavailable');
  expect(result.detail).toContain('replica.json');
  expect(await Bun.file(nodeSurfaceUpdatePath(machine.stateRoot)).exists()).toBe(false);
});

test('pm2 inventory distinguishes a failed capture, a nonzero exit and unparseable output', async () => {
  const capture = (exitCode: number, stdout: string) => async () => ({
    exitCode,
    stdout,
    stderr: '',
    timedOut: false,
  });
  const failure = new Error('spawn pm2 ENOENT');
  expect(
    await readPm2HostInventory({
      command: 'pm2',
      capture: async () => {
        throw failure;
      },
    }),
  ).toEqual({ status: 'unavailable', reason: 'capture-failed', cause: failure });
  expect(await readPm2HostInventory({ command: 'pm2', capture: capture(3, '') })).toEqual(
    { status: 'unavailable', reason: 'nonzero-exit', exitCode: 3 },
  );
  const unparseable = await readPm2HostInventory({
    command: 'pm2',
    capture: capture(0, '{not json'),
  });
  expect(unparseable).toMatchObject({ status: 'unavailable', reason: 'unparseable' });
  expect(
    await readPm2HostInventory({ command: 'pm2', capture: capture(0, '[]') }),
  ).toMatchObject({ status: 'ok', processes: [] });
});

test('devkit status distinguishes an unconfigured fresh install from a configured node and --version answers read-only', async () => {
  const freshRoot = await tempRoot('fresh-unconfigured-');
  const status = await readNodeUpdateStatus({
    platform: 'linux',
    targetRoot: freshRoot,
    consumerUpdates: NO_CONSUMER_UPDATES,
  });
  expect(status.binaryVersion).toBe(packageMetadata.version);
  expect(status.installedVersion).toBeNull();
  expect(status.source).toBeNull();
  expect(status.configured).toBe(false);
  expect(status.installationState).toBe('installed-unconfigured');
  expect(status.selfVerification).toBe('not-installed');

  const lines: string[] = [];
  const started = performance.now();
  const code = await runDevkitCli({
    args: ['--version'],
    stdout: (text) => lines.push(text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  expect(lines.join('').trim()).toContain(packageMetadata.version);
  expect(performance.now() - started).toBeLessThan(1000);
});
