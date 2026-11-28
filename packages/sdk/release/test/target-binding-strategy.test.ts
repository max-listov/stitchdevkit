import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createPm2Supervisor } from '../src/adapters/pm2.ts';
import { createPm2TargetBindingHandoff } from '../src/adapters/pm2-handoff.ts';
import { PM2_LOG_WRITER_CONFIGURATION } from '../src/adapters/pm2-log-writer.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ProcessActivationEvidenceSchema } from '../src/process/process-activation.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';

const tempRoot = temporaryRoots();

const PM2_FIXTURE = `#!/usr/bin/env bun
// The engine runs pm2 with PATH, HOME and PM2_HOME only, so the fixture finds its files beside itself.
const statePath = \`\${import.meta.dir}/../pm2-state.json\`;
const tracePath = \`\${import.meta.dir}/../pm2-trace.log\`;
const [command, ...args] = Bun.argv.slice(2);
const readState = async () => (await Bun.file(statePath).exists()) ? await Bun.file(statePath).json() : [];
const trace = async (entry) => {
  const previous = (await Bun.file(tracePath).exists()) ? await Bun.file(tracePath).text() : '';
  await Bun.write(tracePath, previous + entry + '\\n');
};
if (command === 'jlist') {
  process.stdout.write(JSON.stringify(await readState()));
} else if (command === 'delete') {
  const removed = new Set(args);
  const state = await readState();
  await Bun.write(statePath, JSON.stringify(state.filter((app) => !removed.has(app.name))));
  await trace('delete:' + args.join(','));
} else if (command === 'start') {
  const onlyIndex = args.indexOf('--only');
  const names = onlyIndex === -1 ? [] : (args[onlyIndex + 1] ?? '').split(',').filter(Boolean);
  const state = await readState();
  const retained = state.filter((app) => !names.includes(app.name));
  const definitions = JSON.parse(await Bun.file(args[0]).text()).apps;
  const started = names.map((name, index) => {
    const definition = definitions.find((entry) => entry.name === name);
    if (!definition) throw new Error('Definition missing');
    // Like PM2: the CLI's environment under the app's ecosystem env.
    const env = { ...process.env, ...(definition.env ?? {}) };
    const releaseRoot = env.DEVKIT_RELEASE_ROOT;
    const releaseSha = env.DEVKIT_RELEASE_SHA;
    const stateRoot = env.DEVKIT_RELEASE_STATE_ROOT;
    if (!releaseRoot || !releaseSha || !stateRoot) throw new Error('Release environment is required');
    return ({
    name,
    pid: 200 + index,
    pm2_env: {
      status: 'online',
      restart_time: 0,
      pm_uptime: Date.now(),
      exec_interpreter: definition.interpreter,
      exec_mode: definition.exec_mode === 'fork' ? 'fork_mode' : definition.exec_mode,
      log_date_format: definition.log_date_format,
      time: definition.time,
      log_type: definition.log_type,
      args: definition.args,
      pm_cwd: definition.cwd,
      pm_exec_path: definition.script,
      env: { ...env },
      pm_out_log_path: stateRoot + '/logs/out.log',
      pm_err_log_path: stateRoot + '/logs/error.log',
      pm_log_path: stateRoot + '/logs/combined.log',
      DEVKIT_RELEASE_SHA: releaseSha,
      DEVKIT_RELEASE_ROOT: releaseRoot,
      DEVKIT_RELEASE_STATE_ROOT: stateRoot,
      ...(env.DEVKIT_RELEASE_IDENTITY_FILE
        ? { DEVKIT_RELEASE_IDENTITY_FILE: env.DEVKIT_RELEASE_IDENTITY_FILE }
        : {}),
    },
  }); });
  await Bun.write(statePath, JSON.stringify([...retained, ...started]));
  await trace('start:' + names.join(','));
} else if (command === 'reload') {
  await trace('reload:' + args.join(','));
} else if (command === 'save') {
  await trace('save');
} else {
  throw new Error('Unsupported PM2 fixture command: ' + command);
}
`;

