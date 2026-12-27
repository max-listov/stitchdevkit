import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  RELEASE_GATE_HANDOFF_DIR_ENV as RELEASE_ENV_NAME,
  releaseGateHandoffDir as readGateHandoffFromCore,
} from '../../src/release-gate-handoff.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { engineReservedEnvironmentNames } from '../src/contract/deployment-environment-names.ts';
import {
  assertReleaseProcessBindingEnvironment,
  CANDIDATE_GATE_HANDOFF_DIRECTORY,
  candidateGateHandoffDirectoryFor,
  getReleaseEnvironment,
  getReleaseProcessBindingEnvironment,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from '../src/contract/environment.ts';
import {
  adoptDeploymentAccess,
  restoreDeploymentAccess,
} from '../src/engine/deployment-access.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { candidateGateHandoffRoot } from '../src/engine/release-binding.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import {
  RELEASE_GATE_HANDOFF_DIR_ENV,
  RELEASE_STATE_ROOT_ENV,
  releaseGateHandoffDir,
} from '../src/runtime.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  makeDependsOnBindings,
  makeDependsOnProject,
  OrderedSystemdDriver,
  PREVIOUS_SHA,
  seedDependsOnReleaseTree,
  TARGET_SHA,
} from './fixtures/systemd-depends-on-fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const roots = temporaryRoots();

const exists = (target: string) =>
  stat(target).then(
    () => true,
    // tolerates: absence is the exact condition under assertion.
    () => false,
  );

