import { describe, expect, test } from 'bun:test';
import { until } from '../../../../test/fixtures/until.ts';
import {
  createPm2TargetBindingHandoff,
  type Pm2TargetBindingHandoffCapabilities,
} from '../src/adapters/pm2-handoff.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../src/contract/adapters.ts';
import {
  ProcessActivationFailure,
  processActivationFailureRequiresRollback,
} from '../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';

const previousSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const companionPreviousSha = 'c'.repeat(40);
const previousRoot = `/srv/example/releases/${previousSha}`;
const targetRoot = `/srv/example/releases/${targetSha}`;
const companionPreviousRoot = `/srv/example/releases/${companionPreviousSha}`;

function loopback(port: number | undefined, suffix = ''): string {
  if (port === undefined) throw new Error('Loopback server has no listening port');
  return ['http:', '', `127.0.0.1:${port}${suffix}`].join('/');
}

function snapshot(sha: string, releaseRoot: string, pid: number): ReleaseProcessSnapshot {
  return {
    pid,
    restartCount: 0,
    startedAt: pid,
    status: 'online',
    cwd: releaseRoot,
    executable: `${releaseRoot}/service.js`,
    releaseSha: sha,
    releaseRoot,
    definitionCanonical: true,
  };
}

function activation(overrides: Partial<ReleaseProcessActivationInput> = {}) {
  let current: 'previous' | 'target' = 'previous';
  const input: ReleaseProcessActivationInput = {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: 'zero-downtime',
    selectedProcesses: ['service'],
    bindings: {
      service: {
        sha: targetSha,
        releaseRoot: targetRoot,
        outputs: { 'service.js': 'c'.repeat(64) },
      },
    },
    before: { service: snapshot(previousSha, previousRoot, 1) },
    actions: { service: 'reconcile' },
    switchCurrent: async () => {
      current = 'target';
    },
    restoreCurrent: async () => {
      current = 'previous';
    },
    ...overrides,
  };
  return { input, getCurrent: () => current };
}

function mixedActivation(mode: 'selective' | 'full') {
  const serviceBefore = snapshot(previousSha, previousRoot, 1);
  const companionBefore = snapshot(companionPreviousSha, companionPreviousRoot, 2);
  const input: ReleaseProcessActivationInput = {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: 'zero-downtime',
    selectedProcesses: mode === 'full' ? ['companion', 'service'] : ['service'],
    bindings: {
      service: {
        sha: targetSha,
        releaseRoot: targetRoot,
        outputs: { 'service.js': 'c'.repeat(64) },
      },
      companion:
        mode === 'full'
          ? {
              sha: targetSha,
              releaseRoot: targetRoot,
              outputs: { 'companion.js': 'd'.repeat(64) },
            }
          : {
              sha: companionPreviousSha,
              releaseRoot: companionPreviousRoot,
              outputs: { 'companion.js': 'd'.repeat(64) },
            },
    },
    before: { service: serviceBefore, companion: companionBefore },
    actions: {
      service: 'reconcile',
      companion: mode === 'full' ? 'reconcile' : 'skip',
    },
    switchCurrent: async () => {},
    restoreCurrent: async () => {},
  };
  return input;
}

function targetSnapshots(
  input: ReleaseProcessActivationInput,
  firstPid: number,
): Record<string, ReleaseProcessSnapshot> {
  const companionBefore = input.before.companion;
  if (!companionBefore) throw new Error('Companion snapshot is missing');
  return {
    service: snapshot(targetSha, targetRoot, firstPid),
    companion:
      input.actions.companion === 'skip'
        ? companionBefore
        : snapshot(targetSha, targetRoot, firstPid + 1),
  };
}

const project: ReleaseProcessContext['project'] = Object.create(null);
const processContext: ReleaseProcessContext = {
  project,
  sha: targetSha,
  releaseRoot: targetRoot,
  currentLink: '/srv/example/current',
  stateRoot: '/srv/example/state',
};

function activationFailure(value: unknown): ProcessActivationFailure {
  expect(value).toBeInstanceOf(ProcessActivationFailure);
  if (!(value instanceof ProcessActivationFailure)) {
    throw new Error('Expected ProcessActivationFailure');
  }
  return value;
}

