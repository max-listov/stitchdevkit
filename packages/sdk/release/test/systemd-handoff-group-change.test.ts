import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { systemdHandoffLifecycle } from '../src/adapters/systemd-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import type { DeploymentReader } from '../src/contract/deployment-readers.ts';
import type { DeploymentAccessRecord } from '../src/engine/deployment-access.ts';
import {
  CANONICAL_PORTS,
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';

/*
 * A handoff keeps the serving units running while the next ones start, and the deployment admits
 * one group: a release whose units run as another group cannot be handed off to.
 */

const tempRoot = temporaryRoots();

/** The units' group by release: the serving release's units run as 100, the next one's as 65534. */
class GroupedHandoffDriver extends HandoffSystemdDriver {
  readonly adopted: number[] = [];
  constructor(private readonly servingRelease: () => string) {
    super();
  }
  async deploymentGroup(units: readonly { unit: string; releaseRoot: string }[]) {
    return units.every((unit) => unit.releaseRoot === this.servingRelease())
      ? 100
      : 65534;
  }
  async adoptDeploymentAccess(
    _runtimeRoot: string,
    gid: number,
    _readers: readonly DeploymentReader[],
  ): Promise<DeploymentAccessRecord[]> {
    this.adopted.push(gid);
    return [];
  }
}

test('a handoff to a release whose units run as another group is refused before anything starts', async () => {
  const runtimeRoot = await tempRoot('systemd-handoff-group-');
  const stateRoot = path.join(runtimeRoot, 'state');
  const serving = { releaseRoot: '' };
  const driver = new GroupedHandoffDriver(() => serving.releaseRoot);
  const trace: string[] = [];
  const step = (name: string) => async () => {
    trace.push(name);
  };
  const handoff = systemdHandoffLifecycle({
    startCandidate: step('startCandidate'),
    inspectCandidate: async () => {
      trace.push('inspectCandidate');
      throw new Error('not reached');
    },
    assertCandidateReady: step('assertCandidateReady'),
    warmCandidate: step('warmCandidate'),
    switchTrafficToCandidate: step('switchTrafficToCandidate'),
    observeTraffic: async () => 'previous',
    assertServing: step('assertServing'),
    assertFinalReady: step('assertFinalReady'),
    warmFinal: step('warmFinal'),
    switchTrafficToFinal: step('switchTrafficToFinal'),
    restoreTraffic: step('restoreTraffic'),
    cleanupCandidate: step('cleanupCandidate'),
  });
  const project = makeHandoffProject(runtimeRoot, driver, handoff);
  const prev = await seedHandoffReleaseTree(
    runtimeRoot,
    PREVIOUS_SHA,
    project,
    CANONICAL_PORTS,
  );
  serving.releaseRoot = prev.releaseRoot;
  const next = await seedHandoffReleaseTree(
    runtimeRoot,
    TARGET_SHA,
    project,
    CANONICAL_PORTS,
  );
  seedActiveCanonicalUnits({
    driver,
    sha: PREVIOUS_SHA,
    releaseRoot: prev.releaseRoot,
    stateRoot,
    ports: CANONICAL_PORTS,
    unitShaByProcess: prev.unitShaByProcess,
  });
  const context: ReleaseProcessContext = {
    project,
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot,
    issuedPorts: CANONICAL_PORTS,
  };
  const before = await project.processSupervisor.inspect(context);
  const failure = await project.processSupervisor
    .activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
        skipWorker: {
          sha: PREVIOUS_SHA,
          releaseRoot: prev.releaseRoot,
          unitSha: prev.unitShaByProcess.worker ?? '',
        },
      }),
      before,
      actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
      async switchCurrent() {
        trace.push('switchCurrent');
      },
      async restoreCurrent() {
        trace.push('restoreCurrent');
      },
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  const messages: string[] = [];
  for (let current = failure; current instanceof Error; current = current.cause)
    messages.push(current.message);
  expect(messages.join('\n')).toContain(
    "deployment-group-changes-under-handoff: the serving units (api.service, web.service) run as gid 100 and the release's as gid 65534",
  );
  /* Nothing of the handoff ran, and the serving units keep the deployment. */
  expect(trace.filter((name) => name !== 'restoreCurrent')).toEqual([]);
  expect(driver.adopted).toEqual([]);
});

