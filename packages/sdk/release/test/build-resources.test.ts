import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilPid } from '../../../../test/fixtures/until.ts';
import { runtimeBudgetRefusal } from '../src/build/build-resource-command.ts';
import { buildExecution } from '../src/build/build-resource-context.ts';
import { BuildResourcePolicySchema } from '../src/build/build-resource-contract.ts';
import { BUILD_RESOURCE_GUARD } from '../src/build/build-resource-guard.ts';
import { buildSliceName, buildSystemctl } from '../src/build/build-resource-host.ts';
import {
  buildAdmissionFloorMb,
  buildOvercommitMb,
  readBuildResourcePolicy,
} from '../src/build/build-resource-policy.ts';
import { withBuildResources } from '../src/build/build-resource-stage.ts';
import { declaredStageConcurrency, inWaves } from '../src/build/stage-concurrency.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { requestReleaseCancellation } from '../src/engine/control.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots({
  beforeRemoval: async (root) => {
    await buildSystemctl(['stop', buildSliceName(path.join(root, 'state'))]);
  },
});

const policy = BuildResourcePolicySchema.parse({
  memoryMb: 384,
  cpuPercent: 150,
  tasksMax: 160,
  servingMemoryMb: 128,
  waitSeconds: 5,
  runSeconds: 30,
  defaultClass: 'build',
  classes: {
    build: { memoryMb: 192, cpuPercent: 100, tasksMax: 96, slots: 1 },
    light: { memoryMb: 96, cpuPercent: 25, tasksMax: 32, slots: 1 },
  },
});

async function fixture(waitSeconds = 5) {
  const root = await tempRoot('devkit-build-resource-test-');
  const profileFile = path.join(root, 'profile.json');
  await Bun.write(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot: path.join(root, 'state'),
    }),
  );
  await writeNodeSettings(path.dirname(profileFile), {
    'build-resources': { ...policy, waitSeconds },
  });
  return { root, profileFile };
}

const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));

/** The records the engine kept in the release log while `run` ran: what a reader of the log finds. */
async function engineEvidence(run: () => Promise<unknown>): Promise<string[]> {
  const file = path.join(await tempRoot('engine-evidence-'), 'log.jsonl');
  const log = new StageLog(file, [], {
    invocationId: 'engine-evidence',
    attemptId: 'engine-evidence',
    sha: 'a'.repeat(40),
  });
  activateStageLog(log);
  try {
    await run();
  } finally {
    deactivateStageLog();
    await log.flush();
  }
  return (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) =>
      z.object({ type: z.string(), text: z.string() }).parse(JSON.parse(line)),
    )
    .filter((event) => event.type === 'evidence')
    .map((event) => event.text);
}

