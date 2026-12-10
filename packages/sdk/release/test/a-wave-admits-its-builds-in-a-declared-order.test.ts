import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  describeWaveAdmission,
  orderWaveAdmission,
} from '../src/build/build-admission-order.ts';
import { buildSliceName, buildSystemctl } from '../src/build/build-resource-host.ts';
import {
  BuildResourcePolicySchema,
  buildResourcePolicyFile,
} from '../src/build/build-resource-policy.ts';
import { withBuildResources } from '../src/build/build-resource-stage.ts';
import { runReleaseBuildWaves } from '../src/build/release-build-waves.ts';
import type { ReleaseCommand } from '../src/contract/command-schema.ts';
import { batchReleaseBuilds } from '../src/plan/component-plan.ts';
import { ReleaseProgressEventSchema } from '../src/progress/progress-contract.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';

const tempRoot = temporaryRoots({
  beforeRemoval: async (root) => {
    await buildSystemctl(['stop', buildSliceName(path.join(root, 'state'))]);
  },
});

const policy = BuildResourcePolicySchema.parse({
  memoryMb: 512,
  cpuPercent: 150,
  tasksMax: 160,
  servingMemoryMb: 64,
  waitSeconds: 30,
  runSeconds: 30,
  defaultClass: 'build',
  classes: {
    build: { memoryMb: 256, cpuPercent: 100, tasksMax: 96, slots: 1 },
    light: { memoryMb: 96, cpuPercent: 25, tasksMax: 32, slots: 1 },
  },
});

const command = (
  name: string,
  declared: Partial<
    Pick<ReleaseCommand, 'buildResourceClass' | 'buildResourceLimits'>
  > = {},
): ReleaseCommand => ({ executable: 'build', args: [name], ...declared });

/**
 * How many queue windows the builds of a release waited through, from the admission notices its
 * progress stream recorded: a window opens with a build's `waiting` while no other build waits,
 * and closes when the last waiting build is refused or admitted. Builds that wait together share
 * one window; a build that starts waiting only after the one before it was refused opens another.
 */
async function queueWindows(stream: string): Promise<number> {
  const waiting = new Set<string>();
  let windows = 0;
  for (const line of (await readFile(stream, 'utf8')).split('\n')) {
    if (!line) continue;
    const event = ReleaseProgressEventSchema.parse(JSON.parse(line));
    if (event.kind !== 'build.admission') continue;
    if (event.notice.status === 'waiting') {
      if (waiting.size === 0) windows += 1;
      waiting.add(event.commandId);
    } else waiting.delete(event.commandId);
  }
  return windows;
}

/*
 * A wave's builds have no dependency between them and all started together, so on a class with
 * one slot whichever guard took the lock first built first. A release that built a short backend
 * behind a long frontend took the frontend's time again: the order was a race.
 */
