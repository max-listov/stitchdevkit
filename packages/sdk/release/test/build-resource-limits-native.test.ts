import { expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { readLauncherProgress } from '../src/artifact/launcher-progress.ts';
import { buildSliceName } from '../src/build/build-resource-host.ts';
import { ReleaseCancellationError } from '../src/engine/control.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { renderReleaseProgress } from '../src/progress/progress-render.ts';
import { stageLogProgress } from '../src/progress/stage-progress.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  buildLimitsFixture,
  kernelReadProgram,
} from './fixtures/build-resource-limits.ts';
import { createReleaseFixture } from './project-fixture.ts';

const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));

async function waitingBuild(root: string) {
  return untilRead(
    async () => {
      for await (const file of new Bun.Glob('log-*.jsonl').scan({
        cwd: root,
        absolute: true,
      })) {
        const progress = await readLauncherProgress(file, 0);
        const queued = progress.events.find(
          (event) =>
            event.type === 'build-admission' && event.notice.status === 'waiting',
        );
        if (queued?.type === 'build-admission') return { file, queued, progress };
      }
      return null;
    },
    (value) => value !== null,
    5_000,
    'a guard waiting for a held slot',
  );
}

for (const failure of ['cancellation intent', 'unreadable control']) {
  nativeTest(
    `a narrowed waiter reports ${failure} and leaves its holder untouched`,
    async () => {
      const f = await buildLimitsFixture();
      const started = path.join(f.root, 'holder-ready');
      const release = path.join(f.root, 'holder-release');
      const holder = f.run(
        `await Bun.write(${JSON.stringify(started)},'ready'); const until=Date.now()+12000; while(!(await Bun.file(${JSON.stringify(release)}).exists())) {if(Date.now()>until) throw new Error('deadline'); await Bun.sleep(20);}`,
      );
      let cancelled = false;
      try {
        await until(() => Bun.file(started).exists());
        const payload = path.join(f.root, 'waiter-payload');
        const waiter = f
          .run(
            `await Bun.write(${JSON.stringify(payload)}, 'bad');`,
            { buildResourceLimits: { memoryMb: 96 } },
            async () => {
              if (cancelled) {
                if (failure === 'unreadable control')
                  throw new Error('fixture control unreadable');
                throw new ReleaseCancellationError({
                  sha: 'a'.repeat(40),
                  stage: 'build',
                });
              }
            },
          )
          .catch((error: unknown) => error);
        const waiting = await waitingBuild(f.root);
        if (waiting === null) throw new Error('waiter log missing');
        expect(waiting.queued.notice).toEqual({ status: 'waiting', reason: 'capacity' });
        cancelled = true;
        expect(String(await waiter)).toContain(
          failure === 'cancellation intent'
            ? 'cancelled before stage build'
            : 'fixture control unreadable',
        );
        const { events } = await readLauncherProgress(
          waiting.file,
          waiting.progress.cursor,
        );
        expect(events.map(stageLogProgress)).toEqual(
          failure === 'cancellation intent'
            ? [
                expect.objectContaining({
                  kind: 'build.admission',
                  commandId: waiting.queued.commandId,
                  notice: { status: 'cancelled' },
                }),
              ]
            : [],
        );
        expect(await Bun.file(payload).exists()).toBeFalse();
        expect(await Bun.file(release).exists()).toBeFalse();
      } finally {
        cancelled = true;
        await Bun.write(release, 'done');
        await holder;
      }
      await f.run('console.log("waiter cancellation left capacity usable")');
    },
    20000,
  );
}

