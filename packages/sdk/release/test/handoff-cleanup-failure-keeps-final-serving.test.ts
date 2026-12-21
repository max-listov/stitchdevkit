import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import { executeTargetBindingHandoff } from '../src/adapters/target-binding-handoff.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { commitProcessActivation } from '../src/engine/stages/activation-commit.ts';
import { ProcessActivationIntentSchema } from '../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessSnapshot,
} from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { formatReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  CANONICAL_PORTS,
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const tempRoot = temporaryRoots();
const STANDBY_PORTS = { API_PORT: '4911', WEB_PORT: '3911' };
const ROUTES = [
  { id: 'api', targetId: 'api' },
  { id: 'web', targetId: 'web' },
];
const SITES = [
  { domain: 'api.example.invalid', environment: 'production', target: 'api', port: 4000 },
  { domain: 'web.example.invalid', environment: 'production', target: 'web', port: 3000 },
];

function snapshot(sha: string, releaseRoot: string, pid: number): ReleaseProcessSnapshot {
  return {
    status: 'online',
    pid,
    restartCount: 1,
    startedAt: 100_000 + pid,
    cwd: releaseRoot,
    executable: '/usr/bin/env',
    releaseSha: sha,
    releaseRoot,
    definitionCanonical: true,
  };
}

class CleanupFailingDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  failStopFor: string | null = null;

  override async start(unit: string): Promise<void> {
    const target = ['api', 'web'].find((name) => unit === `${name}-standby.service`);
    if (!target || !this.standbyContext) return super.start(unit);
    this.calls.push(`start:${unit}`);
    seedStandbyUnits({
      driver: this,
      ...this.standbyContext,
      standbyPorts: STANDBY_PORTS,
      targets: [target === 'api' ? ['api', 'API_PORT', 9101] : ['web', 'WEB_PORT', 9102]],
      startedAt: 500_000,
    });
  }

  override async stop(unit: string): Promise<void> {
    if (this.failStopFor === unit) {
      this.calls.push(`stop-failed:${unit}`);
      throw new Error(`injected standby stop failure for ${unit}`);
    }
    return super.stop(unit);
  }
}

