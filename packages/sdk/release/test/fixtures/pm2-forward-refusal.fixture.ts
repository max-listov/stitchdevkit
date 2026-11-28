import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import {
  createPm2Supervisor,
  Pm2StopFailure,
  restoreStoppedPm2Predecessors,
} from '../../src/adapters/index.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
} from '../../src/process/process-activation.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';

const ReadySchema = z.strictObject({ pid: z.number().int().positive(), sha: z.string() });
const manager = Bun.env.PM2_HOME;
if (
  !manager ||
  !path.isAbsolute(manager) ||
  !path.basename(manager).startsWith('pm2-forward-refusal-')
)
  throw new Error('This fixture requires its own pm2-forward-refusal-* PM2_HOME');

async function pm2(args: string[], cwd: string) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
}

function appSource(stateRoot: string, name: string, exitCode: number, http: boolean) {
  const file = (suffix: string) =>
    JSON.stringify(path.join(stateRoot, `${name}-${suffix}`));
  return `
const fs = require('node:fs');
const countFile = ${file('starts')};
fs.writeFileSync(countFile, String(fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1));
${
  http
    ? `const portFile = ${file('port')};
const server = Bun.serve({hostname:'127.0.0.1',port:fs.existsSync(portFile) ? Number(fs.readFileSync(portFile,'utf8')) : 0,fetch:()=>new Response(process.env.DEVKIT_RELEASE_SHA)});
fs.writeFileSync(portFile, String(server.port));`
    : 'setInterval(() => {}, 1000);'
}
process.on('SIGINT', () => { ${http ? 'server.stop(true);' : ''} process.exit(${exitCode}); });
fs.writeFileSync(${file('ready')}, JSON.stringify({pid:process.pid,sha:process.env.DEVKIT_RELEASE_SHA}));
`;
}

async function frozenBytes(root: string, names: string[]) {
  return Object.fromEntries(
    await Promise.all(
      [...names.map((name) => `${name}.js`), '.release.json'].map(async (name) => [
        name,
        createHash('sha256')
          .update(await readFile(path.join(root, name)))
          .digest('hex'),
      ]),
    ),
  );
}

function instances(snapshots: Record<string, ReleaseProcessSnapshot>) {
  return Object.fromEntries(
    Object.entries(snapshots).map(([name, snapshot]) => [
      name,
      {
        pid: snapshot.pid,
        restartCount: snapshot.restartCount,
        startTime: snapshot.startTime,
        status: snapshot.status,
        sha: snapshot.releaseSha,
        generationDigest: snapshot.runtimeGeneration?.digest,
      },
    ]),
  );
}

