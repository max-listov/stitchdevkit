import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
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

describe('systemd multiprocess dependsOn ordering', () => {
  test('renders sorted After=<depUnit> directives in revision-bound units and rejects cycles/missing dependencies', async () => {
    const runtimeRoot = await tempRoot('systemd-deps-unit-');
    const driver = new OrderedSystemdDriver();
    const project = makeDependsOnProject(runtimeRoot, driver, {
      workerDependsOn: ['api'],
      webDependsOn: ['worker', 'api'],
      withBoot: true,
    });
    const webUnit = createRevisionBoundSystemdUnit({
      project,
      releaseSha: TARGET_SHA,
      processName: 'web',
      binding: {
        unit: 'web.service',
        boot: {
          launcher: '/usr/bin/env',
          args: [],
          user: 'app',
          group: 'app',
          probe: { kind: 'application-state', timeoutMs: 5_000 },
        },
      },
    });
    expect(webUnit).not.toBeNull();
    const lines = webUnit?.contents.split('\n') ?? [];
    const afterLines = lines.filter((line) => line.startsWith('After='));
    expect(afterLines).toEqual([
      'After=network-online.target',
      'After=api.service',
      'After=worker.service',
    ]);
    expect(lines.some((line) => line.startsWith('PartOf='))).toBe(false);
    expect(lines.some((line) => line.startsWith('Requires='))).toBe(false);

    /* Changing dependsOn changes the unit sha256. */
    const noDepProject = makeDependsOnProject(runtimeRoot, driver, { withBoot: true });
    const webUnitWithoutDeps = createRevisionBoundSystemdUnit({
      project: noDepProject,
      releaseSha: TARGET_SHA,
      processName: 'web',
      binding: {
        unit: 'web.service',
        boot: {
          launcher: '/usr/bin/env',
          args: [],
          user: 'app',
          group: 'app',
          probe: { kind: 'application-state', timeoutMs: 5_000 },
        },
      },
    });
    expect(webUnit?.sha256).not.toBe(webUnitWithoutDeps?.sha256);

    /* Negative controls: cycle and missing dependency still fail closed at defineReleaseProject. */
    expect(() =>
      makeDependsOnProject(runtimeRoot, driver, {
        webDependsOn: ['missing-service'],
      }),
    ).toThrow('process-stop-missing-dependency');
    expect(() =>
      makeDependsOnProject(runtimeRoot, driver, {
        workerDependsOn: ['web'],
        webDependsOn: ['worker'],
      }),
    ).toThrow('process-stop-dependency-cycle');
  });

  test('stops dependents before dependencies, starts dependencies before dependents (including inactive units), and obeys historical dependsOn', async () => {
    const runtimeRoot = await tempRoot('systemd-deps-waves-');
    const driver = new OrderedSystemdDriver();
    const previousProject = makeDependsOnProject(runtimeRoot, driver, {
      workerDependsOn: ['api'],
      webDependsOn: ['worker'],
    });
    const previousRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      previousProject,
    );
    /* Next release drops web -> worker dependency, yet live web still depends on worker. */
    const nextProject = makeDependsOnProject(runtimeRoot, driver, {
      workerDependsOn: ['api'],
    });
    const targetRoot = await seedDependsOnReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      nextProject,
    );

    /* api and web are active on previous; worker is inactive (stopped) to prove inactive units still start in reverse wave order. */
    for (const name of ['api', 'web']) {
      driver.seed(`${name}.service`, {
        state: 'active',
        pid: name === 'api' ? 1001 : 1002,
        restartCount: 1,
        startedAt: 100_000,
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
      project: nextProject,
      sha: TARGET_SHA,
      releaseRoot: targetRoot,
      currentLink: path.join(runtimeRoot, 'current'),
      stateRoot: path.join(runtimeRoot, 'state'),
    };
    const before = await nextProject.processSupervisor.inspect(context);

    /* Selective release trying to mutate worker while live web (historical dependent!) is skipped must fail closed BEFORE writing any binding. */
    await expect(
      nextProject.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['worker'],
        bindings: {
          ...makeDependsOnBindings(PREVIOUS_SHA, previousRoot),
          worker: { sha: TARGET_SHA, releaseRoot: targetRoot, outputs: {} },
        },
        before,
        actions: { api: 'skip', worker: 'reconcile', web: 'skip' },
        async switchCurrent() {},
      }),
    ).rejects.toThrow('process-stop-retained-dependent');
    expect(driver.calls).toEqual([]);

    /* Full release stops active web before api, and starts api -> worker -> web (including previously inactive worker). */
    let beforeCandidateStartAt = -1;
    await nextProject.processSupervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['api', 'worker', 'web'],
      bindings: makeDependsOnBindings(TARGET_SHA, targetRoot),
      before,
      actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
      async beforeCandidateStart() {
        beforeCandidateStartAt = driver.calls.length;
      },
      async switchCurrent() {},
    });

    const lifecycleCalls = driver.calls.filter(
      (call) => call.startsWith('stop:') || call.startsWith('start:'),
    );
    expect(lifecycleCalls).toEqual([
      'stop:web.service',
      'stop:api.service',
      'start:api.service',
      'start:worker.service',
      'start:web.service',
    ]);
    expect(beforeCandidateStartAt).toBeGreaterThan(
      driver.calls.indexOf('stop:api.service'),
    );
    expect(beforeCandidateStartAt).toBeLessThanOrEqual(
      driver.calls.indexOf('start:api.service'),
    );
  });
});
