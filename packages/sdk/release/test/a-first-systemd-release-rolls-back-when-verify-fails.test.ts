import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
  SystemdUnitState,
} from '../src/adapters/systemd-host-driver.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { recoverFailedActivation } from '../src/engine/activation-recovery.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { supervisorHandoffCapture } from '../src/engine/stages/supervisor-handoff.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../src/supervisor/systemd-boot-binding.ts';
import { writeLegacyPm2ApplicationManifest } from './fixtures/application-manifest.fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const PROCESS_NAME = 'fixture-api';
const UNIT = 'fixture-api.service';

interface FakeUnitRecord {
  state: SystemdUnitState;
  pid: number;
  restartCount: number;
  startedAt: number;
  env: Record<string, string>;
  pendingEnv?: Record<string, string>;
  cwd: string;
  executable: string;
  argv: string[];
  definitionSha256?: string;
  pendingDefinitionSha256?: string;
  unitBytes: Uint8Array | null;
}

/**
 * In-memory systemd driver whose `installUnit` enforces the exact host invariant from
 * `systemd-host-unit-install.ts`: a revision-bound unit file must exist under the target
 * release's `.release/systemd/<unit>` artifact path, or activation fails with
 * `Revision-bound systemd unit is missing`.
 */
class RevisionCheckedSystemdDriver implements SystemdSupervisorDriver {
  readonly calls: string[] = [];
  readonly units = new Map<string, FakeUnitRecord>();
  private nextPid = 7000;

  async observe(unit: string): Promise<SystemdUnitObservation> {
    const entry = this.units.get(unit);
    if (!entry) {
      return {
        unit,
        state: 'inactive',
        loadState: 'not-found',
        activeState: 'inactive',
        subState: 'dead',
        pid: 0,
        restartCount: 0,
        startedAt: 0,
        runtime: null,
      };
    }
    return {
      unit,
      state: entry.state,
      loadState: 'loaded',
      activeState: entry.state === 'active' ? 'active' : entry.state,
      subState: entry.state === 'active' ? 'running' : 'dead',
      pid: entry.state === 'active' ? entry.pid : 0,
      restartCount: entry.restartCount,
      startedAt: entry.startedAt,
      startTime: {
        status: 'known',
        value: entry.startedAt,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId: '11111111-1111-4111-8111-111111111111',
      },
      ...(entry.definitionSha256 ? { definitionSha256: entry.definitionSha256 } : {}),
      runtime:
        entry.state === 'active'
          ? {
              environment: { ...entry.env },
              cwd: entry.cwd,
              argv: [...entry.argv],
              executable: entry.executable,
            }
          : null,
    };
  }

  async installUnit(
    context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.calls.push(`installUnit:${context.sha.slice(0, 7)}:${unit}`);
    const artifact = revisionBoundSystemdUnitArtifactPath(context.releaseRoot, unit);
    if (!(await Bun.file(artifact).exists())) {
      throw new Error(`Revision-bound systemd unit is missing: ${unit}`);
    }
    const nextBytes = new Uint8Array(await readFile(artifact));
    const existing = this.units.get(unit);
    const previousContents = existing?.unitBytes ?? null;
    if (existing) {
      existing.unitBytes = nextBytes;
      existing.pendingDefinitionSha256 = expectedSha256;
    } else {
      this.units.set(unit, {
        state: 'inactive',
        pid: 0,
        restartCount: 0,
        startedAt: 0,
        env: {},
        cwd: '',
        executable: '/usr/bin/env',
        argv: ['/usr/bin/env'],
        pendingDefinitionSha256: expectedSha256,
        unitBytes: nextBytes,
      });
    }
    return {
      unit,
      previousContents,
      wasEnabled: previousContents !== null,
    };
  }

  async restoreUnit(checkpoint: SystemdUnitInstallCheckpoint): Promise<void> {
    this.calls.push(`restoreUnit:${checkpoint.unit}`);
    const existing = this.units.get(checkpoint.unit);
    if (!existing) return;
    if (checkpoint.previousContents === null) {
      this.units.delete(checkpoint.unit);
      return;
    }
    existing.unitBytes = checkpoint.previousContents;
  }

  async writeBinding(
    _context: ReleaseProcessContext,
    processName: string,
    environment: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.calls.push(`writeBinding:${processName}`);
    const existing = this.units.get(UNIT);
    if (existing) {
      existing.pendingEnv = { ...environment };
      return;
    }
    const releaseRoot = environment.DEVKIT_RELEASE_ROOT ?? '';
    this.units.set(UNIT, {
      state: 'inactive',
      pid: 0,
      restartCount: 0,
      startedAt: 0,
      env: { ...environment },
      pendingEnv: { ...environment },
      cwd: releaseRoot,
      executable: '/usr/bin/env',
      argv: ['/usr/bin/env', path.join(releaseRoot, 'build-output')],
      unitBytes: null,
    });
  }

  async stop(unit: string): Promise<void> {
    this.calls.push(`stop:${unit}`);
    const entry = this.units.get(unit);
    if (!entry) {
      throw new Error(`systemctl stop ${unit} exited 5: Unit ${unit} not loaded.`);
    }
    entry.state = 'inactive';
  }

