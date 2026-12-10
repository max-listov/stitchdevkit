import { expect, spyOn, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  describeBoundedBuild,
  describeBuildOutcome,
  describeBuildResourcePolicy,
} from '../src/build/build-resource-said.ts';
import {
  createLocalBuildMemoryAdmission,
  LocalBuildMemoryRefusedError,
  type LocalMemoryMeasurement,
} from '../src/build/local-build-memory.ts';
import {
  describeLocalBuildMemoryAdmission,
  type LocalBuildMemoryAdmissionRecord,
} from '../src/build/local-build-memory-record.ts';
import {
  STAGE_COMMAND_CEILING_MS,
  type StageOperatorInput,
} from '../src/engine/command.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';

const tempRoot = temporaryRoots();
const MB = 1024 * 1024;
const roomy = async (): Promise<LocalMemoryMeasurement> => ({
  availableMemoryBytes: 512 * MB,
  hostAvailableMemoryBytes: 512 * MB,
  cgroup: { status: 'not-applicable' },
});
const command = {
  command: 'fixture',
  args: [],
  cwd: '/',
  descendants: 'terminate-after-leader',
  output: 'operator',
  timeoutMs: STAGE_COMMAND_CEILING_MS,
} satisfies StageOperatorInput;

test('a failed policy read is a failure of that read, not of every command after it', async () => {
  let reads = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: roomy,
    readPolicy: async () => {
      reads += 1;
      if (reads === 1) throw new Error('the profile was briefly unreadable');
      return null;
    },
  });
  const classed = { ...command, buildResourceClass: 'typecheck' };
  await expect(admission.run(classed, async () => {})).rejects.toThrow(
    'the profile was briefly unreadable',
  );
  /* The second read happened and answered: the refusal now is the policy's own. */
  const second = await admission.run(classed, async () => {}).catch((error) => error);
  expect(second).toBeInstanceOf(LocalBuildMemoryRefusedError);
  expect(second.detail.reason).toBe('class-policy-unavailable');
  expect(reads).toBe(2);
});

test('a successful policy read is kept for later commands', async () => {
  let reads = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: roomy,
    readPolicy: async () => {
      reads += 1;
      return null;
    },
  });
  const classed = { ...command, buildResourceClass: 'typecheck' };
  await admission.run(classed, async () => {}).catch(() => undefined);
  await admission.run(classed, async () => {}).catch(() => undefined);
  expect(reads).toBe(1);
});

test('the admission of a wave is reported to the injected sink, not printed by the library', async () => {
  const lines: LocalBuildMemoryAdmissionRecord[] = [];
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: roomy,
    report: (record) => lines.push(record),
  });
  let ran = false;
  await admission.run(
    {
      ...command,
      buildResourceLimits: { memoryMb: 64 },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    },
    async () => {
      ran = true;
    },
  );
  expect(ran).toBe(true);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    buildResources: 'not-enforced',
    reason: 'non-transferable-local-check',
    localMemoryAdmission: 'admitted',
    requestedBytes: 64 * MB,
    runningReservedBytes: 64 * MB,
  });
});

test('an admission reads as a sentence in each of its states', () => {
  const GB = 1024 * MB;
  const record = (
    overrides: Partial<LocalBuildMemoryAdmissionRecord>,
  ): LocalBuildMemoryAdmissionRecord => ({
    buildResources: 'not-enforced',
    reason: 'non-transferable-local-check',
    localMemoryAdmission: 'admitted',
    command: 'bun run build',
    requestedBytes: 2 * GB,
    runningReservedBytes: 2 * GB,
    waitedMs: 0,
    measured: {
      availableMemoryBytes: 6 * GB,
      hostAvailableMemoryBytes: 6 * GB,
      cgroup: { status: 'unlimited' },
    },
    ...overrides,
  });
  const tail = 'A check on this machine before it starts, not a limit placed on it';
  expect(describeLocalBuildMemoryAdmission(record({}))).toBe(
    `→ build memory: bun run build admitted for 2.00 GiB; 6.00 GiB available. ${tail}`,
  );
  expect(
    describeLocalBuildMemoryAdmission(record({ runningReservedBytes: 3 * GB })),
  ).toBe(
    `→ build memory: bun run build admitted for 2.00 GiB (running commands reserve 3.00 GiB together); 6.00 GiB available. ${tail}`,
  );
  expect(describeLocalBuildMemoryAdmission(record({ waitedMs: 12_340 }))).toBe(
    `→ build memory: bun run build admitted for 2.00 GiB after waiting 12.3 s for memory to free; 6.00 GiB available. ${tail}`,
  );
  expect(describeLocalBuildMemoryAdmission(record({ waitedMs: 40 }))).toBe(
    `→ build memory: bun run build admitted for 2.00 GiB after waiting 40 ms for memory to free; 6.00 GiB available. ${tail}`,
  );
  expect(
    describeLocalBuildMemoryAdmission(
      record({
        localMemoryAdmission: 'exclusive-unbudgeted',
        requestedBytes: null,
        runningReservedBytes: null,
        measured: {
          availableMemoryBytes: 4 * GB,
          hostAvailableMemoryBytes: 8 * GB,
          cgroup: {
            status: 'limited',
            headroomBytes: 4 * GB,
            path: '/dev.slice',
            limitBytes: 16 * GB,
            currentBytes: 12 * GB,
            reclaimable: {
              inactiveFile: 0,
              activeFileUnmapped: 0,
              slabReclaimable: 0,
              dirty: 0,
              total: 0,
            },
            anonBytes: 12 * GB,
            fileMappedBytes: 0,
          },
        },
      }),
    ),
  ).toBe(
    `→ build memory: bun run build runs alone: it declares no memory; 4.00 GiB available in /dev.slice (machine 8.00 GiB). ${tail}`,
  );
});

