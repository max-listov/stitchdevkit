import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../src/contract/adapters.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';
import { createReleaseFixture, prepareDeclaredReleaseRoot } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const oldSha = '1'.repeat(40);
const newSha = '2'.repeat(40);

async function prepareReleaseForLogWindow(input: {
  project: ReleaseProject;
  baseOptions: Awaited<ReturnType<typeof createReleaseFixture>>['options'];
  sha: string;
  previousSha: string | null;
  processNames: string[];
}) {
  const sortedNames = [...input.processNames].sort();
  const plan = ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'ordinary release activation',
    changedPaths: ['build-output'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['fixture'],
    gates: [],
    builds: [],
    outputs: sortedNames.map((name) => `${name}.js`),
    reusedOutputs: [],
    processes: sortedNames,
    processOutputs: Object.fromEntries(sortedNames.map((name) => [name, [`${name}.js`]])),
    probes: [],
    databaseImpact: false,
  });
  const options = ReleaseOptionsSchema.parse({
    ...input.baseOptions,
    sha: input.sha,
    command: 'deploy',
    processMode: 'supervisor',
    project: input.project,
    plan,
  });
  const layout = createReleaseLayout(options);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  for (const name of sortedNames) {
    await writeFile(
      path.join(layout.releaseRoot, `${name}.js`),
      `// ${name} ${input.sha}\n`,
    );
  }
  const context: ReleaseProcessContext = {
    project: input.project,
    sha: input.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    currentLink: layout.currentLink,
    nodeProfileFile: options.nodeProfileFile,
  };
  await writeReleaseMetadata(
    layout,
    ReleaseMetadataSchema.parse({
      sha: input.sha,
      subject: 'activation test fixture',
      runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
      runtimeGenerations: Object.fromEntries(
        sortedNames.map((name) => [name, createRuntimeGeneration(context, name)]),
      ),
      preparedAt: new Date().toISOString(),
      previousSha: input.previousSha,
      activatedAt: null,
      processActivation: null,
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'test metadata', gates: [] },
    }),
  );
  const bindings: Record<string, ReleaseProcessBinding> = Object.fromEntries(
    await Promise.all(
      sortedNames.map(async (name) => [
        name,
        {
          sha: input.sha,
          releaseRoot: layout.releaseRoot,
          outputs: await hashOutputTrees(layout.releaseRoot, [`${name}.js`], {
            project: input.project,
          }),
          runtimeGeneration: createRuntimeGeneration(context, name),
        },
      ]),
    ),
  );
  return { options, layout, context, bindings };
}