  async start(unit: string): Promise<void> {
    this.calls.push(`start:${unit}`);
    const entry = this.units.get(unit);
    if (!entry) throw new Error(`Missing unit: ${unit}`);
    if (entry.pendingEnv) {
      entry.env = { ...entry.pendingEnv };
      const releaseRoot = entry.env.DEVKIT_RELEASE_ROOT ?? '';
      entry.cwd = releaseRoot;
      entry.argv = ['/usr/bin/env', path.join(releaseRoot, 'build-output')];
    }
    if (entry.pendingDefinitionSha256 !== undefined) {
      entry.definitionSha256 = entry.pendingDefinitionSha256;
    }
    this.nextPid += 1;
    entry.state = 'active';
    entry.pid = this.nextPid;
    entry.restartCount += 1;
    entry.startedAt += 1_000;
  }

  async restart(unit: string): Promise<void> {
    await this.stop(unit);
    await this.start(unit);
  }
}

async function setupFirstSystemdMigration(input: {
  withoutDatabaseChanges: 'rollback' | 'manual';
  verifyShouldFail: boolean;
  onProbe?: () => void;
}) {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  const firstOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: boundReleaseProject({
      ...fixture.project,
      database: undefined,
    }),
    processMode: 'supervisor',
  });
  await runRelease(firstOptions);

  /* Turn the retained first release into a legacy PM2-era release with no systemd unit artifact. */
  const firstLayout = createReleaseLayout(firstOptions);
  await writeLegacyPm2ApplicationManifest(
    firstLayout.releaseRoot,
    fixture.sha,
    PROCESS_NAME,
  );
  expect(
    await Bun.file(
      revisionBoundSystemdUnitArtifactPath(firstLayout.releaseRoot, UNIT),
    ).exists(),
  ).toBeFalse();

  /* Commit a second revision migrating the application onto systemd. */
  await writeFile(path.join(fixture.publisherRoot, 'migrated.txt'), 'systemd\n');
  await git(fixture.publisherRoot, 'add', 'migrated.txt');
  await git(fixture.publisherRoot, 'commit', '-m', 'migrate to systemd');
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  const candidateSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

  const driver = new RevisionCheckedSystemdDriver();
  const systemdProject = boundReleaseProject({
    ...fixture.project,
    database: undefined,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processActivation: { targetBindingStrategy: 'disruptive' },
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: input.withoutDatabaseChanges,
        withDatabaseChanges: 'manual',
      },
    },
    processSupervisor: createSystemdSupervisor({
      processes: {
        [PROCESS_NAME]: {
          unit: UNIT,
          boot: {
            launcher: '/usr/bin/env',
            args: [],
            user: 'root',
            group: 'root',
            probe: { kind: 'application-state', timeoutMs: 5_000 },
          },
        },
      },
      driver,
      stabilityWindowMs: 10,
      pollIntervalMs: 5,
    }),
    probes: [
      {
        id: 'verify-probe',
        phase: 'post-activation',
        async verify() {
          input.onProbe?.();
          if (input.verifyShouldFail) {
            throw new Error('controlled verify failure: runtime error detected');
          }
          return undefined;
        },
      },
    ],
    observation: {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: UNIT,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['verify-probe'],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api' },
        },
      ],
      routes: [],
    },
  });

  const candidateOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'auto',
    sha: candidateSha,
    project: systemdProject,
    processMode: 'supervisor',
    plan: {
      ...fixtureReleasePlan,
      databaseImpact: false,
      probes: ['verify-probe'],
    },
  });

  return {
    fixture,
    previousSha: fixture.sha,
    candidateSha,
    driver,
    candidateOptions,
    layout: createReleaseLayout(candidateOptions),
  };
}

