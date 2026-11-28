import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { CONSUMER_ORIGIN_ISSUER_FILE } from '../src/consumer-update/origin-host.ts';
import { consumerOriginProfilePath } from '../src/consumer-update/origin-profile.ts';
import { packedBinMember } from '../src/packed-bin-contract.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';
import { observePackedOwnerNamespace } from './fixtures/packed-owner-namespace.ts';
import { qualifiedSuite } from './fixtures/qualified-suite.ts';

const tempRoot = temporaryRoots();

test('published standalone declared updater refuses receipt-only apply before any peer or origin lookup', async () => {
  const root = await tempRoot('consumer-owner-packed-');
  const artifact = await packDevkitArtifact(path.join(root, 'pack'));
  const extracted = path.join(root, 'extracted');
  await mkdir(extracted);
  await requireProcess(['tar', '-xzf', artifact.archivePath, '-C', extracted], root);
  const metadata = z
    .object({ entrypoints: z.object({ update: z.string() }) })
    .parse(
      JSON.parse(await readFile(path.join(extracted, 'package/package.json'), 'utf8')),
    );
  const updater = path.join(extracted, packedBinMember(metadata.entrypoints.update));
  const consumer = path.join(root, 'consumer');
  await mkdir(consumer);
  /* A machine with no owning command on its path: the updater names the command to run. */
  const withoutOwner = { PATH: '/usr/bin:/bin' };
  const applied = await runProcess(
    [process.execPath, updater, consumer, '--json'],
    consumer,
    { environmentWith: withoutOwner },
  );
  expect(applied.exitCode).toBe(1);
  expect(applied.stderr).toContain('devkit consumer-update');
  expect(applied.stderr).toContain('--issuer <wire-node-id>');
  /* A machine with one: the apply is handed to it, and its answer and exit code are the updater's. */
  const owner = path.join(root, 'owner-bin');
  await mkdir(owner);
  await writeFile(
    path.join(owner, 'devkit'),
    '#!/bin/sh\nprintf \'{"relayed":"%s"}\n\' "$*"\nexit 4\n',
  );
  await chmod(path.join(owner, 'devkit'), 0o755);
  const handedOff = await runProcess(
    [process.execPath, updater, consumer, '--json', '--align'],
    consumer,
    { environmentWith: { PATH: `${owner}:/usr/bin:/bin` } },
  );
  expect(handedOff.exitCode).toBe(4);
  /* The machine's origin profile may name an issuer; the rest of the request is the updater's own. */
  expect(handedOff.stdout).toContain(`"relayed":"consumer-update ${consumer} `);
  expect(handedOff.stdout).toContain(' --align --json');
  const machine = path.join(root, 'machine');
  const policyDirectory = path.dirname(
    consumerOriginProfilePath({ targetRoot: machine }),
  );
  await mkdir(policyDirectory, { recursive: true });
  const policyFile = path.join(policyDirectory, CONSUMER_ORIGIN_ISSUER_FILE);
  const policyEnvironment = {
    PATH: `${owner}:/usr/bin:/bin`,
    DEVKIT_NODE_ROOT: machine,
  };
  for (const malformed of ['{', JSON.stringify({ issuerNode: 'node-a' })]) {
    await writeFile(policyFile, malformed);
    const refused = await runProcess(
      [process.execPath, updater, consumer, '--json'],
      consumer,
      { environmentWith: policyEnvironment },
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('consumer-origin-issuer-unreadable');
    expect(refused.stdout).not.toContain('relayed');
  }
  await writeFile(
    policyFile,
    JSON.stringify({ schema: 'consumer-origin-issuer/v1', issuerNode: 'node-a' }),
  );
  const selected = await runProcess(
    [process.execPath, updater, consumer, '--json'],
    consumer,
    { environmentWith: policyEnvironment },
  );
  expect(selected.exitCode).toBe(4);
  expect(selected.stdout).toContain('--issuer node-a --json');
  expect(
    await Bun.file(path.join(consumer, '.devkit/update-authority.json')).exists(),
  ).toBe(false);
  expect(await Bun.file(path.join(consumer, '.devkit/update.lock')).exists()).toBe(false);
  const arbitrary = await runProcess(
    [
      process.execPath,
      updater,
      consumer,
      '--owner-launch',
      crypto.randomUUID(),
      '--json',
      '--trust-key',
      '/consumer-controlled/key',
    ],
    consumer,
  );
  expect(arbitrary.exitCode).toBe(1);
  expect(arbitrary.stderr).toContain('accepts only its native launch token');
  const dry = await runProcess(
    [
      process.execPath,
      updater,
      consumer,
      '--dry-run',
      '--tag',
      'v9.9.9',
      '--staging',
      path.join(root, 'not-a-suite'),
    ],
    consumer,
  );
  expect(dry.exitCode).toBe(1);
  expect(dry.stderr).not.toContain('requires the installed owning launcher');
}, 60_000);

testRequiring(
  missingFrom(
    needs.linux(),
    Bun.which('bwrap') ? null : 'bubblewrap for an isolated machine boundary',
  ),
)(
  'the actual packed worker publishes a native admission proof from its own complete runtime',
  async () => {
    const root = await tempRoot('consumer-owner-qualified-');
    const suite = await qualifiedSuite(root);
    const observation = await observePackedOwnerNamespace(tempRoot, suite);
    expect(observation).toEqual({
      terminalPhase: 'refused',
      cancellation: 'before-admission',
      proofs: 1,
      receiptUnchanged: true,
    });
  },
  180_000,
);
