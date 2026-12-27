import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { collectProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { osAccountOf } from '../../src/os-account.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import type { NodeRunPlace } from '../src/node/run-place-acquire.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';
import { runInNodePlace } from '../src/node/run-place-command.ts';
import {
  observeNamedRunDirectory,
  readNamedRunSnapshot,
} from '../src/run/named-run-observation.ts';
import {
  type NamedRunRecord,
  namedRunLeaseHeld,
  registerNamedRun,
} from '../src/run/named-run-store.ts';
import { NodeNamedRunSnapshotSchema } from '../src/run-observation.ts';

const roots = temporaryRoots();
const unmanaged = async (): Promise<NodeRunPlace> => ({ status: 'unmanaged' });

async function readRuns(directory: string) {
  const snapshot = NodeNamedRunSnapshotSchema.parse(
    await readNamedRunSnapshot(directory),
  );
  if (snapshot.status !== 'ok') throw new Error(snapshot.reason);
  return snapshot.runs;
}

function inRun<T>(directory: string, label: string, action: () => Promise<T>) {
  return withNodeRunPlace({
    label,
    projectId: 'fixture-project',
    inside: async () => {
      throw new Error('unexpected held place');
    },
    granted: async () => {
      throw new Error('unexpected granted place');
    },
    unmanaged: action,
    deps: { held: () => null, take: unmanaged, namedRunDirectory: directory },
  });
}

async function ownRecord(label: string): Promise<NamedRunRecord> {
  const identity = await observeProcessInstance(process.pid);
  if (identity.state !== 'observed') throw new Error('test process identity unavailable');
  return {
    schema: 'node-named-run/v1',
    run: {
      id: randomUUID(),
      parentId: null,
      label,
      startedAt: new Date().toISOString(),
      pid: process.pid,
      projectId: null,
    },
    process: identity.instance,
  };
}

test('nested stages share one parent while independent runs with the same name have distinct IDs', async () => {
  const directory = path.join(await roots('named-run-parallel-'), 'runs');
  const bothActive = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = inRun(directory, 'full-gate', () =>
    inRun(directory, 'test-stage', async () => {
      bothActive.resolve();
      await finish.promise;
    }),
  );
  try {
    await bothActive.promise;
    await inRun(directory, 'full-gate', async () => {
      const runs = await readRuns(directory);
      const parents = runs.filter((run) => run.parentId === null);
      const stage = runs.find((run) => run.label === 'test-stage');
      expect(parents.map((run) => run.label)).toEqual(['full-gate', 'full-gate']);
      expect(new Set(parents.map((run) => run.id)).size).toBe(2);
      expect(parents.some((run) => run.id === stage?.parentId)).toBe(true);
      expect(runs.every((run) => run.projectId === 'fixture-project')).toBe(true);
      expect(Object.keys(stage ?? {}).sort()).toEqual([
        'id',
        'label',
        'parentId',
        'pid',
        'projectId',
        'startedAt',
      ]);
      expect(Date.parse(stage?.startedAt ?? '')).toBeLessThanOrEqual(Date.now());
    });
  } finally {
    finish.resolve();
    await first;
  }
  expect(await readRuns(directory)).toEqual([]);
  expect(await readdir(directory)).toEqual([]);
});

test('CLI writes the project while it runs and preserves its own exit code on failure', async () => {
  const directory = path.join(await roots('named-run-cli-'), 'runs');
  const exit = await runNodePlaceCli(
    [
      '--label',
      'check',
      '--kind',
      'test',
      '--project',
      'named-project',
      '--',
      '/bin/sh',
      '-c',
      'exit 23',
    ],
    {
      run: (input) =>
        runInNodePlace({
          ...input,
          deps: {
            held: () => null,
            take: unmanaged,
            namedRunDirectory: directory,
            execute: async (argv, environment) => {
              expect(await readRuns(directory)).toEqual([
                expect.objectContaining({
                  label: 'check',
                  projectId: 'named-project',
                  parentId: null,
                  pid: process.pid,
                }),
              ]);
              expect(argv).toEqual(['/bin/sh', '-c', 'exit 23']);
              expect(environment).toHaveProperty('declared.DEVKIT_NAMED_RUN');
              return 23;
            },
          },
        }),
    },
  );
  expect(exit).toBe(23);
  expect(await readRuns(directory)).toEqual([]);
  await expect(
    inRun(directory, 'throws', async () => {
      throw new Error('callback error');
    }),
  ).rejects.toThrow('callback error');
  expect(await readRuns(directory)).toEqual([]);
});

test('an absent source is empty while bad layout and malformed records are unavailable', async () => {
  const root = await roots('named-run-invalid-');
  const directory = path.join(root, 'runs');
  expect(await readRuns(directory)).toEqual([]);
  const file = path.join(root, 'file');
  await writeFile(file, 'not a directory');
  expect(await readNamedRunSnapshot(file)).toMatchObject({
    status: 'unavailable',
    reason: 'store-unreadable',
  });
  expect(await inRun(file, 'still-runs', async () => 7)).toEqual({
    status: 'done',
    value: 7,
  });

  const record = await ownRecord('invalid');
  const release = await registerNamedRun(directory, record);
  try {
    await writeFile(path.join(directory, record.run.id, 'run.json'), '{bad');
    expect(await readNamedRunSnapshot(directory)).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });
  } finally {
    await release();
  }
});

