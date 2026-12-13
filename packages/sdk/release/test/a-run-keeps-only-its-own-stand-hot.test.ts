import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  inspectNodeActiveRuns,
  measureStandActivity,
  standRuns,
} from '../src/node/dev-stands/activity.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { admitRun, releaseRun } from '../src/run/admission.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();

function stand(id: string, projectRoot: string) {
  return {
    id,
    projectId: id,
    projectRoot,
    permanent: false,
    recoverablePaths: ['node_modules'],
    roles: [],
  };
}

/*
 * A stand is hot while somebody works in it. A run is work in the tree it runs in: a gate in one
 * repository says nothing about a stand in another, and it neither keeps that stand hot nor dates
 * its `since`. The node's run is placed by its working directory, as `/proc` shows it.
 */
test('a run keeps hot the stand it runs in, and no other', async () => {
  const stateRoot = await tempRoot('devkit-stand-runs-state-');
  const trees = await tempRoot('devkit-stand-runs-trees-');
  const procRoot = await tempRoot('devkit-stand-runs-proc-');
  const shop = path.join(trees, 'shop');
  const lab = path.join(trees, 'lab');
  for (const dir of [shop, path.join(shop, 'packages/api'), lab]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path.join(shop, 'index.ts'), 'export {};\n');
  await writeFile(path.join(lab, 'index.ts'), 'export {};\n');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
        concurrentRuns: 1,
      },
    }),
  );
  const held = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'shop-tests',
  });
  if (held.status !== 'admitted') throw new Error('the free place was refused');
  /* The run holding the place works in a directory under the shop's tree. */
  await mkdir(path.join(procRoot, String(process.pid)), { recursive: true });
  await symlink(
    path.join(shop, 'packages/api'),
    path.join(procRoot, String(process.pid), 'cwd'),
  );

  const runs = await inspectNodeActiveRuns({
    stateRoot,
    profileFile,
    procRoot,
    ownCgroup: null,
  });
  if (runs.status !== 'ok') throw new Error(`runs ${runs.reason}`);
  expect(runs.count).toBe(1);

  const shopActivity = await measureStandActivity({
    stand: stand('shop-dev', shop),
    stateRoot,
    activeRuns: runs,
  });
  const labActivity = await measureStandActivity({
    stand: stand('lab-dev', lab),
    stateRoot,
    activeRuns: runs,
  });
  expect([shopActivity.activeRuns, shopActivity.activeRunsSince]).toEqual([
    1,
    runs.earliestStartedAt,
  ]);
  expect([labActivity.activeRuns, labActivity.activeRunsSince]).toEqual([0, null]);

  /* A run whose directory cannot be read heats no stand, and holds the park of every one. */
  const unplaced = await inspectNodeActiveRuns({
    stateRoot,
    profileFile,
    procRoot: await tempRoot('devkit-stand-runs-unreadable-proc-'),
    ownCgroup: null,
  });
  if (unplaced.status !== 'ok') throw new Error(`runs ${unplaced.reason}`);
  expect((await standRuns({ projectRoot: lab }, unplaced, false)).count).toBe(0);
  expect((await standRuns({ projectRoot: lab }, unplaced, true)).count).toBe(1);

  await releaseRun({ stateRoot, admissionId: held.admissionId });
});
