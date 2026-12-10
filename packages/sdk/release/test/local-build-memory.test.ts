import { expect, test } from 'bun:test';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runLocalBuildResourceCheck } from '../src/build/build-resource-context.ts';
import {
  createLocalBuildMemoryAdmission,
  LocalBuildMemoryRefusedError,
  measureLocalBuildMemory,
} from '../src/build/local-build-memory.ts';
import type { ReleaseGateCommand } from '../src/contract/commands.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  type StageOperatorInput,
} from '../src/engine/command.ts';
import { runEveryReleaseGate } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const MB = 1024 * 1024;
async function fixture(action: (root: string) => Promise<void>) {
  const root = await tempRoot('local-memory-');
  await action(root);
}
async function group(root: string, name: string, max: string, current = 0, cache = 0) {
  const directory = path.join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'memory.max'), max);
  await writeFile(path.join(directory, 'memory.current'), String(current));
  await writeFile(path.join(directory, 'memory.stat'), `inactive_file ${cache}\n`);
}
async function hierarchy(root: string, room = 96 * MB) {
  await group(root, '/', 'max');
  await group(root, '/parent', String(256 * MB), 256 * MB - room);
  await group(root, '/parent/session', 'max', 32 * MB);
  return () =>
    measureLocalBuildMemory({
      platform: 'linux',
      group: '/parent/session',
      cgroupRoot: root,
      hostAvailableMemoryBytes: 1024 * MB,
    });
}
function nativeCommand(
  root: string,
  id: string,
  memoryMb?: number,
  after = '',
): ReleaseGateCommand {
  return {
    executable: process.execPath,
    args: [
      '-e',
      `const {appendFileSync}=require('node:fs');const trace=${JSON.stringify(path.join(root, 'trace'))};appendFileSync(trace,'${id}:start\\n');const allocated=Buffer.alloc(16*1024*1024,1);const end=performance.now()+100;while(performance.now()<end){allocated[0]=(allocated[0]+1)%256;}appendFileSync(trace,'${id}:end\\n');${after}`,
    ],
    ...(memoryMb === undefined ? {} : { buildResourceLimits: { memoryMb } }),
    phase: 'validate',
    dependsOn: [],
  };
}

test('local headroom reads own/all parents and finite mount roots; host free never overrides the limiting group', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    const bounded = await measure();
    expect(bounded).toMatchObject({
      availableMemoryBytes: 96 * MB,
      cgroup: {
        status: 'limited',
        path: '/parent',
        limitBytes: 256 * MB,
        currentBytes: 160 * MB,
      },
    });
    await group(root, '/', String(64 * MB), 32 * MB, 8 * MB);
    expect(await measure()).toMatchObject({
      availableMemoryBytes: 40 * MB,
      cgroup: { status: 'limited', path: '/', limitBytes: 64 * MB },
    });
    await rm(path.join(root, 'parent/memory.max'));
    expect(await measure()).toMatchObject({
      cgroup: { status: 'unavailable', path: '/parent', reason: 'hierarchy-unreadable' },
    });
    await writeFile(path.join(root, 'parent/memory.max'), 'not-a-limit');
    expect(await measure()).toMatchObject({
      cgroup: { status: 'unavailable', path: '/parent', reason: 'hierarchy-malformed' },
    });
    expect(
      await measureLocalBuildMemory({
        platform: 'linux',
        group: null,
        hostAvailableMemoryBytes: MB,
      }),
    ).toMatchObject({ cgroup: { status: 'unavailable' } });
  }));

test('the real native hierarchy reports usable limits instead of treating the unconstrained kernel root as unreadable', async () => {
  const measured = await measureLocalBuildMemory();
  expect(measured.cgroup.status).not.toBe('unavailable');
  expect(measured.availableMemoryBytes).toBeLessThanOrEqual(
    measured.hostAvailableMemoryBytes,
  );
});

