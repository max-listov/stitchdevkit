import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mutateProcesses } from '../src/adapters/pm2-mutation.ts';
import { Pm2StopFailure, stopPm2Waves } from '../src/adapters/pm2-stop.ts';
import { Pm2StopRowSchema } from '../src/adapters/pm2-stop-instance.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import type { StopExitPolicy } from '../src/contract/stop-exit-policy.ts';
import type { ProcessStopEvidence } from '../src/process/process-activation-stop.ts';
import type { Pm2PredecessorReplacementRequest } from '../src/supervisor/pm2-predecessor-replacement-contract.ts';
import {
  installFakePm2,
  makeStopRow,
  newSha,
  oldSha,
  preparePm2Release,
  withFakePm2Env,
} from './fixtures/fake-pm2-activation.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const signalExitPolicy: StopExitPolicy = { kind: 'signal-exit-code', codes: [130, 143] };

async function createBarrierFixture(input: {
  webExpectedStatus: 'stopped' | 'errored' | 'online';
  webExpectedPid: number;
  webLiveStatus: 'stopped' | 'errored' | 'online';
  webLivePid: number;
  webStopExitPolicy?: StopExitPolicy;
}) {
  const fixture = await createReleaseFixture();
  const pm2Dir = await tempRoot('fake-pm2-barrier-');
  const pm2HomeDir = path.join(pm2Dir, 'pm2-home');
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  await mkdir(pm2HomeDir, { recursive: true, mode: 0o700 });
  const pm2LogFile = path.join(pm2HomeDir, 'pm2.log');
  await writeFile(pm2LogFile, '');

  const project = defineReleaseProject({
    ...fixture.project,
    processes: [
      {
        name: 'web',
        cwd: '.',
        executable: 'web.js',
        outputs: ['web.js'],
        interpreter: process.execPath,
        stateRootEnv: [],
        dependsOn: ['api'],
        ...(input.webStopExitPolicy ? { stopExitPolicy: input.webStopExitPolicy } : {}),
        logs: {
          out: 'logs/web-out.log',
          error: 'logs/web-error.log',
          combined: 'logs/web-combined.log',
        },
      },
      {
        name: 'api',
        cwd: '.',
        executable: 'api.js',
        outputs: ['api.js'],
        interpreter: process.execPath,
        stateRootEnv: [],
        logs: {
          out: 'logs/api-out.log',
          error: 'logs/api-error.log',
          combined: 'logs/api-combined.log',
        },
      },
    ],
  });
  const candidate = await preparePm2Release({
    project,
    baseOptions: fixture.options,
    sha: newSha,
    previousSha: oldSha,
    processNames: ['api', 'web'],
  });
  const expectedWeb = makeStopRow(
    candidate.context,
    'web',
    1,
    input.webExpectedPid,
    input.webExpectedStatus,
  );
  const expectedApi = makeStopRow(candidate.context, 'api', 2, 43, 'online');
  const liveWeb = Pm2StopRowSchema.parse({
    ...expectedWeb,
    pid: input.webLivePid,
    pm2_env: { ...expectedWeb.pm2_env, status: input.webLiveStatus },
  });
  const stateFile = path.join(pm2Dir, 'rows.json');
  const callsFile = path.join(pm2Dir, 'calls.jsonl');
  await writeFile(stateFile, JSON.stringify([liveWeb, expectedApi]));
  await installFakePm2(pm2Dir, { stateFile, callsFile, pm2LogFile });

  return {
    pm2Dir,
    pm2HomeDir,
    callsFile,
    project,
    context: candidate.context,
    bindings: candidate.bindings,
    expectedInstances: { web: expectedWeb, api: expectedApi },
  };
}

async function expectStopReadbackFailure(run: () => Promise<void>, processName = 'web') {
  let failure: unknown;
  try {
    await run();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Pm2StopFailure);
  if (!(failure instanceof Pm2StopFailure)) throw failure;
  expect(failure.code).toBe('stop-readback');
  expect(failure.processName).toBe(processName);
}

