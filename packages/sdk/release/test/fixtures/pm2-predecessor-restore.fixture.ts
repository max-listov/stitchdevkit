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
import type { StopExitPolicy } from '../../src/contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
} from '../../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
} from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';

await runStageCommand({
  command: 'pm2',
  args: ['ping'],
  cwd: process.cwd(),
  descendants: 'terminate-after-leader',
  timeoutMs: 10000,
  output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
});

for (const mode of [
  'new-absent',
  'new-present',
  'readiness-timeout',
  'provider-drift',
  'policy-without-dependencies',
])
  test(`native predecessor restore control: ${mode}`, async () => {
    const f = await createReleaseFixture();
    const oldRoot = path.join(f.runtimeRoot, 'releases', f.sha);
    const sha = 'b'.repeat(40);
    const root = path.join(f.runtimeRoot, 'releases', sha);
    const stateRoot = path.join(f.runtimeRoot, 'state');
    await mkdir(path.join(oldRoot, 'apps/cache'), { recursive: true });
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    const provider = `restore-${mode}-provider`;
    const dependent = `restore-${mode}-dependent`;
    const newName = `restore-${mode}-new`;
    const names = [provider, dependent];
    for (const name of [...names, newName])
      await writeFile(
        path.join(oldRoot, `apps/${name}.js`),
        `
const fs=require('node:fs');
process.on('SIGINT',()=>process.exit(${name === provider ? 130 : 0}));
fs.writeFileSync(${JSON.stringify(path.join(stateRoot, `${name}-ready`))},'ready');
setInterval(()=>{},1000);
`,
      );
    const supervisor = createPm2Supervisor();
    const project = defineReleaseProject({
      ...f.project,
      processSupervisor: supervisor,
      processes: names.map((name) => ({
        name,
        cwd: '.',
        executable: `apps/${name}.js`,
        interpreter: process.execPath,
        outputs: ['apps'],
        stateRootEnv: [],
        stopTimeoutMs: 2000,
        ...(name === dependent
          ? {
              ...(mode === 'policy-without-dependencies'
                ? {}
                : { dependsOn: [provider] }),
              runtimeStatePaths: ['apps/cache'],
            }
          : {}),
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
    const actions: Record<string, ReleaseProcessAction> = Object.fromEntries(
      names.map((name) => [name, 'reconcile']),
    );
    const initial = await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: [...names].sort(),
      targetBindingStrategy: 'disruptive',
      actions,
      before: {},
      bindings: Object.fromEntries(
        names.map((name) => [name, { sha: f.sha, releaseRoot: oldRoot, outputs: {} }]),
      ),
      async switchCurrent() {
        await symlink(oldRoot, context.currentLink);
      },
    });
    await until(
      async () => {
        try {
          await Promise.all(
            names.map((name) => readFile(path.join(stateRoot, `${name}-ready`))),
          );
          return true;
        } catch {
          return false;
        }
      },
      5000,
      'Fixture processes did not become ready',
    );
    const bindings: Record<string, ReleaseProcessBinding> = {};
    for (const name of names) {
      const row = initial.after[name];
      if (!row?.runtimeGeneration) throw new Error('Missing native frozen generation');
      bindings[name] = {
        sha: f.sha,
        releaseRoot: oldRoot,
        runtimeGeneration: row.runtimeGeneration,
        releaseEnvironment: row.releaseEnvironment,
        outputs: await hashOutputTrees(oldRoot, ['apps'], { project }),
      };
    }
    const saved = JSON.stringify({
      sha: f.sha,
      runtimeGenerations: Object.fromEntries(
        names.map((name) => [name, bindings[name]?.runtimeGeneration]),
      ),
      processActivation: { bindings },
    });
    await writeFile(path.join(oldRoot, '.release.json'), saved);
    await cp(oldRoot, root, { recursive: true, verbatimSymlinks: true });
    await rm(path.join(root, '.release.json'));
    // A provider's shared output includes runtime state declared by its dependent.
    // The authentication must use the saved generation union, not the provider alone.
    await writeFile(path.join(oldRoot, 'apps/cache/live'), 'mutable state');
    const before = await supervisor.inspect(context);
    const signalPolicy: StopExitPolicy = { kind: 'signal-exit-code', codes: [130, 143] };
    const activationProject =
      mode === 'policy-without-dependencies'
        ? defineReleaseProject({
            ...project,
            processes: project.processes.map((process) => ({
              ...process,
              ...(process.name === provider ? { stopExitPolicy: signalPolicy } : {}),
            })),
          })
        : project;
    let failure: ProcessActivationFailure | undefined;
    try {
      await supervisor.activate(
        { ...context, project: activationProject, sha, releaseRoot: root },
        {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          selectedProcesses: [...names].sort(),
          targetBindingStrategy: 'disruptive',
          actions,
          before,
          bindings: Object.fromEntries(
            names.map((name) => [name, { sha, releaseRoot: root, outputs: {} }]),
          ),
          async switchCurrent() {
            throw new Error('Unexpected candidate switch');
          },
        },
      );
    } catch (error) {
      if (!(error instanceof ProcessActivationFailure)) throw error;
      failure = error;
    }
    if (!failure) throw new Error('Undeclared signal exit was accepted');
    if (mode === 'policy-without-dependencies') {
      const stop = failure.result.operations
        ?.flatMap((operation) => operation.stops ?? [])
        .find((stop) => stop.name === provider);
      expect(stop?.refusal).toBe('unclean-exit');
      expect(stop?.exitCode).toBe(130);
      expect(stop?.policy).toBeNull();
      expect(failure.result.progress?.candidateStart).toBe('not-attempted');
      expect(failure.result.progress?.currentSwitch).toBe('not-attempted');
      expect(
        await readFile(path.join(context.currentLink, '.release.json'), 'utf8'),
      ).toBe(saved);
      return;
    }
    const evidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: canonicalDigest({}),
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [...names].sort(),
      actions,
      bindings,
      predecessorBindings: bindings,
      before,
      after: failure.result.after,
      operations: failure.result.operations,
      progress: failure.result.progress,
      activatedAt: new Date().toISOString(),
      interruptionMs: null,
    });
    const firstProcess = project.processes[0];
    if (!firstProcess) throw new Error('Fixture provider declaration is missing');
    const candidate = defineReleaseProject({
      ...project,
      processes: [
        ...project.processes,
        {
          ...firstProcess,
          name: newName,
          executable: `apps/${newName}.js`,
        },
      ],
    });
    const candidateContext = { ...context, project: candidate, sha, releaseRoot: root };
    const command = (args: string[]) =>
      runStageCommand({
        command: 'pm2',
        args,
        cwd: stateRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: 10000,
        output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
      });
    if (mode === 'new-present') {
      await command([
        'start',
        path.join(oldRoot, `apps/${newName}.js`),
        '--name',
        newName,
        '--interpreter',
        process.execPath,
      ]);
      await expect(
        restoreStoppedPm2Predecessors({ context: candidateContext, evidence }),
      ).rejects.toThrow('new-process-drift');
      expect((await supervisor.inspect(context))[provider]?.status).toBe('stopped');
    } else if (mode === 'readiness-timeout') {
      await expect(
        restoreStoppedPm2Predecessors({
          context: candidateContext,
          evidence,
          readinessTimeoutMs: 100,
          async assertReady({ signal }) {
            await new Promise<void>((_resolve, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              }),
            );
          },
        }),
      ).rejects.toThrow('readiness-timeout');
      expect((await supervisor.inspect(context))[dependent]).toBeUndefined();
    } else if (mode === 'provider-drift') {
      await expect(
        restoreStoppedPm2Predecessors({
          context: candidateContext,
          evidence,
          async assertReady({ name }) {
            if (name === provider) await command(['restart', provider]);
          },
        }),
      ).rejects.toThrow('untouched-drift');
      expect((await supervisor.inspect(context))[dependent]).toBeUndefined();
    } else {
      const result = await restoreStoppedPm2Predecessors({
        context: candidateContext,
        evidence,
      });
      expect(result.restoredProcesses).toEqual([...names].sort());
      expect(result.after[newName]).toBeUndefined();
      expect(result.after[provider]?.releaseSha).toBe(f.sha);
    }
    expect(await readFile(path.join(context.currentLink, '.release.json'), 'utf8')).toBe(
      saved,
    );
  }, 30000);