describe('target-binding activation strategy', () => {
  test('replays the exact bounded PM2 identity environment during rollback', async () => {
    const root = await tempRoot('devkit-pm2-exact-rollback-');
    const binRoot = path.join(root, 'bin');
    const runtimeRoot = path.join(root, 'runtime');
    const stateRoot = path.join(runtimeRoot, 'state');
    const previousSha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const previousRoot = path.join(runtimeRoot, 'releases', previousSha);
    const targetRoot = path.join(runtimeRoot, 'releases', targetSha);
    const oldIdentity = path.join(
      previousRoot,
      '.release',
      `${['small', 'service'].join('-')}-passport.json`,
    );
    const targetIdentity = path.join(
      targetRoot,
      '.release/managed-application-runtime-passport.json',
    );
    const statePath = path.join(root, 'pm2-state.json');
    const tracePath = path.join(root, 'pm2-trace.log');
    const environmentFile = path.join(root, 'environment');
    await Promise.all([
      mkdir(binRoot, { recursive: true }),
      mkdir(previousRoot, { recursive: true }),
      mkdir(targetRoot, { recursive: true }),
      mkdir(path.join(stateRoot, 'logs'), { recursive: true }),
    ]);
    await Promise.all([
      writeFileExactMode(path.join(binRoot, 'pm2'), PM2_FIXTURE, { mode: 0o755 }),
      writeFile(path.join(previousRoot, 'service.js'), 'previous'),
      writeFile(path.join(targetRoot, 'service.js'), 'target'),
      writeFile(path.join(root, 'ecosystem.config.cjs'), 'module.exports = {};\n'),
      writeFile(environmentFile, 'FIXTURE=true\n', { mode: 0o600 }),
      writeFile(tracePath, ''),
      writeFile(
        statePath,
        JSON.stringify([
          {
            name: 'service',
            pid: 101,
            pm2_env: {
              status: 'online',
              restart_time: 0,
              exec_interpreter: 'none',
              pm_uptime: 1,
              pm_cwd: previousRoot,
              pm_exec_path: path.join(previousRoot, 'service.js'),
              pm_out_log_path: path.join(stateRoot, 'logs/out.log'),
              pm_err_log_path: path.join(stateRoot, 'logs/error.log'),
              pm_log_path: path.join(stateRoot, 'logs/combined.log'),
              DEVKIT_RELEASE_SHA: previousSha,
              DEVKIT_RELEASE_ROOT: previousRoot,
              DEVKIT_RELEASE_STATE_ROOT: stateRoot,
              DEVKIT_RELEASE_IDENTITY_FILE: oldIdentity,
            },
          },
        ]),
      ),
    ]);
    const supervisor = createPm2Supervisor({});
    const project = defineReleaseProject({
      id: 'exact-rollback-fixture',
      branch: 'main',
      sshHost: 'fixture',
      githubWorkflow: 'deploy.yml',
      repositoryRoot: path.join(root, 'repository.git'),
      runtimeRoot,
      environmentFile,
      environmentLink: '.env',
      verificationReportFile: 'runtime/verification.json',
      attemptReportFile: 'runtime/attempt.json',
      bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
      stateDirectories: ['logs', 'runtime'],
      retainedReleases: 2,
      lockWaitSeconds: 60,
      runtime: {
        id: 'fixture-runtime',
        inspect: async () => ({
          name: 'bun',
          version: Bun.version,
          lockfileSha256: '0'.repeat(64),
        }),
        assertCurrent: async () => ({
          name: 'bun',
          version: Bun.version,
          lockfileSha256: '0'.repeat(64),
        }),
      },
      processSupervisor: supervisor,
      commands: {
        gates: { executable: 'bun', args: ['--version'] },
        install: { executable: 'bun', args: ['--version'] },
        build: { executable: 'bun', args: ['--version'] },
      },
      candidate: { ttlSeconds: 60, identityFiles: ['bun.lock'] },
      runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
      processes: [
        {
          name: 'service',
          cwd: '.',
          executable: 'service.js',
          outputs: ['service.js'],
          stateRootEnv: [],
          logs: {
            out: 'logs/out.log',
            error: 'logs/error.log',
            combined: 'logs/combined.log',
          },
        },
      ],
      probes: [],
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'rollback',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const context = {
      project,
      sha: targetSha,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
    };
    await writeFile(
      path.join(previousRoot, '.release.json'),
      JSON.stringify({
        sha: previousSha,
        runtimeGenerations: {
          service: createRuntimeGeneration(
            { ...context, sha: previousSha, releaseRoot: previousRoot },
            'service',
          ),
        },
      }),
    );
    await writeFile(
      path.join(targetRoot, '.release.json'),
      JSON.stringify({
        sha: targetSha,
        runtimeGenerations: { service: createRuntimeGeneration(context, 'service') },
      }),
    );
    const originalPath = Bun.env.PATH;
    const originalState = Bun.env.PM2_FIXTURE_STATE;
    const originalTrace = Bun.env.PM2_FIXTURE_TRACE;
    Bun.env.PATH = `${binRoot}:${originalPath ?? ''}`;
    Bun.env.PM2_FIXTURE_STATE = statePath;
    Bun.env.PM2_FIXTURE_TRACE = tracePath;
    try {
      const previous = await supervisor.inspect(context);
      expect(previous.service?.releaseEnvironment?.DEVKIT_RELEASE_IDENTITY_FILE).toBe(
        oldIdentity,
      );
      const targetEnvironment = {
        DEVKIT_RELEASE_SHA: targetSha,
        DEVKIT_RELEASE_ROOT: targetRoot,
        DEVKIT_RELEASE_STATE_ROOT: stateRoot,
        DEVKIT_RELEASE_IDENTITY_FILE: targetIdentity,
      };
      const target = await supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['service'],
        bindings: {
          service: {
            sha: targetSha,
            releaseRoot: targetRoot,
            outputs: { 'service.js': 'c'.repeat(64) },
            releaseEnvironment: targetEnvironment,
          },
        },
        before: previous,
        actions: { service: 'reconcile' },
        async switchCurrent() {},
      });
      expect(target.after.service?.releaseEnvironment?.DEVKIT_RELEASE_IDENTITY_FILE).toBe(
        targetIdentity,
      );
      const previousSnapshot = previous.service;
      if (!previousSnapshot?.releaseEnvironment) {
        throw new Error('Previous exact PM2 environment is missing');
      }
      const rollback = await supervisor.activate(
        { ...context, sha: previousSha, releaseRoot: previousRoot },
        {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'disruptive',
          selectedProcesses: ['service'],
          bindings: {
            service: {
              sha: previousSha,
              releaseRoot: previousRoot,
              outputs: { 'service.js': 'd'.repeat(64) },
              releaseEnvironment: previousSnapshot.releaseEnvironment,
            },
          },
          before: target.after,
          actions: { service: 'reconcile' },
          async switchCurrent() {},
        },
      );
      expect(
        rollback.after.service?.releaseEnvironment?.DEVKIT_RELEASE_IDENTITY_FILE,
      ).toBe(oldIdentity);
      const live = JSON.parse(await readFile(statePath, 'utf8'));
      expect(live[0]?.pm2_env?.DEVKIT_RELEASE_IDENTITY_FILE).toBe(oldIdentity);
    } finally {
      Bun.env.PATH = originalPath;
      Bun.env.PM2_FIXTURE_STATE = originalState;
      Bun.env.PM2_FIXTURE_TRACE = originalTrace;
    }
  });

  test('defaults to disruptive and uses the canonical PM2 delete/start lifecycle', async () => {
    const root = await tempRoot('devkit-target-binding-');
    const binRoot = path.join(root, 'bin');
    const runtimeRoot = path.join(root, 'runtime');
    const stateRoot = path.join(runtimeRoot, 'state');
    const previousSha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const previousRoot = path.join(root, 'predecessor', previousSha);
    const targetRoot = path.join(runtimeRoot, 'releases', targetSha);
    const statePath = path.join(root, 'pm2-state.json');
    const tracePath = path.join(root, 'pm2-trace.log');
    const environmentFile = path.join(root, 'environment');
    await Promise.all([
      mkdir(binRoot, { recursive: true }),
      mkdir(previousRoot, { recursive: true }),
      mkdir(targetRoot, { recursive: true }),
      mkdir(path.join(stateRoot, 'logs'), { recursive: true }),
    ]);
    await Promise.all([
      writeFileExactMode(path.join(binRoot, 'pm2'), PM2_FIXTURE, { mode: 0o755 }),
      writeFile(path.join(previousRoot, 'service.js'), 'previous'),
      writeFile(path.join(targetRoot, 'service.js'), 'target'),
      writeFile(path.join(root, 'ecosystem.config.cjs'), 'module.exports = {};\n'),
      writeFile(environmentFile, 'FIXTURE=true\n', { mode: 0o600 }),
      writeFile(tracePath, ''),
      writeFile(
        statePath,
        JSON.stringify([
          {
            name: 'service',
            pid: 101,
            pm2_env: {
              status: 'online',
              restart_time: 0,
              pm_uptime: 1,
              pm_cwd: previousRoot,
              pm_exec_path: path.join(previousRoot, 'service.js'),
              pm_out_log_path: path.join(stateRoot, 'logs/out.log'),
              pm_err_log_path: path.join(stateRoot, 'logs/error.log'),
              pm_log_path: path.join(stateRoot, 'logs/combined.log'),
              env: {},
              exec_interpreter: 'node',
            },
          },
        ]),
      ),
    ]);
    const supervisor = createPm2Supervisor({
      initialAdoption: {
        processes: {
          service: {
            root: previousRoot,
            artifacts: ['service.js'],
            stateEnvironment: [],
          },
        },
      },
    });
    const project = defineReleaseProject({
      id: 'strategy-fixture',
      branch: 'main',
      sshHost: 'fixture',
      githubWorkflow: 'deploy.yml',
      repositoryRoot: path.join(root, 'repository.git'),
      runtimeRoot,
      environmentFile,
      environmentLink: '.env',
      verificationReportFile: 'runtime/verification.json',
      attemptReportFile: 'runtime/attempt.json',
      bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
      stateDirectories: ['logs', 'runtime'],
      retainedReleases: 2,
      lockWaitSeconds: 60,
      runtime: {
        id: 'fixture-runtime',
        inspect: async () => ({
          name: 'bun',
          version: Bun.version,
          lockfileSha256: '0'.repeat(64),
        }),
        assertCurrent: async () => ({
          name: 'bun',
          version: Bun.version,
          lockfileSha256: '0'.repeat(64),
        }),
      },
      processSupervisor: supervisor,
      commands: {
        gates: { executable: 'bun', args: ['--version'] },
        install: { executable: 'bun', args: ['--version'] },
        build: { executable: 'bun', args: ['--version'] },
      },
      candidate: { ttlSeconds: 60, identityFiles: ['bun.lock'] },
      runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
      processes: [
        {
          name: 'service',
          cwd: '.',
          executable: 'service.js',
          outputs: ['service.js'],
          stateRootEnv: [],
          logs: {
            out: 'logs/out.log',
            error: 'logs/error.log',
            combined: 'logs/combined.log',
          },
        },
      ],
      probes: [],
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'rollback',
          withDatabaseChanges: 'manual',
        },
      },
    });
    expect(project.processActivation.targetBindingStrategy).toBe('disruptive');
    const context = {
      project,
      sha: targetSha,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
    };
    await writeFile(
      path.join(previousRoot, '.release.json'),
      JSON.stringify({
        sha: previousSha,
        runtimeGenerations: {
          service: createRuntimeGeneration(
            { ...context, sha: previousSha, releaseRoot: previousRoot },
            'service',
          ),
        },
      }),
    );
    await writeFile(
      path.join(targetRoot, '.release.json'),
      JSON.stringify({
        sha: targetSha,
        runtimeGenerations: { service: createRuntimeGeneration(context, 'service') },
      }),
    );
    const originalPath = Bun.env.PATH;
    const originalState = Bun.env.PM2_FIXTURE_STATE;
    const originalTrace = Bun.env.PM2_FIXTURE_TRACE;
    Bun.env.PATH = `${binRoot}:${originalPath ?? ''}`;
    Bun.env.PM2_FIXTURE_STATE = statePath;
    Bun.env.PM2_FIXTURE_TRACE = tracePath;
    try {
      await writeFile(
        path.join(previousRoot, '.release.json'),
        JSON.stringify({
          sha: previousSha,
          runtimeGenerations: {
            service: createRuntimeGeneration(
              { ...context, sha: previousSha, releaseRoot: previousRoot },
              'service',
            ),
          },
        }),
      );
      const before = await supervisor.inspect(context);
      const bindings = {
        service: {
          sha: targetSha,
          releaseRoot: targetRoot,
          outputs: { 'service.js': 'c'.repeat(64) },
        },
      };
      const decisions = await supervisor.plan(context, {
        sameRelease: false,
        previouslyVerified: false,
        selectedProcesses: ['service'],
        bindings,
      });
      expect(decisions.service).toEqual({
        action: 'reconcile',
        reason: 'definition-drift',
      });
      await expect(
        supervisor.activate(context, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['service'],
          bindings,
          before,
          actions: { service: 'reconcile' },
          switchCurrent: async () => {},
        }),
      ).rejects.toThrow('cannot adopt unbound PM2 processes');
      expect(await readFile(tracePath, 'utf8')).toBe('');
      let switched = 0;
      const result = await supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: project.processActivation.targetBindingStrategy,
        selectedProcesses: ['service'],
        bindings,
        before,
        actions: { service: 'reconcile' },
        switchCurrent: async () => {
          switched += 1;
        },
      });
      expect(switched).toBe(1);
      expect(result.after.service?.releaseSha).toBe(targetSha);
      expect(result.after.service).toMatchObject({
        status: 'online',
        cwd: targetRoot,
        executable: path.join(targetRoot, 'service.js'),
        releaseRoot: targetRoot,
        definitionCanonical: true,
      });
      expect(result.handoff ?? null).toBeNull();
      expect(result.interruptionMs).toBeNumber();
      expect((await readFile(tracePath, 'utf8')).trim().split('\n')).toEqual([
        'delete:service',
        'start:service',
        'save',
      ]);
      expect(
        await supervisor.plan(context, {
          sameRelease: true,
          previouslyVerified: true,
          selectedProcesses: ['service'],
          bindings,
        }),
      ).toEqual({
        service: { action: 'skip', reason: 'verified-same-target' },
      });
      expect(
        await supervisor.plan(context, {
          sameRelease: true,
          previouslyVerified: false,
          selectedProcesses: ['service'],
          bindings,
        }),
      ).toEqual({
        service: { action: 'reload', reason: 'same-target-refresh' },
      });

      const targetSnapshot = result.after.service;
      if (!targetSnapshot) throw new Error('Target PM2 snapshot is missing');
      const reverseContext = {
        ...context,
        sha: previousSha,
        releaseRoot: previousRoot,
      };
      let route: 'previous' | 'candidate' | 'final' = 'previous';
      const runPm2 = async (...args: string[]) => {
        await requireProcess(['pm2', ...args], previousRoot, {
          environmentWith: {
            DEVKIT_RELEASE_SHA: previousSha,
            DEVKIT_RELEASE_ROOT: previousRoot,
            DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          },
        });
      };
      const zeroDowntimeSupervisor = createPm2Supervisor({
        targetBindingHandoff: createPm2TargetBindingHandoff({
          async startCandidate() {},
          async inspectCandidate() {
            return {
              service: {
                ...targetSnapshot,
                pid: 301,
                cwd: previousRoot,
                executable: path.join(previousRoot, 'service.js'),
                releaseSha: previousSha,
                releaseRoot: previousRoot,
              },
            };
          },
          async assertCandidateReady() {},
          async switchTrafficToCandidate() {
            route = 'candidate';
          },
          async observeTraffic() {
            return route;
          },
          async assertServing() {},
          async stopPrevious() {
            await runPm2('delete', 'service');
          },
          async restorePrevious() {},
          async inspectPrevious(context) {
            return context.activation.before;
          },
          async assertPreviousReady() {},
          async startFinal() {
            await writeFile(
              path.join(root, 'ecosystem.config.cjs'),
              JSON.stringify({
                apps: [
                  {
                    name: 'service',
                    script: path.join(previousRoot, 'service.js'),
                    cwd: previousRoot,
                    args: [],
                    interpreter: 'none',
                    ...PM2_LOG_WRITER_CONFIGURATION,
                  },
                ],
              }),
            );
            await runPm2(
              'start',
              path.join(root, 'ecosystem.config.cjs'),
              '--only',
              'service',
              '--update-env',
            );
          },
          async inspectFinal() {
            return zeroDowntimeSupervisor.inspect(reverseContext);
          },
          async assertFinalReady() {},
          async switchTrafficToFinal() {
            route = 'final';
          },
          async restoreTraffic() {
            route = 'previous';
          },
          async cleanupCandidate() {},
          async cleanupFinal() {
            await runPm2('delete', 'service');
          },
        }),
      });
      const reverseBindings = {
        service: {
          sha: previousSha,
          releaseRoot: previousRoot,
          outputs: { 'service.js': 'd'.repeat(64) },
        },
      };
      const reverseResult = await zeroDowntimeSupervisor.activate(reverseContext, {
        privateEnvironment: {},
        sameRelease: true,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['service'],
        bindings: reverseBindings,
        before: result.after,
        actions: { service: 'reconcile' },
        switchCurrent: async () => {},
      });
      expect(reverseResult.after.service).toMatchObject({
        releaseSha: previousSha,
        releaseRoot: previousRoot,
        definitionCanonical: true,
      });
      expect(reverseResult.after.service?.pid).not.toBe(301);
      await zeroDowntimeSupervisor.assertHealthy(reverseContext, {
        evidence: ProcessActivationEvidenceSchema.parse({
          schemaVersion: 1,
          planDigest: 'e'.repeat(64),
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['service'],
          actions: { service: 'reconcile' },
          decisions: {
            service: { action: 'reconcile', reason: 'target-binding-change' },
          },
          bindings: reverseBindings,
          before: result.after,
          after: reverseResult.after,
          operations: [],
          handoff: reverseResult.handoff,
          servingGeneration: 'target',
          interruptionMs: 0,
          activatedAt: new Date().toISOString(),
        }),
      });
    } finally {
      if (originalPath === undefined) delete Bun.env.PATH;
      else Bun.env.PATH = originalPath;
      if (originalState === undefined) delete Bun.env.PM2_FIXTURE_STATE;
      else Bun.env.PM2_FIXTURE_STATE = originalState;
      if (originalTrace === undefined) delete Bun.env.PM2_FIXTURE_TRACE;
      else Bun.env.PM2_FIXTURE_TRACE = originalTrace;
    }
  });
});