describe('node build resources', () => {
  nativeTest(
    'the release engine consumes its durable cancellation during an active command',
    async () => {
      const resources = await fixture();
      const project = await createReleaseFixture();
      const started = path.join(project.root, 'started');
      const finished = path.join(project.root, 'finished');
      const running = runRelease(
        ReleaseOptionsSchema.parse({
          ...project.options,
          nodeProfileFile: resources.profileFile,
          project: {
            ...project.project,
            commands: {
              ...project.project.commands,
              install: {
                executable: process.execPath,
                args: [
                  '-e',
                  `await Bun.write(${JSON.stringify(started)}, 'yes'); await Bun.sleep(60000); await Bun.write(${JSON.stringify(finished)}, 'unexpected');`,
                ],
              },
            },
          },
        }),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      await until(() => Bun.file(started).exists());
      await requestReleaseCancellation({
        runtimeRoot: project.runtimeRoot,
        sha: project.sha,
      });
      expect(String(await running)).toContain('was cancelled');
      expect(await Bun.file(finished).exists()).toBeFalse();
    },
    60_000,
  );

  test('capacity is explicit and independent of application budgets', () => {
    expect(
      BuildResourcePolicySchema.safeParse({ ...policy, memoryMb: 128 }).success,
    ).toBeFalse();
    expect(
      BuildResourcePolicySchema.safeParse({ ...policy, defaultClass: 'unknown' }).success,
    ).toBeFalse();
    expect(
      BuildResourcePolicySchema.safeParse({ ...policy, cpuPercent: 50 }).success,
    ).toBeFalse();
    expect(
      BuildResourcePolicySchema.safeParse({ ...policy, tasksMax: 16 }).success,
    ).toBeFalse();
  });

  nativeTest(
    'kernel limits are effective and stdin/env/argv survive the wrapper',
    async () => {
      const { root, profileFile } = await fixture();
      const output = path.join(root, 'observed.json');
      await withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
        runStageCommand({
          command: process.execPath,
          cwd: root,
          stdin: 'payload',
          envPolicy: 'declared-only',
          env: { SAMPLE: 'exact' },
          args: [
            '-e',
            `
        const group = (await Bun.file('/proc/self/cgroup').text()).trim().split('::')[1];
        const dir = '/sys/fs/cgroup' + group;
        await Bun.write(${JSON.stringify(output)}, JSON.stringify({
          memory: await Bun.file(dir + '/memory.max').text(), swap: await Bun.file(dir + '/memory.swap.max').text(),
          cpu: await Bun.file(dir + '/cpu.max').text(), tasks: await Bun.file(dir + '/pids.max').text(),
          input: await Bun.stdin.text(), sample: Bun.env.SAMPLE, arg: Bun.argv.at(-1),
        }));`,
            'literal $VALUE',
          ],
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        }),
      );
      expect(await Bun.file(output).json()).toMatchObject({
        memory: `${192 * 1024 * 1024}\n`,
        swap: '0\n',
        tasks: '96\n',
        input: 'payload',
        sample: 'exact',
        arg: 'literal $VALUE',
      });
    },
    60_000,
  );

  nativeTest(
    'cross-project builds queue while an independent light class proceeds',
    async () => {
      const { root, profileFile } = await fixture(15);
      const started = path.join(root, 'started');
      const releaseFirst = path.join(root, 'release-first');
      const order = path.join(root, 'order');
      const run = (code: string, buildResourceClass?: string) =>
        withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
          runStageCommand({
            command: process.execPath,
            args: ['-e', code],
            cwd: root,
            ...(buildResourceClass ? { buildResourceClass } : {}),
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        );
      const first = run(
        `const memory = Buffer.alloc(64 * 1024 * 1024, 1); await Bun.write(${JSON.stringify(started)}, 'yes'); while (!(await Bun.file(${JSON.stringify(releaseFirst)}).exists())) await Bun.sleep(20); await Bun.write(${JSON.stringify(order)}, 'first'); if (memory[0] !== 1) throw new Error('memory lost');`,
      );
      let second: Promise<unknown> | undefined;
      try {
        await until(() => Bun.file(started).exists());
        second = run(
          `const memory = Buffer.alloc(64 * 1024 * 1024, 2); if (await Bun.file(${JSON.stringify(order)}).text() !== 'first') throw new Error('admitted before predecessor'); if (memory[0] !== 2) throw new Error('memory lost');`,
        );
        await run(
          `if (await Bun.file(${JSON.stringify(order)}).exists()) throw new Error('light command was serialized');`,
          'light',
        );
      } finally {
        await Bun.write(releaseFirst, 'go');
      }
      await Promise.all([first, second]);
    },
    60_000,
  );

  nativeTest(
    'queue timeout refuses without interrupting the holder',
    async () => {
      const { root, profileFile } = await fixture(1);
      const started = path.join(root, 'started');
      const releaseHolder = path.join(root, 'release-holder');
      const run = (code: string) =>
        withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
          runStageCommand({
            command: process.execPath,
            args: ['-e', code],
            cwd: root,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        );
      const holder = run(
        `await Bun.write(${JSON.stringify(started)}, 'yes'); while (!(await Bun.file(${JSON.stringify(releaseHolder)}).exists())) await Bun.sleep(20);`,
      );
      try {
        await until(() => Bun.file(started).exists());
        /*
         * Named, not a bare exit status: a refused admission and a failed build
         * are different events, and the numbers say which one this was.
         */
        await expect(run("throw new Error('must never enter');")).rejects.toThrow(
          'Build was not admitted',
        );
      } finally {
        await Bun.write(releaseHolder, 'go');
      }
      await holder;
    },
    60_000,
  );

  nativeTest(
    'active cancellation removes forked workers and frees admission',
    async () => {
      const { root, profileFile } = await fixture();
      const childPid = path.join(root, 'child');
      let cancelled = false;
      const running = withBuildResources(
        {
          profileFile,
          assertNotCancelled: async () => {
            if (cancelled) throw new Error('cancel-intent');
          },
        },
        () =>
          runStageCommand({
            command: process.execPath,
            cwd: root,
            args: [
              '-e',
              `
        const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60000)']);
        await Bun.write(${JSON.stringify(childPid)}, String(child.pid)); await Bun.sleep(60000);`,
            ],
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
      );
      const result = running.then(
        () => null,
        (error: unknown) => error,
      );
      const pid = await untilPid(childPid);
      cancelled = true;
      expect(String(await result)).toContain('cancel-intent');
      await until(async () => {
        try {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(') ') + 2).startsWith('Z ');
        } catch {
          return true;
        }
      });
      await withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
        runStageCommand({
          command: '/bin/true',
          args: [],
          cwd: root,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        }),
      );
    },
    60_000,
  );

  nativeTest(
    'memory pressure is contained while an outside serving probe stays available',
    async () => {
      const { root, profileFile } = await fixture();
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => new Response('serving'),
      });
      const running = withBuildResources(
        { profileFile, assertNotCancelled: async () => {} },
        () =>
          runStageCommand({
            command: process.execPath,
            cwd: root,
            args: [
              '-e',
              'const blocks = []; for (;;) { blocks.push(Buffer.alloc(8 * 1024 * 1024, 1)); await Bun.sleep(10); }',
            ],
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        for (let index = 0; index < 10; index++) {
          expect(
            await (await fetch(server.url, { signal: AbortSignal.timeout(1000) })).text(),
          ).toBe('serving');
          // sleeps: paces requests to a server that must keep serving while the build is refused.
          await Bun.sleep(100);
        }
        expect(String(await running)).toContain('Command failed (');
        const events = await readFile(
          path.join(
            '/sys/fs/cgroup',
            buildSliceName(path.join(root, 'state')),
            'memory.events',
          ),
          'utf8',
        );
        const kills = Number(events.match(/^oom_kill (\d+)$/m)?.[1]);
        expect(kills).toBeGreaterThan(0);
      } finally {
        await server.stop(true);
      }
    },
    60_000,
  );

  nativeTest(
    'owner death stops its scope and a new owner can claim the released slot',
    async () => {
      const { root, profileFile } = await fixture();
      const childPid = path.join(root, 'child');
      const worker = path.join(root, 'owner.ts');
      await Bun.write(
        worker,
        `
      import { withBuildResources } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/build/build-resource-stage.ts'))};
      import { runStageCommand, STAGE_COMMAND_CEILING_MS } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/engine/command.ts'))};
      await withBuildResources({ profileFile: ${JSON.stringify(profileFile)}, assertNotCancelled: async () => {} }, () => runStageCommand({
        descendants: 'terminate-after-leader', output: 'operator', timeoutMs: STAGE_COMMAND_CEILING_MS,
        buildResourceLimits: { memoryMb: 96 },
        command: process.execPath, cwd: ${JSON.stringify(root)}, args: ['-e', ${JSON.stringify(`await Bun.write(${JSON.stringify(childPid)}, String(process.pid)); await Bun.sleep(60000);`)}],
      }));
    `,
      );
      const owner = spawnUnderTest([process.execPath, worker], {
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const diagnostics = streamText(owner.stderr);
      try {
        await until(async () => {
          if (await Bun.file(childPid).exists()) return true;
          if (owner.exitCode !== null)
            throw new Error(
              `owner fixture exited ${owner.exitCode}: ${await diagnostics}`,
            );
          return false;
        });
        owner.kill('SIGKILL');
        await owner.exited;
        const pid = Number(await readFile(childPid, 'utf8'));
        try {
          await until(async () => {
            try {
              const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
              return stat.slice(stat.lastIndexOf(') ') + 2).startsWith('Z ');
            } catch {
              return true;
            }
          });
        } catch (cause) {
          const childState = await readFile(`/proc/${pid}/stat`, 'utf8').catch(
            () => 'absent',
          );
          const ownerState = await readFile(`/proc/${owner.pid}/stat`, 'utf8').catch(
            () => 'absent',
          );
          throw new Error(
            `owner death fixture retained child: owner=${ownerState}; child=${childState}`,
            { cause },
          );
        }
        await withBuildResources(
          { profileFile, assertNotCancelled: async () => {} },
          () =>
            runStageCommand({
              command: '/bin/true',
              cwd: root,
              args: [],
              descendants: 'terminate-after-leader',
              output: 'operator',
              timeoutMs: STAGE_COMMAND_CEILING_MS,
            }),
        );
      } finally {
        await stopProcessGroup(owner);
        await owner.exited;
      }
    },
    60_000,
  );
});

/*
 * The declaration must not live in the node profile.
 *
 * A consumer carries its own engine version and reads the node's single
 * profile, which every version parses strictly. Putting build admission there
 * meant that turning the safety feature on made the profile unreadable to
 * every consumer that had not upgraded — measured against a real installed
 * engine, which rejected the whole profile with `unrecognized_keys`. These two
 * cases hold that border from both sides.
 */
describe('build policy placement', () => {
  test('an engine without knowledge of the policy still reads a node that declares it', async () => {
    const { profileFile } = await fixture();
    const declared = JSON.parse(await readFile(profileFile, 'utf8'));
    /*
     * Stands in for the older engine: the same strict shape, unaware of build
     * admission. It has to accept the profile of a node that has the policy on.
     */
    const olderProfileShape = z.strictObject({
      schema: z.literal('host-apps-profile/v1'),
      mode: z.string(),
      nodeId: z.string(),
      environment: z.string(),
      stateRoot: z.string(),
    });
    expect(olderProfileShape.safeParse(declared).success).toBeTrue();
    expect(Object.keys(declared)).not.toContain('buildResources');
  });

  test('the current profile schema refuses the field rather than carrying it again', async () => {
    const { profileFile } = await fixture();
    const declared = JSON.parse(await readFile(profileFile, 'utf8'));
    const outcome = HostAppsProfileSchema.safeParse({
      ...declared,
      buildResources: policy,
    });
    expect(outcome.success).toBeFalse();
    expect(JSON.stringify(outcome.error?.issues)).toContain('buildResources');
  });

  test('a node declaring nothing has no policy, and an unreadable one is not silence', async () => {
    const root = await tempRoot('devkit-build-resource-absent-');
    const profileFile = path.join(root, 'profile.json');
    expect(readBuildResourcePolicy(profileFile)).toBeNull();
    await writeNodeSettings(root, { 'build-resources': { memoryMb: 1 } });
    expect(() => readBuildResourcePolicy(profileFile)).toThrow(
      'node-settings-unreadable',
    );
  });
});

/*
 * A ceiling and an entry requirement are different questions.
 *
 * Welded together they come out of one pool, and on a node with little to
 * spare that pool is smaller than the build's own run-to-run variance: a
 * measured node had 706 MiB for the margin above the observed peak and the
 * slack on the admission check combined, while the same build varied by
 * 498 MiB between identical runs. Declared apart, both fit.
 */
describe('admission floor apart from the kill ceiling', () => {
  test('a node may require less to start than the ceiling it admits against', () => {
    const separated = BuildResourcePolicySchema.parse({
      ...policy,
      memoryMb: 384,
      admitMemoryMb: 256,
    });
    const heavy = { memoryMb: separated.memoryMb };
    expect(buildAdmissionFloorMb(separated, heavy)).toBe(256 + separated.servingMemoryMb);
    expect(buildOvercommitMb(separated)).toBe(128);
  });

  test('omitting the requirement keeps the two the same number', () => {
    expect(buildAdmissionFloorMb(policy, { memoryMb: policy.memoryMb })).toBe(
      policy.memoryMb + policy.servingMemoryMb,
    );
    expect(buildOvercommitMb(policy)).toBe(0);
  });

  test('a requirement above its own ceiling is refused rather than clamped', () => {
    const outcome = BuildResourcePolicySchema.safeParse({
      ...policy,
      memoryMb: 384,
      admitMemoryMb: 512,
    });
    expect(outcome.success).toBeFalse();
    expect(JSON.stringify(outcome.error?.issues)).toContain('cannot exceed the ceiling');
  });

  /*
   * The separation has to reach the guard, not only the schema: the number the
   * kernel gates entry on is the one that decides whether a release starts.
   */
  nativeTest('the guard gates entry on the requirement, not on the ceiling', async () => {
    const root = await tempRoot('devkit-build-admit-');
    const profileFile = path.join(root, 'profile.json');
    await Bun.write(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'test',
        stateRoot: path.join(root, 'state'),
      }),
    );
    /*
     * A ceiling far above anything this machine could free, with an entry
     * requirement it can. Welded, this could never be admitted; separated, it
     * is admitted and still capped at the ceiling.
     */
    await writeNodeSettings(path.dirname(profileFile), {
      'build-resources': {
        ...policy,
        memoryMb: 8192,
        admitMemoryMb: 64,
        servingMemoryMb: 64,
        waitSeconds: 3,
        classes: { build: { memoryMb: 8192, cpuPercent: 100, tasksMax: 96, slots: 1 } },
      },
    });
    const seen = await engineEvidence(() =>
      withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
        runStageCommand({
          command: '/bin/true',
          args: [],
          cwd: root,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        }),
      ),
    );
    expect(seen.join('\n')).toContain('"buildResources":"bounded"');
    expect(seen.join('\n')).toContain('"overcommitMb":8128');
    expect(seen.join('\n')).toContain('"admitRequiresMb":128');
  });
});

describe('a Go runtime inside the frame is told its limit', () => {
  nativeTest(
    'a framed command sees GOMEMLIMIT under the class ceiling, and a value the project set wins',
    async () => {
      const root = await tempRoot('devkit-build-gomemlimit-');
      const profileFile = path.join(root, 'profile.json');
      await Bun.write(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'fixture-node',
          environment: 'test',
          stateRoot: path.join(root, 'state'),
        }),
      );
      await writeNodeSettings(path.dirname(profileFile), {
        'build-resources': {
          ...policy,
          memoryMb: 1000,
          admitMemoryMb: 64,
          servingMemoryMb: 64,
          waitSeconds: 3,
          classes: { build: { memoryMb: 1000, cpuPercent: 100, tasksMax: 96, slots: 1 } },
        },
      });
      const seen = path.join(root, 'seen');
      const framed = (env?: Record<string, string>) =>
        withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
          runStageCommand({
            command: '/bin/sh',
            args: ['-c', `printf %s "$GOMEMLIMIT" > ${seen}`],
            cwd: root,
            ...(env ? { env } : {}),
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        );
      await engineEvidence(() => framed());
      expect(await Bun.file(seen).text()).toBe('900MiB');
      await engineEvidence(() => framed({ GOMEMLIMIT: '512MiB' }));
      expect(await Bun.file(seen).text()).toBe('512MiB');
    },
  );
});

