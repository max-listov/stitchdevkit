import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createNodeJobOwner, type NodeJobRunner } from '../src/node/job/node-job.ts';
import {
  DeclaredNodeJobSchema,
  resolveNodeJobArgv,
} from '../src/node/job/node-job-contract.ts';
import { createNodeJobRunner } from '../src/node/job/node-job-runner.ts';
import { createFileNodeJobStore } from '../src/node/job/node-job-store.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import { createMemoryNodeJobStore } from './fixtures/memory-stores.ts';

/*
 * Work that has to reach the end whether or not whoever started it is still there.
 *
 * Asked first whether such work should simply BE a runtime operation, and the
 * operation record answered: it is required to carry a definition, its revision and
 * the digest of a plan, and a seventy-gigabyte upload has none of the three. So this
 * is the neighbour that shares the durability and not the identity — and these tests
 * hold the four things that make it worth having a node do it at all: it outlives
 * the caller, it never disappears across a restart, its name is the only authority,
 * and it stays out of the definitions.
 */

const tempRoot = temporaryRoots();

const declaration = (overrides: Record<string, unknown> = {}) =>
  DeclaredNodeJobSchema.parse({
    name: 'archive-upload',
    label: 'Upload one archive',
    command: '/opt/fixture-node/bin/upload',
    args: ['--source', '{source}', '--profile', '{profile}'],
    parameters: [
      { name: 'source', kind: 'path', roots: ['/srv/archives'] },
      { name: 'profile', kind: 'enum', values: ['nightly', 'manual'] },
    ],
    limits: { timeoutMs: 60_000, reserveMemoryMb: 64, resourceClass: 'light' },
    ...overrides,
  });

/** A runner that reports when it was asked and finishes only when told to. */
function heldRunner() {
  let release: ((value: { exitCode: number }) => void) | null = null;
  const started: string[] = [];
  const runner: NodeJobRunner = {
    run: async ({ jobId }) => {
      started.push(jobId);
      const outcome = await new Promise<{ exitCode: number }>((resolve) => {
        release = resolve;
      });
      return { exitCode: outcome.exitCode, signal: null, reason: null };
    },
  };
  return {
    runner,
    started,
    finish: (exitCode: number) => release?.({ exitCode }),
  };
}

function owner(input: {
  runner: NodeJobRunner;
  store?: ReturnType<typeof createMemoryNodeJobStore>;
  jobs?: ReturnType<typeof declaration>[];
  bootId?: string;
}) {
  return createNodeJobOwner({
    store: input.store ?? createMemoryNodeJobStore(),
    nodeId: 'node-alpha',
    bootId: async () => input.bootId ?? 'boot-one',
    declarations: input.jobs ?? [declaration()],
    runner: input.runner,
  });
}

const request = () => ({
  requestId: crypto.randomUUID(),
  name: 'archive-upload',
  arguments: { source: '/srv/archives/2026-09.tar', profile: 'nightly' },
});

describe('a job reaches its end after whoever started it is gone', () => {
  test('the accept returns while the work is still running', async () => {
    const held = heldRunner();
    const jobs = owner({ runner: held.runner });
    const started = await jobs.start(request());
    if (started.status !== 'accepted') throw new Error(started.status);
    /*
     * The accept is durable and the work is the node's from here. Awaiting the run
     * inside the accept is exactly the defect this exists to remove: the work would
     * then live as long as the request, which is as long as the terminal.
     */
    expect(started.job.status).toBe('accepted');
    await until(() => held.started.length > 0);
    expect(held.started).toEqual([started.job.jobId]);
    expect((await jobs.lookup(started.job.jobId))?.status).toBe('running');
    held.finish(0);
    await until(
      async () => (await jobs.lookup(started.job.jobId))?.status === 'succeeded',
    );
  });

  test('the caller going away does not reach the work', async () => {
    const held = heldRunner();
    const jobs = owner({ runner: held.runner });
    /*
     * The abort stands in for the socket closing, and the reason it is enough is
     * structural rather than timed: the accept takes no signal. There is no parameter
     * on this path for a request's cancellation to travel along, so the run is held by
     * a controller of the owner's own and a disconnect has nothing to pull. The
     * behavioural half below is the check that nothing has quietly wired one in.
     */
    const caller = new AbortController();
    const started = await jobs.start(request());
    if (started.status !== 'accepted') throw new Error(started.status);
    caller.abort();
    // sleeps: a quiet window: the assertion after it is that nothing further was started or changed.
    await Bun.sleep(5);
    expect((await jobs.lookup(started.job.jobId))?.status).toBe('running');
    held.finish(0);
    await until(
      async () => (await jobs.lookup(started.job.jobId))?.status === 'succeeded',
    );
    const settled = await jobs.lookup(started.job.jobId);
    expect(settled?.status).toBe('succeeded');
    expect(settled?.cancelRequested).toBe(false);
  });

  test('the same request twice is the same job, never a second run', async () => {
    const held = heldRunner();
    const jobs = owner({ runner: held.runner });
    const first = request();
    const one = await jobs.start(first);
    const two = await jobs.start(first);
    if (one.status !== 'accepted' || two.status !== 'already-accepted')
      throw new Error(`${one.status}/${two.status}`);
    expect(two.job.jobId).toBe(one.job.jobId);
    // sleeps: a quiet window: the assertion after it is that nothing further was started or changed.
    await Bun.sleep(5);
    expect(held.started).toHaveLength(1);
  });

  test('a cancelled job says it was cancelled rather than that it failed', async () => {
    const held = heldRunner();
    const jobs = owner({ runner: held.runner });
    const started = await jobs.start(request());
    if (started.status !== 'accepted') throw new Error(started.status);
    await until(() => held.started.length > 0);
    await jobs.cancel(started.job.jobId);
    held.finish(143);
    await until(
      async () => (await jobs.lookup(started.job.jobId))?.status === 'cancelled',
    );
  });
});

