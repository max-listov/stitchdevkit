import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeEventPageSchema } from '../src/node/events/contract.ts';
import { NodeSnapshotSchema } from '../src/node/snapshot/contract.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { baseProfile } from './fixtures/node-profile-file.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

test('the installed reader and its events agree on the queue of the node, and a profile elsewhere is isolated', async () => {
  const nodeRoot = await tempRoot('resident-account-queue-');
  const environmentWith = {
    [NODE_ROOT_ENVIRONMENT]: nodeRoot,
    [REFUSE_REAL_NODE_ROOT_ENVIRONMENT]: '1',
  };
  const { profileFile, stateRoot } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const elsewhere = path.join(nodeRoot, 'elsewhere/profile.json');
  await mkdir(stateRoot, { recursive: true });
  const accountRoot = await stageRunQueue(nodeRoot, 1);
  for (const file of [profileFile, elsewhere]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ ...baseProfile, stateRoot }));
  }
  const held = await admitRun({
    stateRoot: accountRoot,
    concurrentRuns: 1,
    label: 'building',
    kind: 'build',
  });
  if (held.status !== 'admitted') throw new Error('Expected to occupy the free place');
  const waiter = await enterRunQueue({
    stateRoot: accountRoot,
    label: 'waiting',
    waitSeconds: 30,
    kind: 'test',
  });
  try {
    for (const explicit of [true, false]) {
      const raw = await requireProcess(
        [
          process.execPath,
          '--no-env-file',
          path.join(import.meta.dir, 'fixtures/account-queue-reader.ts'),
          ...(explicit ? [elsewhere] : []),
        ],
        nodeRoot,
        { environmentWith, timeoutMs: 15_000 },
      );
      const observation = JSON.parse(raw);
      const runs = NodeSnapshotSchema.parse(observation.snapshot).sections.runs;
      const page = NodeEventPageSchema.parse(observation.page);
      if (explicit) {
        expect(runs?.status).toBe('not-applicable');
        expect(page.events).toEqual([]);
      } else {
        expect(runs).toMatchObject({
          status: 'ok',
          data: {
            active: [{ id: held.admissionId }],
            queued: [{ label: 'waiting' }],
          },
        });
        expect(page.events.map((event) => event.kind)).toEqual([
          'run.queued',
          'run.started',
        ]);
        expect(page.events[1]?.subject.id).toBe(held.admissionId);
        for (const event of page.events) {
          expect(event.ref).toEqual({
            operation: 'node-snapshot-read',
            input: { sections: ['runs'] },
          });
        }
      }
    }
  } finally {
    await waiter.leave();
    await held.release();
  }
});