/** One group for every release; it records each barrier given and each given back. */
class RecordingAccessDriver extends HandoffSystemdDriver {
  readonly adopted: { gid: number; readers: readonly DeploymentReader[] }[] = [];
  readonly restored: DeploymentAccessRecord[][] = [];
  async deploymentGroup() {
    return 65534;
  }
  async adoptDeploymentAccess(
    runtimeRoot: string,
    gid: number,
    readers: readonly DeploymentReader[],
  ): Promise<DeploymentAccessRecord[]> {
    this.adopted.push({ gid, readers });
    return [{ path: runtimeRoot, gid: 0, mode: 0o750, acl: [] }];
  }
  async restoreDeploymentAccess(previous: readonly DeploymentAccessRecord[]) {
    this.restored.push([...previous]);
  }
}

async function recordingDeployment(handoff?: Parameters<typeof makeHandoffProject>[2]) {
  const runtimeRoot = await tempRoot('systemd-access-');
  const driver = new RecordingAccessDriver();
  /*
   * The readers a bound project carries, stated directly: what is asked here is what the
   * activation does with them, not how a node gives them (`bindReleaseProject`).
   */
  const project = {
    ...makeHandoffProject(runtimeRoot, driver, handoff),
    deploymentReaders: [{ user: 'www-data' }],
  };
  const next = await seedHandoffReleaseTree(
    runtimeRoot,
    TARGET_SHA,
    project,
    CANONICAL_PORTS,
  );
  const context: ReleaseProcessContext = {
    project,
    sha: TARGET_SHA,
    releaseRoot: next.releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot: path.join(runtimeRoot, 'state'),
    issuedPorts: CANONICAL_PORTS,
  };
  return { runtimeRoot, driver, project, next, context };
}

test("an activation gives the deployment to the units' group and the readers the deployment names", async () => {
  const { runtimeRoot, driver, project, next, context } = await recordingDeployment();
  await project.processSupervisor
    .activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['api', 'worker', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
      }),
      before: await project.processSupervisor.inspect(context),
      actions: { api: 'reconcile', worker: 'reconcile', web: 'reconcile' },
      async switchCurrent() {},
      async restoreCurrent() {},
    })
    .catch(() => null);
  /* Whatever the stand-in units did after it, the barrier was given once, to the group and readers. */
  expect(driver.adopted).toEqual([{ gid: 65534, readers: [{ user: 'www-data' }] }]);
  expect(path.dirname(context.currentLink)).toBe(runtimeRoot);
});

test('a handoff that fails gives the barrier back as it was', async () => {
  const fail = async () => {
    throw new Error('candidate did not start');
  };
  const step = async () => {};
  const handoff = systemdHandoffLifecycle({
    startCandidate: fail,
    inspectCandidate: fail,
    assertCandidateReady: step,
    warmCandidate: step,
    switchTrafficToCandidate: step,
    observeTraffic: async () => 'previous',
    assertServing: step,
    assertFinalReady: step,
    warmFinal: step,
    switchTrafficToFinal: step,
    restoreTraffic: step,
    cleanupCandidate: step,
  });
  const { runtimeRoot, driver, project, next, context } =
    await recordingDeployment(handoff);
  const prev = await seedHandoffReleaseTree(
    runtimeRoot,
    PREVIOUS_SHA,
    project,
    CANONICAL_PORTS,
  );
  seedActiveCanonicalUnits({
    driver,
    sha: PREVIOUS_SHA,
    releaseRoot: prev.releaseRoot,
    stateRoot: context.stateRoot,
    ports: CANONICAL_PORTS,
    unitShaByProcess: prev.unitShaByProcess,
  });
  const failure = await project.processSupervisor
    .activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'zero-downtime',
      selectedProcesses: ['api', 'web'],
      bindings: makeHandoffBindings({
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        unitShaByProcess: next.unitShaByProcess,
        skipWorker: {
          sha: PREVIOUS_SHA,
          releaseRoot: prev.releaseRoot,
          unitSha: prev.unitShaByProcess.worker ?? '',
        },
      }),
      before: await project.processSupervisor.inspect(context),
      actions: { api: 'reconcile', worker: 'skip', web: 'reconcile' },
      async switchCurrent() {},
      async restoreCurrent() {},
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(failure).toBeInstanceOf(Error);
  expect(driver.adopted).toHaveLength(1);
  expect(driver.restored).toEqual([
    [{ path: runtimeRoot, gid: 0, mode: 0o750, acl: [] }],
  ]);
});
