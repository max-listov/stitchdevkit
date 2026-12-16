import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisorWithHandoff } from '../src/adapters/systemd.ts';
import {
  SystemdManagedBootBindingSchema,
  type SystemdSupervisorDriver,
  type SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import {
  captureJournalCursor,
  scanJournalSince,
} from '../src/adapters/systemd-host-journal.ts';
import { observeSystemdUnit } from '../src/adapters/systemd-host-observe.ts';
import { enrichCandidateUnhealthyError } from '../src/adapters/systemd-switch-diagnostics.ts';
import { openSwitchPauseSession } from '../src/adapters/systemd-switch-pause-session.ts';
import type { PauseSwitchRole } from '../src/adapters/systemd-switch-roles.ts';
import {
  settleSwitchServicesOnCanonical,
  switchTrafficCapabilities,
} from '../src/adapters/systemd-switch-traffic.ts';
import {
  attachFailedRoleLogs,
  readAttachedFailedRoleLogs,
} from '../src/cli/failed-role-logs.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { reportStageFailureLogs } from '../src/engine/stages/logs.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import {
  managedLogNamespace,
  managedUnitLogRelativePath,
} from '../src/supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../src/supervisor/systemd-standby-names.ts';
import { describeFailure } from '../src/terminal/failure-text.ts';
import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
} from '../src/traffic-switch/client.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const roots = temporaryRoots();
const CANARY_ENV_SECRET = 'env-token-canary-987654321';
const CANARY_DB_SECRET = 'db-password-canary-123456789';

/** Built via URL properties so no literal credential-in-URL appears in public source. */
function syntheticDbUrl(user: string, password: string, database: string): string {
  const url = new URL('postgres://127.0.0.1');
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}

function unhealthyRefusal(service: string, target: string): TrafficSwitchRefusal {
  return new TrafficSwitchRefusal({
    code: 'candidate-unhealthy',
    status: 503,
    message: `target ${target} of "${service}" did not answer healthy within 30000 ms (last: connect: connection refused)`,
    action: 'fix the failing service health endpoint and retry',
  });
}

function makeObservation(
  unit: string,
  overrides: Partial<SystemdUnitObservation> = {},
): SystemdUnitObservation {
  return {
    unit,
    state: 'failed',
    loadState: 'loaded',
    activeState: 'failed',
    subState: 'failed',
    result: 'exit-code',
    exitCode: 'exited',
    exitStatus: 1,
    pid: 0,
    restartCount: 4,
    startedAt: 0,
    runtime: null,
    ...overrides,
  };
}