describe('owned PM2 target-binding handoff', () => {
  test('accepts a mixed previous serving set for selective and full handoffs', async () => {
    const modes: ('selective' | 'full')[] = ['selective', 'full'];
    for (const mode of modes) {
      let route: 'previous' | 'candidate' | 'final' = 'previous';
      const input = mixedActivation(mode);
      const handoff = createPm2TargetBindingHandoff({
        async startCandidate(context) {
          expect(context.previousShas).toEqual([previousSha, companionPreviousSha]);
          expect(context.targetSha).toBe(targetSha);
        },
        async inspectCandidate(context) {
          return targetSnapshots(context.activation, 10);
        },
        async assertCandidateReady() {},
        async switchTrafficToCandidate() {
          route = 'candidate';
        },
        async observeTraffic() {
          return route;
        },
        async assertServing() {},
        async stopPrevious() {},
        async restorePrevious() {},
        async inspectPrevious(context) {
          return context.activation.before;
        },
        async assertPreviousReady() {},
        async startFinal() {},
        async inspectFinal(context) {
          return targetSnapshots(context.activation, 20);
        },
        async assertFinalReady() {},
        async switchTrafficToFinal() {
          route = 'final';
        },
        async restoreTraffic() {
          route = 'previous';
        },
        async cleanupCandidate() {},
        async cleanupFinal() {},
      });

      const result = await handoff(processContext, input);
      expect(result.handoff?.previousShas).toEqual([previousSha, companionPreviousSha]);
      expect(result.after.service?.releaseSha).toBe(targetSha);
      expect(result.after.companion?.releaseSha).toBe(
        mode === 'full' ? targetSha : companionPreviousSha,
      );
    }
  });

  test('restores mixed canonical registrations after final start failure and permits retry', async () => {
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    let canonical: Record<string, ReleaseProcessSnapshot> =
      mixedActivation('selective').before;
    let failFinal = true;
    let restoredPid = 30;
    const capabilities = {
      async startCandidate() {},
      async inspectCandidate(
        context: Parameters<Pm2TargetBindingHandoffCapabilities['inspectCandidate']>[0],
      ) {
        return targetSnapshots(context.activation, 10);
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
        canonical = {};
      },
      async restorePrevious(
        context: Parameters<Pm2TargetBindingHandoffCapabilities['restorePrevious']>[0],
      ) {
        canonical = Object.fromEntries(
          Object.entries(context.activation.before).map(([name, previous]) => [
            name,
            snapshot(previous.releaseSha, previous.releaseRoot, restoredPid++),
          ]),
        );
      },
      async inspectPrevious() {
        return canonical;
      },
      async assertPreviousReady() {},
      async startFinal(
        context: Parameters<Pm2TargetBindingHandoffCapabilities['startFinal']>[0],
      ) {
        if (failFinal) throw new Error('canonical start failed');
        canonical = targetSnapshots(context.activation, 40);
      },
      async inspectFinal() {
        return canonical;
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
        canonical = {};
      },
    } satisfies Pm2TargetBindingHandoffCapabilities;

    const firstInput = mixedActivation('selective');
    const firstError = await createPm2TargetBindingHandoff(capabilities)(
      processContext,
      firstInput,
    ).catch((cause) => cause);
    const failure = activationFailure(firstError);
    expect(failure.result.servingGeneration).toBe('previous');
    expect(failure.result.after.service?.releaseSha).toBe(previousSha);
    expect(failure.result.after.companion?.releaseSha).toBe(companionPreviousSha);
    expect(Object.keys(canonical).sort()).toEqual(['companion', 'service']);

    failFinal = false;
    route = 'previous';
    const retryInput = mixedActivation('selective');
    retryInput.before = canonical;
    const retry = await createPm2TargetBindingHandoff(capabilities)(
      processContext,
      retryInput,
    );
    expect(retry.servingGeneration).toBe('target');
    expect(retry.after.service?.releaseSha).toBe(targetSha);
    expect(retry.after.companion?.releaseSha).toBe(companionPreviousSha);
  });

  test('warmup failure never switches traffic and removes the candidate', async () => {
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    let cleaned = false;
    const { input } = activation();
    const handoff = createPm2TargetBindingHandoff({
      async startCandidate() {},
      async inspectCandidate() {
        return { service: snapshot(targetSha, targetRoot, 2) };
      },
      async assertCandidateReady() {},
      async warmCandidate() {
        throw new Error('warmup failed');
      },
      async switchTrafficToCandidate() {
        route = 'candidate';
      },
      async observeTraffic() {
        return route;
      },
      async assertServing(_context, generation) {
        expect(generation).toBe('previous');
      },
      async stopPrevious() {},
      async restorePrevious() {},
      async inspectPrevious() {
        return input.before;
      },
      async assertPreviousReady() {},
      async startFinal() {},
      async inspectFinal() {
        return { service: snapshot(targetSha, targetRoot, 3) };
      },
      async assertFinalReady() {},
      async switchTrafficToFinal() {
        route = 'final';
      },
      async restoreTraffic() {
        route = 'previous';
      },
      async cleanupCandidate() {
        cleaned = true;
      },
      async cleanupFinal() {},
    });
    const error = await handoff(processContext, input).catch((cause) => cause);
    expect(activationFailure(error).result.servingGeneration).toBe('previous');
    expect(route).toBe('previous');
    expect(cleaned).toBeTrue();
  });

  test('warms the exact target before switching traffic and never drops loopback requests', async () => {
    const old = Bun.serve({ port: 0, fetch: () => new Response('previous') });
    const target = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        return new Response(
          url.pathname === '/asset' ? `asset:${url.searchParams.get('width')}` : 'target',
        );
      },
    });
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    let oldStopped = false;
    const proxy = Bun.serve({
      port: 0,
      fetch: () =>
        fetch(route === 'previous' ? loopback(old.port) : loopback(target.port)),
    });
    const trace: string[] = [];
    const samples: string[] = [];
    let polling = true;
    const poller = (async () => {
      while (polling) {
        try {
          samples.push(await (await fetch(loopback(proxy.port))).text());
        } catch (error) {
          samples.push(`error:${String(error)}`);
        }
        // sleeps: paces the traffic sampler that watches the handoff.
        await Bun.sleep(2);
      }
    })();
    const { input, getCurrent } = activation();
    await until(() => samples.length > 0);
    const handoff = createPm2TargetBindingHandoff({
      async startCandidate() {
        trace.push('start-target');
        /*
         * Prove the poller observed traffic during the handoff by state, not by
         * assuming a loaded parallel test worker will schedule it inside a
         * ten-millisecond wall-clock window.
         */
        await until(() => samples.length >= 2);
      },
      async inspectCandidate() {
        trace.push('inspect-target');
        return { service: snapshot(targetSha, targetRoot, 2) };
      },
      async assertCandidateReady() {
        trace.push('target-ready');
        expect(await (await fetch(loopback(target.port))).text()).toBe('target');
      },
      async warmCandidate() {
        trace.push('warm-target');
        expect(
          await (await fetch(loopback(target.port, '/asset?width=1920'))).text(),
        ).toBe('asset:1920');
      },
      async switchTrafficToCandidate() {
        trace.push('switch-traffic');
        route = 'candidate';
      },
      async observeTraffic() {
        return route;
      },
      async assertServing(_context, generation) {
        trace.push(`verify-${generation}`);
        expect(await (await fetch(loopback(proxy.port))).text()).toBe(
          generation === 'previous' ? 'previous' : 'target',
        );
      },
      async stopPrevious() {
        trace.push('stop-previous');
        old.stop(true);
        oldStopped = true;
      },
      async restorePrevious() {},
      async inspectPrevious() {
        return input.before;
      },
      async assertPreviousReady() {},
      async startFinal() {
        trace.push('start-final');
      },
      async inspectFinal() {
        trace.push('inspect-final');
        return { service: snapshot(targetSha, targetRoot, 3) };
      },
      async assertFinalReady() {
        trace.push('final-ready');
      },
      async switchTrafficToFinal() {
        trace.push('switch-final');
        route = 'final';
      },
      async restoreTraffic() {
        route = 'previous';
      },
      async cleanupCandidate() {
        trace.push('cleanup-candidate');
      },
      async cleanupFinal() {
        target.stop(true);
      },
    });
    try {
      const result = await handoff(processContext, input);
      polling = false;
      await poller;
      expect(result.servingGeneration).toBe('target');
      expect(result.timeline).toMatchObject({
        targetReadyAt: expect.any(String),
        trafficSwitches: [
          { generation: 'candidate', observedAt: expect.any(String) },
          { generation: 'final', observedAt: expect.any(String) },
        ],
        oldProcessStops: { service: expect.any(String) },
      });
      expect(getCurrent()).toBe('target');
      expect(oldStopped).toBeTrue();
      expect(trace).toEqual([
        'start-target',
        'inspect-target',
        'target-ready',
        'warm-target',
        'switch-traffic',
        'verify-candidate',
        'stop-previous',
        'start-final',
        'inspect-final',
        'final-ready',
        'switch-final',
        'verify-final',
        'cleanup-candidate',
      ]);
      expect(samples.length).toBeGreaterThan(1);
      expect(
        samples.every((sample) => sample === 'previous' || sample === 'target'),
      ).toBeTrue();
      expect(result.after.service?.pid).toBe(3);
    } finally {
      polling = false;
      await poller;
      if (!oldStopped) old.stop(true);
      target.stop(true);
      proxy.stop(true);
    }
  });

  test('restores an ambiguous switch failure and cleans the target', async () => {
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    let cleaned = false;
    const { input, getCurrent } = activation();
    const handoff = createPm2TargetBindingHandoff({
      async startCandidate() {},
      async inspectCandidate() {
        return { service: snapshot(targetSha, targetRoot, 2) };
      },
      async assertCandidateReady() {},
      async switchTrafficToCandidate() {
        route = 'candidate';
        throw new Error('router response lost after switch');
      },
      async observeTraffic() {
        return route;
      },
      async assertServing(_context, generation) {
        expect(generation).toBe('previous');
      },
      async stopPrevious() {},
      async restorePrevious() {},
      async inspectPrevious() {
        return input.before;
      },
      async assertPreviousReady() {},
      async startFinal() {},
      async inspectFinal() {
        return { service: snapshot(targetSha, targetRoot, 3) };
      },
      async assertFinalReady() {},
      async switchTrafficToFinal() {
        route = 'final';
      },
      async restoreTraffic() {
        route = 'previous';
      },
      async cleanupCandidate() {
        cleaned = true;
      },
      async cleanupFinal() {},
    });
    const error = await handoff(processContext, input).catch((cause) => cause);
    expect(activationFailure(error).result.servingGeneration).toBe('previous');
    expect(processActivationFailureRequiresRollback(error)).toBeFalse();
    expect(cleaned).toBeTrue();
    expect(getCurrent()).toBe('previous');
  });

  test('retains both generations and reports unknown when routing recovery fails', async () => {
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    let cleaned = false;
    const { input } = activation();
    const handoff = createPm2TargetBindingHandoff({
      async startCandidate() {},
      async inspectCandidate() {
        return { service: snapshot(targetSha, targetRoot, 2) };
      },
      async assertCandidateReady() {},
      async switchTrafficToCandidate() {
        route = 'candidate';
        throw new Error('ambiguous switch');
      },
      async observeTraffic() {
        return route;
      },
      async assertServing() {},
      async stopPrevious() {},
      async restorePrevious() {},
      async inspectPrevious() {
        return input.before;
      },
      async assertPreviousReady() {},
      async startFinal() {},
      async inspectFinal() {
        return { service: snapshot(targetSha, targetRoot, 3) };
      },
      async assertFinalReady() {},
      async switchTrafficToFinal() {
        route = 'final';
      },
      async restoreTraffic() {
        throw new Error('restore failed');
      },
      async cleanupCandidate() {
        cleaned = true;
      },
      async cleanupFinal() {},
    });
    const error = await handoff(processContext, input).catch((cause) => cause);
    expect(activationFailure(error).result).toMatchObject({
      servingGeneration: 'unknown',
      observation: 'unknown',
      timeline: {
        targetReadyAt: expect.any(String),
        trafficSwitches: [{ generation: 'candidate', observedAt: expect.any(String) }],
      },
    });
    expect(processActivationFailureRequiresRollback(error)).toBeTrue();
    expect(cleaned).toBeFalse();
  });

  test('routes traffic back to candidate before cleanupFinal on final failure, calls cleanupFinal once, skips switchCurrent on sameRelease, and records oldProcessStops only for mutated processes', async () => {
    let route: 'previous' | 'candidate' | 'final' = 'previous';
    const order: string[] = [];
    let cleanupFinalCalls = 0;
    let switchCurrentCalls = 0;
    const input = mixedActivation('selective');
    input.sameRelease = true;
    input.switchCurrent = async () => {
      switchCurrentCalls += 1;
    };
    const handoff = createPm2TargetBindingHandoff({
      async startCandidate() {},
      async inspectCandidate(context) {
        return targetSnapshots(context.activation, 10);
      },
      async assertCandidateReady() {},
      async switchTrafficToCandidate() {
        route = 'candidate';
        order.push('switchTrafficToCandidate');
      },
      async observeTraffic() {
        return route;
      },
      async assertServing(_context, generation) {
        order.push(`assertServing:${generation}`);
        if (generation === 'final') {
          throw new Error('final serving regression');
        }
      },
      async stopPrevious() {},
      async restorePrevious() {
        order.push('restorePrevious');
      },
      async inspectPrevious(context) {
        return context.activation.before;
      },
      async assertPreviousReady() {},
      async startFinal() {},
      async inspectFinal(context) {
        return targetSnapshots(context.activation, 20);
      },
      async assertFinalReady() {},
      async switchTrafficToFinal() {
        route = 'final';
        order.push('switchTrafficToFinal');
      },
      async restoreTraffic() {
        route = 'previous';
        order.push('restoreTraffic');
      },
      async cleanupCandidate() {
        order.push('cleanupCandidate');
      },
      async cleanupFinal() {
        cleanupFinalCalls += 1;
        order.push(`cleanupFinal:${route}`);
      },
    });
    const error = await handoff(processContext, input).catch((cause) => cause);
    const failure = activationFailure(error);
    expect(failure.result.servingGeneration).toBe('previous');
    expect(switchCurrentCalls).toBe(0);
    expect(cleanupFinalCalls).toBe(1);
    expect(Object.keys(failure.result.timeline?.oldProcessStops ?? {})).toEqual([
      'service',
    ]);
    expect(order).toContain('cleanupFinal:candidate');
    expect(order.lastIndexOf('switchTrafficToCandidate')).toBeLessThan(
      order.indexOf('cleanupFinal:candidate'),
    );
  });
});
