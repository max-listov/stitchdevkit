import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../../src/consumer-update/owner-protocol.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { createNativeOwnerFixture } from './consumer-owner.ts';
import type { qualifiedSuite } from './qualified-suite.ts';

/** Execute the actual archive's worker at its ordinary machine paths, isolated from the host. */
export async function observePackedOwnerNamespace(
  tempRoot: TemporaryRoot,
  suite: Awaited<ReturnType<typeof qualifiedSuite>>,
) {
  const root = await tempRoot('packed-owner-namespace-');
  const sourceArchivePath = path.join(root, 'source.tar.gz');
  await requireProcess(
    ['git', 'archive', '--format=tar.gz', '-o', sourceArchivePath, 'HEAD'],
    suite.source,
  );
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const fixture = await createNativeOwnerFixture(root, keys.privateKey, {
    installedVersion: MINIMUM_CONSUMER_RELEASE,
    targetSuite: {
      staging: suite.archives,
      manifestPath: suite.manifestPath,
      sourceArchivePath,
    },
  });
  const stateRoot = '/var/lib/stitchdevkit/consumer-updates';
  const controllerBin = '/usr/local/bin/devkit';
  const context = {
    ...fixture.context,
    stateRoot,
    controllerBin,
    profileInput: { targetRoot: '/' },
  };
  const descriptorFile = path.join(fixture.stateRoot, 'controller.json');
  const DescriptorSchema = z.record(z.string(), z.unknown());
  const descriptor = DescriptorSchema.parse(
    JSON.parse(await readFile(descriptorFile, 'utf8')),
  );
  await writeFile(
    descriptorFile,
    JSON.stringify({ ...descriptor, executable: controllerBin }),
  );
  const workerExecutable = z.string().parse(descriptor.workerExecutable);
  await writeFile(
    path.join(root, 'fixture.json'),
    JSON.stringify({
      context,
      consumerRoot: fixture.consumerRoot,
      privateKeyPem: keys.privateKey,
    }),
  );
  const receiptFile = path.join(fixture.consumerRoot, '.devkit/dependencies.json');
  const before = await fileSha256(receiptFile);
  await writeFile(path.join(root, 'control.json'), JSON.stringify({ mode: 'observe' }));
  const machineProfile = path.join(root, 'machine/etc/stitchdevkit');
  const privateTmp = path.join(root, 'private-tmp');
  await mkdir(privateTmp);
  const result = await runProcess(
    [
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--unshare-pid',
      '--unshare-net',
      '--proc',
      '/proc',
      // A read-only root makes host device nodes unusable; supply private pseudo devices.
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--bind',
      root,
      root,
      '--ro-bind',
      suite.archives,
      suite.archives,
      '--tmpfs',
      '/var/lib',
      '--bind',
      fixture.stateRoot,
      stateRoot,
      '--tmpfs',
      '/usr/local/bin',
      // The worker runs on the bun that installed it, which for an ordinary account lives under the emptied directory.
      '--ro-bind',
      workerExecutable,
      workerExecutable,
      '--overlay-src',
      '/etc',
      '--tmp-overlay',
      '/etc',
      '--ro-bind',
      machineProfile,
      '/etc/stitchdevkit',
      '--ro-bind',
      fixture.controllerBin,
      controllerBin,
      '--tmpfs',
      path.resolve(import.meta.dir, '../../../../..'),
      '--setenv',
      'TMPDIR',
      privateTmp,
      '--chdir',
      fixture.consumerRoot,
      controllerBin,
      'consumer-update',
      fixture.consumerRoot,
      '--issuer',
      'test-issuer',
      '--json',
    ],
    fixture.consumerRoot,
    { timeoutMs: 120_000 },
  );
  // The runtime's suite cache is private to the namespace. No production paths are written.
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const OutputSchema = z.object({
    code: z.number().nullable(),
    terminalPhase: z.string().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
  });
  const terminal = OutputSchema.parse(JSON.parse(result.stdout.trim()));
  assert.equal(terminal.terminalPhase, 'refused', JSON.stringify(terminal).slice(-4096));
  assert.equal(terminal.code, 1);
  assert.match(terminal.stderr ?? '', /Consumer update cancelled before admission/);
  const ObservationSchema = z.object({
    refusals: z.array(z.unknown()),
    proofs: z.array(
      z.object({ lease: z.object({ phase: z.literal('awaiting-admission') }) }),
    ),
  });
  const observation = ObservationSchema.parse(
    JSON.parse(await readFile(path.join(root, 'observation.json'), 'utf8')),
  );
  assert.equal(observation.refusals.length, 0);
  assert.equal(observation.proofs.length, 1);
  assert.equal(await fileSha256(receiptFile), before);
  return {
    terminalPhase: terminal.terminalPhase,
    cancellation: 'before-admission',
    proofs: observation.proofs.length,
    receiptUnchanged: true,
  };
}