nativeTest(
  'a held slot reports its wait before a fast workload runs and accounts for the two durations',
  async () => {
    const f = await buildLimitsFixture();
    const started = path.join(f.root, 'holder-ready');
    const release = path.join(f.root, 'hold-finished');
    const payload = path.join(f.root, 'fast-command');
    const holder = f.run(
      `await Bun.write(${JSON.stringify(started)}, 'ready'); const deadline=Date.now()+12000; while(!(await Bun.file(${JSON.stringify(release)}).exists())) {if(Date.now()>deadline) throw new Error('deadline'); await Bun.sleep(20);}`,
    );
    try {
      await until(() => Bun.file(started).exists());
      const waiter = f.run(`await Bun.write(${JSON.stringify(payload)}, 'ran');`);
      const waiting = await waitingBuild(f.root);
      if (waiting === null) throw new Error('waiter log missing');
      expect(await Bun.file(payload).exists()).toBeFalse();
      const observed = waiting.progress.events.map(stageLogProgress);
      /* The engine's two build-resources lines reach the operator before the wait itself. */
      expect(observed.map((event) => event.kind)).toEqual([
        'engine.said',
        'engine.said',
        'build.admission',
      ]);
      expect(renderReleaseProgress(stageLogProgress(waiting.queued))).toContain(
        'all slots are occupied',
      );
      await Bun.write(release, 'go');
      expect(await waiter).toBe(waiting.file);
      const { events } = await readLauncherProgress(
        waiting.file,
        waiting.progress.cursor,
      );
      /* The engine's closing build-resources line (`finished after … waiting`) follows the command. */
      expect(events.map((event) => event.type)).toEqual([
        'build-admission',
        'command-start',
        'command-finish',
        'said',
      ]);
      expect(
        events
          .slice(0, 3)
          .map((event) => ('commandId' in event ? event.commandId : null)),
      ).toEqual(Array(3).fill(waiting.queued.commandId));
      expect(events[3]).toMatchObject({
        text: expect.stringContaining('finished after'),
      });
      expect(events[0]).toMatchObject({
        notice: { status: 'admitted', waitMs: expect.any(Number) },
      });
      expect(events[2]).toMatchObject({ exitCode: 0, durationMs: expect.any(Number) });
      expect(await Bun.file(payload).text()).toBe('ran');
    } finally {
      await Bun.write(release, 'go');
      await holder;
    }
  },
  20_000,
);

