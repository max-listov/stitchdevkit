import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runScratchRoot } from '../../src/run-scratch-root.ts';
import { LocalBuildMemoryRefusedError } from '../src/build/local-build-memory.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { indexBytes } from './fixtures/local-check-index.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

/** The run directories a check takes, in the account's one scratch root. */
const scratchNames = () => readdir(runScratchRoot()).catch(() => []);

describe('cancelled or inadmissible local checks preserve the index and release scratch', () => {
  test('already-aborted and early-cancelled native checks release their acquired scratch before any gate', async () => {
    const fixture = await createLoopbackDeployFixture();
    const beforeIndex = await indexBytes(fixture.projectRoot);
    const beforeScratch = new Set(await scratchNames());
    for (const alreadyAborted of [true, false]) {
      const controller = new AbortController();
      const reason = new Error(
        alreadyAborted ? 'fixture-already-cancelled' : 'fixture-early-cancelled',
      );
      if (alreadyAborted) controller.abort(reason);
      const project = defineReleaseProject({
        ...fixture.config.project,
        runtime: {
          ...fixture.config.project.runtime,
          assertCurrent: async (candidate) => {
            const current = await fixture.config.project.runtime.assertCurrent(candidate);
            controller.abort(reason);
            return current;
          },
        },
        componentCommands: { gates: {}, builds: {} },
      });
      await expect(
        runLocalReleaseCheck({
          project,
          projectRoot: fixture.projectRoot,
          signal: controller.signal,
        }),
      ).rejects.toBe(reason);
      expect(await indexBytes(fixture.projectRoot)).toEqual(beforeIndex);
      expect(
        (await scratchNames()).filter(
          (name) => name.startsWith('devkit-local-check-') && !beforeScratch.has(name),
        ),
      ).toEqual([]);
    }
  });

  test('impossible declared install budget has a publicly narrowable error and cleans candidate/index', async () => {
    const fixture = await createLoopbackDeployFixture();
    const beforeIndex = await indexBytes(fixture.projectRoot);
    const beforeScratch = new Set(await scratchNames());
    const marker = path.join(fixture.root, 'inadmissible-install-started');
    const project = defineReleaseProject({
      ...fixture.config.project,
      commands: {
        ...fixture.config.project.commands,
        install: {
          executable: process.execPath,
          args: ['-e', `await Bun.write(${JSON.stringify(marker)}, 'started');`],
          buildResourceLimits: { memoryMb: 1048576 },
        },
      },
      componentCommands: { gates: {}, builds: {} },
    });
    const error = await runLocalReleaseCheck({
      project,
      projectRoot: fixture.projectRoot,
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(LocalBuildMemoryRefusedError);
    if (!(error instanceof LocalBuildMemoryRefusedError)) throw error;
    expect(error.code).toBe('local-build-memory-refused');
    expect(error.detail.reason).toBe('headroom-insufficient');
    expect(error.detail.requiredBytes).toBe(1048576 * 1024 * 1024);
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await indexBytes(fixture.projectRoot)).toEqual(beforeIndex);
    expect(
      (await scratchNames()).filter(
        (name) => name.startsWith('devkit-local-check-') && !beforeScratch.has(name),
      ),
    ).toEqual([]);
  });
});

test('a kernel-confirmed blocked operator pipe cancels the native local check and releases scratch/index', async () => {
  const root = await tempRoot('local-output-cancel-');
  /* Standard output is never read: the pipe stays full, which is the state under test. */
  const child = spawnUnderTest(
    [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/local-check-blocked-output.ts'),
      root,
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
  const errors = streamText(child.stderr);
  const exited = child.exited;
  try {
    await until(
      () => Bun.file(path.join(root, 'sink-full')).exists(),
      // The bound judges a fixture that never starts; a loaded gate host starts it slowly.
      30_000,
      'blocked-sink fixture did not start its native install',
    );
    expect(await Bun.file(path.join(root, 'sink-full')).text()).toBe('full');
    expect(await Bun.file(path.join(root, 'after-output')).exists()).toBe(false);
    const pid = Number(await Bun.file(path.join(root, 'install-started')).text());
    await Bun.write(path.join(root, 'cancel'), 'cancel');
    expect(
      // sleeps: the bound of a race that fails the test when the cancelled check never settles.
      await Promise.race([exited, Bun.sleep(2500).then(() => 'cancel-did-not-settle')]),
    ).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(JSON.parse(await Bun.file(path.join(root, 'result.json')).text())).toEqual({
      reasonPreserved: true,
      indexUnchanged: true,
      remaining: [],
    });
  } finally {
    await stopProcessGroup(child);
    await errors;
  }
}, 10000);