test('native ready heavy gates serialize under summed budget and all gate ids/graph definitions are preserved', async () => {
  const projectFixture = await createReleaseFixture();
  try {
    await fixture(async (root) => {
      const measure = await hierarchy(root);
      const project = boundReleaseProject({
        ...projectFixture.project,
        componentCommands: {
          builds: {},
          gates: {
            backend: nativeCommand(root, 'backend', 64),
            frontend: nativeCommand(root, 'frontend', 64),
          },
        },
      });
      const graph = JSON.stringify(project.componentCommands);
      expect(
        await runLocalBuildResourceCheck(
          () => runEveryReleaseGate({ project, projectRoot: projectFixture.root }),
          { measure, nodeRunPlace: null },
        ),
      ).toEqual(['backend', 'frontend']);
      expect(
        (await readFile(path.join(root, 'trace'), 'utf8')).trim().split('\n'),
      ).toEqual(['backend:start', 'backend:end', 'frontend:start', 'frontend:end']);
      expect(JSON.stringify(project.componentCommands)).toBe(graph);
      await group(root, '/parent', String(256 * MB), 96 * MB);
      await writeFile(path.join(root, 'trace'), '');
      const barrier = path.join(root, 'release');
      const parallel = boundReleaseProject({
        ...project,
        componentCommands: {
          builds: {},
          gates: Object.fromEntries(
            ['backend', 'frontend'].map((id) => {
              const command = nativeCommand(root, id, 64);
              return [
                id,
                {
                  ...command,
                  args: [
                    '-e',
                    `const {appendFileSync}=require('node:fs');appendFileSync(${JSON.stringify(path.join(root, 'trace'))}, '${id}:start\\n');await Bun.write(${JSON.stringify(root)}+'/${id}.ready','ready');const until=Date.now()+5000;while(!(await Bun.file(${JSON.stringify(barrier)}).exists())){if(Date.now()>until)throw new Error('barrier-timeout');await Bun.sleep(5);}appendFileSync(${JSON.stringify(path.join(root, 'trace'))}, '${id}:end\\n');`,
                  ],
                },
              ];
            }),
          ),
        },
      });
      const completed = runLocalBuildResourceCheck(
        () =>
          runEveryReleaseGate({ project: parallel, projectRoot: projectFixture.root }),
        { measure, nodeRunPlace: null },
      );
      await until(
        async () =>
          (await Bun.file(path.join(root, 'backend.ready')).exists()) &&
          (await Bun.file(path.join(root, 'frontend.ready')).exists()),
        5_000,
        'both gates reached their ready marker',
      );
      await writeFile(barrier, 'release');
      await completed;
      const events = (await readFile(path.join(root, 'trace'), 'utf8'))
        .trim()
        .split('\n');
      expect(events.slice(0, 2).sort()).toEqual(['backend:start', 'frontend:start']);
      expect(events.slice(2).sort()).toEqual(['backend:end', 'frontend:end']);
    });
  } finally {
    await rm(projectFixture.root, { recursive: true, force: true });
  }
});

test('native gates remeasure the hierarchy after the active group before refusing an oversized pending gate', async () => {
  const projectFixture = await createReleaseFixture();
  try {
    await fixture(async (root) => {
      const limit = 5632 * MB;
      const initial = 5318684672;
      const recovered = 5767168000;
      await group(root, '/', 'max');
      await group(root, '/parent', String(limit), limit - initial);
      await group(root, '/parent/session', 'max');
      const current = path.join(root, 'parent/memory.current');
      const project = boundReleaseProject({
        ...projectFixture.project,
        componentCommands: {
          builds: {},
          gates: {
            backend: nativeCommand(
              root,
              'backend',
              2048,
              `require('node:fs').writeFileSync(${JSON.stringify(current)}, ${JSON.stringify(String(limit - recovered))});`,
            ),
            frontend: nativeCommand(root, 'frontend', 5120),
          },
        },
      });
      const graph = JSON.stringify(project.componentCommands);
      const measurements: number[] = [];
      expect(
        await runLocalBuildResourceCheck(
          () => runEveryReleaseGate({ project, projectRoot: projectFixture.root }),
          {
            nodeRunPlace: null,
            measure: async () => {
              const measured = await measureLocalBuildMemory({
                platform: 'linux',
                group: '/parent/session',
                cgroupRoot: root,
                hostAvailableMemoryBytes: 16384 * MB,
              });
              measurements.push(measured.availableMemoryBytes);
              await appendFile(
                path.join(root, 'trace'),
                `probe:${measurements.length}\n`,
              );
              return measured;
            },
          },
        ),
      ).toEqual(['backend', 'frontend']);
      expect(measurements).toEqual([initial, recovered]);
      expect(
        (await readFile(path.join(root, 'trace'), 'utf8')).trim().split('\n'),
      ).toEqual([
        'probe:1',
        'backend:start',
        'backend:end',
        'probe:2',
        'frontend:start',
        'frontend:end',
      ]);
      expect(JSON.stringify(project.componentCommands)).toBe(graph);
    });
  } finally {
    await rm(projectFixture.root, { recursive: true, force: true });
  }
});