test('a reused PID and every still-running descendant of its expired record are excluded', async () => {
  const directory = path.join(await roots('named-run-reused-'), 'runs');
  const parent = await ownRecord('previous-lifetime');
  parent.process.startId = (BigInt(parent.process.startId) + 1n).toString();
  const child = await ownRecord('orphan-stage');
  child.run.parentId = parent.run.id;
  const independent = await ownRecord('other-gate');
  const leases = await Promise.all(
    [parent, child, independent].map((record) => registerNamedRun(directory, record)),
  );
  try {
    expect(await readRuns(directory)).toEqual([independent.run]);
  } finally {
    await Promise.all(leases.map((release) => release()));
  }
});

test('an unreadable process differs from a callback removed while its owner was being probed', async () => {
  const directory = path.join(await roots('named-run-probe-'), 'runs');
  const record = await ownRecord('long-lived-owner');
  const release = await registerNamedRun(directory, record);
  try {
    await expect(
      observeNamedRunDirectory(directory, async () => ({
        liveness: 'not-probed',
        identity: 'unavailable',
      })),
    ).rejects.toThrow('process-unavailable');
  } finally {
    expect(
      await observeNamedRunDirectory(directory, async () => {
        await release();
        return { liveness: 'alive', identity: 'matched' };
      }),
    ).toEqual([]);
  }
});

test('a returned callback releases its kernel lease even if its record cannot be removed by path', async () => {
  const root = await roots('named-run-no-cleanup-');
  const directory = path.join(root, 'runs');
  const displaced = path.join(root, 'displaced');
  expect(
    await inRun(directory, 'held-until-return', async () => {
      expect((await readRuns(directory)).map((run) => run.label)).toEqual([
        'held-until-return',
      ]);
      await rename(directory, displaced);
      return 23;
    }),
  ).toEqual({ status: 'done', value: 23 });
  await rename(displaced, directory);
  expect(await readdir(directory)).toHaveLength(1);
  expect(await readRuns(directory)).toEqual([]);
  await inRun(directory, 'next-run', async () => 0);
  expect(await readdir(directory)).toEqual([]);
});

/**
 * The lease of a killed owner ends with its last descriptor. A process the owner was starting when it
 * was killed holds a copy between `vfork` and `exec`: 8 kills of 549 left one, for 31 ms at most.
 */
function leaseEnds(directory: string, id: string): Promise<unknown> {
  return until(
    async () => !(await namedRunLeaseHeld(directory, id)),
    10_000,
    'the lease of the killed owner ends',
  );
}

test('an abrupt owner exit removes the run from observation while its crash record remains', async () => {
  const directory = path.join(await roots('named-run-killed-'), 'runs');
  const fixture = `
    import { withNodeRunPlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place.ts'))};
    await withNodeRunPlace({
      label: 'killed-owner', projectId:'fixture-project',
      inside: () => { throw new Error('unexpected held place'); },
      granted: () => { throw new Error('unexpected granted place'); },
      unmanaged: async () => { await Bun.stdin.text(); },
      deps: { held: () => null, take: async () => ({ status: 'unmanaged' }), namedRunDirectory: ${JSON.stringify(directory)} },
    });`;
  const child = spawnUnderTest([process.execPath, '-e', fixture], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'inherit',
    detached: false,
  });
  try {
    await until(
      async () => (await readRuns(directory)).some((run) => run.pid === child.pid),
      10_000,
      'the owner registers the named run',
    );
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
  const [record] = await readdir(directory);
  expect(
    record && (await readFile(path.join(directory, record, 'run.json'), 'utf8')),
  ).toContain('killed-owner');
  expect(await readRuns(directory)).toEqual([]);
  if (record !== undefined) await leaseEnds(directory, record);
  await inRun(directory, 'new-root', async () => 0);
  expect(await readdir(directory)).toEqual([]);
});