describe('post-stop candidate log window', () => {
  test('beforeCandidateStart called twice preserves initial predecessorLogOffsets', async () => {
    const fixture = await createReleaseFixture();
    const stateRoot = path.join(fixture.runtimeRoot, 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    const alphaLog = path.join(stateRoot, 'logs/alpha-error.log');
    const betaLog = path.join(stateRoot, 'logs/beta-error.log');
    await writeFile(alphaLog, 'init-a\n');
    await writeFile(betaLog, 'init-b\n');

    let snapshots: Record<string, ReleaseProcessSnapshot> = {};
    const dualSupervisor: ReleaseProcessSupervisor = {
      id: 'dual-call-supervisor',
      async inspect() {
        return snapshots;
      },
      async plan() {
        return {
          alpha: { action: 'reconcile', reason: 'target-binding-change' },
          beta: { action: 'reload', reason: 'same-target-refresh' },
        };
      },
      async activate(_context, input) {
        await writeFile(alphaLog, 'init-a\nReferenceError: alpha old stop\n');
        await input.beforeCandidateStart?.(['alpha']);
        await writeFile(
          alphaLog,
          'init-a\nReferenceError: alpha old stop\nalpha candidate boot\n',
        );
        await writeFile(betaLog, 'init-b\nReferenceError: beta old stop\n');
        await input.beforeCandidateStart?.(['beta']);
        const after: Record<string, ReleaseProcessSnapshot> = {};
        for (const [index, name] of ['alpha', 'beta'].entries()) {
          const binding = input.bindings[name];
          if (!binding) throw new Error(`Missing binding: ${name}`);
          after[name] = {
            pid: 500 + index,
            restartCount: 0,
            startedAt: 1000 + index,
            status: 'online',
            cwd: binding.releaseRoot,
            executable: path.join(binding.releaseRoot, `${name}.js`),
            releaseSha: binding.sha,
            releaseRoot: binding.releaseRoot,
            definitionCanonical: true,
          };
        }
        snapshots = after;
        await input.switchCurrent();
        return { actions: input.actions, after, observation: 'complete' };
      },
      async assertHealthy() {},
    };
    const project = boundReleaseProject({
      ...fixture.project,
      processSupervisor: dualSupervisor,
      processActivation: { targetBindingStrategy: 'disruptive' },
      processes: ['alpha', 'beta'].map((name) => ({
        name,
        cwd: '.',
        executable: `${name}.js`,
        outputs: [`${name}.js`],
        interpreter: process.execPath,
        stateRootEnv: [],
        logs: {
          out: `logs/${name}-out.log`,
          error: `logs/${name}-error.log`,
          combined: `logs/${name}-combined.log`,
        },
      })),
    });
    const candidate = await prepareReleaseForLogWindow({
      project,
      baseOptions: fixture.options,
      sha: newSha,
      previousSha: null,
      processNames: ['alpha', 'beta'],
    });
    await activateRelease(candidate.options, {});
    const metadata = await readReleaseMetadata(candidate.layout);
    expect(metadata.predecessorLogOffsets?.alpha?.error).toBe(
      Buffer.byteLength('init-a\n'),
    );
    expect(metadata.predecessorLogOffsets?.beta?.error).toBe(
      Buffer.byteLength('init-b\n'),
    );
    expect(metadata.logOffsets?.alpha?.error).toBe(
      Buffer.byteLength('init-a\nReferenceError: alpha old stop\n'),
    );
    expect(metadata.logOffsets?.beta?.error).toBe(
      Buffer.byteLength('init-b\nReferenceError: beta old stop\n'),
    );
  });

  test('systemd activation stops predecessor before beforeCandidateStart and starts candidate after', async () => {
    const root = await tempRoot('systemd-before-candidate-');
    const previousRoot = path.join(root, 'releases', oldSha);
    const targetRoot = path.join(root, 'releases', newSha);
    const stateRoot = path.join(root, 'state');
    await Promise.all([
      mkdir(previousRoot, { recursive: true }),
      mkdir(targetRoot, { recursive: true }),
    ]);
    const calls: string[] = [];
    const observations = new Map<string, SystemdUnitObservation>();
    const pendingEnv = new Map<string, Readonly<Record<string, string>>>();
    let nextPid = 400;
    const processForUnit = (unit: string) =>
      unit === 'example-api.service'
        ? {
            name: 'example-api',
            cwd: 'services/api',
            executable: 'services/api/dist/index.js',
          }
        : {
            name: 'example-web',
            cwd: 'services/web',
            executable: 'services/web/server.js',
          };
    const makeObs = (
      unit: string,
      environment: Readonly<Record<string, string>>,
      pid: number,
    ): SystemdUnitObservation => {
      const bound = processForUnit(unit);
      const releaseRoot = environment.DEVKIT_RELEASE_ROOT ?? previousRoot;
      return {
        unit,
        state: 'active',
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        pid,
        restartCount: 0,
        startedAt: pid * 100,
        startTime: {
          status: 'known',
          value: pid * 100,
          domain: 'monotonic',
          unit: 'microseconds',
          bootId: '11111111-1111-4111-8111-111111111111',
        },
        runtime: {
          environment,
          cwd: path.join(releaseRoot, bound.cwd),
          argv: ['bun', path.join(releaseRoot, bound.executable)],
          executable: '/usr/local/bin/bun',
        },
      };
    };
    const driver: SystemdSupervisorDriver = {
      async observe(unit) {
        const current = observations.get(unit);
        if (!current) throw new Error(`Missing observation: ${unit}`);
        return current;
      },
      async writeBinding(_context, processName, environment) {
        calls.push(`write:${processName}`);
        pendingEnv.set(processName, environment);
      },
      async commitUnits(_checkpoints: readonly SystemdUnitInstallCheckpoint[]) {
        calls.push('commitUnits');
      },
      async stop(unit) {
        calls.push(`stop:${unit}`);
        observations.set(unit, {
          unit,
          state: 'inactive',
          loadState: 'loaded',
          activeState: 'inactive',
          subState: 'dead',
          pid: 0,
          restartCount: 0,
          startedAt: 0,
          startTime: { status: 'unknown', reason: 'not-reported' },
          runtime: null,
        });
      },
      async start(unit) {
        calls.push(`start:${unit}`);
        const env = pendingEnv.get(processForUnit(unit).name);
        if (!env) throw new Error(`Pending env missing: ${unit}`);
        observations.set(unit, makeObs(unit, env, nextPid++));
      },
      async restart(unit) {
        calls.push(`restart:${unit}`);
        const env = pendingEnv.get(processForUnit(unit).name);
        if (!env) throw new Error(`Pending env missing: ${unit}`);
        observations.set(unit, makeObs(unit, env, nextPid++));
      },
    };
    const supervisor = createSystemdSupervisor({
      processes: {
        'example-api': { unit: 'example-api.service' },
        'example-web': { unit: 'example-web.service' },
      },
      driver,
      stabilityWindowMs: 0,
    });
    const project = boundReleaseProject({
      ...portableProject,
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      processSupervisor: supervisor,
    });
    const targetContext: ReleaseProcessContext = {
      project,
      sha: newSha,
      releaseRoot: targetRoot,
      currentLink: path.join(root, 'current'),
      stateRoot,
    };
    for (const ctx of [
      { ...targetContext, sha: oldSha, releaseRoot: previousRoot },
      targetContext,
    ]) {
      await writeFile(
        path.join(ctx.releaseRoot, '.release.json'),
        JSON.stringify({
          sha: ctx.sha,
          runtimeGenerations: Object.fromEntries(
            project.processes.map((entry) => [
              entry.name,
              createRuntimeGeneration(ctx, entry.name),
            ]),
          ),
        }),
      );
    }
    const initialUnits: readonly (readonly [string, string])[] = [
      ['example-api', 'example-api.service'],
      ['example-web', 'example-web.service'],
    ];
    for (const [name, unit] of initialUnits) {
      observations.set(
        unit,
        makeObs(
          unit,
          {
            DEVKIT_RELEASE_SHA: oldSha,
            DEVKIT_RELEASE_ROOT: previousRoot,
            DEVKIT_RELEASE_STATE_ROOT: stateRoot,
            ...(name === 'example-api' ? { RUNTIME_DATA_ROOT: stateRoot } : {}),
          },
          nextPid++,
        ),
      );
    }
    const before = await supervisor.inspect(targetContext);
    const receivedNames: string[][] = [];
    await supervisor.activate(targetContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['example-api'],
      bindings: {
        'example-api': {
          sha: newSha,
          releaseRoot: targetRoot,
          outputs: { 'services/api/dist': '1'.repeat(64) },
        },
        'example-web': {
          sha: oldSha,
          releaseRoot: previousRoot,
          outputs: { 'services/web/.next': '2'.repeat(64) },
        },
      },
      before,
      actions: { 'example-api': 'reconcile', 'example-web': 'skip' },
      beforeCandidateStart: async (names) => {
        receivedNames.push([...names]);
        calls.push(`beforeCandidateStart:${names.join(',')}`);
      },
      async switchCurrent() {},
    });
    expect(receivedNames).toEqual([['example-api']]);
    expect(calls).toEqual([
      'write:example-api',
      'commitUnits',
      'stop:example-api.service',
      'beforeCandidateStart:example-api',
      'start:example-api.service',
    ]);
  });

  test('systemd verifyRelease ignores error logged by predecessor during stop and fails on candidate startup error', async () => {
    const runSystemdScenario = async (scenario: {
      writeErrorOnStop?: string;
      writeErrorOnStart?: string;
    }) => {
      const fixture = await createReleaseFixture();
      const stateRoot = path.join(fixture.runtimeRoot, 'state');
      const previousRoot = path.join(fixture.runtimeRoot, 'releases', oldSha);
      const targetRoot = path.join(fixture.runtimeRoot, 'releases', newSha);
      const combinedLog = path.join(stateRoot, 'logs/fixture-api-combined.log');
      await Promise.all([
        mkdir(path.join(stateRoot, 'logs'), { recursive: true }),
        mkdir(path.join(stateRoot, 'runtime'), { recursive: true }),
        mkdir(previousRoot, { recursive: true }),
        mkdir(targetRoot, { recursive: true }),
      ]);
      await writeFile(combinedLog, 'predecessor-boot\n');

      const pendingEnv = new Map<string, Readonly<Record<string, string>>>();
      let pid = 700;
      let observation: SystemdUnitObservation = {
        unit: 'fixture-api.service',
        state: 'active',
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        pid: pid++,
        restartCount: 0,
        startedAt: 1_000,
        startTime: {
          status: 'known',
          value: 1_000,
          domain: 'monotonic',
          unit: 'microseconds',
          bootId: '11111111-1111-4111-8111-111111111111',
        },
        runtime: {
          environment: {
            DEVKIT_RELEASE_SHA: oldSha,
            DEVKIT_RELEASE_ROOT: previousRoot,
            DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          },
          cwd: previousRoot,
          argv: [process.execPath, path.join(previousRoot, 'fixture-api.js')],
          executable: process.execPath,
        },
      };

      const startUnit = async () => {
        const env = pendingEnv.get('fixture-api');
        if (!env) throw new Error('missing pending env');
        const releaseRoot = env.DEVKIT_RELEASE_ROOT ?? targetRoot;
        if (scenario.writeErrorOnStart) {
          const prior = await readFile(combinedLog, 'utf8');
          await writeFile(combinedLog, `${prior}${scenario.writeErrorOnStart}\n`);
        }
        observation = {
          unit: 'fixture-api.service',
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: pid++,
          restartCount: 0,
          startedAt: 2_000,
          startTime: {
            status: 'known',
            value: 2_000,
            domain: 'monotonic',
            unit: 'microseconds',
            bootId: '11111111-1111-4111-8111-111111111111',
          },
          runtime: {
            environment: env,
            cwd: releaseRoot,
            argv: [process.execPath, path.join(releaseRoot, 'fixture-api.js')],
            executable: process.execPath,
          },
        };
      };

      const driver: SystemdSupervisorDriver = {
        async observe() {
          return observation;
        },
        async writeBinding(_context, processName, environment) {
          pendingEnv.set(processName, environment);
        },
        async stop() {
          if (scenario.writeErrorOnStop) {
            const prior = await readFile(combinedLog, 'utf8');
            await writeFile(combinedLog, `${prior}${scenario.writeErrorOnStop}\n`);
          }
          observation = {
            ...observation,
            state: 'inactive',
            activeState: 'inactive',
            subState: 'dead',
            pid: 0,
            runtime: null,
          };
        },
        start: startUnit,
        restart: startUnit,
      };

      const supervisor = createSystemdSupervisor({
        processes: { 'fixture-api': { unit: 'fixture-api.service' } },
        driver,
        stabilityWindowMs: 0,
      });
      const project = boundReleaseProject({
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: supervisor,
        processActivation: { targetBindingStrategy: 'disruptive' },
        processes: [
          {
            name: 'fixture-api',
            cwd: '.',
            executable: 'fixture-api.js',
            outputs: ['fixture-api.js'],
            interpreter: process.execPath,
            stateRootEnv: [],
            logs: {
              out: 'logs/fixture-api-out.log',
              error: 'logs/fixture-api-error.log',
              combined: 'logs/fixture-api-combined.log',
            },
          },
        ],
      });
      await prepareReleaseForLogWindow({
        project,
        baseOptions: fixture.options,
        sha: oldSha,
        previousSha: null,
        processNames: ['fixture-api'],
      });
      await symlink(previousRoot, path.join(fixture.runtimeRoot, 'current'));
      const candidate = await prepareReleaseForLogWindow({
        project,
        baseOptions: fixture.options,
        sha: newSha,
        previousSha: oldSha,
        processNames: ['fixture-api'],
      });
      await activateRelease(candidate.options, {});
      return { candidate, combinedLog };
    };

    const clean = await runSystemdScenario({
      writeErrorOnStop: 'ReferenceError: predecessor shutdown failure',
    });
    await verifyRelease({ ...clean.candidate.options, command: 'verify' }, {});
    const metadata = await readReleaseMetadata(clean.candidate.layout);
    expect(metadata.predecessorLogOffsets?.['fixture-api']?.combined).toBe(
      Buffer.byteLength('predecessor-boot\n'),
    );
    expect(metadata.logOffsets?.['fixture-api']?.combined).toBeGreaterThan(
      metadata.predecessorLogOffsets?.['fixture-api']?.combined ?? 0,
    );

    const failed = await runSystemdScenario({
      writeErrorOnStop: 'ReferenceError: predecessor shutdown failure',
      writeErrorOnStart: 'ReferenceError: candidate startup failure',
    });
    await expect(
      verifyRelease({ ...failed.candidate.options, command: 'verify' }, {}),
    ).rejects.toThrow('New runtime error in fixture-api');
  });
});