describe('candidate-unhealthy diagnostics and failure log capture', () => {
  test('observeSystemdUnit maps numeric POSIX si_code and does not synthesize exitStatus when ExecMainCode=0', async () => {
    const dir = await roots('systemd-observe-');
    const makeRuntime = (stdout: string) => ({
      systemdRoot: dir,
      async capture() {
        return { exitCode: 0, stdout, stderr: '' };
      },
      async run() {},
    });
    const exited = await observeSystemdUnit(
      makeRuntime(
        [
          'Id=api.service',
          'LoadState=loaded',
          'ActiveState=failed',
          'SubState=failed',
          'MainPID=0',
          'NRestarts=3',
          'ExecMainCode=1',
          'ExecMainStatus=1',
          'Result=exit-code',
          'ExecMainStartTimestampMonotonic=0',
          'ExecMainStartTimestamp=',
        ].join('\n'),
      ),
      'api.service',
    );
    expect(exited.exitCode).toBe('exited');
    expect(exited.exitStatus).toBe(1);
    expect(exited.result).toBe('exit-code');
    expect(exited.restartCount).toBe(3);

    const killed = await observeSystemdUnit(
      makeRuntime(
        'Id=api.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\nNRestarts=1\nExecMainCode=2\nExecMainStatus=9\nResult=signal\nExecMainStartTimestampMonotonic=0\nExecMainStartTimestamp=\n',
      ),
      'api.service',
    );
    expect(killed.exitCode).toBe('killed');
    expect(killed.exitStatus).toBe(9);

    const dumped = await observeSystemdUnit(
      makeRuntime(
        'Id=api.service\nLoadState=loaded\nActiveState=failed\nSubState=core-dump\nMainPID=0\nNRestarts=2\nExecMainCode=3\nExecMainStatus=abc\nResult=core-dump\nExecMainStartTimestampMonotonic=0\nExecMainStartTimestamp=\n',
      ),
      'api.service',
    );
    expect(dumped.exitCode).toBe('dumped');
    expect(dumped.exitStatus).toBeUndefined();

    const runningZero = await observeSystemdUnit(
      makeRuntime(
        'Id=api.service\nLoadState=loaded\nActiveState=active\nSubState=running\nMainPID=0\nNRestarts=0\nExecMainCode=0\nExecMainStatus=0\nResult=success\nExecMainStartTimestampMonotonic=0\nExecMainStartTimestamp=\n',
      ),
      'api.service',
    );
    expect(runningZero.exitCode).toBeUndefined();
    expect(runningZero.exitStatus).toBeUndefined();
    expect(runningZero.result).toBe('success');
  });

  test('scanJournalSince accepts standby unit in canonical namespace and rejects foreign units', async () => {
    const dir = await roots('journal-standby-');
    const canonical = 'sample-api.service';
    const standby = standbySystemdUnit(canonical);
    const namespace = managedLogNamespace(canonical);
    const seenArgs: string[][] = [];
    const runtime = {
      systemdRoot: dir,
      async capture(request: { args: string[] }) {
        seenArgs.push(request.args);
        return { exitCode: 0, stdout: 'Fatal startup error\n', stderr: '' };
      },
      async run() {},
    };
    const pages: string[] = [];
    await scanJournalSince(runtime, standby, namespace, 's=cursor-1', (page) => {
      pages.push(page);
    });
    expect(pages).toEqual(['Fatal startup error\n']);
    expect(seenArgs[0]).toContain(`--namespace=${namespace}`);
    expect(seenArgs[0]).toContain(standby);

    await expect(
      scanJournalSince(
        runtime,
        'other-worker.service',
        namespace,
        's=cursor-1',
        () => {},
      ),
    ).rejects.toThrow('Managed journal namespace does not match its unit');

    await expect(captureJournalCursor(runtime, standby, namespace)).rejects.toThrow(
      'Managed journal namespace does not match its unit',
    );
  });

  test('enrichment covers settle, overlap (standby), and pause/resume, redacts secrets, and avoids duplicating describeFailure', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      database: undefined,
    });
    const canonicalUnit = 'sample-web.service';
    const standbyUnit = standbySystemdUnit(canonicalUnit);
    const namespace = managedLogNamespace(canonicalUnit);
    const processContext = {
      project,
      sha: fixture.sha,
      releaseRoot: path.join(fixture.runtimeRoot, 'releases', fixture.sha),
      currentLink: path.join(fixture.runtimeRoot, 'current'),
      stateRoot: path.join(fixture.runtimeRoot, 'state'),
      issuedDatabase: {
        DATABASE_URL: syntheticDbUrl('user', CANARY_DB_SECRET, 'db'),
      },
    };
    const boot = SystemdManagedBootBindingSchema.parse({
      launcher: process.execPath,
      args: [],
      user: 'app',
      group: 'app',
      probe: { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 },
      logLifecycle: {
        schema: 'managed-log-lifecycle/v1',
        authority: 'systemd-journal-namespace',
        maxUseBytes: 50_000_000,
        maxRetentionSec: 604_800,
        retainedGenerations: 2,
        compression: true,
      },
    });
    const driver: SystemdSupervisorDriver = {
      async observe(unit) {
        if (unit === 'unreadable.service') throw new Error('dbus unreachable');
        return makeObservation(unit);
      },
      async writeBinding() {},
      async start() {},
      async restart() {},
      async stop() {},
      async scanJournalSince(unit, ns, _cursor, visit) {
        visit(
          `stderr from ${unit} in ${ns}: token=${CANARY_ENV_SECRET} db=${CANARY_DB_SECRET}\n`,
        );
      },
    };
    const runtime = {
      processes: { web: { unit: canonicalUnit, boot } },
      driver,
    };
    const baseSwitch = switchInMemory({ 'primary-stage-web': '127.0.0.1:4000' }).client;
    const failingClient: TrafficSwitchClient = {
      ...baseSwitch,
      async deploy(name, request) {
        throw unhealthyRefusal(name, request.target);
      },
      async resume(name) {
        throw unhealthyRefusal(name, '127.0.0.1:4000');
      },
    };

    /* 1. settleSwitchServicesOnCanonical (disruptive routeUpstreams). */
    const settleClient: TrafficSwitchClient = {
      ...switchInMemory({}).client,
      async deploy(name, request) {
        throw unhealthyRefusal(name, request.target);
      },
    };
    let settleError: unknown;
    try {
      await settleSwitchServicesOnCanonical({
        client: settleClient,
        services: [
          {
            name: 'primary-stage-web',
            process: 'web',
            host: '127.0.0.1',
            canonicalPort: 4000,
            healthPath: '/ready',
          },
        ],
        onCandidateUnhealthy: (error, { service, slot }) =>
          enrichCandidateUnhealthyError(error, {
            runtime,
            process: processContext,
            processName: service.process,
            slot,
          }),
      });
    } catch (error) {
      settleError = error;
    }
    expect(settleError).toBeInstanceOf(TrafficSwitchRefusal);
    if (settleError instanceof TrafficSwitchRefusal) {
      expect(settleError.message).toContain(`unit ${canonicalUnit}: failed/failed`);
      expect(settleError.message).toContain('result=exit-code');
      expect(settleError.message).toContain('exit=exited/1');
      expect(settleError.message).toContain('restarts=4');
      expect(settleError.message).toContain(
        `journalctl --namespace=${namespace} -u ${canonicalUnit} --no-pager -n 50`,
      );
      expect(settleError.cause).toBeUndefined();
      expect(
        describeFailure(settleError).split('did not answer healthy').length - 1,
      ).toBe(1);
      const summary = describeFailure(
        new ProcessActivationFailure(
          'Process activation did not complete',
          {
            actions: { web: 'reconcile' },
            after: {},
            observation: 'unknown',
          },
          { cause: settleError },
        ),
      );
      /* ProcessActivationFailure appends its cause once into its own message; a nested old refusal would yield 3. */
      expect(summary.split('did not answer healthy').length - 1).toBe(2);
    }

    /* 2. switchTrafficCapabilities.move (standby slot + redacted journal tail captured pre-cleanup). */
    const caps = switchTrafficCapabilities({
      client: failingClient,
      services: [
        {
          name: 'primary-stage-web',
          process: 'web',
          host: '127.0.0.1',
          canonicalPort: 4000,
          standbyPort: 4001,
          healthPath: '/ready',
        },
      ],
      async canonicalReleaseSha() {
        return fixture.sha;
      },
      onCandidateUnhealthy: (error, { service, slot }) =>
        enrichCandidateUnhealthyError(error, {
          runtime,
          process: processContext,
          processName: service.process,
          slot,
          journalCursor: 's=standby-1',
          privateEnvironment: { BOT_TOKEN: CANARY_ENV_SECRET },
        }),
    });
    let overlapError: unknown;
    try {
      await caps.switchTrafficToCandidate({
        targetSha: fixture.sha,
        previousShas: [],
      });
    } catch (error) {
      overlapError = error;
    }
    expect(overlapError).toBeInstanceOf(TrafficSwitchRefusal);
    if (overlapError instanceof TrafficSwitchRefusal) {
      expect(overlapError.message).toContain(`unit ${standbyUnit}:`);
      expect(overlapError.message).toContain(
        `journalctl --namespace=${namespace} -u ${standbyUnit} --no-pager -n 50`,
      );
      const tails = readAttachedFailedRoleLogs(overlapError);
      expect(tails).toHaveLength(1);
      expect(tails[0]?.source).toBe('journal');
      const joined = tails[0]?.lines.join('\n') ?? '';
      expect(joined).toContain(`stderr from ${standbyUnit} in ${namespace}`);
      expect(joined).not.toContain(CANARY_ENV_SECRET);
      expect(joined).not.toContain(CANARY_DB_SECRET);
      expect(joined).toContain('[REDACTED]');
    }

    /* 3. openSwitchPauseSession.resumeAll (canonical slot) + AggregateError traversal. */
    const pauseRoles: PauseSwitchRole[] = [
      {
        mode: 'pause',
        routeId: 'web',
        maxPauseMs: 10_000,
        service: {
          name: 'primary-stage-web',
          process: 'web',
          host: '127.0.0.1',
          canonicalPort: 4000,
          healthPath: '/ready',
        },
      },
    ];
    const session = openSwitchPauseSession(failingClient, pauseRoles, {
      onCandidateUnhealthy: (error, { service, slot }) =>
        enrichCandidateUnhealthyError(error, {
          runtime,
          process: processContext,
          processName: service.process,
          slot,
        }),
    });
    await session.pauseAll();
    let resumeError: unknown;
    try {
      await session.resumeAll();
    } catch (error) {
      resumeError = error;
    }
    expect(resumeError).toBeInstanceOf(TrafficSwitchRefusal);
    if (resumeError instanceof TrafficSwitchRefusal) {
      expect(resumeError.message).toContain(`unit ${canonicalUnit}: failed/failed`);
      attachFailedRoleLogs(resumeError, [
        { role: 'web', source: 'journal', lines: ['boom line'], truncated: false },
      ]);
      const wrapped = new ProcessActivationFailure(
        'pause failed',
        { actions: { web: 'reconcile' }, after: {}, observation: 'unknown' },
        { cause: new AggregateError([resumeError, new Error('secondary')]) },
      );
      expect(readAttachedFailedRoleLogs(wrapped)[0]?.lines).toEqual(['boom line']);
    }

    /* 4. Negative controls: file-logged unit gets no --namespace, observe failure stays intact, throwing getter does not throw. */
    const fileOnly = await enrichCandidateUnhealthyError(
      unhealthyRefusal('primary-stage-web', '127.0.0.1:4000'),
      {
        runtime: { processes: { 'fixture-api': { unit: canonicalUnit } }, driver },
        process: processContext,
        processName: 'fixture-api',
        slot: 'canonical',
      },
    );
    expect(fileOnly).toBeInstanceOf(TrafficSwitchRefusal);
    if (fileOnly instanceof TrafficSwitchRefusal) {
      expect(fileOnly.message).toContain('inspect: tail -n 50');
      expect(fileOnly.message).not.toContain('--namespace');
    }

    const unreadable = await enrichCandidateUnhealthyError(
      unhealthyRefusal('primary-stage-web', '127.0.0.1:4000'),
      {
        runtime: { processes: { web: { unit: 'unreadable.service', boot } }, driver },
        process: processContext,
        processName: 'web',
        slot: 'canonical',
      },
    );
    expect(unreadable).toBeInstanceOf(TrafficSwitchRefusal);
    if (unreadable instanceof TrafficSwitchRefusal) {
      expect(unreadable.message).toContain(
        'unit unreadable.service: observation unavailable',
      );
    }

    const firstSpec = fixture.project.processes[0];
    if (!firstSpec) throw new Error('fixture missing process');
    const bootFileOnly = await enrichCandidateUnhealthyError(
      unhealthyRefusal('primary-stage-web', '127.0.0.1:4000'),
      {
        runtime: {
          processes: {
            [firstSpec.name]: {
              unit: canonicalUnit,
              boot: SystemdManagedBootBindingSchema.parse({
                launcher: process.execPath,
                args: [],
                user: 'app',
                group: 'app',
                probe: {
                  kind: 'http',
                  url: 'http://127.0.0.1:4000/ready',
                  timeoutMs: 2_000,
                },
              }),
            },
          },
          driver,
        },
        process: processContext,
        processName: firstSpec.name,
        slot: 'canonical',
      },
    );
    expect(bootFileOnly).toBeInstanceOf(TrafficSwitchRefusal);
    if (bootFileOnly instanceof TrafficSwitchRefusal) {
      expect(bootFileOnly.message).toContain(managedUnitLogRelativePath(firstSpec));
    }

    const supervisor = createSystemdSupervisorWithHandoff(runtime, null);
    let standbyLog = '';
    await supervisor.scanRuntimeLogSince?.(
      processContext,
      'web',
      's=cursor-2',
      (page) => {
        standbyLog += page;
      },
      { slot: 'standby' },
    );
    expect(standbyLog).toContain(`stderr from ${standbyUnit} in ${namespace}`);

    const cyclicA = new Error('cycle-a');
    const cyclicB = new Error('cycle-b', { cause: cyclicA });
    Object.defineProperty(cyclicA, 'cause', { value: cyclicB, configurable: true });
    expect(readAttachedFailedRoleLogs(cyclicA)).toEqual([]);

    const hostile = new Error('outer');
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('getter explosion');
      },
    });
    expect(readAttachedFailedRoleLogs(hostile)).toEqual([]);
  });

  test('activate stage attaches redacted failedRoleLogs on failure', async () => {
    const fixture = await createReleaseFixture();
    const firstProcess = fixture.project.processes[0];
    if (!firstProcess) throw new Error('fixture missing process');
    const errorLogPath = path.join(fixture.runtimeRoot, 'state', firstProcess.logs.error);
    await mkdir(path.dirname(errorLogPath), { recursive: true });
    await appendFile(
      fixture.environmentFile,
      `\nDATABASE_URL=${syntheticDbUrl('u', CANARY_DB_SECRET, 'd')}\nBOT_TOKEN=${CANARY_ENV_SECRET}\n`,
    );
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      processMode: 'supervisor',
      plan: { ...fixtureReleasePlan, databaseImpact: false, probes: [] },
      project: boundReleaseProject({
        ...fixture.project,
        database: undefined,
        processSupervisor: {
          ...fixture.project.processSupervisor,
          async activate(context, input) {
            await fixture.project.processSupervisor.activate(context, input);
            await writeFile(
              errorLogPath,
              `Startup crash: unauthorized db=${CANARY_DB_SECRET} token=${CANARY_ENV_SECRET}\n`,
            );
            throw unhealthyRefusal('primary-stage-api', '127.0.0.1:4000');
          },
        },
      }),
    });
    await expect(runRelease(options)).rejects.toThrow('candidate-unhealthy');
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.failedRoleLogs?.length).toBeGreaterThan(0);
    const lines = attempt.failedRoleLogs?.[0]?.lines.join('\n') ?? '';
    expect(lines).toContain('Startup crash: unauthorized');
    expect(lines).not.toContain(CANARY_DB_SECRET);
    expect(lines).not.toContain(CANARY_ENV_SECRET);
    expect(lines).toContain('[REDACTED]');

    /* Also prove reportStageFailureLogs passes nodeIssuedDatabase directly when privateEnvironment is empty. */
    const issuedOnlySecret = 'issued-only-db-canary-555666777';
    await writeFile(errorLogPath, `Issued crash db=${issuedOnlySecret}\n`);
    const stageErr = new Error('stage-boom');
    await expect(
      reportStageFailureLogs(
        stageErr,
        ReleaseOptionsSchema.parse({
          ...options,
          nodeIssuedDatabase: {
            DATABASE_URL: syntheticDbUrl('u', issuedOnlySecret, 'd'),
          },
        }),
        layout,
        { [firstProcess.name]: { error: 0, combined: 0 } },
        {},
        [firstProcess.name],
      ),
    ).rejects.toBe(stageErr);
    const issuedLines = readAttachedFailedRoleLogs(stageErr)[0]?.lines.join('\n') ?? '';
    expect(issuedLines).toContain('Issued crash db=[REDACTED]');
    expect(issuedLines).not.toContain(issuedOnlySecret);

    /* Explicit roles: [] collects nothing; already-attached tails skip re-collection and still print to stderr. */
    const emptyRolesErr = new Error('empty-roles');
    await expect(
      reportStageFailureLogs(
        emptyRolesErr,
        options,
        layout,
        { [firstProcess.name]: { error: 0, combined: 0 } },
        {},
        [],
      ),
    ).rejects.toBe(emptyRolesErr);
    expect(readAttachedFailedRoleLogs(emptyRolesErr)).toEqual([]);

    const preAttachedErr = attachFailedRoleLogs(new Error('pre-attached'), [
      {
        role: firstProcess.name,
        source: 'journal',
        lines: ['standby-line'],
        truncated: false,
      },
    ]);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
    try {
      await expect(
        reportStageFailureLogs(
          preAttachedErr,
          options,
          layout,
          { [firstProcess.name]: { error: 0, combined: 0 } },
          {},
          [firstProcess.name],
        ),
      ).rejects.toBe(preAttachedErr);
    } finally {
      console.error = originalError;
    }
    expect(readAttachedFailedRoleLogs(preAttachedErr)[0]?.lines).toEqual([
      'standby-line',
    ]);
    expect(logged.join('\n')).toContain('standby-line');
  }, 60_000);
});
