import { expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { readConsumerUpdateOwnerStatus } from '../src/consumer-update/owner-proof.ts';
import { readConsumerUpdateLease } from '../src/consumer-update/owner-state.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { runScratchRoot } from '../src/run-scratch-root.ts';
import { verifyDevKitSuite } from '../src/suite.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';

const { tempRoot, running } = nativeOwnerHarness();

test('native controller launches verified target worker, independently admits its actual held lock, and applies exact suite bytes', async () => {
  const input = await running({ controllerFlags: ['--check', 'false'] });
  expect(input.ready.lease.launch.controllerArgv.slice(-2)).toEqual(['--check', 'false']);
  const observed = await readConsumerUpdateOwnerStatus(input.context);
  expect(observed.refusals).toEqual([]);
  expect(observed.proofs).toHaveLength(1);
  expect(observed.proofs[0]?.lease.worker.pid).toBe(input.ready.lease.worker.pid);
  /* The fetched suite lives in the run's scratch, never loose in the shared temporary directory. */
  const staging = input.ready.staging;
  expect(path.dirname(path.dirname(staging))).toBe(
    runScratchRoot(await realpath(path.join(input.root, 'tmp'))),
  );
  expect((await stat(staging)).isDirectory()).toBe(true);
  const completed = await input.finish('admit');
  expect(completed.code, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout).result.mode).toBe('applied');
  /* The transaction staged in the node's state, outside the consumer tree, and took it with it. */
  expect(
    await readdir(path.join(String(input.context.stateRoot), 'update-stages')),
  ).toEqual([]);
  expect(
    (await readdir(path.join(input.consumerRoot, '.devkit'))).filter((name) =>
      name.startsWith('update-stage-'),
    ),
  ).toEqual([]);
  /* Released with the launch: nothing of the suite staging stays behind. */
  await expect(stat(path.dirname(staging))).rejects.toThrow('ENOENT');
  expect(await Bun.file(path.join(input.root, 'released.json')).json()).toEqual({
    stagingExists: false,
  });
  const intended = await verifyDevKitSuite(input.target.manifestPath);
  const adopted = await verifyInstalledRelease({
    root: input.consumerRoot,
    publicKeyPem: input.publicKeyPem,
  });
  expect(adopted.suiteDigest).toBe(intended.suiteDigest);
  expect(adopted.version).toBe('9.0.1');
  expect(
    await Bun.file(
      path.join(input.consumerRoot, '.devkit/update-authority.json'),
    ).exists(),
  ).toBe(false);
  expect(
    await Bun.file(path.join(input.consumerRoot, '.devkit/update.lock')).exists(),
  ).toBe(false);
  expect(completed.terminalPhase).toBe('completed');
  expect(await readConsumerUpdateLease(input.ready.launchId, input.context)).toBeNull();
}, 120_000);

test('native controller ignores a forged Bun in consumer PATH and launches the independently installed runtime', async () => {
  const input = await running({ poisonWorkerPath: true });
  expect(input.ready.lease.launch.workerExecutable).toBe(
    await realpath(process.execPath),
  );
  expect(input.ready.lease.launch.workerExecutableDigest).toBe(
    await fileSha256(process.execPath),
  );
  const status = await readConsumerUpdateOwnerStatus(input.context);
  expect(status.refusals).toEqual([]);
  expect(status.proofs).toHaveLength(1);
  expect(await Bun.file(input.forgedMarker).exists()).toBe(false);
  const completed = await input.finish('admit');
  expect(completed.code, JSON.stringify(completed)).toBe(0);
  expect(JSON.parse(completed.stdout).followThrough.status).toBe('completed');
  expect(JSON.parse(completed.stdout).result.verification.nextCommands).toEqual([
    "bun --no-install './node_modules/.bin/devkit' verify .",
  ]);
  expect(
    await Bun.file(
      path.join(
        input.consumerRoot,
        'node_modules/stitchdevkit/src/consumer-verify-cli.ts',
      ),
    ).exists(),
  ).toBe(false);
  expect(
    (
      await Bun.file(
        path.join(input.consumerRoot, 'node_modules/stitchdevkit/package.json'),
      ).json()
    ).version,
  ).toBe('9.0.1');
  expect(await readFile(path.join(input.consumerRoot, 'consumer-verified'), 'utf8')).toBe(
    '9.0.1',
  );
  expect(await Bun.file(input.forgedMarker).exists()).toBe(false);
}, 120_000);

test('failed actual install rolls back installed modules with the trusted runtime despite a forged Bun in PATH', async () => {
  const input = await running({ poisonWorkerPath: true });
  const file = path.join(input.consumerRoot, 'install-fail-once.sh');
  await writeFile(
    file,
    '#!/bin/sh\nif [ ! -e failed-install ]; then printf attempted > failed-install; exit 7; fi\n',
  );
  await chmod(file, 0o755);
  const packageFile = path.join(input.consumerRoot, 'package.json');
  const metadata = await Bun.file(packageFile).json();
  metadata.scripts.postinstall = './install-fail-once.sh';
  await writeFile(packageFile, JSON.stringify(metadata));
  const before = await readFile(
    path.join(input.consumerRoot, '.devkit/dependencies.json'),
  );
  const completed = await input.finish('admit');
  expect(completed.code).toBe(1);
  expect(completed.stderr).toContain(`Command failed (7): ${process.execPath} install`);
  expect(completed.terminalPhase).toBe('refused');
  expect(await Bun.file(path.join(input.consumerRoot, 'failed-install')).exists()).toBe(
    true,
  );
  expect(
    (
      await Bun.file(
        path.join(input.consumerRoot, 'node_modules/stitchdevkit/package.json'),
      ).json()
    ).version,
  ).toBe('9.0.0');
  expect(
    await readFile(path.join(input.consumerRoot, '.devkit/dependencies.json')),
  ).toEqual(before);
  expect(await Bun.file(input.forgedMarker).exists()).toBe(false);
}, 120_000);

test('native proof refuses an installed descriptor whose worker runtime digest no longer matches its bytes', async () => {
  const input = await running();
  const file = path.join(input.stateRoot, 'controller.json');
  const descriptor = await Bun.file(file).json();
  await writeFile(
    file,
    JSON.stringify({ ...descriptor, workerExecutableDigest: '0'.repeat(64) }),
  );
  const status = await readConsumerUpdateOwnerStatus(input.context);
  expect(status.proofs).toHaveLength(0);
  expect(status.refusals[0]?.reason).toContain('independently installed worker runtime');
  expect((await input.finish('observe')).code).toBe(1);
}, 120_000);

test('current raw CLI apply refuses with the owning command, before origin resolution', async () => {
  const root = await tempRoot('raw-owner-cli-');
  await mkdir(path.join(root, '.devkit'));
  const command = await runProcess(
    [
      process.execPath,
      path.resolve(import.meta.dir, '../src/update-cli.ts'),
      root,
      '--json',
    ],
    root,
    /* No owning command on the path: the updater names the command to run instead of handing the apply to it. */
    { environmentWith: { PATH: '/usr/bin:/bin' } },
  );
  expect(command.exitCode).toBe(1);
  expect(command.stderr).toContain('devkit consumer-update');
  expect(await readdir(path.join(root, '.devkit'))).toEqual([]);
});