test('an owner killed between publishing its record and removing the staged copy is reclaimed by the next root', async () => {
  const directory = path.join(await roots('named-run-staged-'), 'runs');
  const fixture = `
    import { withNodeRunPlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place.ts'))};
    await withNodeRunPlace({
      label: 'killed-while-publishing', projectId:'fixture-project',
      inside: () => { throw new Error('unexpected held place'); },
      granted: () => { throw new Error('unexpected granted place'); },
      unmanaged: async () => { await Bun.stdin.text(); },
      deps: { held: () => null, take: async () => ({ status: 'unmanaged' }), namedRunDirectory: ${JSON.stringify(directory)} },
    });`;
  const child = spawnUnderTest([process.execPath, '-e', fixture], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'inherit',
    detached: false,
  });
  try {
    await until(
      async () => (await readRuns(directory)).some((run) => run.pid === child.pid),
      10_000,
      'the owner registers the named run',
    );
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
  const [record] = await readdir(directory);
  if (record === undefined)
    throw new Error('expected the killed run to leave its record');
  /* What `link` then `unlink` leaves when the kill lands between the two: the staged copy. */
  await writeFile(
    path.join(directory, record, `.stitchkit-${'0'.repeat(24)}.tmp`),
    'staged',
  );
  await leaseEnds(directory, record);
  await inRun(directory, 'next-root', async () => 0);
  expect(await readdir(directory)).toEqual([]);
});

function childRun(directory: string, parent: string | undefined) {
  const environment = { ...Bun.env };
  delete environment.DEVKIT_NAMED_RUN;
  if (parent !== undefined) environment.DEVKIT_NAMED_RUN = parent;
  const fixture = `
    import { withNodeRunPlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place.ts'))};
    import { readNamedRunSnapshot } from ${JSON.stringify(import.meta.resolve('../src/run/named-run-observation.ts'))};
    const directory = ${JSON.stringify(directory)};
    await withNodeRunPlace({
      label: 'nested-stage', projectId: 'fixture-project',
      inside: () => { throw new Error('unexpected held place'); },
      granted: () => { throw new Error('unexpected granted place'); },
      unmanaged: async () => { console.log(JSON.stringify(await readNamedRunSnapshot(directory))); },
      report: (line) => console.error(line),
      deps: { held: () => null, take: async () => ({ status: 'unmanaged' }), namedRunDirectory: directory },
    });`;
  return collectProcess(
    spawnUnderTest([process.execPath, '-e', fixture], {
      env: environment,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  );
}

test('a child process joins the parent named in its environment and says why it cannot', async () => {
  const directory = path.join(await roots('named-run-environment-'), 'runs');
  const parent = await ownRecord('wrapper');
  const release = await registerNamedRun(directory, parent);
  try {
    const joined = await childRun(directory, parent.run.id);
    expect(joined.exitCode).toBe(0);
    const snapshot = NodeNamedRunSnapshotSchema.parse(JSON.parse(joined.stdout));
    expect(snapshot.status === 'ok' && snapshot.runs.map((run) => run.parentId)).toEqual([
      null,
      parent.run.id,
    ]);
  } finally {
    await release();
  }
  const gone = await childRun(directory, parent.run.id);
  expect(gone.stderr).toContain(
    `named run observation skipped: parent run ${parent.run.id} is not registered`,
  );
  const malformed = await childRun(directory, 'not-a-run');
  expect(malformed.stderr).toContain(
    'named run observation skipped: DEVKIT_NAMED_RUN is not a run ID',
  );
  expect(await readRuns(directory)).toEqual([]);
});

test('the default directory is the account database home under the node root, not HOME', async () => {
  const elsewhere = absentPath(await roots('named-run-home-'), 'home');
  const nodeRoot = await roots('named-run-node-root-');
  const fixture = `
    import { namedRunDirectory } from ${JSON.stringify(import.meta.resolve('../src/run/named-run-store.ts'))};
    console.log(await namedRunDirectory());`;
  const answer = await collectProcess(
    spawnUnderTest([process.execPath, '-e', fixture], {
      env: { ...Bun.env, HOME: elsewhere, [NODE_ROOT_ENVIRONMENT]: nodeRoot },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  );
  const { home } = await osAccountOf(process.geteuid?.() ?? -1);
  expect(answer.stdout.trim()).toBe(
    path.join(nodeRoot, home, '.local/state/stitchdevkit/named-runs'),
  );
  expect(answer.stdout).not.toContain(elsewhere);
});
