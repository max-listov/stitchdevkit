import { expect } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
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
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { createSystemdHostDriver } from '../src/adapters/systemd-host-driver.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { LaunchDiffReportSchema } from '../src/launch-diff/contract.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import {
  activateProbeRelease,
  prepareProbeRelease,
  probeDeployment,
  probeReport,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * Native conformance proof for `devkit-release launch-diff` against the host's real systemd:
 * installs a real `devkit-probe-*` unit, verifies exit 0 (`unchanged`) with zero mutations and
 * zero secret leakage from `EnvironmentFile`, mutates declared fields to prove exact field diffs
 * with exit 2 (`changed`), restores the declaration to prove exit 0 (`unchanged`) again, and
 * removes the probe unit cleanly.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const FIRST_SHA = '1'.repeat(40);
const CANARY_SECRET = 'CANARY_NATIVE_ENV_SECRET_77391824';

function probeName(): string {
  return `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
}

function withMutatedLaunchFields(
  project: ReleaseProject,
  unitName: string,
  changes: {
    readonly stopTimeoutMs?: number;
    readonly memoryMb?: number;
    readonly staticEnvironment?: Record<string, string>;
  },
): ReleaseProject {
  const existingBindings = project.processSupervisor.runtimeBindings;
  if (existingBindings?.kind !== 'systemd') {
    throw new Error('expected systemd runtime bindings');
  }
  const existingWeb = existingBindings.processes.web;
  if (!existingWeb?.boot) {
    throw new Error('expected web boot binding');
  }

  return {
    ...project,
    processes: project.processes.map((entry) =>
      entry.name === 'web' && changes.staticEnvironment !== undefined
        ? { ...entry, environment: { ...changes.staticEnvironment } }
        : entry,
    ),
    processSupervisor: createSystemdSupervisor({
      driver: createSystemdHostDriver(),
      processes: {
        ...existingBindings.processes,
        web: {
          unit: unitName,
          boot: {
            ...existingWeb.boot,
            ...(changes.stopTimeoutMs !== undefined
              ? { stopTimeoutMs: changes.stopTimeoutMs }
              : {}),
          },
        },
      },
    }),
    runtimeManifest: project.runtimeManifest
      ? {
          ...project.runtimeManifest,
          targets: project.runtimeManifest.targets.map((target) =>
            target.kind === 'systemd' &&
            target.unit === unitName &&
            changes.memoryMb !== undefined
              ? {
                  ...target,
                  resourceBudget: {
                    ...target.resourceBudget,
                    memoryMb: changes.memoryMb,
                  },
                }
              : target,
          ),
        }
      : undefined,
  };
}

nativeTest(
  'launch-diff reads a live systemd unit read-only, detects declared changes (exit 2), returns to unchanged (exit 0), and never leaks EnvironmentFile secrets',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = probeName();
    const baseDeployment = await probeDeployment(parent, probe, [{ name: 'web' }]);
    const unit = baseDeployment.unitOf('web');

    /* Include a declared static environment variable alongside the secret EnvironmentFile. */
    const projectWithStaticEnv = withMutatedLaunchFields(baseDeployment.project, unit, {
      staticEnvironment: { APP_MODE: 'production' },
    });
    const deployment = { ...baseDeployment, project: projectWithStaticEnv };

    await adoptProbeUnits([unit]);
    const savedExitCode = process.exitCode;
    try {
      const context = await prepareProbeRelease(deployment, FIRST_SHA);
      /* Overwrite the project EnvironmentFile with a canary secret (still mode 0600). */
      await writeFile(
        path.join(context.stateRoot, 'app.env'),
        `PROBE_SECRET=${CANARY_SECRET}\n`,
        { mode: 0o600 },
      );
      await activateProbeRelease(deployment, context);

      await until(
        async () => (await probeReport(deployment, 'web', FIRST_SHA)) !== null,
        15_000,
        'the probe unit reported running',
      );
      expect(await unitProperty(unit, 'ActiveState')).toBe('active');

      const installedUnitPath = path.join('/etc/systemd/system', unit);
      const beforeUnitHash = sha256Hex(await readFile(installedUnitPath));
      const beforeStartMono = await unitProperty(unit, 'ActiveEnterTimestampMonotonic');
      const beforeEnvStat = await stat(path.join(context.stateRoot, 'app.env'));

      const runLaunchDiff = async (
        project: ReleaseProject,
        extraArgs: readonly string[],
      ) => {
        const lines: string[] = [];
        process.exitCode = 0;
        await runReleaseProjectCommand({
          declaration: {
            releaseDeployConfig: {
              project,
              projectRoot: parent,
              artifactRoot: path.join(parent, '.release-artifacts'),
              runnerEntrypoint: path.join(parent, 'scripts/release/runner.ts'),
              transport: { default: 'local' },
            },
          },
          projectRoot: parent,
          args: ['launch-diff', '--local', ...extraArgs],
          write: (line) => lines.push(line),
        });
        return { exitCode: process.exitCode, output: lines.join('\n') };
      };

      /* 1. Live unit matches declaration -> unchanged (exit 0), zero writes, zero secret leaks. */
      const unchangedText = await runLaunchDiff(deployment.project, []);
      expect(unchangedText.exitCode).toBe(0);
      expect(unchangedText.output).toContain('launch-diff: unchanged');
      expect(unchangedText.output).not.toContain(CANARY_SECRET);

      const unchangedJson = await runLaunchDiff(deployment.project, ['--json']);
      expect(unchangedJson.exitCode).toBe(0);
      expect(unchangedJson.output).not.toContain(CANARY_SECRET);
      const unchangedReport = LaunchDiffReportSchema.parse(
        JSON.parse(unchangedJson.output),
      );
      expect(unchangedReport.outcome).toBe('unchanged');
      expect(unchangedReport.processes).toHaveLength(1);
      expect(unchangedReport.processes[0]?.outcome).toBe('unchanged');
      expect(unchangedReport.processes[0]?.diffs).toEqual([]);

      /* Proof of zero writes on the live node. */
      expect(sha256Hex(await readFile(installedUnitPath))).toBe(beforeUnitHash);
      expect(await unitProperty(unit, 'ActiveEnterTimestampMonotonic')).toBe(
        beforeStartMono,
      );
      expect((await stat(path.join(context.stateRoot, 'app.env'))).mtimeMs).toBe(
        beforeEnvStat.mtimeMs,
      );

      /* 2. Negative control: mutate stopTimeoutMs, memoryMb, and static env in declaration -> changed (exit 2). */
      const mutatedProject = withMutatedLaunchFields(deployment.project, unit, {
        stopTimeoutMs: 15_000,
        memoryMb: 512,
        staticEnvironment: { APP_MODE: 'staging' },
      });

      const changedJson = await runLaunchDiff(mutatedProject, ['--json']);
      expect(changedJson.exitCode).toBe(2);
      expect(changedJson.output).not.toContain(CANARY_SECRET);
      const changedReport = LaunchDiffReportSchema.parse(JSON.parse(changedJson.output));
      expect(changedReport.outcome).toBe('changed');
      const diffs = changedReport.processes[0]?.diffs ?? [];
      expect(diffs).toEqual([
        { field: 'stopTimeoutMs', live: 30_000, desired: 15_000 },
        { field: 'maxMemoryBytes', live: 256 * 1_048_576, desired: 512 * 1_048_576 },
        {
          field: 'staticEnvironment.APP_MODE',
          live: 'production',
          desired: 'staging',
        },
      ]);

      const changedText = await runLaunchDiff(mutatedProject, []);
      expect(changedText.exitCode).toBe(2);
      expect(changedText.output).toContain('stopTimeoutMs: now=30000 -> after=15000');
      expect(changedText.output).toContain(
        `maxMemoryBytes: now=${256 * 1_048_576} -> after=${512 * 1_048_576}`,
      );
      expect(changedText.output).toContain(
        'staticEnvironment.APP_MODE: now="production" -> after="staging"',
      );
      expect(changedText.output).not.toContain(CANARY_SECRET);

      /* Live unit still untouched. */
      expect(sha256Hex(await readFile(installedUnitPath))).toBe(beforeUnitHash);
      expect(await unitProperty(unit, 'ActiveEnterTimestampMonotonic')).toBe(
        beforeStartMono,
      );

      /* 3. Restore declaration back -> unchanged (exit 0). */
      const restored = await runLaunchDiff(deployment.project, ['--json']);
      expect(restored.exitCode).toBe(0);
      expect(LaunchDiffReportSchema.parse(JSON.parse(restored.output)).outcome).toBe(
        'unchanged',
      );

      /* 4. Remove probe unit and verify absent unit reports `added` (exit 2) and clean systemd state. */
      await removeProbeUnits([unit]);
      const afterRemoval = await runLaunchDiff(deployment.project, ['--json']);
      expect(afterRemoval.exitCode).toBe(2);
      const removedReport = LaunchDiffReportSchema.parse(JSON.parse(afterRemoval.output));
      expect(removedReport.outcome).toBe('changed');
      expect(removedReport.processes[0]?.outcome).toBe('added');

      const listed = await runProcess(
        ['systemctl', 'list-units', '--all', `${probe}-*`, '--no-legend'],
        '/',
      );
      expect(listed.exitCode).toBe(0);
      expect(listed.stdout.trim()).toBe('');
    } finally {
      process.exitCode = savedExitCode ?? 0;
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);