describe('a run started inside a build scope is counted once', () => {
  nativeTest(
    'the framed command is a held node run, so a nested devkit-run takes no second place',
    async () => {
      const root = await tempRoot('devkit-build-held-run-');
      const profileFile = path.join(root, 'profile.json');
      await Bun.write(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'fixture-node',
          environment: 'test',
          stateRoot: path.join(root, 'state'),
        }),
      );
      await writeNodeSettings(path.dirname(profileFile), {
        'build-resources': {
          ...policy,
          memoryMb: 1000,
          admitMemoryMb: 64,
          servingMemoryMb: 64,
          waitSeconds: 3,
          classes: { build: { memoryMb: 1000, cpuPercent: 100, tasksMax: 96, slots: 1 } },
        },
      });
      const seen = path.join(root, 'held.json');
      const probe = `const { heldNodeRun } = await import(${JSON.stringify(import.meta.resolve('../src/node/held-run.ts'))}); await Bun.write(${JSON.stringify(seen)}, JSON.stringify(heldNodeRun()));`;
      await engineEvidence(() =>
        withBuildResources({ profileFile, assertNotCancelled: async () => {} }, () =>
          runStageCommand({
            command: process.execPath,
            args: ['-e', probe],
            cwd: root,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
        ),
      );
      expect(JSON.parse(await Bun.file(seen).text())).toEqual({
        unit: expect.stringMatching(/^devkit-build-[0-9a-f-]{36}\.scope$/),
        manager: 'system',
        scratchBytes: null,
        cpuPercent: 100,
      });
    },
  );
});