describe('a database gate hands revision-bound artifacts to candidate activation', () => {
  test('runtime and core helpers expose DEVKIT_RELEASE_GATE_HANDOFF_DIR and validate paths', () => {
    expect(RELEASE_GATE_HANDOFF_DIR_ENV).toBe('DEVKIT_RELEASE_GATE_HANDOFF_DIR');
    expect(RELEASE_ENV_NAME).toBe('DEVKIT_RELEASE_GATE_HANDOFF_DIR');
    expect(releaseGateHandoffDir({ environment: {} })).toBeNull();
    expect(readGateHandoffFromCore({ environment: {} })).toBeNull();
    expect(
      releaseGateHandoffDir({
        environment: {
          [RELEASE_GATE_HANDOFF_DIR_ENV]: '/srv/example/candidate-handoff/abc',
        },
      }),
    ).toBe('/srv/example/candidate-handoff/abc');
    expect(() =>
      releaseGateHandoffDir({
        environment: { [RELEASE_GATE_HANDOFF_DIR_ENV]: 'relative/handoff' },
      }),
    ).toThrow('release-gate-handoff-dir-invalid');
    expect(() =>
      releaseGateHandoffDir({
        environment: { [RELEASE_GATE_HANDOFF_DIR_ENV]: '/srv/example\nline' },
      }),
    ).toThrow('release-gate-handoff-dir-invalid');
    expect(engineReservedEnvironmentNames([RELEASE_GATE_HANDOFF_DIR_ENV])).toEqual([
      RELEASE_GATE_HANDOFF_DIR_ENV,
    ]);
  });

  test('process bindings and systemd units carry the handoff dir only for database-gate projects and confine it read-only', async () => {
    const runtimeRoot = await roots('gate-handoff-unit-');
    const driver = new OrderedSystemdDriver();
    const withoutDatabaseGates = makeDependsOnProject(runtimeRoot, driver, {
      withBoot: true,
    });
    const withDatabaseGates = boundReleaseProject({
      ...withoutDatabaseGates,
      componentCommands: {
        gates: {
          'database-state': {
            executable: 'bun',
            args: ['-e', 'process.exit(0)'],
            phase: 'validate',
            dependsOn: [],
            reads: ['database'],
          },
        },
        builds: {},
      },
    });
    const binding = {
      sha: TARGET_SHA,
      releaseRoot: path.join(runtimeRoot, 'releases', TARGET_SHA),
      stateRoot: path.join(runtimeRoot, 'state'),
    };
    const expectedHandoffDir = candidateGateHandoffDirectoryFor(runtimeRoot, TARGET_SHA);

    /* Non-process release environments (install/build/migrate) never receive the handoff variable. */
    expect(
      getReleaseEnvironment(withDatabaseGates, binding)[RELEASE_GATE_HANDOFF_DIR_ENV],
    ).toBeUndefined();
    /* Projects without database gates receive zero unit or binding drift. */
    expect(
      getReleaseProcessBindingEnvironment(withoutDatabaseGates, 'web', binding)[
        RELEASE_GATE_HANDOFF_DIR_ENV
      ],
    ).toBeUndefined();
    const processEnv = getReleaseProcessBindingEnvironment(
      withDatabaseGates,
      'web',
      binding,
    );
    expect(processEnv[RELEASE_GATE_HANDOFF_DIR_ENV]).toBe(expectedHandoffDir);

    /* Validation accepts exact revision match and absence (historical rollback), rejects wrong SHA or state root. */
    expect(
      assertReleaseProcessBindingEnvironment(
        withDatabaseGates,
        'web',
        binding,
        processEnv,
      )[RELEASE_GATE_HANDOFF_DIR_ENV],
    ).toBe(expectedHandoffDir);
    const historicalWithoutHandoff = { ...processEnv };
    delete historicalWithoutHandoff[RELEASE_GATE_HANDOFF_DIR_ENV];
    expect(
      assertReleaseProcessBindingEnvironment(
        withDatabaseGates,
        'web',
        binding,
        historicalWithoutHandoff,
      )[RELEASE_GATE_HANDOFF_DIR_ENV],
    ).toBeUndefined();
    expect(() =>
      assertReleaseProcessBindingEnvironment(withDatabaseGates, 'web', binding, {
        ...processEnv,
        [RELEASE_GATE_HANDOFF_DIR_ENV]: candidateGateHandoffDirectoryFor(
          runtimeRoot,
          'f'.repeat(40),
        ),
      }),
    ).toThrow('revision-bound candidate handoff directory');
    expect(() =>
      assertReleaseProcessBindingEnvironment(withDatabaseGates, 'web', binding, {
        ...processEnv,
        [RELEASE_GATE_HANDOFF_DIR_ENV]: binding.stateRoot,
      }),
    ).toThrow('revision-bound candidate handoff directory');

    /* Declaring DEVKIT_RELEASE_GATE_HANDOFF_DIR as fixed process environment is refused. */
    const firstProcess = withDatabaseGates.processes[0];
    if (!firstProcess) throw new Error('fixture requires a process');
    expect(() =>
      boundReleaseProject({
        ...withDatabaseGates,
        processes: [
          {
            ...firstProcess,
            environment: { [RELEASE_GATE_HANDOFF_DIR_ENV]: '/tmp/override' },
          },
          ...withDatabaseGates.processes.slice(1),
        ],
      }),
    ).toThrow(`declares a fixed ${RELEASE_GATE_HANDOFF_DIR_ENV}`);

    /* Revision-bound systemd unit carries Environment= for database-gate projects and no ReadWritePaths for handoff. */
    const bootBinding: Parameters<typeof createRevisionBoundSystemdUnit>[0]['binding'] = {
      unit: 'web.service',
      boot: {
        launcher: '/usr/bin/env',
        args: [],
        user: 'app',
        group: 'app',
        probe: { kind: 'application-state', timeoutMs: 5_000 },
      },
    };
    const unitWithout = createRevisionBoundSystemdUnit({
      project: withoutDatabaseGates,
      releaseSha: TARGET_SHA,
      processName: 'web',
      binding: bootBinding,
    });
    const unitWith = createRevisionBoundSystemdUnit({
      project: withDatabaseGates,
      releaseSha: TARGET_SHA,
      processName: 'web',
      binding: bootBinding,
    });
    expect(unitWithout?.contents).not.toContain(RELEASE_GATE_HANDOFF_DIR_ENV);
    expect(unitWith?.contents).toContain(
      `Environment="${RELEASE_GATE_HANDOFF_DIR_ENV}=${expectedHandoffDir}"`,
    );
    expect(unitWith?.contents).toContain('ProtectSystem=strict');
    expect(unitWith?.contents).toContain(`ReadWritePaths=${binding.stateRoot}`);
    expect(unitWith?.contents).not.toContain(`ReadWritePaths=${expectedHandoffDir}`);
    expect(unitWith?.contents).not.toContain(
      `ReadWritePaths=${path.dirname(expectedHandoffDir)}`,
    );
  });

  test('database-gates artifact is readable during activate, swept after verified release, and isolated on failure or next SHA', async () => {
    const fixture = await createReleaseFixture();
    const artifactGateSeen = path.join(fixture.root, 'artifact-gate-env.txt');
    const observedDuringActivate: Array<{
      sha: string;
      handoffDir: string | undefined;
      payload: string | null;
    }> = [];
    let failDatabaseGate = false;

    const originalSupervisor = fixture.project.processSupervisor;
    const supervisor: ReleaseProcessSupervisor = {
      ...originalSupervisor,
      async activate(context, input) {
        for (const [name, binding] of Object.entries(input.bindings)) {
          const handoffDir = binding.releaseEnvironment?.[RELEASE_GATE_HANDOFF_DIR_ENV];
          let payload: string | null = null;
          if (handoffDir) {
            payload = await readFile(
              path.join(handoffDir, 'site', 'index.html'),
              'utf8',
            ).catch(() => null);
          }
          if (name === 'fixture-api') {
            observedDuringActivate.push({
              sha: binding.sha,
              handoffDir,
              payload,
            });
          }
        }
        return originalSupervisor.activate(context, input);
      },
    };

    const failFlagPath = path.join(fixture.root, 'fail-db-gate.flag');
    const buildProject = () =>
      boundReleaseProject({
        ...fixture.project,
        processSupervisor: supervisor,
        processActivation: { targetBindingStrategy: 'disruptive' },
        componentCommands: {
          gates: {
            'artifact-gate': {
              executable: 'bun',
              args: [
                '-e',
                `await Bun.write(${JSON.stringify(artifactGateSeen)}, String(process.env.${RELEASE_GATE_HANDOFF_DIR_ENV} ?? 'ABSENT'));`,
              ],
              phase: 'validate',
              dependsOn: [],
            },
            'database-state': {
              executable: 'bun',
              args: [
                '-e',
                `
                  const fs = require('node:fs');
                  const path = require('node:path');
                  const dir = process.env.${RELEASE_GATE_HANDOFF_DIR_ENV};
                  if (!dir) throw new Error('missing ${RELEASE_GATE_HANDOFF_DIR_ENV}');
                  fs.mkdirSync(path.join(dir, 'site'), { recursive: true });
                  fs.writeFileSync(path.join(dir, 'site', 'index.html'), 'built-for-' + process.env.${RELEASE_SHA_ENV});
                  if (fs.existsSync(${JSON.stringify(failFlagPath)})) {
                    throw new Error('controlled database gate failure');
                  }
                `,
              ],
              phase: 'validate',
              dependsOn: ['artifact-gate'],
              reads: ['database'],
            },
          },
          builds: {
            'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] },
          },
        },
      });

    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'database gate handoff fixture',
      changedPaths: ['package.json'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['fixture'],
      gates: ['artifact-gate', 'database-state'],
      builds: ['fixture-build'],
      outputs: ['build-output'],
      reusedOutputs: [],
      processes: ['fixture-api'],
      processOutputs: { 'fixture-api': ['build-output'] },
      probes: [],
      databaseImpact: false,
    });

    const project = buildProject();
    const bootstrapOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      project,
      processMode: 'supervisor',
      plan,
    });

    /* 1. Successful bootstrap: artifact gate sees no handoff, activate reads payload, cleanup removes handoff. */
    await runRelease(bootstrapOptions);
    const sha1 = bootstrapOptions.sha;
    expect(await readFile(artifactGateSeen, 'utf8')).toBe('ABSENT');
    expect(observedDuringActivate).toEqual([
      {
        sha: sha1,
        handoffDir: candidateGateHandoffRoot(bootstrapOptions),
        payload: `built-for-${sha1}`,
      },
    ]);
    expect(await exists(candidateGateHandoffRoot(bootstrapOptions))).toBe(false);
    expect(await exists(path.dirname(candidateGateHandoffRoot(bootstrapOptions)))).toBe(
      false,
    );
    const layout1 = createReleaseLayout(bootstrapOptions);
    expect(await exists(path.join(layout1.stateRoot, 'site', 'index.html'))).toBe(false);

    /* Helper to commit and push a new candidate SHA. */
    const nextCandidate = async (tag: string) => {
      const source = 'packages/backend/src/index.ts';
      await mkdir(path.dirname(path.join(fixture.publisherRoot, source)), {
        recursive: true,
      });
      await writeFile(
        path.join(fixture.publisherRoot, source),
        `export const revision = ${JSON.stringify(tag)};\n`,
      );
      await git(fixture.publisherRoot, 'add', source);
      await git(fixture.publisherRoot, 'commit', '-m', `candidate ${tag}`);
      await git(fixture.publisherRoot, 'push', 'origin', 'main');
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      return ReleaseOptionsSchema.parse({
        ...bootstrapOptions,
        command: 'auto',
        sha,
        plan,
      });
    };

    /* 2. Negative control (a): failed database-gate leaves state untouched and active release unchanged. */
    const failedOptions = await nextCandidate('broken-db-gate');
    failDatabaseGate = true;
    await writeFile(failFlagPath, '1');
    await expect(runRelease(failedOptions)).rejects.toThrow();
    expect(await getActiveReleaseSha(layout1)).toBe(sha1);
    expect(await exists(path.join(layout1.stateRoot, 'site', 'index.html'))).toBe(false);
    /* Failed candidate's handoff stays for inspection until the next candidate sweeps it. */
    expect(await exists(candidateGateHandoffRoot(failedOptions))).toBe(true);
    expect(observedDuringActivate).toHaveLength(1);

    /* 3. Negative control (b) + positive auto control: next candidate sweeps failed SHA's handoff, activates, and removes its own on finalize. */
    failDatabaseGate = false;
    await Bun.file(failFlagPath).delete();
    expect(failDatabaseGate).toBe(false);
    const autoOptions = await nextCandidate('clean-auto');
    await runRelease(autoOptions);
    expect(await getActiveReleaseSha(layout1)).toBe(autoOptions.sha);
    expect(await exists(candidateGateHandoffRoot(failedOptions))).toBe(false);
    expect(await exists(candidateGateHandoffRoot(autoOptions))).toBe(false);
    expect(await exists(path.dirname(candidateGateHandoffRoot(autoOptions)))).toBe(false);
    expect(observedDuringActivate[1]).toEqual({
      sha: autoOptions.sha,
      handoffDir: candidateGateHandoffRoot(autoOptions),
      payload: `built-for-${autoOptions.sha}`,
    });
    expect(await exists(path.join(layout1.stateRoot, 'site', 'index.html'))).toBe(false);
    expect(
      observedDuringActivate[1]?.handoffDir !== candidateGateHandoffRoot(failedOptions),
    ).toBe(true);
  }, 180_000);

  test('adoptDeploymentAccess grants group read-only traversal on candidate-handoff while keeping candidate-state untouched', async () => {
    const runtimeRoot = path.join(await roots('handoff-access-'), 'app');
    const stateDir = path.join(runtimeRoot, 'state');
    const handoffShaDir = path.join(
      runtimeRoot,
      CANDIDATE_GATE_HANDOFF_DIRECTORY,
      TARGET_SHA,
    );
    const nestedDir = path.join(handoffShaDir, 'site');
    const artifactFile = path.join(nestedDir, 'bundle.html');
    const gateStateFile = path.join(
      runtimeRoot,
      'candidate-state',
      TARGET_SHA,
      'scratch.txt',
    );
    const outsideFile = path.join(runtimeRoot, 'outside.txt');
    await mkdirExactMode(stateDir, { mode: 0o750, recursive: true });
    await mkdirExactMode(nestedDir, { mode: 0o700, recursive: true });
    await writeFileExactMode(artifactFile, '<html/>', { mode: 0o600 });
    await mkdirExactMode(path.dirname(gateStateFile), { mode: 0o700, recursive: true });
    await writeFileExactMode(gateStateFile, 'private', { mode: 0o600 });
    await writeFileExactMode(outsideFile, 'outside', { mode: 0o600 });
    await symlink(outsideFile, path.join(nestedDir, 'escape-link'));

    const gid = process.getgid?.() ?? 0;
    const handoffRoot = path.join(runtimeRoot, CANDIDATE_GATE_HANDOFF_DIRECTORY);
    await chmod(handoffRoot, 0o750);

    const previous = await adoptDeploymentAccess(runtimeRoot, gid, []);
    expect(previous.map((entry) => entry.path)).toContain(handoffRoot);
    expect((await stat(handoffRoot)).mode & 0o7777).toBe(0o710);
    expect((await stat(handoffShaDir)).mode & 0o7777).toBe(0o750);
    expect((await stat(nestedDir)).mode & 0o7777).toBe(0o750);
    expect((await stat(artifactFile)).mode & 0o7777).toBe(0o640);
    /* Symlink targets outside candidate-handoff and candidate-state remain completely untouched. */
    expect((await stat(outsideFile)).mode & 0o7777).toBe(0o600);
    expect((await stat(gateStateFile)).mode & 0o7777).toBe(0o600);

    await restoreDeploymentAccess(previous);
    expect((await stat(handoffRoot)).mode & 0o7777).toBe(0o750);
    /* Confirm canonical env names used above stay aligned. */
    expect(RELEASE_ROOT_ENV).toBe('DEVKIT_RELEASE_ROOT');
    expect(RELEASE_STATE_ROOT_ENV).toBe('DEVKIT_RELEASE_STATE_ROOT');
  });

  test('activating a database-gate release over a pre-handoff generation succeeds, enforces handoff on the candidate, and rolls back cleanly', async () => {
    const runtimeRoot = await roots('gate-handoff-upgrade-');
    const driver = new OrderedSystemdDriver();
    const baseProject = makeDependsOnProject(runtimeRoot, driver, { withBoot: true });
    const withDatabaseGates = boundReleaseProject({
      ...baseProject,
      componentCommands: {
        gates: {
          'database-state': {
            executable: 'bun',
            args: ['-e', 'process.exit(0)'],
            phase: 'validate',
            dependsOn: [],
            reads: ['database'],
          },
        },
        builds: {},
      },
    });
    const previousRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      baseProject,
    );
    const targetRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      withDatabaseGates,
    );
    const stateRoot = path.join(runtimeRoot, 'state');
    const previousContext = {
      project: baseProject,
      sha: PREVIOUS_SHA,
      releaseRoot: previousRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
    };
    const previousBindings = makeDependsOnBindings(PREVIOUS_SHA, previousRoot);
    for (const process of baseProject.processes) {
      const env = getReleaseProcessBindingEnvironment(baseProject, process.name, {
        sha: PREVIOUS_SHA,
        releaseRoot: previousRoot,
        stateRoot,
      });
      expect(env[RELEASE_GATE_HANDOFF_DIR_ENV]).toBeUndefined();
      const baseBinding = previousBindings[process.name];
      if (!baseBinding) throw new Error(`missing binding ${process.name}`);
      previousBindings[process.name] = {
        ...baseBinding,
        releaseEnvironment: env,
      };
      driver.seed(`${process.name}.service`, {
        state: 'active',
        pid: 4100 + baseProject.processes.indexOf(process),
        restartCount: 0,
        startedAt: 1000,
        env,
        cwd: previousRoot,
        executable: '/usr/bin/env',
        argv: ['/usr/bin/env', path.join(previousRoot, process.executable)],
        unitBytes: null,
      });
    }

    const targetContext = {
      project: withDatabaseGates,
      sha: TARGET_SHA,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
    };
    const targetBindings = makeDependsOnBindings(TARGET_SHA, targetRoot);
    for (const process of withDatabaseGates.processes) {
      const env = getReleaseProcessBindingEnvironment(withDatabaseGates, process.name, {
        sha: TARGET_SHA,
        releaseRoot: targetRoot,
        stateRoot,
      });
      expect(env[RELEASE_GATE_HANDOFF_DIR_ENV]).toBe(
        candidateGateHandoffDirectoryFor(runtimeRoot, TARGET_SHA),
      );
      const baseTarget = targetBindings[process.name];
      if (!baseTarget) throw new Error(`missing target binding ${process.name}`);
      targetBindings[process.name] = {
        ...baseTarget,
        releaseEnvironment: env,
      };
    }

    const before = await withDatabaseGates.processSupervisor.inspect(targetContext);
    expect(before.api?.definitionCanonical).toBe(true);
    expect(
      before.api?.releaseEnvironment?.[RELEASE_GATE_HANDOFF_DIR_ENV],
    ).toBeUndefined();

    const upgraded = await withDatabaseGates.processSupervisor.activate(targetContext, {
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['api', 'worker', 'web'],
      actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
      before,
      bindings: targetBindings,
      privateEnvironment: {},
      switchCurrent: async () => {},
      restoreCurrent: async () => {},
    });
    expect(upgraded.after.api?.releaseSha).toBe(TARGET_SHA);
    expect(upgraded.after.api?.releaseEnvironment?.[RELEASE_GATE_HANDOFF_DIR_ENV]).toBe(
      candidateGateHandoffDirectoryFor(runtimeRoot, TARGET_SHA),
    );

    /* Rolling back to the pre-handoff generation succeeds without demanding the handoff var. */
    const rolledBack = await withDatabaseGates.processSupervisor.activate(
      { ...previousContext, project: withDatabaseGates },
      {
        sameRelease: false,
        previouslyVerified: true,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['api', 'worker', 'web'],
        actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
        before: upgraded.after,
        bindings: previousBindings,
        privateEnvironment: {},
        switchCurrent: async () => {},
        restoreCurrent: async () => {},
      },
    );
    expect(rolledBack.after.api?.releaseSha).toBe(PREVIOUS_SHA);
    expect(
      rolledBack.after.api?.releaseEnvironment?.[RELEASE_GATE_HANDOFF_DIR_ENV],
    ).toBeUndefined();

    /* Negative control 1: candidate losing DEVKIT_RELEASE_GATE_HANDOFF_DIR after start is refused. */
    const dropHandoffDriver = new OrderedSystemdDriver();
    const originalWriteBinding = dropHandoffDriver.writeBinding.bind(dropHandoffDriver);
    dropHandoffDriver.writeBinding = async (context, processName, environment) => {
      const stripped = { ...environment };
      if (processName === 'api') delete stripped[RELEASE_GATE_HANDOFF_DIR_ENV];
      await originalWriteBinding(context, processName, stripped);
    };
    const dropProject = boundReleaseProject({
      ...makeDependsOnProject(runtimeRoot, dropHandoffDriver, { withBoot: true }),
      componentCommands: withDatabaseGates.componentCommands,
    });
    for (const process of baseProject.processes) {
      const env = previousBindings[process.name]?.releaseEnvironment;
      if (!env) throw new Error(`missing previous env ${process.name}`);
      dropHandoffDriver.seed(`${process.name}.service`, {
        state: 'active',
        pid: 4200 + baseProject.processes.indexOf(process),
        restartCount: 0,
        startedAt: 1000,
        env,
        cwd: previousRoot,
        executable: '/usr/bin/env',
        argv: ['/usr/bin/env', path.join(previousRoot, process.executable)],
        unitBytes: null,
      });
    }
    const dropContext = { ...targetContext, project: dropProject };
    const dropBefore = await dropProject.processSupervisor.inspect(dropContext);
    let dropFailure: unknown = null;
    try {
      await dropProject.processSupervisor.activate(dropContext, {
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['api', 'worker', 'web'],
        actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
        before: dropBefore,
        bindings: targetBindings,
        privateEnvironment: {},
        switchCurrent: async () => {},
        restoreCurrent: async () => {},
      });
    } catch (error) {
      dropFailure = error;
    }
    expect(dropFailure).toBeInstanceOf(Error);
    const dropCause = dropFailure instanceof Error ? dropFailure.cause : null;
    expect(String(dropCause)).toContain(`missing ${RELEASE_GATE_HANDOFF_DIR_ENV}`);
    const dropAfter = await dropProject.processSupervisor.inspect(dropContext);
    expect(dropAfter.api?.releaseSha).toBe(PREVIOUS_SHA);

    /* Negative control 2: a tampered handoff path on a running process is still refused. */
    const apiUnit = driver.units.get('api.service');
    if (!apiUnit) throw new Error('expected seeded api.service');
    apiUnit.env[RELEASE_GATE_HANDOFF_DIR_ENV] = '/tmp/tampered-handoff';
    await expect(
      withDatabaseGates.processSupervisor.inspect(targetContext),
    ).rejects.toThrow('Release gate handoff directory must be the revision-bound');
  });
});