describe('a wave admits its builds in a declared order', () => {
  test('the build that declares less memory asks first; equal memory falls back to the command', () => {
    const frontend = command('frontend', { buildResourceLimits: { memoryMb: 256 } });
    const backend = command('backend', { buildResourceLimits: { memoryMb: 64 } });
    const docs = command('docs');
    const assets = command('assets');
    for (const batch of [
      [frontend, backend, docs, assets],
      [assets, docs, backend, frontend],
    ])
      expect(
        orderWaveAdmission(batch, policy).map((build) => build.command.args[0]),
      ).toEqual(['backend', 'assets', 'docs', 'frontend']);
  });

  test('a build asks once the one before it in its class holds a slot; another class does not wait', async () => {
    const [first, other, second] = orderWaveAdmission(
      [
        command('small', { buildResourceLimits: { memoryMb: 64 } }),
        command('large'),
        command('light', {
          buildResourceClass: 'light',
          buildResourceLimits: { memoryMb: 80 },
        }),
      ],
      policy,
    );
    if (!first || !second || !other) throw new Error('three builds were ordered');
    expect(first.command.args[0]).toBe('small');
    expect(other.command.args[0]).toBe('light');
    expect(second.command.args[0]).toBe('large');
    const settled: string[] = [];
    void second.turn.after.then(() => settled.push('large may ask'));
    await other.turn.after;
    await Promise.resolve();
    expect(settled).toEqual([]);
    first.turn.admitted();
    await second.turn.after;
    expect(settled).toEqual(['large may ask']);
  });

  test('the order is said only where a node queues builds and the wave holds more than one', () => {
    const batch = [
      command('frontend'),
      command('backend', { buildResourceLimits: { memoryMb: 64 } }),
    ];
    expect(describeWaveAdmission(orderWaveAdmission(batch, policy))).toBe(
      '→ build order: build backend (64 MiB, class build), then build frontend (256 MiB, class build); a build asks for its slot once the one before it in its class holds or waits for one',
    );
    /* No declared classes: nothing queues, every build of the wave starts at once and nothing is said. */
    const unqueued = orderWaveAdmission(batch, null);
    expect(describeWaveAdmission(unqueued)).toBeNull();
    expect(unqueued.every((build) => build.className === null)).toBe(true);
    expect(
      describeWaveAdmission(orderWaveAdmission([command('one')], policy)),
    ).toBeNull();
  });

  /* The negative control: the order lives inside a wave and never moves a build ahead of what it depends on. */
  test('a build that depends on another still waits for it in a later wave', () => {
    expect(
      batchReleaseBuilds(['frontend', 'backend'], {
        backend: { ...command('backend'), dependsOn: [] },
        frontend: { ...command('frontend'), dependsOn: ['backend'] },
      }),
    ).toEqual([['backend'], ['frontend']]);
  });

  /*
   * Holding a build back until the one before it holds a slot made each wait a full queue window of
   * its own when another release held the slot, so a wave of N was refused after N windows. A build
   * that waits passes its turn on, and the wave is refused after one.
   */
  testRequiring(missingFrom(needs.linux(), needs.root()))(
    'a wave behind a slot another release holds is refused after one queue window, not one per build',
    async () => {
      const root = await tempRoot('devkit-wave-queue-');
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
      const waitSeconds = 3;
      await Bun.write(
        buildResourcePolicyFile(profileFile),
        JSON.stringify({ ...policy, waitSeconds }),
      );
      const started = path.join(root, 'holder-started');
      const release = path.join(root, 'holder-release');
      const frame = () => ({ profileFile, assertNotCancelled: async () => {} });
      const holder = withBuildResources(frame(), () =>
        runReleaseBuildWaves({
          root,
          batches: [
            [
              {
                executable: process.execPath,
                args: [
                  '-e',
                  `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, 'yes'); while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(50);`,
                ],
              },
            ],
          ],
          environment: {},
          buildMode: 'build-in-place',
          wrapper: [],
        }),
      );
      /* Each release behind the holder records its admission notices in its own stream. */
      const behindTheHolder = async (name: string, batches: ReleaseCommand[][]) => {
        const stream = path.join(root, `${name}.ndjson`);
        const progress = new ReleaseProgress(stream, crypto.randomUUID(), {
          write: () => {},
          heartbeatMs: 3_600_000,
        });
        try {
          for (const batch of batches)
            await withReleaseProgress(progress, () =>
              withBuildResources(frame(), () =>
                runReleaseBuildWaves({
                  root,
                  batches: [batch],
                  environment: {},
                  buildMode: 'build-in-place',
                  wrapper: [],
                }),
              ),
            ).catch((error: unknown) => {
              // tolerates: each wave behind the holder is refused; the windows it waited are the subject.
              expect(String(error)).toContain('Release build wave 1 failed');
            });
        } finally {
          progress.dispose();
        }
        return queueWindows(stream);
      };
      const one = { executable: process.execPath, args: ['-e', '1'] };
      const two = {
        executable: process.execPath,
        args: ['-e', '2'],
        buildResourceLimits: { memoryMb: 64 },
      };
      try {
        await until(() => Bun.file(started).exists());
        expect(await behindTheHolder('one-wave', [[one, two]])).toBe(1);
        /* The negative control: the same two builds queued one after the other wait two windows. */
        expect(await behindTheHolder('two-in-a-row', [[two], [one]])).toBe(2);
      } finally {
        await Bun.write(release, 'go');
        await holder;
      }
    },
    /* The bound against a hang: three windows of three seconds and their scopes, with room for a loaded node. */
    120_000,
  );

  testRequiring(missingFrom(needs.linux(), needs.root()))(
    'on a node with one slot, the smaller build is admitted first on every run',
    async () => {
      const root = await tempRoot('devkit-wave-order-');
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
      await Bun.write(buildResourcePolicyFile(profileFile), JSON.stringify(policy));
      const trail = path.join(root, 'trail');
      const build = (name: string, memoryMb?: number): ReleaseCommand => ({
        executable: process.execPath,
        args: [
          '-e',
          `require('node:fs').appendFileSync(${JSON.stringify(trail)}, ${JSON.stringify(`${name}\n`)})`,
        ],
        ...(memoryMb === undefined ? {} : { buildResourceLimits: { memoryMb } }),
      });
      for (let run = 0; run < 3; run += 1)
        await withBuildResources(
          { profileFile, assertNotCancelled: async () => {} },
          () =>
            runReleaseBuildWaves({
              root,
              batches: [[build('frontend'), build('backend', 64)]],
              environment: {},
              buildMode: 'build-in-place',
              wrapper: [],
            }),
        );
      expect((await readFile(trail, 'utf8')).trim().split('\n')).toEqual([
        'backend',
        'frontend',
        'backend',
        'frontend',
        'backend',
        'frontend',
      ]);
    },
    60_000,
  );
});