describe('already-stopped PM2 predecessor handling', () => {
  test('multi-process stop barrier marks already-stopped non-policy predecessor as already-stopped and deletes it cleanly', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'stopped',
      webExpectedPid: 0,
      webLiveStatus: 'stopped',
      webLivePid: 0,
    });
    const stopEvidence: ProcessStopEvidence[] = [];
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, () =>
      mutateProcesses({
        context: f.context,
        bindings: f.bindings,
        actions: { web: 'reconcile', api: 'reconcile' },
        registeredNames: new Set(['web', 'api']),
        privateEnvironment: {},
        stopProcesses: f.project.processes,
        stopEvidence,
        expectedInstances: f.expectedInstances,
      }),
    );
    expect(stopEvidence.find((entry) => entry.name === 'web')).toMatchObject({
      name: 'web',
      status: 'already-stopped',
      commandIssued: false,
      observedStopped: true,
      removed: true,
      pid: null,
      pmId: 1,
    });
    expect(stopEvidence.find((entry) => entry.name === 'api')).toMatchObject({
      name: 'api',
      status: 'clean',
      commandIssued: true,
      observedStopped: true,
      removed: true,
      exitCode: 0,
    });
    const issued = (await readFile(f.callsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(issued.filter((argv) => argv[0] === 'stop').map((argv) => argv[1])).toEqual([
      '2',
    ]);
    expect(issued.filter((argv) => argv[0] === 'delete').map((argv) => argv[1])).toEqual([
      '1',
      '2',
    ]);
  });

  test('negative control: errored predecessor with pid 0 fails closed even if live status turns stopped', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'errored',
      webExpectedPid: 0,
      webLiveStatus: 'errored',
      webLivePid: 0,
    });
    const stopEvidence: ProcessStopEvidence[] = [];
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, () =>
      expectStopReadbackFailure(() =>
        mutateProcesses({
          context: f.context,
          bindings: f.bindings,
          actions: { web: 'reconcile', api: 'reconcile' },
          registeredNames: new Set(['web', 'api']),
          privateEnvironment: {},
          stopProcesses: f.project.processes,
          stopEvidence,
          expectedInstances: f.expectedInstances,
        }).then(() => undefined),
      ),
    );
    expect(stopEvidence.find((entry) => entry.name === 'api')).toMatchObject({
      status: 'untouched',
      commandIssued: false,
    });

    const transitioned = await createBarrierFixture({
      webExpectedStatus: 'errored',
      webExpectedPid: 0,
      webLiveStatus: 'stopped',
      webLivePid: 0,
    });
    await withFakePm2Env(transitioned.pm2Dir, transitioned.pm2HomeDir, () =>
      expectStopReadbackFailure(() =>
        stopPm2Waves({
          context: transitioned.context,
          waves: [['web'], ['api']],
          environment: { PATH: transitioned.pm2Dir, PM2_HOME: transitioned.pm2HomeDir },
          evidence: [],
          expectedInstances: transitioned.expectedInstances,
          alreadyStopped: new Set(['web']),
        }),
      ),
    );
  });

  test('negative control: online predecessor that crashed before its stop wave fails closed with stop-readback', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'online',
      webExpectedPid: 42,
      webLiveStatus: 'stopped',
      webLivePid: 0,
    });
    const stopEvidence: ProcessStopEvidence[] = [];
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, () =>
      expectStopReadbackFailure(() =>
        mutateProcesses({
          context: f.context,
          bindings: f.bindings,
          actions: { web: 'reconcile', api: 'reconcile' },
          registeredNames: new Set(['web', 'api']),
          privateEnvironment: {},
          stopProcesses: f.project.processes,
          stopEvidence,
          expectedInstances: f.expectedInstances,
        }).then(() => undefined),
      ),
    );
    expect(stopEvidence.find((entry) => entry.name === 'api')).toMatchObject({
      status: 'untouched',
      commandIssued: false,
    });
  });

  test('negative control: predecessor with stopPolicies[name] fails closed in both mutateProcesses and stopPm2Waves', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'stopped',
      webExpectedPid: 0,
      webLiveStatus: 'stopped',
      webLivePid: 0,
    });
    const stopPolicies: Record<string, ProcessStopEvidence['policy']> = {
      web: {
        source: 'generation',
        generationDigest: 'a'.repeat(64),
        contract: signalExitPolicy,
      },
    };
    const stopEvidence: ProcessStopEvidence[] = [];
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, async () => {
      await expectStopReadbackFailure(() =>
        mutateProcesses({
          context: f.context,
          bindings: f.bindings,
          actions: { web: 'reconcile', api: 'reconcile' },
          registeredNames: new Set(['web', 'api']),
          privateEnvironment: {},
          stopProcesses: f.project.processes,
          stopEvidence,
          expectedInstances: f.expectedInstances,
          stopPolicies,
        }).then(() => undefined),
      );
      await expectStopReadbackFailure(() =>
        stopPm2Waves({
          context: f.context,
          waves: [['web'], ['api']],
          environment: { PATH: f.pm2Dir, PM2_HOME: f.pm2HomeDir },
          evidence: [],
          expectedInstances: f.expectedInstances,
          policies: stopPolicies,
          alreadyStopped: new Set(['web']),
        }),
      );
    });
    expect(stopEvidence.find((entry) => entry.name === 'api')).toMatchObject({
      status: 'untouched',
      commandIssued: false,
    });
  });

  test('negative control: candidate with stopExitPolicy in stopProcesses fails closed even without stopPolicies', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'stopped',
      webExpectedPid: 0,
      webLiveStatus: 'stopped',
      webLivePid: 0,
      webStopExitPolicy: signalExitPolicy,
    });
    const stopEvidence: ProcessStopEvidence[] = [];
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, () =>
      expectStopReadbackFailure(() =>
        mutateProcesses({
          context: f.context,
          bindings: f.bindings,
          actions: { web: 'reconcile', api: 'reconcile' },
          registeredNames: new Set(['web', 'api']),
          privateEnvironment: {},
          stopProcesses: f.project.processes,
          stopEvidence,
          expectedInstances: f.expectedInstances,
        }).then(() => undefined),
      ),
    );
    expect(stopEvidence.find((entry) => entry.name === 'api')).toMatchObject({
      status: 'untouched',
      commandIssued: false,
    });
  });

  test('negative control: stopPm2Waves refuses already-stopped when replacements[name] is set', async () => {
    const f = await createBarrierFixture({
      webExpectedStatus: 'stopped',
      webExpectedPid: 0,
      webLiveStatus: 'stopped',
      webLivePid: 0,
    });
    const replacement: Pm2PredecessorReplacementRequest = {
      candidateSha: newSha,
      processName: 'web',
      sha: oldSha,
      generationDigest: 'b'.repeat(64),
      pid: 42,
      instance: {
        platform: 'linux',
        namespace: 'pid-ns-1',
        startId: '100',
        bootId: 'boot-1',
      },
      instanceDigest: 'c'.repeat(64),
      acceptsDisruptiveInterruption: true,
      reason: 'defense-in-depth control',
    };
    await withFakePm2Env(f.pm2Dir, f.pm2HomeDir, () =>
      expectStopReadbackFailure(() =>
        stopPm2Waves({
          context: f.context,
          waves: [['web'], ['api']],
          environment: { PATH: f.pm2Dir, PM2_HOME: f.pm2HomeDir },
          evidence: [],
          expectedInstances: f.expectedInstances,
          replacements: { web: replacement },
          alreadyStopped: new Set(['web']),
        }),
      ),
    );
  });
});