/*
 * The measured table, kept as a test.
 *
 * `cpuPercent` looks like it should bound build memory and does not: a build
 * sizes its worker pool from what the runtime reports about the machine, and
 * no cgroup CPU setting changes that report. Whoever next reaches for the CPU
 * knob to save memory should meet this rather than rediscover it on a
 * production node.
 */
describe('what a CPU limit does and does not change', () => {
  nativeTest(
    'a cpuset moves observed parallelism; neither knob moves the host core count',
    async () => {
      const read = async (property: string) => {
        const { stdout } = await runProcess(
          [
            '/usr/bin/systemd-run',
            '--system',
            '--scope',
            '--quiet',
            '--collect',
            `--property=${property}`,
            '--',
            process.execPath,
            '-e',
            'const os = require("os"); console.log(JSON.stringify({ cores: os.cpus().length, parallelism: os.availableParallelism() }));',
          ],
          process.cwd(),
          { timeoutMs: 120_000 },
        );
        return JSON.parse(stdout.trim());
      };
      const hostCores = cpus().length;
      const quota = await read('CPUQuota=200%');
      const cpuset = await read('AllowedCPUs=0-1');
      /* The report about the machine is untouched by either limit. */
      expect(quota.cores).toBe(hostCores);
      expect(cpuset.cores).toBe(hostCores);
      /* The affinity-aware answer is what actually narrows. */
      expect(quota.parallelism).toBe(2);
      expect(cpuset.parallelism).toBe(2);
    },
  );

  test('a class may declare its cpuset, and a malformed one is refused', () => {
    const withCpuset = BuildResourcePolicySchema.parse({
      ...policy,
      classes: {
        build: {
          memoryMb: 192,
          cpuPercent: 100,
          tasksMax: 96,
          slots: 1,
          allowedCpus: '0-3',
        },
        light: { memoryMb: 96, cpuPercent: 25, tasksMax: 32, slots: 1 },
      },
    });
    expect(withCpuset.classes.build?.allowedCpus).toBe('0-3');
    expect(withCpuset.classes.light?.allowedCpus).toBeUndefined();
    expect(
      BuildResourcePolicySchema.safeParse({
        ...policy,
        classes: {
          build: {
            memoryMb: 192,
            cpuPercent: 100,
            tasksMax: 96,
            slots: 1,
            allowedCpus: 'all',
          },
        },
      }).success,
    ).toBeFalse();
  });
});

