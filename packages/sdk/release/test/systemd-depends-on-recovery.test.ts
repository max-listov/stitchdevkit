import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import {
  makeDependsOnBindings,
  makeDependsOnProject,
  OrderedSystemdDriver,
  PREVIOUS_SHA,
  seedDependsOnReleaseTree,
  TARGET_SHA,
} from './fixtures/systemd-depends-on-fixture.ts';

const tempRoot = temporaryRoots();

describe('systemd multiprocess dependsOn recovery', () => {
  test('restores files without restarting live units when writeBinding fails, and uses two-phase recovery waves when start wave 2 fails', async () => {
    const runtimeRoot = await tempRoot('systemd-deps-recovery-');
    const driver = new OrderedSystemdDriver();
    const project = makeDependsOnProject(runtimeRoot, driver, {
      webDependsOn: ['api'],
    });
    const previousRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      project,
    );
    const targetRoot = await seedDependsOnReleaseTree(runtimeRoot, TARGET_SHA, project);
    for (const name of ['api', 'worker', 'web']) {
      driver.seed(`${name}.service`, {
        state: 'active',
        pid: name === 'api' ? 2001 : name === 'worker' ? 2003 : 2002,
        restartCount: 1,
        startedAt: 200_000,
        env: {
          DEVKIT_RELEASE_SHA: PREVIOUS_SHA,
          DEVKIT_RELEASE_ROOT: previousRoot,
          DEVKIT_RELEASE_STATE_ROOT: path.join(runtimeRoot, 'state'),
        },
        cwd: previousRoot,
        executable: path.join(previousRoot, `dist/${name}.js`),
        unitBytes: null,
      });
    }
    const context: ReleaseProcessContext = {
      project,
      sha: TARGET_SHA,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot: path.join(runtimeRoot, 'state'),
    };
    const before: Record<string, ReleaseProcessSnapshot> =
      await project.processSupervisor.inspect(context);

    const partialBindings = {
      ...makeDependsOnBindings(TARGET_SHA, targetRoot),
      worker: { sha: PREVIOUS_SHA, releaseRoot: previousRoot, outputs: {} },
    };
    /* Case 1: writeBinding fails on web after writing api -> restore api binding only, ZERO stop/start calls on running units. */
    driver.failWriteBindingFor = 'web';
    let writeFailure: ProcessActivationFailure | null = null;
    try {
      await project.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['api', 'web'],
        bindings: partialBindings,
        before,
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        async switchCurrent() {},
      });
    } catch (error) {
      if (error instanceof ProcessActivationFailure) writeFailure = error;
    }
    expect(String(writeFailure?.cause)).toContain(
      'injected writeBinding failure for web',
    );
    expect(writeFailure?.result.observation).toBe('complete');
    expect(writeFailure?.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
    expect(writeFailure?.result.after.web?.releaseSha).toBe(PREVIOUS_SHA);
    expect(
      driver.calls.filter(
        (call) => call.startsWith('stop:') || call.startsWith('start:'),
      ),
    ).toEqual([]);

    /* Case 2: start fails on wave 2 (web) after api started -> recovery stops web then api, then starts api then web. */
    driver.failWriteBindingFor = null;
    driver.calls.length = 0;
    driver.failStartFor = 'web.service';
    let startFailure: ProcessActivationFailure | null = null;
    try {
      await project.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['api', 'web'],
        bindings: partialBindings,
        before,
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        async switchCurrent() {},
      });
    } catch (error) {
      if (error instanceof ProcessActivationFailure) startFailure = error;
    }
    expect(String(startFailure?.cause)).toContain(
      'injected start failure for web.service',
    );
    expect(startFailure?.result.observation).toBe('complete');
    expect(startFailure?.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
    expect(startFailure?.result.after.web?.releaseSha).toBe(PREVIOUS_SHA);
    const lifecycleCalls = driver.calls.filter(
      (call) => call.startsWith('stop:') || call.startsWith('start:'),
    );
    expect(lifecycleCalls).toEqual([
      /* Forward stop wave: dependent first, dependency second */
      'stop:web.service',
      'stop:api.service',
      /* Forward start wave: dependency first, dependent second (fails) */
      'start:api.service',
      'start:web.service',
      /* Recovery stop wave: dependent first, dependency second */
      'stop:web.service',
      'stop:api.service',
      /* Recovery start wave: dependency first, dependent second */
      'start:api.service',
      'start:web.service',
    ]);
  });

  test('stops a failed brand-new managed unit BEFORE unlinking it so previously serving units restart cleanly', async () => {
    const runtimeRoot = await tempRoot('systemd-deps-brand-new-recovery-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const driver = new OrderedSystemdDriver();
    const project = makeDependsOnProject(runtimeRoot, driver, {
      webDependsOn: ['api'],
      withBoot: true,
    });
    const previousRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      project,
    );
    const targetRoot = await seedDependsOnReleaseTree(runtimeRoot, TARGET_SHA, project);
    const unitBindings = project.processSupervisor.runtimeBindings?.processes ?? {};
    const unitSha = (sha: string, name: string): string => {
      const binding = unitBindings[name];
      if (!binding) throw new Error(`Missing binding for ${name}`);
      const rendered = createRevisionBoundSystemdUnit({
        project,
        releaseSha: sha,
        processName: name,
        binding,
      });
      if (!rendered) throw new Error(`Missing rendered unit for ${name}`);
      return rendered.sha256;
    };

    /* Seed only previously serving api and worker; web is brand-new (not installed, not in before). */
    for (const name of ['api', 'worker']) {
      const digest = unitSha(PREVIOUS_SHA, name);
      const script = path.join(previousRoot, `dist/${name}.js`);
      driver.seed(`${name}.service`, {
        state: 'active',
        pid: name === 'api' ? 3001 : 3002,
        restartCount: 1,
        startedAt: 300_000,
        env: {
          DEVKIT_RELEASE_SHA: PREVIOUS_SHA,
          DEVKIT_RELEASE_ROOT: previousRoot,
          DEVKIT_RELEASE_STATE_ROOT: stateRoot,
        },
        cwd: previousRoot,
        executable: '/usr/bin/env',
        argv: ['/usr/bin/env', script],
        definitionSha256: digest,
        unitBytes: new TextEncoder().encode(digest),
      });
    }

    const context: ReleaseProcessContext = {
      project,
      sha: TARGET_SHA,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot,
    };
    const before = await project.processSupervisor.inspect(context);
    expect(before.web).toBeUndefined();

    driver.failStartFor = 'web.service';
    let failure: ProcessActivationFailure | null = null;
    try {
      await project.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['api', 'web'],
        bindings: {
          api: {
            sha: TARGET_SHA,
            releaseRoot: targetRoot,
            outputs: {},
            supervisorDefinitionSha256: unitSha(TARGET_SHA, 'api'),
          },
          worker: {
            sha: PREVIOUS_SHA,
            releaseRoot: previousRoot,
            outputs: {},
            supervisorDefinitionSha256: unitSha(PREVIOUS_SHA, 'worker'),
          },
          web: {
            sha: TARGET_SHA,
            releaseRoot: targetRoot,
            outputs: {},
            supervisorDefinitionSha256: unitSha(TARGET_SHA, 'web'),
          },
        },
        before,
        actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
        async switchCurrent() {},
      });
    } catch (error) {
      if (error instanceof ProcessActivationFailure) failure = error;
    }

    expect(String(failure?.cause)).toContain('injected start failure for web.service');
    expect(failure?.result.observation).toBe('complete');
    expect(failure?.result.after.api?.releaseSha).toBe(PREVIOUS_SHA);
    expect(failure?.result.after.worker?.releaseSha).toBe(PREVIOUS_SHA);
    expect(failure?.result.after.web).toBeUndefined();
    expect(driver.units.has('web.service')).toBe(false);

    /* Recovery must stop web and api BEFORE restoreUnit unlinks web.service, then restart only api. */
    const recoveryStartIndex = driver.calls.indexOf('start:web.service') + 1;
    const recoveryCalls = driver.calls.slice(recoveryStartIndex);
    const stopWebIdx = recoveryCalls.indexOf('stop:web.service');
    const stopApiIdx = recoveryCalls.indexOf('stop:api.service');
    const restoreWebIdx = recoveryCalls.indexOf('restoreUnit:web.service');
    const restoreApiIdx = recoveryCalls.indexOf('restoreUnit:api.service');
    const startApiIdx = recoveryCalls.indexOf('start:api.service');
    expect(stopWebIdx).toBeGreaterThanOrEqual(0);
    expect(stopApiIdx).toBeGreaterThan(stopWebIdx);
    expect(restoreWebIdx).toBeGreaterThan(stopApiIdx);
    expect(restoreApiIdx).toBeGreaterThan(stopApiIdx);
    expect(startApiIdx).toBeGreaterThan(restoreApiIdx);
    expect(recoveryCalls).not.toContain('start:web.service');
  });
});
