import { expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import { until } from '../../../../../test/fixtures/until.ts';
import { canonicalDigest } from '../../../src/index.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import { Pm2PredecessorMaintenanceReceiptSchema } from '../../src/adapters/pm2-predecessor-maintenance-contract.ts';
import { maintenanceReceiptPath } from '../../src/adapters/pm2-predecessor-maintenance-state.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { RehearsalReceiptSchema } from '../../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { writeRehearsalReceipt } from '../../src/engine/rehearsal-receipt.ts';
import { runRelease } from '../../src/engine/release.ts';
import {
  capturePm2PredecessorMaintenance,
  inspectPm2PredecessorMaintenance,
  runPm2PredecessorMaintenance,
} from '../../src/pm2-predecessor-maintenance.ts';
import { ProcessActivationEvidenceSchema } from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import { assertPm2DaemonApart } from './pm2-daemon-in-own-scope.ts';

const manager = Bun.env.PM2_HOME;
if (
  !manager ||
  !path.isAbsolute(manager) ||
  !path.basename(manager).startsWith('pm2-predecessor-maintenance-')
)
  throw new Error('This native fixture requires its private PM2_HOME');
const name = 'fixture-api';
const oldSha = 'a'.repeat(40);
async function pm2(args: string[]) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
}

async function fixture(
  oldTimeoutMs?: number,
  targetTimeoutMs = 3000,
  dependencyPair = false,
) {
  const names = dependencyPair ? ['provider', 'dependent'] : [name];
  const selected = [...names].sort();
  const f = await createReleaseFixture();
  const supervisor = createPm2Supervisor();
  const layout = createReleaseLayout(f.options);
  const stateRoot = layout.stateRoot;
  const marker = path.join(stateRoot, 'events.jsonl');
  const control = path.join(stateRoot, 'control');
  const ready = path.join(stateRoot, 'ready');
  const worker = `const fs=require('node:fs');
const event=(kind)=>fs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({kind,pid:process.pid,sha:process.env.DEVKIT_RELEASE_SHA,at:Date.now()})+'\\n');
process.on('SIGINT',()=>{event('signal');const mode=fs.existsSync(${JSON.stringify(control)})?fs.readFileSync(${JSON.stringify(control)},'utf8'):'';if(mode==='ignore')return;if(mode==='exit7'){process.exit(7);return;}setTimeout(()=>{event('drained');process.exit(0);},2000);});
event('ready');fs.writeFileSync(${JSON.stringify(ready)}+'-'+process.pid,String(process.pid));setInterval(()=>{},1000);`;
  await writeFile(
    path.join(f.publisherRoot, 'scripts/build.ts'),
    `await Bun.write('build-output',${JSON.stringify(worker)});`,
  );
  await git(f.publisherRoot, 'add', 'scripts/build.ts');
  await git(f.publisherRoot, 'commit', '-m', 'build native maintenance fixture');
  await git(f.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  const baseProcess = f.project.processes[0];
  const basePlan = f.options.plan;
  if (!baseProcess || !basePlan) throw new Error('Native fixture declaration missing');
  const targetProject = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor,
    buildCaches: [],
    processes: names.map((processName) => ({
      ...baseProcess,
      name: processName,
      ...(dependencyPair && processName === 'dependent'
        ? { dependsOn: ['provider'] }
        : {}),
      ...(dependencyPair
        ? {
            logs: {
              out: `logs/${processName}-out.log`,
              error: `logs/${processName}-error.log`,
              combined: `logs/${processName}-combined.log`,
            },
          }
        : {}),
      interpreter: process.execPath,
      stopTimeoutMs: targetTimeoutMs,
    })),
  });
  const rehearsal = ReleaseOptionsSchema.parse({
    ...f.options,
    project: targetProject,
    sha,
    command: 'rehearse',
    processMode: 'supervisor',
    plan: {
      ...basePlan,
      processes: selected,
      processOutputs: Object.fromEntries(
        names.map((processName) => [processName, ['build-output']]),
      ),
    },
  });
  await runRelease(rehearsal);
  const targetLayout = createReleaseLayout(rehearsal);
  const sealed = RehearsalReceiptSchema.parse(
    await Bun.file(targetLayout.rehearsalReceiptPath).json(),
  );
  const oldRoot = path.join(f.runtimeRoot, 'releases', oldSha);
  await mkdir(oldRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await writeFile(path.join(oldRoot, 'build-output'), worker);
  const oldProject = defineReleaseProject({
    ...targetProject,
    processes: targetProject.processes.map(({ stopTimeoutMs: _timeout, ...one }) => ({
      ...one,
      ...(oldTimeoutMs === undefined ? {} : { stopTimeoutMs: oldTimeoutMs }),
    })),
  });
  const old: ReleaseProcessContext = {
    project: oldProject,
    sha: oldSha,
    releaseRoot: oldRoot,
    stateRoot,
    currentLink: targetLayout.currentLink,
  };
  await pm2(['ping']);
  const initial = await supervisor.activate(old, {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    selectedProcesses: selected,
    targetBindingStrategy: 'disruptive',
    before: {},
    bindings: Object.fromEntries(
      names.map((processName) => [
        processName,
        { sha: oldSha, releaseRoot: oldRoot, outputs: {} },
      ]),
    ),
    actions: Object.fromEntries(names.map((processName) => [processName, 'reconcile'])),
    async switchCurrent() {
      await symlink(oldRoot, old.currentLink);
    },
  });
  const bindings = Object.fromEntries(
    await Promise.all(
      names.map(async (processName): Promise<[string, ReleaseProcessBinding]> => {
        const snapshot = initial.after[processName];
        if (!snapshot?.runtimeGeneration)
          throw new Error(`Old generation missing: ${processName}`);
        await until(
          async () => {
            const file = `${ready}-${snapshot.pid}`;
            return (
              (await Bun.file(file).exists()) &&
              Number(await readFile(file, 'utf8')) === snapshot.pid
            );
          },
          5000,
          `old worker not ready: ${processName}`,
        );
        return [
          processName,
          {
            sha: oldSha,
            releaseRoot: oldRoot,
            runtimeGeneration: snapshot.runtimeGeneration,
            releaseEnvironment: snapshot.releaseEnvironment,
            outputs: await hashOutputTrees(oldRoot, ['build-output'], {
              runtimeStatePaths: [],
            }),
          },
        ];
      }),
    ),
  );
  const metadata = {
    sha: oldSha,
    subject: 'native maintenance predecessor',
    runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
    runtimeGenerations: Object.fromEntries(
      Object.entries(bindings).map(([processName, binding]) => [
        processName,
        binding.runtimeGeneration,
      ]),
    ),
    preparedAt: new Date().toISOString(),
    previousSha: null,
    activatedAt: null,
    logOffsets: null,
    preflightProbes: {},
    gateEvidence: { mode: 'executed', reason: 'native fixture', gates: [] },
    processActivation: ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: canonicalDigest(rehearsal.plan),
      selectedProcesses: selected,
      bindings,
      actions: initial.actions,
      before: {},
      after: initial.after,
      operations: initial.operations,
      activatedAt: new Date().toISOString(),
    }),
  };
  // The native supervisor has already authenticated this exact boot; retained bytes are the recovery source.
  await writeFile(path.join(oldRoot, '.release.json'), JSON.stringify(metadata));
  const receipt = await writeRehearsalReceipt(rehearsal, {
    requirements: sealed.requirements,
    preactivationProbes: sealed.preactivationProbes,
    probeAttempts: sealed.probeAttempts,
    probeAttemptEvidence: sealed.probeAttemptEvidence,
    migrationFingerprint: sealed.migrationFingerprint,
    databaseTransition: sealed.databaseTransition,
  });
  const options = ReleaseOptionsSchema.parse({
    ...rehearsal,
    command: 'deploy',
    candidateDigest: receipt.candidateDigest,
  });
  const capture = () =>
    capturePm2PredecessorMaintenance({
      options,
      processes: names,
      acceptsDisruptiveInterruption: true,
      reason: 'native first transition',
    });
  const live = async (processName = name) => {
    const row = (await readApps(targetProject)).find((one) => one.name === processName);
    if (!row) throw new Error('row missing');
    return row;
  };
  return { options, old, supervisor, marker, control, ready, capture, live, names };
}