describe('a job that did not finish is declared interrupted, never absent', () => {
  test('a record from another boot names the reboot', async () => {
    const store = createMemoryNodeJobStore();
    const held = heldRunner();
    const before = owner({ runner: held.runner, store, bootId: 'boot-one' });
    const started = await before.start(request());
    if (started.status !== 'accepted') throw new Error(started.status);
    await until(() => held.started.length > 0);
    /* The machine came back, so the owner is new and the boot is different. */
    const after = owner({ runner: heldRunner().runner, store, bootId: 'boot-two' });
    const recovered = await after.recoverAll();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe('interrupted');
    expect(recovered[0]?.outcome?.reason).toContain('rebooted');
    /*
     * The falsification: this is the whole difference between a node and a detached
     * process. A record that vanished, or one that stayed `running` forever, would
     * both read as «still working».
     */
    expect(recovered[0]?.phases.at(-1)?.phase).toBe('interrupted');
  });

  test('a record from this boot names the owner restart instead', async () => {
    const store = createMemoryNodeJobStore();
    const held = heldRunner();
    const before = owner({ runner: held.runner, store, bootId: 'boot-one' });
    await before.start(request());
    await until(() => held.started.length > 0);
    const after = owner({ runner: heldRunner().runner, store, bootId: 'boot-one' });
    const recovered = await after.recoverAll();
    expect(recovered[0]?.outcome?.reason).toContain('owner restarted');
  });

  test('a resumable job runs again instead of being declared interrupted', async () => {
    const store = createMemoryNodeJobStore();
    const resumable = [declaration({ resumable: true })];
    /* Accepted and not yet started: the store is written before the run begins. */
    const first = owner({
      runner: { run: async () => new Promise(() => {}) },
      store,
      jobs: resumable,
      bootId: 'boot-one',
    });
    const started = await first.start(request());
    if (started.status !== 'accepted') throw new Error(started.status);
    const held = heldRunner();
    const second = owner({
      runner: held.runner,
      store,
      jobs: resumable,
      bootId: 'boot-two',
    });
    await second.recoverAll();
    await until(() => held.started.length > 0);
    expect(held.started).toEqual([started.job.jobId]);
  });

  test('a declaration that changed refuses the resumption rather than running something else', async () => {
    const store = createMemoryNodeJobStore();
    const first = owner({
      runner: { run: async () => new Promise(() => {}) },
      store,
      jobs: [declaration({ resumable: true })],
      bootId: 'boot-one',
    });
    await first.start(request());
    const held = heldRunner();
    const second = owner({
      runner: held.runner,
      store,
      jobs: [
        declaration({
          resumable: true,
          command: '/opt/fixture-node/bin/upload-v2',
        }),
      ],
      bootId: 'boot-two',
    });
    await second.recoverAll();
    // sleeps: a quiet window: the assertion after it is that nothing further was started or changed.
    await Bun.sleep(5);
    expect(held.started).toEqual([]);
    const jobs = await store.listUnsettled();
    expect(jobs).toEqual([]);
  });
});

