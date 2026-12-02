import { expect, test } from 'bun:test';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { until } from '../../../../../test/fixtures/until.ts';
import {
  createPm2Supervisor,
  restoreStoppedPm2Predecessors,
} from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import type { PredecessorStopPolicyAdoption } from '../../src/contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
} from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import { buildNextPm2App, declaredNext, installedNext } from './next-pm2-app.ts';
import { validateSerialPredecessorRecovery } from './pm2-serial-recovery.ts';

const signal = Bun.env.PM2_KILL_SIGNAL === 'SIGTERM' ? 'SIGTERM' : 'SIGINT';
const signalCode = signal === 'SIGTERM' ? 143 : 130;
async function text(file: string) {
  return readFile(file, 'utf8').catch(() => null);
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

test(`real Next ${declaredNext} drains HTTP and adopts the exact predecessor on ${signal}`, async () => {
  expect(installedNext).toBe(declaredNext);
  await runStageCommand({
    command: 'pm2',
    args: ['ping'],
    cwd: process.cwd(),
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
  const f = await createReleaseFixture();
  const oldRoot = path.join(f.runtimeRoot, 'releases', f.sha);
  const newSha = 'b'.repeat(40);
  const newRoot = path.join(f.runtimeRoot, 'releases', newSha);
  const stateRoot = path.join(f.runtimeRoot, 'state');
  const file = (name: string) => path.join(stateRoot, name);
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await mkdir(oldRoot, { recursive: true });
  const portHolder = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('reserved'),
  });
  const webPort = portHolder.port;
  portHolder.stop(true);
  if (webPort === undefined) throw new Error('Test port unavailable');
  await buildNextPm2App(path.join(oldRoot, 'web'));
  await writeFile(
    path.join(oldRoot, 'backend.js'),
    `
const fs=require('node:fs');
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response(process.env.DEVKIT_RELEASE_SHA)});
process.on('${signal}',()=>{fs.writeFileSync(${JSON.stringify(file('api-stopped'))},'stopped');server.stop(true);process.exit(0);});
`,
  );
  await writeFile(
    path.join(oldRoot, 'worker.js'),
    `
process.on('${signal}',()=>process.exit(0));
setInterval(()=>{},1000);
`,
  );
  const names = ['backend', 'web', 'worker'];
  const actions = {
    backend: 'reconcile',
    web: 'reconcile',
    worker: 'reconcile',
  } satisfies Record<string, 'reconcile'>;
  const supervisor = createPm2Supervisor();
  const project = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor,
    processes: names.map((name) => ({
      name,
      cwd: '.',
      executable: name === 'web' ? 'web/start.js' : `${name}.js`,
      interpreter: process.execPath,
      outputs: [name === 'web' ? 'web' : `${name}.js`],
      stateRootEnv: [],
      ...(name === 'web'
        ? {
            args: [String(webPort)],
            runtimeStatePaths: ['web/.next/cache', 'web/.next/server/route-cache'],
            dependsOn: ['backend'],
          }
        : name === 'worker'
          ? { dependsOn: ['backend'] }
          : {}),
      stopTimeoutMs: 6000,
      logs: {
        out: `logs/${name}-out`,
        error: `logs/${name}-err`,
        combined: `logs/${name}-combined`,
      },
    })),
  });
  const context: ReleaseProcessContext = {
    project,
    sha: f.sha,
    releaseRoot: oldRoot,
    stateRoot,
    currentLink: path.join(f.runtimeRoot, 'current'),
  };
  const initial = await supervisor.activate(context, {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    selectedProcesses: names,
    targetBindingStrategy: 'disruptive',
    bindings: Object.fromEntries(
      names.map((name) => [name, { sha: f.sha, releaseRoot: oldRoot, outputs: {} }]),
    ),
    actions,
    before: {},
    async switchCurrent() {
      await symlink(oldRoot, context.currentLink);
    },
  });
  const bindings: Record<string, ReleaseProcessBinding> = {};
  for (const name of names) {
    const snapshot = initial.after[name];
    if (!snapshot?.runtimeGeneration)
      throw new Error(`Missing native generation: ${name}`);
    bindings[name] = {
      sha: f.sha,
      releaseRoot: oldRoot,
      runtimeGeneration: snapshot.runtimeGeneration,
      releaseEnvironment: snapshot.releaseEnvironment,
      outputs: await hashOutputTrees(
        oldRoot,
        snapshot.runtimeGeneration.process.outputs,
        { runtimeStatePaths: snapshot.runtimeGeneration.process.runtimeStatePaths },
      ),
    };
  }
  await writeFile(
    path.join(oldRoot, '.release.json'),
    JSON.stringify({
      sha: f.sha,
      runtimeGenerations: Object.fromEntries(
        names.map((name) => [name, bindings[name]?.runtimeGeneration]),
      ),
      processActivation: { bindings },
    }),
  );
  const savedMetadata = await readFile(path.join(oldRoot, '.release.json'), 'utf8');
  const origin = `http://127.0.0.1:${webPort}`;
  await until(
    async () => {
      try {
        return (await fetch(`${origin}/api/identity`)).ok;
      } catch {
        return false;
      }
    },
    15000,
    'Next did not become ready',
  );
  await cp(oldRoot, newRoot, { recursive: true, verbatimSymlinks: true });
  await rm(path.join(newRoot, '.release.json'));
  const candidateProject = defineReleaseProject({
    ...project,
    processes: project.processes.map((p) =>
      p.name === 'web'
        ? { ...p, stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] } }
        : p,
    ),
  });
  const candidateContext = {
    ...context,
    project: candidateProject,
    sha: newSha,
    releaseRoot: newRoot,
  };
  const candidateBindings = Object.fromEntries(
    names.map((name) => [name, { sha: newSha, releaseRoot: newRoot, outputs: {} }]),
  );
  let before = await supervisor.inspect(context);
  let refused: ProcessActivationFailure | undefined;
  try {
    await supervisor.activate(candidateContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: names,
      targetBindingStrategy: 'disruptive',
      bindings: candidateBindings,
      actions,
      before,
      async switchCurrent() {
        throw new Error('Refused candidate switched current');
      },
    });
  } catch (error) {
    if (!(error instanceof ProcessActivationFailure)) throw error;
    refused = error;
  }
  if (!refused) throw new Error('The new policy incorrectly admitted the old generation');
  expect(refused.result.progress?.candidateStart).toBe('not-attempted');
  const webStop = refused.result.operations
    ?.flatMap((op) => op.stops ?? [])
    .find((stop) => stop.name === 'web');
  expect(webStop?.exitCode).toBe(signalCode);
  expect(webStop?.refusal).toBe('unclean-exit');
  expect(await text(file('api-stopped'))).toBeNull();
  expect(refused.result.after.backend?.pid).toBe(before.backend?.pid);
  const evidence = ProcessActivationEvidenceSchema.parse({
    schemaVersion: 1,
    planDigest: canonicalDigest({}),
    targetBindingStrategy: 'disruptive',
    selectedProcesses: names,
    actions,
    decisions: Object.fromEntries(
      names.map((name) => [
        name,
        { action: 'reconcile', reason: 'target-binding-change' },
      ]),
    ),
    bindings,
    predecessorBindings: bindings,
    before,
    after: refused.result.after,
    operations: refused.result.operations ?? [],
    progress: refused.result.progress,
    activatedAt: new Date().toISOString(),
    interruptionMs: null,
  });
  const restored = await restoreStoppedPm2Predecessors({
    context: candidateContext,
    evidence,
  });
  expect(restored.restoredProcesses).toEqual(['web', 'worker']);
  expect(restored.after.backend?.pid).toBe(before.backend?.pid);
  expect(await (await fetch(`${origin}/api/identity`)).json()).toMatchObject({
    sha: f.sha,
  });
  await validateSerialPredecessorRecovery({
    context,
    candidateContext,
    candidateBindings,
    actions,
    names,
    evidence,
    savedMetadata,
    oldRoot,
    origin,
    oldSha: f.sha,
    supervisor,
  });
  before = await supervisor.inspect(context);
  const generation = before.web?.runtimeGeneration;
  if (!generation) throw new Error('Missing restored predecessor generation');
  const adoption: PredecessorStopPolicyAdoption = {
    processName: 'web',
    sha: f.sha,
    generationDigest: generation.digest,
    policy: { kind: 'signal-exit-code', codes: [130, 143] },
  };
  const projectWith = (changes: Partial<typeof adoption>) =>
    defineReleaseProject({
      ...candidateProject,
      processActivation: {
        ...candidateProject.processActivation,
        predecessorStopPolicyAdoptions: [{ ...adoption, ...changes }],
      },
    });
  const expectRefusal = async (project: typeof candidateProject, reason: string) => {
    try {
      await supervisor.activate(
        { ...candidateContext, project },
        {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          selectedProcesses: names,
          targetBindingStrategy: 'disruptive',
          bindings: candidateBindings,
          actions,
          before,
          async switchCurrent() {
            throw new Error('Refused policy switched current');
          },
        },
      );
      throw new Error('Policy negative control accepted');
    } catch (error) {
      if (!(error instanceof ProcessActivationFailure)) throw error;
      expect(error.cause).toBeInstanceOf(Error);
      if (!(error.cause instanceof Error)) throw error.cause;
      expect(error.cause.message).toContain(reason);
      expect(error.result.progress?.predecessorStop).toBe('not-attempted');
      expect(error.result.progress?.candidateStart).toBe('not-attempted');
      if (reason === 'pm2-predecessor-stop-timeout-instance-unproven') {
        expect(error.result.interruptionMs).toBeUndefined();
        const timeout = error.result.operations
          ?.flatMap((operation) => operation.predecessorStopTimeouts ?? [])
          .find((record) => record.name === 'web');
        expect(timeout).toMatchObject({
          verdict: 'refused',
          commandIssued: false,
          refusal: reason,
          effectiveTimeoutMs: 6000,
          requiredTimeoutMs: 6000,
        });
        expect(error.cause.cause).toBeInstanceOf(Error);
        if (!(error.cause.cause instanceof Error)) throw error.cause.cause;
        expect(error.cause.cause.message).toStartWith(
          'pm2-predecessor-binding-unproven: web; ',
        );
      } else {
        expect(error.result.interruptionMs).toBeNull();
      }
    }
    const after = await supervisor.inspect(context);
    for (const name of names) {
      const previous = before[name];
      const current = after[name];
      if (!previous || !current) throw new Error(`Missing preserved process: ${name}`);
      expect(current.pid).toBe(previous.pid);
      expect(current.restartCount).toBe(previous.restartCount);
      expect(current.status).toBe('online');
    }
  };
  for (const changes of [{ sha: 'f'.repeat(40) }, { generationDigest: 'f'.repeat(64) }]) {
    await expectRefusal(projectWith(changes), 'pm2-stop-policy-adoption-mismatch');
  }
  const originalLauncher = await readFile(path.join(oldRoot, 'web/start.js'), 'utf8');
  await writeFile(
    path.join(oldRoot, 'web/start.js'),
    `${originalLauncher}\n// altered immutable bytes\n`,
  );
  await expectRefusal(projectWith({}), 'pm2-predecessor-stop-timeout-instance-unproven');
  await writeFile(path.join(oldRoot, 'web/start.js'), originalLauncher);
  expect((await supervisor.inspect(context)).web?.pid).toBe(before.web?.pid);
  const childPid = Number(await text(file(`next-child-${f.sha}`)));
  await rm(file(`next-signal-${f.sha}`));
  const request = fetch(`${origin}/api/slow`, {
    headers: { connection: 'close' },
  }).then(async (response) => ({
    status: response.status,
    body: await response.json(),
  }));
  await until(
    async () => (await text(file(`request-started-${f.sha}`))) !== null,
    5000,
    'HTTP request not active',
  );
  const activation = supervisor.activate(
    { ...candidateContext, project: projectWith({}) },
    {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: names,
      targetBindingStrategy: 'disruptive',
      bindings: candidateBindings,
      actions,
      before,
      async switchCurrent() {},
    },
  );
  await until(
    async () => (await text(file(`next-signal-${f.sha}`))) === signal,
    10000,
    'Next did not receive daemon stop signal',
  );
  await writeFile(file(`release-request-${f.sha}`), 'release');
  expect(await request).toMatchObject({
    status: 200,
    body: { sha: f.sha, drained: true },
  });
  const result = await activation;
  const stop = result.operations
    ?.flatMap((op) => op.stops ?? [])
    .find((s) => s.name === 'web');
  expect(stop).toMatchObject({
    status: 'clean',
    exitCode: signalCode,
    journalExitCode: signalCode,
    observedStopped: true,
    policy: { source: 'predecessor-adoption', generationDigest: generation.digest },
  });
  expect(alive(childPid)).toBeFalse();
  const previousPid = before.web?.pid;
  if (!previousPid) throw new Error('Missing previous PM2 PID');
  expect(alive(previousPid)).toBeFalse();
  await until(
    async () => {
      try {
        const r = await (await fetch(`${origin}/api/identity`)).json();
        return r.sha === newSha;
      } catch {
        return false;
      }
    },
    15000,
    'Candidate Next listener not ready',
  );
  expect(await readFile(path.join(oldRoot, '.release.json'), 'utf8')).toBe(savedMetadata);
  console.log(
    JSON.stringify({
      realNext: installedNext,
      signal,
      exitCode: signalCode,
      httpDrain: 200,
      predecessorRestored: true,
      immutableMetadataUnchanged: true,
      oldPidsGone: true,
    }),
  );
}, 120000);