/* The runner started the daemon beside this test's cgroup (`pm2-daemon-in-own-scope.ts`). */
test('the PM2 daemon does not share the cgroup of the test that maintains it', async () => {
  await assertPm2DaemonApart(manager);
});

test('native maintenance is fenced, idempotent and leaves the candidate unstarted on failure', async () => {
  const f = await fixture();
  try {
    const before = await f.live();
    expect(before.pm2_env.kill_timeout).toBeUndefined();
    const request = await f.capture();
    expect(request.scope.logFile).toEndWith('/owner-selected-daemon.log');
    const wrongCandidate = { ...f.options, candidateDigest: '0'.repeat(64) };
    await expect(
      runPm2PredecessorMaintenance({ options: wrongCandidate, request }),
    ).rejects.toThrow('candidate-identity-mismatch');
    await expect(
      runPm2PredecessorMaintenance({
        options: f.options,
        request: {
          ...request,
          scope: { ...request.scope, daemonPid: request.scope.daemonPid + 1 },
        },
      }),
    ).rejects.toThrow('scope-changed');
    await expect(
      runPm2PredecessorMaintenance({
        options: f.options,
        request: {
          ...request,
          processes: request.processes.map((one) => ({ ...one, pid: one.pid + 1 })),
        },
      }),
    ).rejects.toThrow('instance-changed');
    const first = request.processes[0];
    if (!first) throw new Error('Captured selection empty');
    await expect(
      runPm2PredecessorMaintenance({
        options: f.options,
        request: {
          ...request,
          processes: [...request.processes, { ...first, name: 'unknown-selected' }],
        },
      }),
    ).rejects.toThrow('predecessor-unproven');
    expect((await f.live()).pid).toBe(before.pid);
    const receipt = await runPm2PredecessorMaintenance({ options: f.options, request });
    expect(receipt.status).toBe('completed');
    expect(receipt.processes[0]?.exit).toEqual({ code: 0, signal: 'SIGINT' });
    const after = await f.live();
    expect(after.pid).not.toBe(before.pid);
    expect(after.pm2_env.kill_timeout).toBe(3000);
    expect(after.pm2_env.DEVKIT_RELEASE_SHA).toBe(oldSha);
    const events = (await readFile(f.marker, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const signal = events.find(
      (event) => event.kind === 'signal' && event.pid === before.pid,
    );
    const drained = events.find(
      (event) => event.kind === 'drained' && event.pid === before.pid,
    );
    expect(drained.at - signal.at).toBeGreaterThan(1600);
    expect(events.some((event) => event.sha === f.options.sha)).toBe(false);
    await runPm2PredecessorMaintenance({ options: f.options, request });
    expect((await f.live()).pid).toBe(after.pid);
    expect(
      (await inspectPm2PredecessorMaintenance({ options: f.options, request })).status,
    ).toBe('completed');
    // Final readback/cleanup may fail after every row has already restarted.
    const file = maintenanceReceiptPath(f.options, request.id);
    const completedReceipt = await readFile(file, 'utf8');
    const manual = Pm2PredecessorMaintenanceReceiptSchema.parse(
      JSON.parse(completedReceipt),
    );
    manual.status = 'manual-required';
    manual.failure = 'Final readback unavailable after completed row';
    await writeFile(file, JSON.stringify(manual));
    expect(
      (await inspectPm2PredecessorMaintenance({ options: f.options, request })).status,
    ).toBe('manual-required');
    await writeFile(file, completedReceipt);
    const failed = await f.capture();
    await writeFile(f.control, 'ignore');
    await expect(
      runPm2PredecessorMaintenance({ options: f.options, request: failed }),
    ).rejects.toThrow('pm2-maintenance-failed');
    const recovery = await inspectPm2PredecessorMaintenance({
      options: f.options,
      request: failed,
    });
    expect(recovery.status).toBe('manual-required');
    expect(recovery.receipt?.processes[0]?.exit?.signal).toBe('SIGKILL');
    const untouched = (await f.live()).pid;
    await expect(
      runPm2PredecessorMaintenance({ options: f.options, request: failed }),
    ).rejects.toThrow('manual-recovery-required');
    expect((await f.live()).pid).toBe(untouched);
    const persisted = Pm2PredecessorMaintenanceReceiptSchema.parse(
      await Bun.file(maintenanceReceiptPath(f.options, failed.id)).json(),
    );
    expect(persisted.status).toBe('manual-required');
    const finalEvents = (await readFile(f.marker, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(finalEvents.some((event) => event.sha === f.options.sha)).toBe(false);
    console.log('NATIVE_PM2_PREDECESSOR_MAINTENANCE_VERIFIED');
  } finally {
    await writeFile(f.control, 'exit7');
    await pm2(['delete', name]);
  }
}, 65000);

test('larger maintenance stop window stays canonical and ordinary deploy admits it', async () => {
  const f = await fixture(1000, 120000);
  try {
    const before = await f.live();
    expect(before.pm2_env.kill_timeout).toBe(1000);
    const request = await f.capture();
    expect(request.scope.logFile).toEndWith('/owner-selected-daemon.log');
    expect(request.processes[0]?.requiredTimeoutMs).toBe(120000);
    await runPm2PredecessorMaintenance({ options: f.options, request });
    const observed = await f.supervisor.inspect(f.old);
    expect(observed[name]?.definitionCanonical).toBe(true);
    expect((await f.live()).pm2_env.kill_timeout).toBe(120000);
    await runRelease({ ...f.options, expectedCurrent: oldSha });
    expect((await f.live()).pm2_env.DEVKIT_RELEASE_SHA).toBe(f.options.sha);
    expect((await f.live()).pid).not.toBe(before.pid);
    console.log('NATIVE_PM2_LARGER_WINDOW_DEPLOY_VERIFIED');
  } finally {
    await writeFile(f.control, 'exit7');
    await pm2(['delete', name]);
  }
}, 65000);

const NativeEventSchema = z.strictObject({
  kind: z.enum(['ready', 'signal', 'drained']),
  pid: z.number().int().positive(),
  sha: z.string(),
  at: z.number().int().positive(),
});

test('native dependency stop order follows the graph despite reversed request selection', async () => {
  const f = await fixture(undefined, 3000, true);
  try {
    const provider = await f.live('provider');
    const dependent = await f.live('dependent');
    const request = await f.capture();
    expect(request.processes.map((one) => one.name)).toEqual(['provider', 'dependent']);
    const receipt = await runPm2PredecessorMaintenance({ options: f.options, request });
    expect(receipt.status).toBe('completed');
    const events = (await readFile(f.marker, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => NativeEventSchema.parse(JSON.parse(line)));
    const event = (pid: number, kind: z.infer<typeof NativeEventSchema>['kind']) => {
      const observed = events.find((one) => one.pid === pid && one.kind === kind);
      if (!observed) throw new Error(`Missing ${kind} for captured predecessor ${pid}`);
      return observed;
    };
    const dependentSignal = event(dependent.pid, 'signal');
    const dependentDrain = event(dependent.pid, 'drained');
    const providerSignal = event(provider.pid, 'signal');
    const providerDrain = event(provider.pid, 'drained');
    expect(dependentDrain.at - dependentSignal.at).toBeGreaterThan(1600);
    expect(providerDrain.at - providerSignal.at).toBeGreaterThan(1600);
    expect(providerSignal.at).toBeGreaterThanOrEqual(dependentDrain.at);
    expect(
      events
        .filter(
          (one) =>
            one.kind === 'signal' && [provider.pid, dependent.pid].includes(one.pid),
        )
        .map((one) => one.pid),
    ).toEqual([dependent.pid, provider.pid]);
    expect(events.some((one) => one.sha === f.options.sha)).toBe(false);
    for (const before of [provider, dependent]) {
      const after = await f.live(before.name);
      expect(after.pid).not.toBe(before.pid);
      expect(after.pm2_env.DEVKIT_RELEASE_SHA).toBe(oldSha);
      expect(after.pm2_env.kill_timeout).toBe(3000);
      expect(receipt.processes.find((one) => one.name === before.name)).toMatchObject({
        status: 'restarted',
        exit: { code: 0, signal: 'SIGINT' },
      });
    }
    console.log('NATIVE_PM2_DEPENDENCY_MAINTENANCE_VERIFIED');
  } finally {
    await writeFile(f.control, 'exit7');
    await pm2(['delete', ...f.names]);
  }
}, 65000);
