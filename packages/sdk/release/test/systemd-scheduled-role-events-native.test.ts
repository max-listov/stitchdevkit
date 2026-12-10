import { expect } from 'bun:test';
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/index.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import {
  ActiveRuntimeManifestSetSchema,
  type ProductionRuntimeManifest,
} from '../src/contract/runtime-manifest.ts';
import { systemdTimerOf } from '../src/contract/systemd-schedule.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import {
  createHostAppFailureEvents,
  syncHostAppFailureEventBindings,
} from '../src/host-apps/failure-events.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  type HostAppsSnapshotResponse,
  ResidentNodeReadResponseSchema,
} from '../src/node/resident/node-read-contract.ts';
import {
  refusesHostAppsSnapshotField,
  requestHostAppsSnapshot,
} from '../src/node/resident/node-read-snapshot-encoding.ts';
import {
  fitHostAppsSnapshotResponse,
  readReplyForTransport,
} from '../src/node/resident/node-read-snapshot-response.ts';
import {
  HostAppsSnapshotV2ResponseSchema,
  snapshotResponseForReader,
} from '../src/node/resident/node-read-snapshot-version.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  digestRuntimeManifestSource,
  writeActiveRuntimeManifestSetUnderLock,
} from '../src/runtime/manifest-registry.ts';
import {
  activateProbeRelease,
  type ProbeDeployment,
  prepareProbeRelease,
  probeDeployment,
} from './fixtures/real-systemd-release.ts';
import {
  type ProbeSchedule,
  scheduleLines,
  scheduleRuns,
} from './fixtures/real-systemd-schedule.ts';

/*
 * What a scheduled role's run tells the node, on the host's real systemd: a run that fails is a
 * failure event the node's own capture records from the drop-in systemd runs after it, and a
 * calendar instant the node missed (its timer stopped across it) is run once when the timer comes
 * back, which is what `catchUp` promises for a node that was down.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const FIRST = '1'.repeat(40);
const ROLES = [{ name: 'api' }];
const CAPTURE = path.join(import.meta.dir, 'fixtures/event-capture-at.ts');
const TIMER_STAMPS = '/var/lib/systemd/timers';

/**
 * Publishes the release's runtime manifest the way activation does (its artifact and the active
 * set), which the probe's own activation, being only the supervisor's, leaves out.
 */