describe('handoff cleanup failure keeps serving final generation and reports interruptionMs honestly', () => {
  test('executeTargetBindingHandoff never stops final or rolls back when cleanupCandidate fails after final is serving', async () => {
    const root = await tempRoot('handoff-cleanup-state-machine-');
    const prevRoot = path.join(root, 'releases', PREVIOUS_SHA);
    const nextRoot = path.join(root, 'releases', TARGET_SHA);
    const trace: string[] = [];
    const router: { route: 'previous' | 'candidate' | 'final' } = { route: 'previous' };
    const warn = spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const processContext: ReleaseProcessContext = {
        project: makeHandoffProject(root, new HandoffSystemdDriver()),
        sha: TARGET_SHA,
        releaseRoot: nextRoot,
        currentLink: path.join(root, 'current'),
        stateRoot: path.join(root, 'state'),
      };
      const activation: ReleaseProcessActivationInput = {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api'],
        bindings: {
          api: { sha: TARGET_SHA, releaseRoot: nextRoot, outputs: {} },
        },
        before: {
          api: snapshot(PREVIOUS_SHA, prevRoot, 1001),
        },
        actions: { api: 'reconcile' },
        async switchCurrent() {
          trace.push('switchCurrent');
        },
        async restoreCurrent() {
          trace.push('restoreCurrent');
        },
      };

      const result = await executeTargetBindingHandoff(
        processContext,
        activation,
        {
          async startCandidate() {
            trace.push('startCandidate');
          },
          async inspectCandidate() {
            return { api: snapshot(TARGET_SHA, nextRoot, 2001) };
          },
          async assertCandidateReady() {},
          async switchTrafficToCandidate() {
            trace.push('switchTrafficToCandidate');
            router.route = 'candidate';
          },
          async observeTraffic() {
            return router.route;
          },
          async assertServing(_ctx, generation) {
            trace.push(`assertServing:${generation}`);
            expect(router.route).toBe(generation);
          },
          async stopPrevious() {
            trace.push('stopPrevious');
          },
          async restorePrevious() {
            trace.push('restorePrevious');
          },
          async inspectPrevious() {
            return { api: snapshot(PREVIOUS_SHA, prevRoot, 1002) };
          },
          async assertPreviousReady() {},
          async startFinal() {
            trace.push('startFinal');
          },
          async inspectFinal() {
            return { api: snapshot(TARGET_SHA, nextRoot, 3001) };
          },
          async assertFinalReady() {},
          async switchTrafficToFinal() {
            trace.push('switchTrafficToFinal');
            router.route = 'final';
          },
          async restoreTraffic() {
            trace.push('restoreTraffic');
            router.route = 'previous';
          },
          async cleanupCandidate() {
            trace.push('cleanupCandidate');
            throw new Error('standby stop timed out');
          },
          async cleanupFinal() {
            trace.push('cleanupFinal');
          },
        },
        {
          supervisorLabel: 'systemd',
          createContext: (base) => base,
        },
      );

      expect(result.servingGeneration).toBe('target');
      expect(result.interruptionMs).toBeNull();
      expect(result.cleanupFailure).toContain('standby stop timed out');
      expect(result.after.api?.pid).toBe(3001);
      expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
      expect(router.route).toBe('final');
      expect(trace).not.toContain('cleanupFinal');
      expect(trace).not.toContain('restoreCurrent');
      expect(trace).not.toContain('restorePrevious');
      expect(trace).not.toContain('restoreTraffic');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('switch handoff keeps canonical final units serving, cleans sibling standbys, persists cleanupFailure, and formats a warning', async () => {
    const runtimeRoot = await tempRoot('handoff-cleanup-switch-');
    const stateRoot = path.join(runtimeRoot, 'state');
    const driver = new CleanupFailingDriver();
    driver.failStopFor = 'api-standby.service';
    const routing = switchInMemory({
      'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
      'zero-downtime-systemd-primary-production-web': '127.0.0.1:3000',
    });
    const through = createSwitchTargetBindingHandoff({
      client: routing.client,
      installedRoutes: async () => {
        const identity = resolveReleaseObservationIdentity(project);
        if (!identity) throw new Error('missing deployment identity');
        return ROUTES.map((route) => ({
          identity,
          routeId: route.id,
          upstream: 'http://127.0.0.1:8080',
        }));
      },
    });
    const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
      probe: { kind: 'http', url: 'http://127.0.0.1:4000/ready', timeoutMs: 2_000 },
      routes: ROUTES,
    });
    const prev = await seedHandoffReleaseTree(
      runtimeRoot,
      PREVIOUS_SHA,
      project,
      CANONICAL_PORTS,
    );
    const next = await seedHandoffReleaseTree(
      runtimeRoot,
      TARGET_SHA,
      project,
      CANONICAL_PORTS,
    );
    const manifest = createProductionRuntimeManifest({
      project,
      repositoryId: 'owner/app',
      placements: placementsFromPassport({ domain: { sites: SITES } }, '.passport.json'),
      issuedPorts: CANONICAL_PORTS,
      releaseSha: TARGET_SHA,
      previousSha: PREVIOUS_SHA,
    });
    await mkdir(path.join(next.releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(next.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
      JSON.stringify(manifest),
    );
    driver.standbyContext = { releaseRoot: next.releaseRoot, stateRoot };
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
      issuedStandbyPorts: STANDBY_PORTS,
    };
    const before = await project.processSupervisor.inspect(context);
    const actions: Record<string, ReleaseProcessAction> = {
      api: 'reconcile',
      worker: 'skip',
      web: 'reconcile',
    };
    const bindings = makeHandoffBindings({
      sha: TARGET_SHA,
      releaseRoot: next.releaseRoot,
      unitShaByProcess: next.unitShaByProcess,
      skipWorker: {
        sha: PREVIOUS_SHA,
        releaseRoot: prev.releaseRoot,
        unitSha: prev.unitShaByProcess.worker ?? '',
      },
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await project.processSupervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api', 'web'],
        bindings,
        before,
        actions,
        async switchCurrent() {},
        async restoreCurrent() {
          throw new Error('restoreCurrent must never run after final is serving');
        },
      });

      expect(result.servingGeneration).toBe('target');
      expect(result.interruptionMs).toBeNull();
      expect(result.cleanupFailure).toContain(
        'injected standby stop failure for api-standby.service',
      );
      expect(driver.units.get('api.service')?.state).toBe('active');
      expect(driver.units.get('web.service')?.state).toBe('active');
      expect(result.after.api?.releaseSha).toBe(TARGET_SHA);
      expect(result.after.web?.releaseSha).toBe(TARGET_SHA);
      expect(routing.target('zero-downtime-systemd-primary-production-api')).toBe(
        '127.0.0.1:4000',
      );
      expect(routing.target('zero-downtime-systemd-primary-production-web')).toBe(
        '127.0.0.1:3000',
      );
      /* Sibling standby unit was still retired and api-standby unit file was still restored. */
      expect(driver.calls).toContain('stop:web-standby.service');
      expect(driver.calls).toContain('restoreUnit:web-standby.service');
      expect(driver.calls).toContain('restoreUnit:api-standby.service');
      expect(driver.calls.filter((call) => call === 'stop:api.service')).toHaveLength(1);
      expect(driver.calls.filter((call) => call === 'stop:web.service')).toHaveLength(1);

      /* Commit path preserves cleanupFailure into durable activation evidence and command summary. */
      const options = ReleaseOptionsSchema.parse({
        command: 'verify',
        sha: TARGET_SHA,
        project,
      });
      const layout = createReleaseLayout(options);
      await writeReleaseMetadata(
        layout,
        ReleaseMetadataSchema.parse({
          sha: TARGET_SHA,
          subject: 'cleanup failure evidence',
          runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
          preparedAt: new Date().toISOString(),
          previousSha: PREVIOUS_SHA,
          activatedAt: null,
          logOffsets: null,
          preflightProbes: {},
          gateEvidence: { mode: 'executed', reason: 'cleanup warning test', gates: [] },
        }),
      );
      const intent = ProcessActivationIntentSchema.parse({
        schemaVersion: 1,
        planDigest: '0'.repeat(64),
        targetBindingStrategy: 'zero-downtime',
        selectedProcesses: ['api', 'web'],
        actions,
        intendedBindings: bindings,
        previousBindings: {},
        before,
        createdAt: new Date().toISOString(),
      });
      let switched = false;
      const evidence = await commitProcessActivation({
        options,
        layout,
        intent,
        logOffsets: {},
        processOutputs: { api: [], worker: [], web: [] },
        sameRelease: false,
        previouslyVerified: false,
        candidateRouteCheckpoints: [],
        routeComposition: null,
        isCurrentSwitched: () => switched,
        async activate() {
          switched = true;
          return result;
        },
      });
      expect(evidence.cleanupFailure).toBe(result.cleanupFailure);
      expect(evidence.interruptionMs).toBeNull();

      const commandResult = ReleaseCommandResultSchema.parse({
        schemaVersion: 4,
        command: 'deploy',
        status: 'succeeded',
        sha: TARGET_SHA,
        transport: 'local',
        runId: null,
        invocationId: null,
        observation: null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 100,
        orchestration: [],
        unattributedOrchestration: [],
        stages: [],
        cleanup: null,
        freshVerification: null,
        verificationOperations: [],
        activationOperations: [],
        plan: null,
        plannedStages: null,
        database: null,
        releaseIntent: { status: 'not-provided' },
        candidate: null,
        processActions: actions,
        processDecisions: {},
        processActivation: evidence,
        recovery: null,
        attemptId: null,
        recoverySteps: [],
        recoveryReasons: [],
        serviceAvailability: {
          status: 'not-measured',
          targetBindingStrategy: 'zero-downtime',
          interruptionMs: null,
        },
        publication: null,
        probes: {},
        reportPaths: [],
        slo: null,
        mirror: null,
        prepareCache: null,
        buildCaches: [],
        failure: null,
      });
      const summary = formatReleaseResult(commandResult);
      expect(summary).toContain(
        'standby     cleanup failed (serving release unaffected)',
      );
      expect(summary).toContain('injected standby stop failure for api-standby.service');
      expect(summary).toContain('downtime not measured');
    } finally {
      warn.mockRestore();
    }
  });
});