/*
 * A ceiling nobody measures against is discovered by an OOM kill.
 *
 * The production ceiling was sized from a consumer's measurement of a build
 * that the release adopting it never ran — the release classified as backend
 * scope. So the number had a date of first contact and nobody watching for it.
 * Every build now states its own margin, which turns a prediction into a
 * reading that arrives on its own.
 */
describe('what the build actually used', () => {
  nativeTest('a finished build reports its peak against its ceiling', async () => {
    const resources = await fixture();
    /*
     * The guard writes it from inside the scope — --collect takes the cgroup
     * away when the last process leaves — and the parent reads that file and
     * says it. The same shape the refusal uses, and for the same reason.
     */
    const seen = await engineEvidence(() =>
      withBuildResources(
        { profileFile: resources.profileFile, assertNotCancelled: async () => {} },
        () =>
          runStageCommand({
            command: process.execPath,
            args: [
              '-e',
              'const held = Buffer.alloc(24 * 1024 * 1024, 1); if (held.length < 1) throw new Error("held");',
            ],
            cwd: resources.root,
            preserveFailureOutput: true,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          }),
      ),
    );
    const finished = seen
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((record) => record?.buildResources === 'finished');
    expect(finished).toBeTruthy();
    expect(finished.ceilingMb).toBe(192);
    expect(finished.peakMb).toBeGreaterThan(0);
    expect(finished.peakMb).toBeLessThanOrEqual(finished.ceilingMb);
    expect(finished.headroomMb).toBe(finished.ceilingMb - finished.peakMb);
    expect(finished.waitSeconds).toBeGreaterThanOrEqual(0);
    expect(finished.runSeconds).toBeGreaterThanOrEqual(0);
  });
});

