import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runFiniteCommand } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { installFailureCodeOf } from '../src/node/update/install-terminal.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import {
  CandidateStepTimedOut,
  verifyInstalledNodeSurface,
} from '../src/node/update/verification.ts';
import { describeRunWorkloadFailure } from '../src/run/workload/errors.ts';
import { configured, verified } from './fixtures/node-update-node.ts';
import { offerUpdateRelease } from './fixtures/node-update-origin.ts';

const tempRoot = temporaryRoots();

const VERSION = '9.8.7';

/**
 * An installed generation whose `apps` is a script: it answers `exports`, `--version` and `list`
 * as a healthy one does, except the one command named in `stalls`, which never returns. The
 * commands run through the package's own bounded runner with a deadline of 200 ms in place of
 * the declared one, so the timeout is the runner's real one and the test does not wait 15 s.
 */
async function generationWhose(stalls: 'exports' | '--version' | 'list') {
  const targetRoot = await tempRoot('self-verification-step-');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  const generation = path.join(paths.libraryRoot, VERSION);
  await mkdir(generation, { recursive: true });
  await mkdir(path.dirname(paths.executable), { recursive: true });
  await mkdir(paths.binRoot, { recursive: true });
  const script = path.join(generation, 'apps');
  const exported = path.join(paths.binRoot, 'devkit');
  await writeFile(
    script,
    [
      '#!/bin/sh',
      `if [ "$1" = "${stalls}" ]; then exec sleep 60; fi`,
      'case "$1" in',
      `  exports) printf '%s' '${JSON.stringify({
        schema: 'node-export-inventory/v1',
        entries: [
          {
            command: 'devkit',
            effect: 'read',
            path: exported,
            status: 'installed',
            target: script,
          },
        ],
        readCommands: ['devkit'],
        mutatingCommands: [],
      })}' ;;`,
      `  --version) echo 'apps ${VERSION}' ;;`,
      '  list) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(script, 0o755);
  if (path.resolve(paths.executable) !== script) await symlink(script, paths.executable);
  await symlink(script, exported);
  const declared: number[] = [];
  const refusal = await verifyInstalledNodeSurface({
    paths,
    targetRoot,
    version: VERSION,
    run: (command) => {
      declared.push(command.timeoutMs ?? Number.NaN);
      return runFiniteCommand({ ...command, timeoutMs: 200 });
    },
  }).then(
    () => 'verified',
    (error: unknown) => error,
  );
  if (!(refusal instanceof NodeUpdateRefusal))
    throw new Error(`expected a refusal, got ${String(refusal)}`);
  return { refusal, declared, binRoot: paths.binRoot };
}

describe('a self-verification command that outlives its deadline', () => {
  test('is named when it is the read of the exported commands', async () => {
    const { refusal, declared, binRoot } = await generationWhose('exports');

    expect(refusal.externalDetail()).toBe(
      'node-update-candidate-export-mismatch: exports-read-timeout',
    );
    expect(describeRunWorkloadFailure(refusal)).toBe(
      [
        'node-update-candidate-export-mismatch: exports-read-timeout [candidate-export-mismatch]',
        `apps exports ${binRoot} --json did not finish within 30 s [exports-read-timeout]`,
      ].join('\n'),
    );
    expect(declared).toEqual([30_000]);
  });

  test('is named when it is the read of the version', async () => {
    const { refusal, declared } = await generationWhose('--version');

    expect(refusal.externalDetail()).toBe(
      'node-update-candidate-version-mismatch: version-read-timeout',
    );
    expect(describeRunWorkloadFailure(refusal)).toContain(
      'apps --version did not finish within 30 s [version-read-timeout]',
    );
    expect(declared).toEqual([30_000, 30_000]);
  });

  test('is named when it is the read of the snapshot, and to the machine that asked', async () => {
    const { refusal, declared } = await generationWhose('list');

    expect(refusal.externalDetail()).toBe(
      'node-update-candidate-read-failed: snapshot-read-timeout',
    );
    expect(describeRunWorkloadFailure(refusal)).toContain(
      'apps list --json did not finish within 30 s [snapshot-read-timeout]',
    );
    expect(declared).toEqual([30_000, 30_000, 30_000]);
    /* An installer that ends on it reports the step, not the bare word `timeout`. */
    expect(installFailureCodeOf(refusal)).toBe('snapshot-read-timeout');
  });

  test('reports unavailable for a timed-out check on an unchanged generation, while wrong answers and post-install timeouts stay failed', async () => {
    const node = await configured('2.0.0');

    const timedOut = await runNodeUpdate({
      platform: 'linux',
      euid: 0,
      targetRoot: node.targetRoot,
      request: { mode: 'apply' },
      verify: async () => {
        const cause = new CandidateStepTimedOut(
          'snapshot-read',
          ['apps', 'list', '--json'],
          30_000,
        );
        throw new NodeUpdateRefusal('candidate-read-failed', {
          qualifier: cause.code,
          cause,
        });
      },
    });
    expect(timedOut.status).toBe('unavailable');
    expect(timedOut.selfVerification).toBe('not-run');
    expect(timedOut.detail).toBe(
      'node-update-candidate-read-failed: snapshot-read-timeout',
    );
    const failures = await readdir(
      path.join(node.stateRoot, NODE_UPDATE_FAILURES_DIRECTORY),
    );
    expect(failures.some((name) => name.includes('.self-verification.'))).toBe(true);

    /* The next check that answers correctly is current, whatever the timed-out one recorded. */
    const answered = await runNodeUpdate({
      platform: 'linux',
      euid: 0,
      targetRoot: node.targetRoot,
      request: { mode: 'apply' },
      verify: async (input) => verified(input),
    });
    expect(answered.status).toBe('current');
    expect(answered.selfVerification).toBe('verified');

    const wrongAnswer = await runNodeUpdate({
      platform: 'linux',
      euid: 0,
      targetRoot: node.targetRoot,
      request: { mode: 'apply' },
      verify: async () => {
        throw new NodeUpdateRefusal('candidate-version-mismatch');
      },
    });
    expect(wrongAnswer.status).toBe('failed');
    expect(wrongAnswer.selfVerification).toBe('failed');

    await offerUpdateRelease({ ...node, version: '3.0.0' });
    const postInstallTimeout = await runNodeUpdate({
      platform: 'linux',
      euid: 0,
      targetRoot: node.targetRoot,
      request: { mode: 'apply' },
      apply: async ({ version, onStage }) => {
        onStage?.('install', 'started');
        const nextGeneration = path.join(node.libraryRoot, version);
        await mkdir(nextGeneration, { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(nextGeneration, path.join(node.libraryRoot, 'current'));
        onStage?.('install', 'completed');
        return { ok: true, detail: `installed ${version}` };
      },
      verify: async () => {
        const cause = new CandidateStepTimedOut(
          'version-read',
          ['apps', '--version'],
          30_000,
        );
        throw new NodeUpdateRefusal('candidate-version-mismatch', {
          qualifier: cause.code,
          cause,
        });
      },
    });
    expect(postInstallTimeout.status).toBe('failed');
    expect(postInstallTimeout.selfVerification).toBe('failed');
  });
});