async function publishProbeManifest(
  deployment: ProbeDeployment,
  sha: string,
): Promise<ProductionRuntimeManifest> {
  const manifest = createProductionRuntimeManifest({
    project: deployment.project,
    repositoryId: 'probe',
    placements: [],
    releaseSha: sha,
    previousSha: null,
  });
  if (!manifest) throw new Error('the probe project declares no runtime manifest');
  const source = `${JSON.stringify(manifest, null, 2)}\n`;
  const artifact = path.join(
    deployment.runtimeRoot,
    'releases',
    sha,
    RUNTIME_MANIFEST_RELATIVE_PATH,
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, source);
  await writeActiveRuntimeManifestSetUnderLock(
    deployment.runtimeRoot,
    ActiveRuntimeManifestSetSchema.parse({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: manifest.identity,
          releaseSha: sha,
          manifestSha256: digestRuntimeManifestSource(source),
          activatedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  return manifest;
}

const runsOf = async (deployment: ProbeDeployment) =>
  scheduleRuns(await scheduleLines(deployment.runtimeRoot, 'tick'));

async function armed(schedule: ProbeSchedule) {
  const parent = await roots.under('/run', 'devkit-probe-runtime-');
  const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
  const deployment = await probeDeployment(parent, probe, ROLES, {
    schedules: [schedule],
  });
  const unit = deployment.unitOf('tick');
  const units = [deployment.unitOf('api'), unit, systemdTimerOf(unit)];
  await adoptProbeUnits(units);
  return { parent, deployment, unit, timer: systemdTimerOf(unit), units };
}

nativeTest(
  'a failed run of a scheduled role is a failure event of the node, captured by the drop-in systemd runs after it',
  async () => {
    const { parent, deployment, unit, units } = await armed({
      name: 'tick',
      run: { schedule: { everyMs: 3_000 }, timeoutMs: 30_000 },
      workMs: 100,
      exitCode: 7,
    });
    try {
      await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, FIRST),
      );
      /* The node's catalog and its capture, owned by this run instead of the node's. */
      const node = path.join(parent, 'node');
      await mkdir(node, { recursive: true });
      const catalogFile = path.join(node, 'catalog.json');
      const manifest = await publishProbeManifest(deployment, FIRST);
      await registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: deployment.runtimeRoot,
        manifest,
      });
      /* `/run` is mounted `noexec`: the capture systemd executes lives in the run's own scratch. */
      const capture = path.join(await roots('devkit-capture-'), 'event-capture');
      await writeFileExactMode(
        capture,
        `#!/bin/sh\nexec '${process.execPath}' '${CAPTURE}' '${catalogFile}' "$@"\n`,
        { mode: 0o755 },
      );
      /*
       * The control: failed runs before the drop-in is there are no events, so the event below is
       * the drop-in's. A second run started means systemd finished the first, its stop included.
       */
      const selector = `${manifest.identity.projectId}/${manifest.identity.deploymentId}/${manifest.identity.environment}/tick`;
      const events = createHostAppFailureEvents({ catalogFile });
      await untilRead(
        () => runsOf(deployment),
        (runs) => runs.length >= 2,
        30_000,
        'two runs of the role before its drop-in',
      );
      const before = await events.readSlice(selector, 100);
      expect(
        before.status === 'ok' &&
          before.events.some((event) => event.kind === 'terminal-failure'),
      ).toBe(false);

      await syncHostAppFailureEventBindings({
        catalogFile,
        targetRoot: '/',
        captureExecutable: capture,
      });
      const dropIn = await readFile(
        `/etc/systemd/system/${unit}.d/90-stitchdevkit-app-events.conf`,
        'utf8',
      );
      expect(dropIn).toContain(
        `ExecStopPost=-+${capture} stop ${manifest.identity.projectId}/`,
      );

      const slice = await untilRead(
        () => events.readSlice(selector, 100),
        (read) =>
          read.status === 'ok' &&
          read.events.some((event) => event.kind === 'terminal-failure'),
        30_000,
        'a terminal failure event of the scheduled role',
      );
      if (slice.status !== 'ok') throw new Error(`slice ${slice.status}`);
      const failure = slice.events.find((event) => event.kind === 'terminal-failure');
      expect(failure).toMatchObject({
        identity: { targetId: 'tick' },
        releaseSha: FIRST,
        serviceResult: 'exit-code',
        exitCode: 'exited',
        exitStatus: '7',
      });
      /* The run the event names is one the program itself ran. */
      const runs = await runsOf(deployment);
      expect(runs.map((run) => run.invocation)).toContain(failure?.invocationId ?? '');

      /*
       * The same failure in what the node answers: the operator's snapshot is the node read's
       * `host-apps-snapshot` handler and `apps status`; a `v3` reader gets the last run, a reader
       * that asks for nothing gets `v2`, without it.
       */
      const operator = createHostAppsOperator({ catalogFile, failureEvents: events });
      /* Between two runs: a snapshot taken while a run goes reads the role as running. */
      const snapshot = await untilRead(
        () => operator.snapshot(),
        (read) =>
          read.rows.some(
            (entry) => entry.selector === selector && entry.state === 'failed',
          ),
        30_000,
        'the row of the role between two failed runs',
      );
      const row = snapshot.rows.find((entry) => entry.selector === selector);
      expect(row).toMatchObject({
        state: 'failed',
        schedule: {
          armed: true,
          lastRun: { result: 'exit-code', exitCode: 'exited', exitStatus: '7' },
        },
      });
      expect(row?.incident).toContain('scheduled-run-exit-code/exited/7');
      const response = {
        schema: 'resident-node-read-response/v1',
        requestId: crypto.randomUUID(),
        status: 'ok',
        operation: 'host-apps-snapshot',
        result: snapshot,
      } satisfies HostAppsSnapshotResponse;
      /*
       * `apps status`, asking the resident node read as it does on a node: the client's ladder of
       * requests (`v3` first) answered by the resident's own reply builder.
       */
      let status = '';
      const asked: unknown[] = [];
      const exit = await runHostAppsCli({
        args: ['status', selector],
        operator,
        residentRead: async (request) =>
          ResidentNodeReadResponseSchema.parse(
            await requestHostAppsSnapshot(
              request,
              async (attempt) => {
                asked.push(attempt);
                if (attempt.operation !== 'host-apps-snapshot')
                  throw new Error(`unexpected read ${attempt.operation}`);
                const replies = await fitHostAppsSnapshotResponse(
                  { ...response, requestId: attempt.requestId },
                  { request: attempt, generation: 'probe', caller: null },
                  () => {
                    throw new Error('the probe snapshot is not oversized');
                  },
                );
                return readReplyForTransport(replies, 'unix');
              },
              refusesHostAppsSnapshotField,
            ),
          ),
        write: (value) => {
          status += value;
        },
        stderr: (value) => {
          status += value;
        },
      });
      expect({ exit, status }).toMatchObject({ exit: 0 });
      expect(asked).toEqual([
        expect.objectContaining({ snapshotSchema: 'host-apps-snapshot/v3' }),
      ]);
      expect(status).toContain('Last run   exit-code (exited 7)');
      const v3 = ResidentNodeReadResponseSchema.parse(
        snapshotResponseForReader(response, { snapshotSchema: 'host-apps-snapshot/v3' }),
      );
      const v2 = HostAppsSnapshotV2ResponseSchema.parse(
        snapshotResponseForReader(response, {}),
      );
      const rowOf = (answer: unknown) =>
        JSON.stringify(answer).includes(`"selector":"${selector}"`);
      expect(rowOf(v3) && JSON.stringify(v3).includes('"exitStatus":"7"')).toBe(true);
      const v2Row =
        'rows' in v2.result
          ? v2.result.rows.find((entry) => entry.selector === selector)
          : undefined;
      expect(v2Row?.state).toBe('failed');
      expect(v2Row).not.toHaveProperty('schedule');

      /*
       * `apps restart` has no verb for a timer: it refuses before anything changes, and the
       * timer stays armed. Run now, pause and resume are new `apps` verbs (see the report).
       */
      expect(await operator.restart(selector)).toEqual({
        status: 'unsupported-contract',
      });
      expect(
        (await operator.snapshot()).rows.find((entry) => entry.selector === selector)
          ?.schedule?.armed,
      ).toBe(true);
    } finally {
      await removeProbeUnits(units);
    }
  },
  300_000,
);