/*
 * A node whose cgroup does not expose `memory.peak` produced a receipt with
 * admissions and no margin at all, and the consumer reading it could not tell
 * an unmeasured build from a feature that never ran — they went looking for a
 * code path of theirs that was not taken. Absence of a measurement is a
 * measurement result.
 */
describe('a build that could not be measured says so', () => {
  test('both outcomes are written to the file the parent reads', () => {
    const writes = [
      ...BUILD_RESOURCE_GUARD.matchAll(/buildResources[\s\S]{0,400}?> "\$outcome_file"/g),
    ];
    expect(writes).toHaveLength(2);
    expect(BUILD_RESOURCE_GUARD).toContain('"buildResources":"finished"');
    expect(BUILD_RESOURCE_GUARD).toContain('"buildResources":"unmeasured"');
  });

  test('the unmeasured line names the file it could not read', () => {
    expect(BUILD_RESOURCE_GUARD).toContain('"path":"%s"');
    expect(BUILD_RESOURCE_GUARD).toContain('"$slice_group/$unit/memory.peak"');
  });

  /*
   * Three causes look identical from an empty value, and a consumer who looked
   * at the slice after the build found no scope — an observation whose window
   * began after the thing it was observing. Which one it is, and how many
   * scopes were present, are read at the moment of the read.
   */
  test('the unmeasured line separates the three causes and counts what was there', () => {
    for (const cause of ['no-cgroup-directory', 'no-memory-peak', 'unreadable']) {
      expect(BUILD_RESOURCE_GUARD).toContain(`why=${cause}`);
    }
    expect(BUILD_RESOURCE_GUARD).toContain('"scopesInSlice":%d');
  });

  test('the guard is a script bash accepts', async () => {
    const check = await runProcess(['bash', '-n'], process.cwd(), {
      stdin: new TextEncoder().encode(BUILD_RESOURCE_GUARD),
    });
    expect(check.exitCode).toBe(0);
  });
});

/*
 * The stage that took seventy-four percent of a release reported one duration
 * and nothing else, so a budget warning it alone had blown could not be
 * explained by the data that produced it. Three cold preparations of one
 * project on one node measured 75.8, 343.7 and 118.3 seconds with nothing in
 * the receipt able to name the difference.
 */
describe('prepare says what it spent its time on', () => {
  /* The one field, taken from the receipt schema itself rather than restated. */
  const slot = ReleaseMetadataSchema.pick({ prepareOperations: true });
  const receipt = (operations?: unknown) =>
    slot.safeParse(operations === undefined ? {} : { prepareOperations: operations });

  test('a receipt written before the field defaults to empty, not absent', () => {
    const parsed = receipt();
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.prepareOperations).toEqual([]);
  });

  test('an operation is an id and a duration', () => {
    const parsed = receipt([{ id: 'install', durationMs: 8421 }]);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.prepareOperations).toEqual([
      { id: 'install', durationMs: 8421 },
    ]);
  });

  /*
   * One real release, read back, answers every question about what the stage records. The
   * run is made once and shared by the tests below: it is a release of the fixture project
   * with a generate command declared, so that every phase the stage measures is reached.
   */
  let observed: Promise<{
    attempt: z.infer<typeof ReleaseAttemptSchema>;
    receipt: z.infer<typeof ReleaseLifecycleReceiptSchema>;
  }> | null = null;
  const observedRelease = () => {
    observed ??= (async () => {
      const fixture = await createReleaseFixture();
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'auto',
        project: {
          ...fixture.options.project,
          commands: {
            ...fixture.options.project.commands,
            generate: { executable: process.execPath, args: ['-e', ''] },
          },
        },
      });
      await runRelease(options);
      const layout = createReleaseLayout(options);
      return {
        attempt: ReleaseAttemptSchema.parse(
          JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
        ),
        receipt: ReleaseLifecycleReceiptSchema.parse(
          JSON.parse(await readFile(layout.lifecycleReceiptPath, 'utf8')),
        ),
      };
    })();
    return observed;
  };
  const prepareSpent = (attempt: z.infer<typeof ReleaseAttemptSchema>): number => {
    const stage = attempt.stages.find((timing) => timing.id === 'prepare');
    if (!stage) throw new Error('the run recorded no prepare stage');
    return stage.durationMs;
  };

  /*
   * The field has to exist in the schema that actually parses the object it is
   * assembled into. It was added to the receipt's schema and the attempt was
   * built by another, so zod stripped it: assembled, dropped, and nothing said
   * so. A consumer read the receipt for it and found the stage as one block.
   */
  test('the attempt and the lifecycle receipt carry the same slot', async () => {
    const { attempt, receipt } = await observedRelease();
    expect(attempt.prepareOperations.length).toBeGreaterThan(0);
    expect(receipt.prepareOperations).toEqual(attempt.prepareOperations);
  }, 120_000);

  /*
   * The first breakdown measured what was easy and covered eighteen percent of
   * the stage, while the variance it existed to explain lived in the other
   * eighty-two — which a consumer found by subtracting. A remainder the reader
   * has to compute is a denominator nobody checks.
   */
  test('the remainder the breakdown does not explain is named, not left to arithmetic', async () => {
    const { attempt } = await observedRelease();
    const remainder = attempt.prepareOperations.filter(
      (operation) => operation.id === 'unaccounted',
    );
    /* Named only when there is one: a stage whose every moment has a name leaves none. */
    expect(remainder.length).toBeLessThanOrEqual(1);
    /* The denominator comes from the stage the run recorded, not from a constant. */
    const total = attempt.prepareOperations.reduce(
      (sum, operation) => sum + operation.durationMs,
      0,
    );
    expect(total).toBe(prepareSpent(attempt));
  }, 120_000);

  test('the phases that carry the stage are measured, not only the cheap ones', async () => {
    const { attempt } = await observedRelease();
    const measured = attempt.prepareOperations.map((operation) => operation.id);
    for (const id of [
      'install',
      'generate',
      'prepare-cache-save',
      'worktree',
      'release-fit',
      'gate-cache-restore',
      'remove-interrupted',
      'link-environment',
    ]) {
      expect(measured, id).toContain(id);
    }
  }, 120_000);

  /*
   * A remainder says how much was not seen; the command work says what it was.
   * The unaccounted eighty-one percent of one prepare turned out to be
   * twenty-four commands totalling two hundred and sixty-four seconds inside a
   * hundred-and-fourteen second stage — gates and builds in parallel waves, and
   * the spread across releases lived there while the measured preamble stayed
   * flat at twenty-one seconds.
   */
  test('the stage reports the work its own commands did', async () => {
    const { attempt, receipt } = await observedRelease();
    /* Install, generate, a gate and a build all ran inside the stage. */
    expect(attempt.prepareCommands.count).toBeGreaterThanOrEqual(4);
    expect(attempt.prepareCommands.totalDurationMs).toBeGreaterThan(0);
    expect(receipt.prepareCommands).toEqual(attempt.prepareCommands);
  }, 120_000);

  test('a nameless operation or a negative duration is refused', () => {
    expect(receipt([{ id: '', durationMs: 1 }]).success).toBe(false);
    expect(receipt([{ id: 'install', durationMs: -1 }]).success).toBe(false);
  });
});