test('unbudgeted native ready typechecks run exclusively and are measured as unknown, not zero', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    const admission = createLocalBuildMemoryAdmission({ nodeRunPlace: null, measure });
    const commands = [nativeCommand(root, 'backend'), nativeCommand(root, 'frontend')];
    await Promise.all(
      commands.map((command) =>
        admission.run(
          {
            command: command.executable,
            args: command.args,
            cwd: root,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          },
          runStageCommand,
        ),
      ),
    );
    expect((await readFile(path.join(root, 'trace'), 'utf8')).trim().split('\n')).toEqual(
      ['backend:start', 'backend:end', 'frontend:start', 'frontend:end'],
    );
  }));

test('impossible single budget and bounded-engine options refuse before a native child can start', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    const command = nativeCommand(root, 'impossible', 128);
    const failure = await runLocalBuildResourceCheck(
      () =>
        runStageCommand({
          command: command.executable,
          args: command.args,
          cwd: root,
          buildResourceLimits: { memoryMb: 128 },
          signal: new AbortController().signal,
          timeoutMs: 5000,
          descendants: 'terminate-after-leader',
          output: 'operator',
          maxOutputBytes: STAGE_OUTPUT_MAX_BYTES,
        }),
      { measure, nodeRunPlace: null },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalBuildMemoryRefusedError);
    if (!(failure instanceof LocalBuildMemoryRefusedError)) throw failure;
    expect(failure.detail).toMatchObject({
      reason: 'headroom-insufficient',
      requiredBytes: 128 * MB,
      measurement: { availableMemoryBytes: 96 * MB, cgroup: { path: '/parent' } },
    });
    expect(await Bun.file(path.join(root, 'trace')).exists()).toBe(false);
    await rm(path.join(root, 'parent/memory.current'));
    await expect(
      runLocalBuildResourceCheck(
        () =>
          runStageCommand({
            command: command.executable,
            args: command.args,
            cwd: root,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        { measure, nodeRunPlace: null },
      ),
    ).rejects.toThrow('measurement-unavailable');
  }));