test('strict stop keeps native exit 1, restores interrupted waves once and preserves immutable bytes', async () => {
  const f = await createReleaseFixture();
  const oldRoot = path.join(f.runtimeRoot, 'releases', f.sha);
  const sha = 'b'.repeat(40);
  const newRoot = path.join(f.runtimeRoot, 'releases', sha);
  const stateRoot = path.join(f.runtimeRoot, 'state');
  await mkdir(oldRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  const names = ['backend', 'retained', 'web', 'worker'];
  const selected = ['backend', 'web', 'worker'];
  for (const name of names)
    await writeFile(
      path.join(oldRoot, `${name}.js`),
      appSource(stateRoot, name, name === 'backend' ? 1 : 0, name === 'backend'),
    );
  const supervisor = createPm2Supervisor();
  const project = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor,
    processes: names.map((name) => ({
      name,
      cwd: '.',
      executable: `${name}.js`,
      interpreter: process.execPath,
      outputs: [`${name}.js`],
      stateRootEnv: [],
      ...(name === 'web'
        ? { dependsOn: ['backend'] }
        : name === 'worker'
          ? { dependsOn: ['web'] }
          : {}),
      stopTimeoutMs: 2000,
      logs: {
        out: `logs/${name}-out`,
        error: `logs/${name}-error`,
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
  await pm2(['ping'], oldRoot);
  expect(await readApps(project)).toEqual([]);
  try {
    const initial = await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: names,
      targetBindingStrategy: 'disruptive',
      actions: Object.fromEntries(names.map((name) => [name, 'reconcile'])),
      before: {},
      bindings: Object.fromEntries(
        names.map((name) => [name, { sha: f.sha, releaseRoot: oldRoot, outputs: {} }]),
      ),
      async switchCurrent() {
        await symlink(oldRoot, context.currentLink);
      },
    });
    const ready = async (snapshots: Record<string, ReleaseProcessSnapshot>) => {
      for (const name of names) {
        const file = path.join(stateRoot, `${name}-ready`);
        if (!(await Bun.file(file).exists())) return false;
        const row = ReadySchema.parse(JSON.parse(await readFile(file, 'utf8')));
        if (row.pid !== snapshots[name]?.pid || row.sha !== f.sha) return false;
      }
      return true;
    };
    await until(() => ready(initial.after), 5000, 'Predecessors did not become ready');
    const predecessorBindings: Record<string, ReleaseProcessBinding> = {};
    for (const name of names) {
      const row = initial.after[name];
      if (!row?.runtimeGeneration)
        throw new Error(`Missing predecessor generation: ${name}`);
      predecessorBindings[name] = {
        sha: f.sha,
        releaseRoot: oldRoot,
        runtimeGeneration: row.runtimeGeneration,
        releaseEnvironment: row.releaseEnvironment,
        outputs: await hashOutputTrees(oldRoot, [`${name}.js`], {
          runtimeStatePaths: row.runtimeGeneration.process.runtimeStatePaths,
        }),
      };
    }
    await writeFile(
      path.join(oldRoot, '.release.json'),
      JSON.stringify({
        sha: f.sha,
        runtimeGenerations: Object.fromEntries(
          names.map((name) => [name, predecessorBindings[name]?.runtimeGeneration]),
        ),
        processActivation: { bindings: predecessorBindings },
      }),
    );
    const immutable = await frozenBytes(oldRoot, names);
    await cp(oldRoot, newRoot, { recursive: true, verbatimSymlinks: true });
    await rm(path.join(newRoot, '.release.json'));
    await writeFile(
      path.join(newRoot, 'backend.js'),
      appSource(stateRoot, 'backend', 0, true),
    );
    const candidateContext = { ...context, sha, releaseRoot: newRoot };
    const before = await supervisor.inspect(context);
    const bindings: Record<string, ReleaseProcessBinding> = {};
    for (const name of names) {
      const predecessor = predecessorBindings[name];
      if (!predecessor) throw new Error(`Missing predecessor binding: ${name}`);
      bindings[name] = selected.includes(name)
        ? { sha, releaseRoot: newRoot, outputs: {} }
        : predecessor;
    }
    const actions = {
      backend: 'reconcile',
      retained: 'skip',
      web: 'reconcile',
      worker: 'reconcile',
    } satisfies Record<string, 'reconcile' | 'skip'>;
    let failure: ProcessActivationFailure | undefined;
    try {
      await supervisor.activate(candidateContext, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        selectedProcesses: selected,
        targetBindingStrategy: 'disruptive',
        bindings,
        actions,
        before,
        async switchCurrent() {
          throw new Error('Refused activation switched current');
        },
      });
    } catch (error) {
      if (!(error instanceof ProcessActivationFailure)) throw error;
      failure = error;
    }
    if (!failure) throw new Error('Native exit 1 was admitted');
    expect(failure.cause).toBeInstanceOf(Pm2StopFailure);
    if (!(failure.cause instanceof Pm2StopFailure)) throw failure.cause;
    expect(failure.cause.code).toBe('unclean-exit');
    expect(failure.cause.processName).toBe('backend');
    expect(failure.cause.evidence).toMatchObject({
      status: 'failed',
      exitCode: 1,
      journalExitCode: 1,
      signal: 'SIGINT',
      commandIssued: true,
      observedStopped: true,
      refusal: 'unclean-exit',
    });
    expect(failure.result.progress).toEqual({
      predecessorStop: 'attempted',
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    });
    const stops = failure.result.operations?.flatMap(
      (operation) => operation.stops ?? [],
    );
    expect(stops?.filter((stop) => stop.removed).map((stop) => stop.name)).toEqual([
      'worker',
      'web',
    ]);
    expect(stops?.find((stop) => stop.name === 'backend')?.removed).not.toBeTrue();
    expect(failure.result.after.backend?.status).toBe('stopped');
    expect(failure.result.after.worker).toBeUndefined();
    expect(failure.result.after.web).toBeUndefined();
    expect(failure.result.after.retained?.pid).toBe(before.retained?.pid);
    expect(await readlink(context.currentLink)).toBe(oldRoot);
    expect(await frozenBytes(oldRoot, names)).toEqual(immutable);
    const evidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: canonicalDigest({ selected, bindings }),
      targetBindingStrategy: 'disruptive',
      selectedProcesses: selected,
      actions,
      bindings,
      predecessorBindings,
      before,
      after: failure.result.after,
      operations: failure.result.operations,
      progress: failure.result.progress,
      activatedAt: new Date().toISOString(),
      interruptionMs: failure.result.interruptionMs,
    });
    const restored = await restoreStoppedPm2Predecessors({
      context: candidateContext,
      evidence,
    });
    expect(restored.restoredProcesses).toEqual(selected);
    await until(
      () => ready(restored.after),
      5000,
      'Recovered predecessors did not become ready',
    );
    const origin = `http://127.0.0.1:${await readFile(path.join(stateRoot, 'backend-port'), 'utf8')}`;
    expect(
      await (await fetch(origin, { signal: AbortSignal.timeout(1000) })).text(),
    ).toBe(f.sha);
    const restoredInstances = instances(await supervisor.inspect(context));
    const starts = async () =>
      Promise.all(
        names.map((name) => readFile(path.join(stateRoot, `${name}-starts`), 'utf8')),
      );
    expect(await starts()).toEqual(['2', '1', '2', '2']);
    await expect(
      restoreStoppedPm2Predecessors({ context: candidateContext, evidence }),
    ).rejects.toThrow('pm2-predecessor-restore-instance-drift: backend');
    expect(instances(await supervisor.inspect(context))).toEqual(restoredInstances);
    expect(await starts()).toEqual(['2', '1', '2', '2']);
    expect(restored.after.retained?.pid).toBe(before.retained?.pid);
    expect(await readlink(context.currentLink)).toBe(oldRoot);
    expect(await frozenBytes(oldRoot, names)).toEqual(immutable);
    console.log('NATIVE_PM2_EXIT_1_PARTIAL_RECOVERY_VERIFIED');
  } finally {
    await pm2(['delete', 'all'], oldRoot);
  }
}, 60000);