/*
 * `RuntimeMaxSec` kills the scope and the guard dies before it can write
 * anything, so the parent saw an ordinary command failure and a reader went
 * looking for a defect in the build. The budget is wall clock, and wall clock
 * is the one quantity admission does not control: a class bounds one command
 * while the stage around it runs its own in parallel waves — twenty-four
 * commands and two hundred and sixty-four seconds of work on a live node,
 * against a stage that varied fourfold while the sequential preamble stayed
 * flat.
 */
describe('a build stopped by its runtime budget', () => {
  const failure = new Error('bun exited 143');

  test('the refusal names the budget and says the number it measures is shared', () => {
    const refusal = runtimeBudgetRefusal({
      error: failure,
      elapsedMs: 12_345,
      budgetSeconds: 10,
      className: 'build',
    });
    if (!(refusal instanceof Error)) throw new Error('a refusal is an error');
    expect(refusal.message).toContain('Build stopped by its runtime budget after 12.3s');
    expect(refusal.message).toContain('class build, budget 10s');
    expect(refusal.message).toContain('wall clock is shared');
    expect(refusal.message).toContain('not the commands its own stage runs beside it');
    expect(refusal.cause).toBe(failure);
  });

  test('a failure inside the budget is left as it was, not renamed', () => {
    const inside = runtimeBudgetRefusal({
      error: failure,
      elapsedMs: 9_999,
      budgetSeconds: 10,
      className: 'build',
    });
    expect(inside).toBe(failure);
  });

  test('a failure at the budget exactly is the budget ending it', () => {
    const atBudget = runtimeBudgetRefusal({
      error: failure,
      elapsedMs: 10_000,
      budgetSeconds: 10,
      className: 'build',
    });
    expect(atBudget).not.toBe(failure);
    expect(atBudget instanceof Error && atBudget.message).toContain(
      'Build stopped by its runtime budget after 10.0s',
    );
  });
});

/*
 * A project knows its memory appetite — it is a property of the work and
 * travels with the code — but not how many cores it will be given: the same
 * build measured 6418 MiB on twelve cores and 5614 on eight. Asked to declare
 * its own concurrency, a project would name what its development machine
 * allows and carry that to an eight-core host, which is the failure this
 * repository spent a day catching: a number true in a sample where it could
 * not have been contradicted.
 */