describe('the name is the authority, and there is nowhere to put a command', () => {
  test('a name this node did not declare is refused by name', async () => {
    const jobs = owner({
      runner: {
        run: async () => {
          throw new Error('an undeclared name must never reach the runner');
        },
      },
    });
    const outcome = await jobs.start({
      requestId: crypto.randomUUID(),
      name: 'rm-rf-everything',
      arguments: {},
    });
    expect(outcome.status).toBe('unknown-job');
    expect(outcome.status === 'unknown-job' && outcome.reason).toContain(
      'rm-rf-everything',
    );
  });

  test('a path outside the declared roots is refused, normalised first', () => {
    const job = declaration();
    expect(
      resolveNodeJobArgv({
        job,
        arguments: { source: '/srv/archives/../etc/shadow', profile: 'nightly' },
      }),
    ).toEqual({
      status: 'invalid',
      reason: 'source must be under /srv/archives',
    });
    /* And a sibling root sharing a prefix is not inside it either. */
    expect(
      resolveNodeJobArgv({
        job,
        arguments: { source: '/srv/archives-of-somebody-else/x', profile: 'nightly' },
      }).status,
    ).toBe('invalid');
  });

  test('a value outside a declared enum is refused with the values that exist', () => {
    expect(
      resolveNodeJobArgv({
        job: declaration(),
        arguments: { source: '/srv/archives/a.tar', profile: 'whatever' },
      }),
    ).toEqual({ status: 'invalid', reason: 'profile accepts nightly, manual' });
  });

  test('a parameter the declaration never named is refused, not ignored', () => {
    expect(
      resolveNodeJobArgv({
        job: declaration(),
        arguments: {
          source: '/srv/archives/a.tar',
          profile: 'nightly',
          command: '/bin/sh',
        },
      }),
    ).toEqual({
      status: 'invalid',
      reason: 'archive-upload declares no parameter named command',
    });
  });

  test('every argument is placed by the template, so a value is one whole argument', () => {
    expect(
      resolveNodeJobArgv({
        job: declaration(),
        arguments: { source: '/srv/archives/a b.tar', profile: 'manual' },
      }),
    ).toEqual({
      status: 'ok',
      argv: ['--source', '/srv/archives/a b.tar', '--profile', 'manual'],
    });
  });

  test('a parameter no argument uses is refused at the declaration', () => {
    const parsed = DeclaredNodeJobSchema.safeParse({
      name: 'archive-upload',
      label: 'Upload one archive',
      command: '/opt/fixture-node/bin/upload',
      args: ['--source', '{source}'],
      parameters: [
        { name: 'source', kind: 'path', roots: ['/srv/archives'] },
        { name: 'profile', kind: 'enum', values: ['nightly'] },
      ],
      limits: { timeoutMs: 60_000, reserveMemoryMb: 64, resourceClass: 'light' },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('nothing would read the value');
  });

  test('a path parameter with no roots is refused, because roots are what make it a type', () => {
    const parsed = DeclaredNodeJobSchema.safeParse({
      name: 'archive-upload',
      label: 'Upload one archive',
      command: '/opt/fixture-node/bin/upload',
      args: ['{source}'],
      parameters: [{ name: 'source', kind: 'path' }],
      limits: { timeoutMs: 60_000, reserveMemoryMb: 64, resourceClass: 'light' },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('roots');
  });

  test('a placeholder inside a longer argument is refused', () => {
    const parsed = DeclaredNodeJobSchema.safeParse({
      name: 'archive-upload',
      label: 'Upload one archive',
      command: '/opt/fixture-node/bin/upload',
      args: ['--source={source}'],
      parameters: [{ name: 'source', kind: 'path', roots: ['/srv/archives'] }],
      limits: { timeoutMs: 60_000, reserveMemoryMb: 64, resourceClass: 'light' },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('a whole argument');
  });
});

describe('a job is not a definition, and the node keeps them apart', () => {
  test('a declared job is in the job catalog and in no definition listing', async () => {
    const stateRoot = await tempRoot('devkit-node-job-');
    const script = path.join(stateRoot, 'work');
    await writeFile(script, '#!/bin/sh\nexit 0\n');
    await Bun.$`chmod 755 ${script}`.quiet();
    const node = await createInstalledRuntimeOwner({
      profile: HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-alpha',
        environment: 'production',
        stateRoot,
        jobs: [
          {
            name: 'nightly-backup',
            label: 'Back up one directory',
            command: script,
            args: ['{source}'],
            parameters: [{ name: 'source', kind: 'path', roots: [stateRoot] }],
            limits: { timeoutMs: 5_000, reserveMemoryMb: 16, resourceClass: 'light' },
          },
        ],
      }),
      platform: process.platform,
      bootId: async () => 'b'.repeat(64),
    });
    expect((await node.jobCatalog()).jobs.map((job) => job.name)).toEqual([
      'nightly-backup',
    ]);
    /*
     * The acceptance this settles: a job that appeared among definitions would be a
     * definition with no revision to fence, and the first `expectedDefinitionRevision`
     * against it would be a lie for everybody using it.
     */
    expect((await node.list()).definitions).toEqual([]);
    /* And the catalog never publishes the command; the node's binary is its own business. */
    expect(JSON.stringify(await node.jobCatalog())).not.toContain(script);
  });

  test('a node declaring no job has an empty catalog and refuses every start', async () => {
    const stateRoot = await tempRoot('devkit-node-nojob-');
    const node = await createInstalledRuntimeOwner({
      profile: HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-alpha',
        environment: 'production',
        stateRoot,
      }),
      platform: process.platform,
      bootId: async () => 'b'.repeat(64),
    });
    expect((await node.jobCatalog()).jobs).toEqual([]);
    const outcome = await node.startJob({
      requestId: crypto.randomUUID(),
      name: 'nightly-backup',
      arguments: {},
    });
    expect(outcome.status).toBe('unknown-job');
  });
});

describe('the two bounds a declaration gives, and which of them is a cap', () => {
  test('a reservation the machine cannot spare refuses the job before it starts', async () => {
    const stateRoot = await tempRoot('devkit-node-admit-');
    const runner = createNodeJobRunner({
      stateRoot,
      measureAvailable: async () => 32 * 1024 * 1024,
    });
    const jobs = createNodeJobOwner({
      store: createFileNodeJobStore(stateRoot),
      nodeId: 'node-alpha',
      bootId: async () => 'boot-one',
      declarations: [declaration()],
      runner,
    });
    const outcome = await jobs.start(request());
    expect(outcome.status).toBe('refused');
    expect(outcome.status === 'refused' && outcome.reason).toContain('64 MiB');
  });

  test('the timeout is enforced and says so, and the job is not left running', async () => {
    const stateRoot = await tempRoot('devkit-node-timeout-');
    const script = path.join(stateRoot, 'sleep-forever');
    await writeFile(script, '#!/bin/sh\nsleep 60\n');
    await Bun.$`chmod 755 ${script}`.quiet();
    const jobs = createNodeJobOwner({
      store: createFileNodeJobStore(stateRoot),
      nodeId: 'node-alpha',
      bootId: async () => 'boot-one',
      declarations: [
        DeclaredNodeJobSchema.parse({
          name: 'slow',
          label: 'Work that outlasts its own bound',
          command: script,
          args: [],
          parameters: [],
          limits: { timeoutMs: 1_000, reserveMemoryMb: 16, resourceClass: 'light' },
        }),
      ],
      runner: createNodeJobRunner({
        stateRoot,
        measureAvailable: async () => 1024 * 1024 * 1024,
      }),
    });
    const started = await jobs.start({
      requestId: crypto.randomUUID(),
      name: 'slow',
      arguments: {},
    });
    if (started.status !== 'accepted') throw new Error(started.status);
    const jobId = started.job.jobId;
    await until(
      async () =>
        !['accepted', 'running'].includes((await jobs.lookup(jobId))?.status ?? ''),
      10_000,
      'the job settles after its timeout',
    );
    const settled = await jobs.lookup(jobId);
    expect(settled?.status).toBe('failed');
    expect(settled?.outcome?.reason).toContain('1000 ms');
  });

  test('a job writes to a file beside its record rather than into it', async () => {
    const stateRoot = await tempRoot('devkit-node-log-');
    const script = path.join(stateRoot, 'talkative');
    await writeFile(script, "#!/bin/sh\necho 'one line of work'\n");
    await Bun.$`chmod 755 ${script}`.quiet();
    const jobs = createNodeJobOwner({
      store: createFileNodeJobStore(stateRoot),
      nodeId: 'node-alpha',
      bootId: async () => 'boot-one',
      declarations: [
        DeclaredNodeJobSchema.parse({
          name: 'talkative',
          label: 'Work that says something',
          command: script,
          args: [],
          parameters: [],
          limits: { timeoutMs: 5_000, reserveMemoryMb: 16, resourceClass: 'light' },
        }),
      ],
      runner: createNodeJobRunner({
        stateRoot,
        measureAvailable: async () => 1024 * 1024 * 1024,
      }),
    });
    const started = await jobs.start({
      requestId: crypto.randomUUID(),
      name: 'talkative',
      arguments: {},
    });
    if (started.status !== 'accepted') throw new Error(started.status);
    const talkativeId = started.job.jobId;
    await until(
      async () => (await jobs.lookup(talkativeId))?.status === 'succeeded',
      10_000,
      'the talkative job succeeds',
    );
    expect((await jobs.lookup(talkativeId))?.status).toBe('succeeded');
    const log = await readFile(
      path.join(stateRoot, 'runtime-owner', 'jobs', 'logs', `${started.job.jobId}.log`),
      'utf8',
    );
    expect(log).toContain('one line of work');
    /*
     * And the record does not carry it. Four hours of output cannot live in a JSON
     * field, and buffering it makes the node's memory a function of how talkative
     * somebody else's work is.
     */
    expect(JSON.stringify(await jobs.lookup(started.job.jobId))).not.toContain(
      'one line of work',
    );
  });
});