nativeTest(
  'narrowed limits are real kernel bounds with unchanged aggregate policy',
  async () => {
    const f = await buildLimitsFixture();
    const output = path.join(f.root, 'kernel.json');
    const logFile = await f.run(kernelReadProgram(output), {
      buildResourceLimits: { memoryMb: 96, cpuPercent: 25, tasksMax: 32 },
    });
    expect(await Bun.file(output).json()).toEqual({
      'memory.max': '100663296',
      'cpu.max': '25000 100000',
      'pids.max': '32',
      'cpuset.cpus.effective': '0-1',
    });
    const group = path.join('/sys/fs/cgroup', buildSliceName(f.stateRoot));
    expect((await readFile(path.join(group, 'memory.max'), 'utf8')).trim()).toBe(
      '402653184',
    );
    expect((await readFile(path.join(group, 'cpu.max'), 'utf8')).trim()).toBe(
      '150000 100000',
    );
    expect((await readFile(path.join(group, 'pids.max'), 'utf8')).trim()).toBe('160');
    const records = (await Bun.file(logFile).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(
        (entry) =>
          entry.type === 'evidence' && entry.text.startsWith('{"buildResources"'),
      )
      .map((entry) => JSON.parse(entry.text));
    expect(records).toContainEqual(
      expect.objectContaining({
        buildResources: 'bounded',
        class: 'build',
        memoryMb: 96,
        tasksMax: 32,
        cpuPercent: 25,
        admitRequiresMb: 224,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        buildResources: 'finished',
        class: 'build',
        ceilingMb: 96,
      }),
    );
    await f.run(kernelReadProgram(output));
    expect(await Bun.file(output).json()).toEqual({
      'memory.max': '201326592',
      'cpu.max': '50000 100000',
      'pids.max': '64',
      'cpuset.cpus.effective': '0-1',
    });
  },
  20000,
);

for (const slots of [1, 2]) {
  nativeTest(
    `narrowed commands cannot bypass ${slots} occupied class slots`,
    async () => {
      const f = await buildLimitsFixture(slots);
      const release = path.join(f.root, 'release');
      const holders = Array.from({ length: slots }, (_, index) => {
        const started = path.join(f.root, `holder-${index}`);
        return {
          started,
          run: f.run(
            `await Bun.write(${JSON.stringify(started)}, 'held'); const deadline = Date.now()+12000; while (!(await Bun.file(${JSON.stringify(release)}).exists())) { if(Date.now()>deadline) throw new Error('holder deadline'); await Bun.sleep(20); }`,
          ),
        };
      });
      try {
        for (const holder of holders)
          await until(() => Bun.file(holder.started).exists());
        const queuePolicy = { ...f.policy, waitSeconds: 1 };
        await Bun.write(
          path.join(f.root, 'build-resources.json'),
          JSON.stringify(queuePolicy),
        );
        const payload = path.join(f.root, 'must-not-run');
        await expect(
          f.run(`await Bun.write(${JSON.stringify(payload)}, 'bad');`, {
            buildResourceLimits: { memoryMb: 96 },
          }),
        ).rejects.toThrow(
          'the queue deadline expired before a slot of its class was granted',
        );
        expect(await Bun.file(payload).exists()).toBeFalse();
        const waiting = await waitingBuild(f.root);
        if (waiting === null) throw new Error('waiter log missing');
        expect(waiting.progress.events.map(stageLogProgress)).toEqual([
          expect.objectContaining({
            kind: 'engine.said',
            line: expect.stringContaining(
              'build resources: this node declares build classes',
            ),
          }),
          expect.objectContaining({
            kind: 'engine.said',
            line: expect.stringContaining('runs bounded as build'),
          }),
          expect.objectContaining({
            kind: 'build.admission',
            notice: { status: 'waiting', reason: 'capacity' },
          }),
          expect.objectContaining({
            kind: 'build.admission',
            notice: { status: 'refused', reason: 'capacity', waitMs: expect.any(Number) },
          }),
        ]);
        const refusal = waiting.progress.events.find(
          (event) =>
            event.type === 'build-admission' && event.notice.status === 'refused',
        );
        if (refusal?.type !== 'build-admission' || refusal.notice.status !== 'refused')
          throw new Error('refusal event missing');
        expect(refusal.notice.waitMs).toBeGreaterThanOrEqual(1_000);
      } finally {
        await Bun.write(release, 'release');
        await Promise.all(holders.map((holder) => holder.run));
      }
      await f.run('console.log("slot released")', {
        buildResourceLimits: { memoryMb: 96 },
      });
    },
    20000,
  );
}

nativeTest(
  'narrowed active cancellation kills descendants and frees the common slot',
  async () => {
    const f = await buildLimitsFixture();
    const started = path.join(f.root, 'worker');
    let cancelled = false;
    const running = f
      .run(
        `const child=Bun.spawn([process.execPath,'-e','await Bun.sleep(60000)']); await Bun.write(${JSON.stringify(started)}, String(child.pid)); await Bun.sleep(60000);`,
        { buildResourceLimits: { memoryMb: 128, tasksMax: 32 } },
        async () => {
          if (cancelled) throw new Error('cancel-narrowed');
        },
      )
      .catch((error: unknown) => error);
    await until(() => Bun.file(started).exists());
    cancelled = true;
    expect(String(await running)).toContain('cancel-narrowed');
    const pid = Number(await Bun.file(started).text());
    await until(async () => {
      const record = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
      return (
        record === null || record.slice(record.lastIndexOf(') ') + 2).startsWith('Z ')
      );
    });
    await f.run('console.log("reclaimed")');
  },
  20000,
);

nativeTest(
  'a release serializes limits through install generate component gates and build',
  async () => {
    const f = await buildLimitsFixture();
    const project = await createReleaseFixture();
    const narrow = { memoryMb: 128, cpuPercent: 50, tasksMax: 64 };
    const declaration = boundReleaseProject({
      ...project.project,
      commands: {
        ...project.project.commands,
        install: { ...project.project.commands.install, buildResourceLimits: narrow },
        generate: {
          executable: process.execPath,
          args: ['-e', 'console.log("generated")'],
          buildResourceLimits: narrow,
        },
      },
      componentCommands: {
        gates: Object.fromEntries(
          Object.entries(project.project.componentCommands?.gates ?? {}).map(
            ([id, command]) => [id, { ...command, buildResourceLimits: narrow }],
          ),
        ),
        builds: Object.fromEntries(
          Object.entries(project.project.componentCommands?.builds ?? {}).map(
            ([id, command]) => [id, { ...command, buildResourceLimits: narrow }],
          ),
        ),
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...project.options,
      project: declaration,
      nodeProfileFile: f.profileFile,
    });
    await runRelease(options);
    const evidenceRoot = path.join(project.runtimeRoot, 'state/runtime/attempts');
    const logs = await Array.fromAsync(
      new Bun.Glob('*.log.jsonl').scan({ cwd: evidenceRoot, absolute: true }),
    );
    expect(logs.length).toBe(1);
    const log = logs[0];
    if (!log) throw new Error('release log missing');
    const records = (await Bun.file(log).text())
      .trim()
      .split('\n')
      .flatMap((line) => {
        const entry = JSON.parse(line);
        return entry.type === 'evidence' && entry.text.startsWith('{"buildResources"')
          ? [JSON.parse(entry.text)]
          : [];
      })
      .filter((record) => record.buildResources === 'bounded');
    expect(records.length).toBeGreaterThanOrEqual(4);
    for (const record of records)
      expect(record).toMatchObject({
        class: 'build',
        memoryMb: 128,
        admitRequiresMb: 256,
      });
  },
  30000,
);