describe("a stage's concurrency belongs to the node", () => {
  test('the node may declare it, within a bound, and need not', () => {
    const base = { ...policy };
    expect(
      BuildResourcePolicySchema.safeParse({ ...base, stageConcurrency: 4 }).success,
    ).toBe(true);
    expect(BuildResourcePolicySchema.safeParse(base).success).toBe(true);
    expect(
      BuildResourcePolicySchema.safeParse({ ...base, stageConcurrency: 0 }).success,
    ).toBe(false);
  });

  /* Serialising a node's stages is this setting at one, not an architecture. */
  test('one is a legal value, which is what serialising a node means', () => {
    expect(
      BuildResourcePolicySchema.safeParse({ ...policy, stageConcurrency: 1 }).success,
    ).toBe(true);
  });

  /*
   * The node's policy reaches the stage through the execution context it opened, and
   * through nothing the project declares: a stage outside any context sees an undeclared
   * node, and one inside sees the number the node wrote.
   */
  test('the stage reads its concurrency from the node it runs on', async () => {
    expect(declaredStageConcurrency()).toBeUndefined();
    const context = (stageConcurrency: number | undefined) => ({
      policy: BuildResourcePolicySchema.parse({
        ...policy,
        ...(stageConcurrency === undefined ? {} : { stageConcurrency }),
      }),
      stateRoot: '',
      assertNotCancelled: async () => undefined,
    });
    expect(
      await buildExecution.run(context(3), async () => declaredStageConcurrency()),
    ).toBe(3);
    expect(
      await buildExecution.run(context(undefined), async () =>
        declaredStageConcurrency(),
      ),
    ).toBeUndefined();
  });

  /** Runs `count` items through `inWaves` and reports the most that were running at once, and the results. */
  async function wave(count: number, limit: number | undefined) {
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const results = await inWaves(
      Array.from({ length: count }, (_, index) => index),
      limit,
      async (item) => {
        running += 1;
        peak = Math.max(peak, running);
        started.push(item);
        /* Later items finish first, so a result placed by completion order would be reversed. */
        // sleeps: later items finish first, which is the order the result must not follow.
        await Bun.sleep((count - item) * 3);
        running -= 1;
        return item * 10;
      },
    );
    return { peak, results, started };
  }

  test('a node that declared nothing leaves a wave unbounded, as it was', async () => {
    const { peak, results } = await wave(5, undefined);
    expect(peak).toBe(5);
    expect(results).toEqual([0, 10, 20, 30, 40]);
  });

  test('a limit bounds how many run at once and one serialises the stage', async () => {
    const two = await wave(5, 2);
    expect(two.peak).toBe(2);
    expect(two.results).toEqual([0, 10, 20, 30, 40]);
    const one = await wave(4, 1);
    expect(one.peak).toBe(1);
    expect(one.started).toEqual([0, 1, 2, 3]);
  });

  test('a limit that covers every item changes nothing', async () => {
    const { peak, results } = await wave(3, 8);
    expect(peak).toBe(3);
    expect(results).toEqual([0, 10, 20]);
  });

  test('a command that throws rejects the wave', async () => {
    await expect(
      inWaves([1, 2, 3], 2, async (item) => {
        if (item === 2) throw new Error('command 2 failed');
        return item;
      }),
    ).rejects.toThrow('command 2 failed');
  });
});

/**
 * The floor a command waits for is the one it could actually spend.
 *
 * `MemoryMax` on the scope is the class ceiling, so a command in a light class
 * cannot reach the node ceiling however idle the machine is. Requiring the node
 * number from it was one mechanism answering the same question two ways, and it
 * was measured at a consumer: over three production releases, sixteen to
 * eighteen of twenty-three commands queued behind a floor none of them could
 * spend — 127, 278 and 169 seconds of waiting, the longest single wait 42s.
 */
describe('the admission floor follows the class it admits', () => {
  const node = BuildResourcePolicySchema.parse({
    ...policy,
    memoryMb: 5700,
    servingMemoryMb: 1536,
  });

  test('a light class waits for its own ceiling plus the serving reserve', () => {
    expect(buildAdmissionFloorMb(node, { memoryMb: 256 })).toBe(256 + 1536);
  });

  /* The heavy class is unchanged: it really can reach the node ceiling. */
  test('a class at the node ceiling still requires the whole node floor', () => {
    expect(buildAdmissionFloorMb(node, { memoryMb: 5700 })).toBe(5700 + 1536);
  });

  /*
   * A declared entry requirement below the ceiling is an operator's deliberate
   * overcommit, and it still caps the floor — otherwise moving to the class
   * would quietly undo an intent expressed at the node.
   */
  test('a declared node entry requirement still caps a heavy class', () => {
    const overcommitting = BuildResourcePolicySchema.parse({
      ...policy,
      memoryMb: 5700,
      admitMemoryMb: 4096,
      servingMemoryMb: 1536,
    });
    expect(buildAdmissionFloorMb(overcommitting, { memoryMb: 5700 })).toBe(4096 + 1536);
    /* And a class below that requirement is bounded by the class, not by it. */
    expect(buildAdmissionFloorMb(overcommitting, { memoryMb: 256 })).toBe(256 + 1536);
  });

  /*
   * The denominator: the whole point is that these two numbers differ. A change
   * that made the floor class-independent again would pass every case above
   * that happens to use the heavy class.
   */
  test('a light and a heavy command do not wait for the same number', () => {
    expect(buildAdmissionFloorMb(node, { memoryMb: 256 })).not.toBe(
      buildAdmissionFloorMb(node, { memoryMb: 5700 }),
    );
  });
});