/**
 * Stops the timer, moves its stamp (the last time it elapsed, which systemd keeps for a
 * `Persistent=` timer) two days back, as a node that was off across a calendar instant would find
 * it, and starts the timer again. Answers the runs that started afterwards.
 */
async function comeBackAfterMissedInstants(input: {
  deployment: ProbeDeployment;
  timer: string;
}): Promise<{ stamp: string; since: number }> {
  const stamp = path.join(TIMER_STAMPS, `stamp-${input.timer}`);
  await requireProcess(['systemctl', 'stop', '--', input.timer], '/');
  const away = new Date(Date.now() - 2 * 24 * 3_600_000);
  await mkdir(TIMER_STAMPS, { recursive: true });
  await writeFile(stamp, '');
  await utimes(stamp, away, away);
  const since = Date.now();
  await requireProcess(['systemctl', 'start', '--', input.timer], '/');
  return { stamp, since };
}

nativeTest(
  'a calendar role whose node missed its instant runs once as its timer comes back, and a role that does not catch up does not',
  async () => {
    /* An instant two days ago is missed whatever the hour: every day at 03:00. */
    const catchingUp = await armed({
      name: 'tick',
      run: { schedule: { calendar: '*-*-* 03:00:00', catchUp: true }, timeoutMs: 30_000 },
      workMs: 100,
      exitCode: 0,
    });
    const notCatchingUp = await armed({
      name: 'tick',
      run: {
        schedule: { calendar: '*-*-* 03:00:00', catchUp: false },
        timeoutMs: 30_000,
      },
      workMs: 100,
      exitCode: 0,
    });
    try {
      for (const armedRole of [catchingUp, notCatchingUp])
        await activateProbeRelease(
          armedRole.deployment,
          await prepareProbeRelease(armedRole.deployment, FIRST),
        );
      expect(await runsOf(catchingUp.deployment)).toEqual([]);
      expect(await runsOf(notCatchingUp.deployment)).toEqual([]);

      const caught = await comeBackAfterMissedInstants(catchingUp);
      await comeBackAfterMissedInstants(notCatchingUp);
      const runs = await untilRead(
        () => runsOf(catchingUp.deployment),
        (seen) => seen.some((run) => run.end !== null),
        30_000,
        'the missed instant run as the timer came back',
      );
      expect(runs).toHaveLength(1);
      expect(runs[0]?.start ?? 0).toBeGreaterThanOrEqual(caught.since);
      /* The stamp now names the run: the next missed instant is counted from it. */
      expect((await Bun.file(caught.stamp).stat()).mtimeMs).toBeGreaterThanOrEqual(
        caught.since - 1_000,
      );
      // sleeps: the window in which a timer that does not catch up must start nothing
      await Bun.sleep(5_000);
      expect(await runsOf(notCatchingUp.deployment)).toEqual([]);
    } finally {
      await removeProbeUnits(catchingUp.units);
      /* Their timers' stamps go with them (`removeProbeUnits`). */
      await removeProbeUnits(notCatchingUp.units);
    }
  },
  300_000,
);