describe('first systemd migration release across verify failure', () => {
  test('defers legacy deletion until verify passes and cleanly rolls back to the stopped predecessor when verify fails', async () => {
    const scenario = await setupFirstSystemdMigration({
      withoutDatabaseChanges: 'rollback',
      verifyShouldFail: true,
    });
    const legacyCalls: string[][] = [];

    let caught: unknown;
    try {
      await supervisorHandoffCapture.run(
        async (command) => {
          legacyCalls.push([command.command, ...(command.args ?? [])]);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
        () => runRelease(scenario.candidateOptions),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain('controlled verify failure');
    expect(String(caught)).not.toContain('Revision-bound systemd unit is missing');

    /* Predecessor was stopped before systemd started, never deleted, and started again on verify rollback. */
    expect(legacyCalls).toEqual([
      ['pm2', 'stop', PROCESS_NAME],
      ['pm2', 'start', PROCESS_NAME],
    ]);

    /* Systemd activation was undone (unit stopped and removed) and `current` restored to the predecessor. */
    expect(scenario.driver.units.size).toBe(0);
    expect(scenario.driver.calls).toContain(`stop:${UNIT}`);
    expect(scenario.driver.calls).toContain(`restoreUnit:${UNIT}`);
    expect(await getActiveReleaseSha(scenario.layout)).toBe(scenario.previousSha);

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(scenario.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('verify');
    expect(attempt.recovery).toBe('rolled-back');
    expect(attempt.recoveryReasons).toEqual([]);
    expect(attempt.failureDetail ?? '').not.toContain(
      'Revision-bound systemd unit is missing',
    );
  });

  /* Positive control: once verify passes, legacy deletion and save run AFTER verification succeeds. */
  test('forgets the stopped legacy predecessor only after verify succeeds', async () => {
    const timeline: string[] = [];
    const scenario = await setupFirstSystemdMigration({
      withoutDatabaseChanges: 'rollback',
      verifyShouldFail: false,
      onProbe() {
        timeline.push('verify:probe');
      },
    });
    const legacyCalls: string[][] = [];

    await supervisorHandoffCapture.run(
      async (command) => {
        const call = [command.command, ...(command.args ?? [])];
        legacyCalls.push(call);
        timeline.push(`legacy:${command.args?.[0] ?? 'unknown'}`);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      () => runRelease(scenario.candidateOptions),
    );

    expect(legacyCalls).toEqual([
      ['pm2', 'stop', PROCESS_NAME],
      ['pm2', 'delete', PROCESS_NAME],
      ['pm2', 'save', '--force'],
    ]);
    expect(timeline.indexOf('legacy:stop')).toBeLessThan(
      timeline.indexOf('verify:probe'),
    );
    expect(timeline.indexOf('verify:probe')).toBeLessThan(
      timeline.indexOf('legacy:delete'),
    );
    expect(await getActiveReleaseSha(scenario.layout)).toBe(scenario.candidateSha);
    expect(scenario.driver.units.get(UNIT)?.state).toBe('active');
  });

  test('under manual recovery policy, preserves the stopped predecessor without deleting or restarting it', async () => {
    const scenario = await setupFirstSystemdMigration({
      withoutDatabaseChanges: 'manual',
      verifyShouldFail: true,
    });
    const legacyCalls: string[][] = [];

    await expect(
      supervisorHandoffCapture.run(
        async (command) => {
          legacyCalls.push([command.command, ...(command.args ?? [])]);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
        () => runRelease(scenario.candidateOptions),
      ),
    ).rejects.toThrow(/controlled verify failure/);

    expect(legacyCalls).toEqual([['pm2', 'stop', PROCESS_NAME]]);
    expect(await getActiveReleaseSha(scenario.layout)).toBe(scenario.candidateSha);
    expect(scenario.driver.units.get(UNIT)?.state).toBe('active');

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(scenario.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.recovery).toBe('manual-required');
    expect(attempt.recoveryReasons).toEqual(['recovery-policy-manual']);
    expect(attempt.failureDetail ?? '').not.toContain(
      'Revision-bound systemd unit is missing',
    );
  });

  /* Negative control: a failing predecessor restart never reports `rolled-back`. */
  test('fails closed to rollback-incomplete if restarting the stopped predecessor fails', async () => {
    const scenario = await setupFirstSystemdMigration({
      withoutDatabaseChanges: 'rollback',
      verifyShouldFail: true,
    });

    await expect(
      supervisorHandoffCapture.run(
        async (command) =>
          command.args?.[0] === 'start'
            ? { exitCode: 7, stdout: '', stderr: 'controlled restore failure' }
            : { exitCode: 0, stdout: '', stderr: '' },
        () => runRelease(scenario.candidateOptions),
      ),
    ).rejects.toThrow(/controlled verify failure/);

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(scenario.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.recovery).toBe('manual-required');
    expect(attempt.recoveryReasons).toEqual(['rollback-incomplete']);
    expect(attempt.failureDetail ?? '').toContain('supervisor-handoff-restore-refused');
    expect(attempt.failureDetail ?? '').not.toContain(
      'Revision-bound systemd unit is missing',
    );
  });

  /* Defense-in-depth: automatic recovery without an open handoff refuses an unsupported manifest before touching systemd. */
  test('automatic recovery without an open handoff refuses a legacy manifest before touching systemd', async () => {
    const scenario = await setupFirstSystemdMigration({
      withoutDatabaseChanges: 'rollback',
      verifyShouldFail: false,
    });
    await supervisorHandoffCapture.run(
      async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      () => runRelease(scenario.candidateOptions),
    );
    scenario.driver.calls.length = 0;

    const outcome = await recoverFailedActivation({
      options: scenario.candidateOptions,
      previousSha: scenario.previousSha,
      activeAfterFailure: scenario.candidateSha,
      databaseChanged: false,
      activationAttempt: {
        invocationId: null,
        attemptId: randomUUID(),
        activationId: randomUUID(),
        sha: scenario.candidateSha,
        purpose: 'activation',
      },
      privateEnvironment: {},
    });

    expect(outcome.recovery).toBe('manual-required');
    expect(outcome.reasons).toEqual(['rollback-incomplete']);
    expect(outcome.failures.map((error) => String(error)).join('\n')).toContain(
      'runtime-target-kind-unsupported',
    );
    expect(outcome.failures.map((error) => String(error)).join('\n')).not.toContain(
      'Revision-bound systemd unit is missing',
    );
    expect(scenario.driver.calls).toEqual([]);
  });
});
