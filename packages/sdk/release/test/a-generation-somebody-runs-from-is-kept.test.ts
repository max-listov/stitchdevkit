import { describe, expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { generationInUse } from '../src/host-apps/generation-in-use.ts';
import { reclaimNodeSurfaces } from '../src/host-apps/generations.ts';
import { cleanupDevGenerations } from '../src/node/update/dev-build.ts';

/**
 * A run waits in the queue for hours and was started by the generation of that moment. An install
 * that removes the generation under it takes away the file the run may have to start once more.
 */
const tempRoot = temporaryRoots();

/** A program that runs until it is stopped. */
const STAYS = ['-e', 'setInterval(() => {}, 1_000_000)'];

async function library(names: readonly string[]): Promise<string> {
  const root = path.join(await tempRoot('devkit-in-use-'), 'apps');
  for (const name of names) {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(path.join(root, name, 'profile.json'), '{}');
  }
  return root;
}

/** `work` while a program that lies in the generation runs, as the command of a waiting run does. */
async function whileItRuns(
  directory: string,
  work: (pid: number) => Promise<void>,
): Promise<void> {
  const program = path.join(directory, 'devkit');
  await copyFile(process.execPath, program, constants.COPYFILE_FICLONE);
  await chmod(program, 0o755);
  /* Named by one word, as a person types it: the list of commands does not show the path. */
  const child = spawnUnderTest([program, ...STAYS], { argv0: 'devkit' });
  try {
    await until(async () => (await generationInUse(directory)) !== null);
    await work(child.pid);
  } finally {
    await stopProcessGroup(child);
  }
}

describe('a generation of the node somebody runs from', () => {
  test('stays when a build of a tree is delivered, and goes once the run has ended', async () => {
    const root = await library(['1.2.3-dev.aaaaaaaa', '1.2.3-dev.bbbbbbbb', '1.2.2']);
    await whileItRuns(path.join(root, '1.2.3-dev.aaaaaaaa'), async (pid) => {
      expect(await generationInUse(path.join(root, '1.2.3-dev.aaaaaaaa'))).toBe(
        `process ${pid} runs from it`,
      );
      expect(await cleanupDevGenerations(root, '1.2.3-dev.cccccccc')).toEqual([
        '1.2.3-dev.bbbbbbbb',
      ]);
      expect((await readdir(root)).sort()).toEqual(['1.2.2', '1.2.3-dev.aaaaaaaa']);
    });
    expect(await cleanupDevGenerations(root, '1.2.3-dev.cccccccc')).toEqual([
      '1.2.3-dev.aaaaaaaa',
    ]);
  });

  test('stays beyond the number of signed releases a node keeps', async () => {
    const root = await library(['1.0.0', '1.1.0', '1.2.0', '1.3.0']);
    await whileItRuns(path.join(root, '1.0.0'), async () => {
      const reclaimed = await reclaimNodeSurfaces({ libraryRoot: root, retain: 2 });
      expect(reclaimed.map(({ version }) => version)).toEqual(['1.1.0']);
    });
    expect((await readdir(root)).sort()).toEqual(['1.0.0', '1.2.0', '1.3.0']);
  });

  test('is not held by a program that only names it in its environment', async () => {
    const root = await library(['1.0.0']);
    const directory = path.join(root, '1.0.0');
    const child = spawnUnderTest([process.execPath, ...STAYS], {
      env: { PATH: `${directory}:/usr/bin:/bin` },
    });
    try {
      expect(await generationInUse(directory)).toBeNull();
    } finally {
      await stopProcessGroup(child);
    }
  });

  test('stays when the machine cannot say who runs', async () => {
    const root = await library(['1.2.3-dev.aaaaaaaa']);
    expect(
      await cleanupDevGenerations(root, undefined, async () => 'lsof is not on PATH'),
    ).toEqual([]);
    expect(await readdir(root)).toEqual(['1.2.3-dev.aaaaaaaa']);
  });
});