test('failed commands free admission and every peer actually runs; queue cancellation wakes before launch', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    const admission = createLocalBuildMemoryAdmission({ nodeRunPlace: null, measure });
    const bad = {
      command: process.execPath,
      args: ['-e', 'process.exit(23)'],
      cwd: root,
      buildResourceLimits: { memoryMb: 64 },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    } satisfies StageOperatorInput;
    const good = nativeCommand(root, 'peer', 64);
    const outcomes = await runLocalBuildResourceCheck(
      () =>
        Promise.allSettled([
          runStageCommand(bad),
          runStageCommand({
            command: good.executable,
            args: good.args,
            cwd: root,
            buildResourceLimits: good.buildResourceLimits,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        ]),
      { measure, nodeRunPlace: null },
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
    const failed = outcomes[0];
    if (failed?.status !== 'rejected') throw new Error('expected native failed command');
    expect(String(failed.reason)).toContain('23');
    expect(await readFile(path.join(root, 'trace'), 'utf8')).toContain('peer:end');
    let started = () => {};
    let finish = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = admission.run(
      {
        ...bad,
        args: [],
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      },
      async () => {
        started();
        await held;
      },
    );
    await running;
    const controller = new AbortController();
    let launched = false;
    const queued = admission.run(
      {
        ...bad,
        signal: controller.signal,
        descendants: 'terminate-after-leader',
        output: 'operator',
      },
      async () => {
        launched = true;
      },
    );
    controller.abort(new Error('fixture-queue-cancelled'));
    await expect(queued).rejects.toThrow('fixture-queue-cancelled');
    expect(launched).toBe(false);
    finish();
    await first;
  }));

test('cancelling an active admitted native process stops its process group and queued peer never starts', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    const controller = new AbortController();
    const ready = path.join(root, 'ready');
    const promise = runLocalBuildResourceCheck(
      () =>
        Promise.allSettled([
          runStageCommand({
            command: process.execPath,
            args: [
              '-e',
              `await Bun.write(${JSON.stringify(ready)}, String(process.pid));await new Promise(()=>{});`,
            ],
            cwd: root,
            buildResourceLimits: { memoryMb: 64 },
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
          runStageCommand({
            command: process.execPath,
            args: [
              '-e',
              `await Bun.write(${JSON.stringify(path.join(root, 'peer'))}, 'started');`,
            ],
            cwd: root,
            buildResourceLimits: { memoryMb: 64 },
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        ]),
      { measure, nodeRunPlace: null, signal: controller.signal },
    );
    await until(() => Bun.file(ready).exists(), 5_000);
    expect(await Bun.file(ready).exists()).toBe(true);
    const pid = Number(await readFile(ready, 'utf8'));
    controller.abort(new Error('fixture-active-cancelled'));
    expect((await promise).map((outcome) => outcome.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await Bun.file(path.join(root, 'peer')).exists()).toBe(false);
  }));

test('unbudgeted zero headroom and unavailable class policy are refused with unknown budget before any child', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root, 0);
    const native = nativeCommand(root, 'must-not-start');
    const command = {
      command: native.executable,
      args: native.args,
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    } satisfies StageOperatorInput;
    const zeroAdmission = createLocalBuildMemoryAdmission({
      nodeRunPlace: null,
      measure,
    });
    const zero = await zeroAdmission
      .run(command, runStageCommand)
      .catch((error: unknown) => error);
    expect(zero).toBeInstanceOf(LocalBuildMemoryRefusedError);
    if (!(zero instanceof LocalBuildMemoryRefusedError)) throw zero;
    expect(zero.detail).toMatchObject({
      reason: 'headroom-insufficient',
      requiredBytes: null,
      measurement: { availableMemoryBytes: 0 },
    });
    const unknownClass = createLocalBuildMemoryAdmission({
      nodeRunPlace: null,
      readPolicy: async () => null,
      measure,
    });
    const policy = await unknownClass
      .run(
        {
          ...command,
          buildResourceClass: 'standard',
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        },
        runStageCommand,
      )
      .catch((error: unknown) => error);
    expect(policy).toBeInstanceOf(LocalBuildMemoryRefusedError);
    if (!(policy instanceof LocalBuildMemoryRefusedError)) throw policy;
    expect(policy.detail).toMatchObject({
      reason: 'class-policy-unavailable',
      requiredBytes: null,
      measurement: null,
    });
    expect(await Bun.file(path.join(root, 'trace')).exists()).toBe(false);
  }));

test('a readable root stat does not turn absent or unreadable root controls into unlimited memory', async () =>
  fixture(async (root) => {
    const measure = await hierarchy(root);
    await rm(path.join(root, 'memory.max'));
    await rm(path.join(root, 'memory.current'));
    expect(await measure()).toMatchObject({
      cgroup: { status: 'unavailable', path: '/', reason: 'hierarchy-unreadable' },
    });
    await mkdir(path.join(root, 'memory.max'));
    expect(await measure()).toMatchObject({
      cgroup: { status: 'unavailable', path: '/', reason: 'hierarchy-unreadable' },
    });
  }));
