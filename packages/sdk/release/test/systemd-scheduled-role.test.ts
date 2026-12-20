import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  activateSystemdSchedules,
  installedSchedulesPath,
  type SystemdScheduleHost,
} from '../src/adapters/systemd-schedules.ts';
import { appsRowDetails } from '../src/apps/presenters.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import {
  type SystemdScheduleBinding,
  SystemdScheduleBindingSchema,
} from '../src/contract/systemd-schedule.ts';
import {
  HostAppScheduleSchema,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import { scheduledState, timerObservation } from '../src/host-apps/scheduled-row.ts';
import {
  HostAppsSnapshotV2Schema,
  hostAppsSnapshotV2,
} from '../src/host-apps/snapshot-v2.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../src/supervisor/systemd-boot-binding.ts';
import { renderScheduleDirectives } from '../src/supervisor/systemd-schedule-directives.ts';
import { createScheduledSystemdUnits } from '../src/supervisor/systemd-schedule-units.ts';
import { portableProject } from './fixtures/portable-project.ts';

/*
 * A scheduled role at the level of its functions: the two units it renders, and what an
 * activation does with them on a host that only records what it was asked.
 */

const roots = temporaryRoots();
const SHA = 'a'.repeat(40);

function binding(run: Partial<SystemdScheduleBinding['run']> = {}) {
  return SystemdScheduleBindingSchema.parse({
    unit: 'devkit-probe-sweep.service',
    launcher: '/usr/local/bin/bun',
    entrypoint: 'dist/sweep.js',
    user: 'app',
    group: 'app',
    memoryMb: 64,
    cpuPercent: 50,
    run: { schedule: { calendar: '*-*-* 03:00:00' }, timeoutMs: 60_000, ...run },
  });
}

describe('the units of a scheduled role', () => {
  test('a calendar catches up by default and an interval counts from each start', () => {
    expect(renderScheduleDirectives({ calendar: 'daily', catchUp: true })).toEqual([
      'OnCalendar=daily',
      'Persistent=true',
      'AccuracySec=1s',
    ]);
    expect(renderScheduleDirectives({ calendar: 'daily', catchUp: false })).toContain(
      'Persistent=false',
    );
    expect(renderScheduleDirectives({ everyMs: 90_000 })).toEqual([
      'OnBootSec=90000ms',
      'OnUnitActiveSec=90000ms',
      'AccuracySec=1s',
    ]);
  });

  test('the service is a oneshot that records its start and systemd verdict, and the timer starts it', () => {
    const units = createScheduledSystemdUnits({
      project: portableProject,
      releaseSha: SHA,
      name: 'sweep',
      binding: binding(),
    });
    const service = units.service.contents.split('\n');
    expect(service).toContain('Type=oneshot');
    expect(service).toContain('User=app');
    expect(service).toContain('TimeoutStartSec=60000ms');
    const start = service.find((line) => line.startsWith('ExecStartPre=+/bin/sh -c '));
    expect(start).toBeDefined();
    const stop = service.find((line) => line.startsWith('ExecStopPost=-+/bin/sh -c '));
    /*
     * systemd expands `%` everywhere, so the shell's is doubled; it expands `$NAME` only as a word
     * of its own and `${NAME}` anywhere, so a `$NAME` inside the script's one word is the shell's.
     * Timestamps derive milliseconds from full 9-digit `%N` instead of `%3N`, because uutils `date`
     * drops leading zeros before truncating `%3N`.
     */
    expect(start).toContain('$$(($$(date +%%s%%N)/1000000))');
    expect(start).not.toContain('%%3N');
    expect(stop).toContain('\\"$$SERVICE_RESULT\\"');
    expect(stop).toContain('\\"$$EXIT_STATUS\\"');
    expect(stop).toContain('$$(($$(date +%%s%%N)/1000000))');
    expect(stop).not.toContain('%%3N');
    expect(stop).toContain('%%s');
    expect(stop).not.toContain('${');
    /* The end carries its own start, read from the start record only when it names this run. */
    expect(stop).toContain(
      `grep -q \\"$$INVOCATION_ID\\" '/srv/example-service/state/runtime/systemd/devkit-probe-sweep.service.run-started.json'`,
    );
    expect(stop).toContain('\\"startedAtMs\\":%%s');
    expect(service.some((line) => line.startsWith('Restart='))).toBe(false);
    expect(units.timer.unit).toBe('devkit-probe-sweep.timer');
    const timer = units.timer.contents.split('\n');
    expect(timer).toContain('Unit=devkit-probe-sweep.service');
    expect(timer).toContain('WantedBy=timers.target');
  });

  test('the start record shell line keeps leading-zero milliseconds intact', async () => {
    const root = await roots('scheduled-clock-');
    const bin = path.join(root, 'bin');
    const state = path.join(root, 'state', 'runtime', 'systemd');
    await mkdir(bin, { recursive: true });
    await mkdir(state, { recursive: true });
    /* A stand-in `date` answering 8.794034 ms past the second (where uutils `%3N` printed `879`). */
    const fakeDate = path.join(bin, 'date');
    await writeFile(
      fakeDate,
      '#!/bin/sh\nif [ "$1" = "+%s%N" ]; then echo 1796800287008794034; else echo 1796800287879; fi\n',
    );
    await chmod(fakeDate, 0o755);
    const units = createScheduledSystemdUnits({
      project: { ...portableProject, runtimeRoot: root },
      releaseSha: SHA,
      name: 'sweep',
      binding: binding(),
    });
    const line = units.service.contents
      .split('\n')
      .find((entry) => entry.startsWith('ExecStartPre=+/bin/sh -c '));
    if (!line) throw new Error('ExecStartPre missing');
    const quoted = line.slice('ExecStartPre=+/bin/sh -c '.length);
    /* Reverse systemd's argv quoting and its `%%` and `$$` escapes before handing the script to `/bin/sh`. */
    const script = JSON.parse(quoted).replaceAll('%%', '%').replaceAll('$$', '$');
    const ran = await runProcess(['/bin/sh', '-c', script], root, {
      environmentWith: {
        PATH: `${bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        INVOCATION_ID: 'a'.repeat(32),
      },
    });
    expect(ran.exitCode).toBe(0);
    const recorded = await Bun.file(
      path.join(state, 'devkit-probe-sweep.service.run-started.json'),
    ).json();
    expect(recorded).toEqual({
      invocationId: 'a'.repeat(32),
      startedAtMs: 1_796_800_287_008,
    });
  });

  test('a schedule binding refuses a timer name, a `%` in a calendar and a run budget out of range', () => {
    for (const input of [
      { ...binding(), unit: 'x.timer' },
      { ...binding(), run: { schedule: { calendar: '%H' }, timeoutMs: 60_000 } },
      { ...binding(), run: { schedule: { everyMs: 500 }, timeoutMs: 60_000 } },
      { ...binding(), run: { schedule: { everyMs: 60_000 }, timeoutMs: 10 } },
    ])
      expect(SystemdScheduleBindingSchema.safeParse(input).success).toBe(false);
    expect(SystemdScheduleBindingSchema.safeParse(binding()).success).toBe(true);
  });
});

interface FakeHost extends SystemdScheduleHost {
  files: Map<string, string>;
  calls: string[];
}

function fakeHost(options: { runFails?: boolean } = {}): FakeHost {
  const files = new Map<string, string>();
  const enabled = new Set<string>();
  const active = new Set<string>();
  const calls: string[] = [];
  return {
    files,
    calls,
    async readUnit(unit) {
      const text = files.get(unit);
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    async writeUnit(unit, contents) {
      calls.push(`${contents === null ? 'remove' : 'write'} ${unit}`);
      if (contents === null) files.delete(unit);
      else files.set(unit, new TextDecoder().decode(contents));
    },
    async reload() {
      calls.push('daemon-reload');
    },
    async unitState(unit) {
      return { enabled: enabled.has(unit), active: active.has(unit) };
    },
    async systemctl(args) {
      calls.push(args.filter((arg) => arg !== '--').join(' '));
      const unit = args.at(-1) ?? '';
      if (args[0] === 'enable') enabled.add(unit);
      if (args[0] === 'disable') enabled.delete(unit);
      if (args[0] === 'start' || args[0] === 'restart') active.add(unit);
      if (args[0] === 'stop' || args.includes('--now')) active.delete(unit);
    },
    async runOnce(unit) {
      calls.push(`run ${unit}`);
      if (options.runFails)
        throw new Error(`${unit} failed: Result=exit-code, exit status 3`);
    },
  };
}

async function release(
  runtimeRoot: string,
  sha: string,
  schedules: Record<string, SystemdScheduleBinding>,
): Promise<ReleaseProcessContext> {
  const project = { ...portableProject, runtimeRoot };
  const releaseRoot = path.join(runtimeRoot, 'releases', sha);
  for (const [name, one] of Object.entries(schedules)) {
    const units = createScheduledSystemdUnits({
      project,
      releaseSha: sha,
      name,
      binding: one,
    });
    for (const unit of [units.service, units.timer]) {
      const artifact = revisionBoundSystemdUnitArtifactPath(releaseRoot, unit.unit);
      await mkdir(path.dirname(artifact), { recursive: true });
      await writeFile(artifact, unit.contents);
    }
  }
  return {
    project,
    sha,
    releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot: path.join(runtimeRoot, 'state'),
  };
}

describe('activating scheduled roles', () => {
  test('a new role is written, reloaded once, enabled and armed; an unchanged one is only started', async () => {
    const host = fakeHost();
    const context = await release(await roots('scheduled-role-'), SHA, {
      sweep: binding(),
    });
    await activateSystemdSchedules({ context, schedules: { sweep: binding() }, host });
    expect(host.calls).toEqual([
      'write devkit-probe-sweep.service',
      'write devkit-probe-sweep.timer',
      'daemon-reload',
      'enable devkit-probe-sweep.timer',
      'restart devkit-probe-sweep.timer',
    ]);
    expect(await Bun.file(installedSchedulesPath(context.stateRoot)).json()).toEqual({
      schema: 'systemd-schedules/v1',
      schedules: [
        {
          name: 'sweep',
          service: 'devkit-probe-sweep.service',
          timer: 'devkit-probe-sweep.timer',
        },
      ],
    });
    host.calls.length = 0;
    await activateSystemdSchedules({ context, schedules: { sweep: binding() }, host });
    expect(host.calls).toEqual([
      'enable devkit-probe-sweep.timer',
      'start devkit-probe-sweep.timer',
    ]);
  });

  test('a role the release no longer has loses its timer and its service', async () => {
    const host = fakeHost();
    const context = await release(await roots('scheduled-role-'), SHA, {
      sweep: binding(),
    });
    await activateSystemdSchedules({ context, schedules: { sweep: binding() }, host });
    host.calls.length = 0;
    await activateSystemdSchedules({ context, schedules: {}, host });
    expect(host.calls).toEqual([
      'disable --now devkit-probe-sweep.timer',
      'stop devkit-probe-sweep.service',
      'remove devkit-probe-sweep.timer',
      'remove devkit-probe-sweep.service',
      'daemon-reload',
    ]);
    expect([...host.files.keys()]).toEqual([]);
  });

  test('a unit of the same name another deployment wrote is refused before anything changes', async () => {
    const host = fakeHost();
    const foreign = '[Service]\nExecStart=/bin/true\n';
    host.files.set('devkit-probe-sweep.service', foreign);
    const context = await release(await roots('scheduled-role-'), SHA, {
      sweep: binding(),
    });
    await expect(
      activateSystemdSchedules({ context, schedules: { sweep: binding() }, host }),
    ).rejects.toThrow('systemd-unit-foreign: devkit-probe-sweep.service');
    expect(host.files.get('devkit-probe-sweep.service')).toBe(foreign);
    expect(host.calls.filter((call) => call.startsWith('write'))).toEqual([
      'write devkit-probe-sweep.service',
    ]);
  });

  test('a role verified by one run fails the activation with the run, and the step puts back the schedule before it', async () => {
    const host = fakeHost({ runFails: true });
    const runtimeRoot = await roots('scheduled-role-');
    const first = await release(runtimeRoot, SHA, { sweep: binding() });
    await activateSystemdSchedules({
      context: first,
      schedules: { sweep: binding() },
      host,
    });
    const before = new Map(host.files);
    const verified = binding({ schedule: { everyMs: 60_000 }, verify: 'run-once' });
    const second = await release(runtimeRoot, 'b'.repeat(40), { sweep: verified });
    const refusal = await activateSystemdSchedules({
      context: second,
      schedules: { sweep: verified },
      host,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(refusal)).toContain('scheduled-run-failed: sweep');
    expect(String(refusal)).toContain('exit status 3');
    expect(host.calls).toContain('run devkit-probe-sweep.service');
    /* Its caller never receives the checkpoint, so the step itself put back what it changed. */
    expect(new Map(host.files)).toEqual(before);
    expect(host.calls.at(-1)).toBe('start devkit-probe-sweep.timer');
  });
});

const SCHEDULED_ROW = {
  identity: {
    schemaVersion: 1,
    projectId: 'sweeper',
    deploymentId: 'primary',
    environment: 'production',
    targetId: 'sweep',
  },
  management: 'release',
  selector: 'sweeper/primary/production/sweep',
  alias: 'sweeper',
  process: 'sweep',
  state: 'scheduled',
  incident: null,
  releaseSha: SHA,
  unit: 'devkit-probe-sweep.service',
  pid: null,
  uptimeMs: null,
  restarts: 0,
  cpuUsageNSec: null,
  memoryCurrentBytes: null,
  memoryPeakBytes: null,
  memoryHighBytes: null,
  memoryLimitBytes: null,
  tasksCurrent: null,
  contract: 'operator-v1',
  schedule: {
    timer: 'devkit-probe-sweep.timer',
    armed: true,
    nextRunAt: '2026-12-09T03:00:00.000Z',
    running: false,
    lastRun: {
      invocationId: 'c'.repeat(32),
      startedAt: '2026-12-08T03:00:00.000Z',
      finishedAt: '2026-12-08T03:00:04.000Z',
      durationMs: 4_000,
      result: 'success',
      exitCode: 'exited',
      exitStatus: '0',
    },
  },
};

describe('the row of a scheduled role', () => {
  const armed = {
    timer: 'devkit-probe-sweep.timer',
    loadState: 'loaded',
    activeState: 'active',
    nextElapseRealtimeUsec: null,
    nextElapseMonotonicUsec: null,
  };
  const schedule = HostAppScheduleSchema.parse(SCHEDULED_ROW.schedule);

  test('between runs it is scheduled; a run going is running; a failed last run is failed with its code; a stopped timer is stopped; a missing one missing', () => {
    expect(scheduledState(armed, schedule)).toEqual({
      state: 'scheduled',
      incident: null,
    });
    expect(scheduledState(armed, { ...schedule, running: true }).state).toBe('running');
    const last = schedule.lastRun;
    if (!last) throw new Error('the fixture row has a last run');
    const failed = {
      ...schedule,
      lastRun: { ...last, result: 'exit-code', exitStatus: '7' },
    };
    expect(scheduledState(armed, failed)).toEqual({
      state: 'failed',
      incident: 'scheduled-run-exit-code/exited/7',
    });
    expect(
      scheduledState(
        { ...armed, activeState: 'inactive' },
        { ...schedule, armed: false },
      ),
    ).toEqual({ state: 'stopped', incident: 'timer-not-armed' });
    expect(scheduledState({ ...armed, loadState: 'not-found' }, schedule).state).toBe(
      'missing',
    );
  });

  test('a timer is read in unix time: a calendar instant as is, an interval from boot', () => {
    const calendar = timerObservation(
      'devkit-probe-sweep.timer',
      new Map([
        ['Id', ['devkit-probe-sweep.timer']],
        ['LoadState', ['loaded']],
        ['ActiveState', ['active']],
        ['NextElapseUSecRealtime', ['@1796702400']],
        ['NextElapseUSecMonotonic', ['']],
      ]),
    );
    expect(calendar.nextElapseRealtimeUsec).toBe(1_796_702_400_000_000);
    expect(calendar.nextElapseMonotonicUsec).toBeNull();
    const interval = timerObservation(
      'devkit-probe-sweep.timer',
      new Map([
        ['LoadState', ['loaded']],
        ['ActiveState', ['active']],
        ['NextElapseUSecRealtime', ['']],
        ['NextElapseUSecMonotonic', ['1w 2d 15min 2.781922s']],
      ]),
    );
    expect(interval.nextElapseRealtimeUsec).toBeNull();
    expect(interval.nextElapseMonotonicUsec).toBe(778_502_781_922);
    expect(() =>
      timerObservation('devkit-probe-sweep.timer', new Map([['Id', ['other.timer']]])),
    ).toThrow('different timer');
    /* An answer without the timer's state is not a stopped timer. */
    expect(() =>
      timerObservation(
        'devkit-probe-sweep.timer',
        new Map([['NextElapseUSecRealtime', ['@1796702400']]]),
      ),
    ).toThrow('without LoadState and ActiveState');
  });

  test('a v2 reader reads a scheduled row as running, without the schedule; doctor counts it healthy', async () => {
    const snapshot = HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v4',
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      capturedAt: '2026-12-08T10:00:00.000Z',
      outcome: 'ok',
      rows: [SCHEDULED_ROW],
      errors: [],
    });
    const v2 = HostAppsSnapshotV2Schema.parse(hostAppsSnapshotV2(snapshot));
    expect(v2.rows[0]?.state).toBe('running');
    expect(v2.rows[0]).not.toHaveProperty('schedule');
    expect(
      HostAppsSnapshotV2Schema.safeParse({ ...snapshot, schema: 'host-apps-snapshot/v2' })
        .success,
    ).toBe(false);
    const details = appsRowDetails(snapshot.rows[0]).join('\n');
    expect(details).toContain(
      'Schedule   devkit-probe-sweep.timer · armed · next 2026-12-09T03:00:00.000Z',
    );
    expect(details).toContain(
      'Last run   success (exited 0) · ended 2026-12-08T03:00:04.000Z',
    );
  });
});