test('the operator reads an admission only when the command waited for memory; the log keeps every one', async () => {
  const printed: string[] = [];
  const file = path.join(await tempRoot('local-build-memory-log-'), 'log.jsonl');
  const log = new StageLog(file, [], {
    invocationId: 'local-build-memory',
    attemptId: 'local-build-memory',
    sha: 'a'.repeat(40),
  });
  const console_ = spyOn(console, 'log').mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
  activateStageLog(log);
  try {
    const admission = createLocalBuildMemoryAdmission({
      nodeRunPlace: null,
      measure: roomy,
    });
    /* Admitted at once: nothing was decided, nothing is said. */
    await admission.run(
      { ...command, command: 'at-once', buildResourceLimits: { memoryMb: 64 } },
      async () => {},
    );
    /* Two commands that declare no memory: the second waits its turn, not for memory. */
    const turn = Promise.withResolvers<void>();
    const aloneStarted = Promise.withResolvers<void>();
    const alone = admission.run({ ...command, command: 'alone-first' }, () => {
      aloneStarted.resolve();
      return turn.promise;
    });
    const after = admission.run({ ...command, command: 'alone-second' }, async () => {});
    /* One that declares memory, behind a command that runs alone: its turn, not its memory. */
    const declared = admission.run(
      { ...command, command: 'declared-behind', buildResourceLimits: { memoryMb: 64 } },
      async () => {},
    );
    /* The measurement that started the first found the second behind it. */
    await aloneStarted.promise;
    turn.resolve();
    await Promise.all([alone, after, declared]);
    /* 400 MiB run; 200 MiB more do not fit beside them in 512 MiB, and wait for them to end. */
    const freed = Promise.withResolvers<void>();
    const largeStarted = Promise.withResolvers<void>();
    const large = admission.run(
      { ...command, command: 'large', buildResourceLimits: { memoryMb: 400 } },
      () => {
        largeStarted.resolve();
        return freed.promise;
      },
    );
    const small = admission.run(
      { ...command, command: 'small', buildResourceLimits: { memoryMb: 200 } },
      async () => {},
    );
    await largeStarted.promise;
    freed.resolve();
    await Promise.all([large, small]);
  } finally {
    deactivateStageLog();
    console_.mockRestore();
    await log.flush();
  }
  expect(printed).toHaveLength(1);
  expect(printed[0]).toMatch(
    /^→ build memory: small admitted for 0\.20 GiB after waiting \d+ ms for memory to free; 0\.50 GiB available\. A check on this machine before it starts, not a limit placed on it$/,
  );
  const evidence = (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) =>
      z.object({ type: z.string(), text: z.string() }).parse(JSON.parse(line)),
    )
    .filter((event) => event.type === 'evidence')
    .map((event) => JSON.parse(event.text));
  expect(evidence.map((record) => record.command).sort()).toEqual(
    [
      'alone-first',
      'alone-second',
      'at-once',
      'declared-behind',
      'large',
      'small',
    ].sort(),
  );
  expect(
    Object.fromEntries(evidence.map((record) => [record.command, record.waitedMs > 0])),
  ).toEqual({
    'at-once': false,
    'alone-first': false,
    'alone-second': false,
    'declared-behind': false,
    large: false,
    small: true,
  });
  expect(evidence[0]).toMatchObject({
    buildResources: 'not-enforced',
    localMemoryAdmission: 'admitted',
    requestedBytes: 64 * MB,
    waitedMs: 0,
  });
});

test('every build resource record reads as a sentence', () => {
  expect(describeBuildResourcePolicy(false)).toContain('declares no build classes');
  expect(describeBuildResourcePolicy(true)).toContain('declares build classes');
  expect(
    describeBoundedBuild({
      commandLabel: 'build',
      class: 'bundle',
      memoryMb: 2048,
      admitRequiresMb: 2560,
      cpuPercent: 200,
      tasksMax: 512,
      queueSeconds: 600,
    }),
  ).toBe(
    '→ build resources: build runs bounded as bundle: 2048 MiB, 200% CPU, 512 tasks; it starts once 2560 MiB is free, waiting at most 600 s',
  );
  expect(
    describeBuildOutcome(
      '{"buildResources":"finished","unit":"u","class":"bundle","commandLabel":"build","ceilingMb":2048,"peakMb":900,"headroomMb":1148,"waitSeconds":0,"runSeconds":42}',
    ),
  ).toBe(
    '→ build resources: build finished after 0 s waiting and 42 s running; peak 900 of 2048 MiB, 1148 MiB to spare',
  );
  expect(
    describeBuildOutcome(
      '{"buildResources":"unmeasured","unit":"u","class":"bundle","commandLabel":"build","ceilingMb":2048,"reason":"peak-unreadable","path":"/x","scopesInSlice":1,"waitSeconds":1,"runSeconds":2}',
    ),
  ).toBe(
    '→ build resources: build finished after 1 s waiting and 2 s running; its peak was not measured (peak-unreadable), ceiling 2048 MiB',
  );
  expect(describeBuildOutcome('not json')).toBe('not json');
});
