import { describe, expect, test } from 'bun:test';
import { ReleaseMetadataSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import type { ActivationAdmission } from '../src/engine/stages/activation-admission.ts';
import { planActivationActions } from '../src/engine/stages/activation-decisions.ts';
import type { ActivationProcessState } from '../src/engine/stages/activation-process-state.ts';
import {
  assertExactKeys,
  ProcessActivationEvidenceSchema,
  validateSuccessfulProcessActivation,
} from '../src/process/process-activation.ts';
import type { ReleaseProcessDecision } from '../src/process/process-binding.ts';
import { createReleaseFixture } from './project-fixture.ts';

const sha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const releaseRoot = `/srv/example/releases/${sha}`;

function evidence() {
  return ProcessActivationEvidenceSchema.parse({
    schemaVersion: 1,
    planDigest: digest,
    selectedProcesses: ['backend'],
    actions: { backend: 'reload', frontend: 'skip' },
    decisions: {
      backend: { action: 'reload', reason: 'same-target-refresh' },
      frontend: { action: 'skip', reason: 'unselected' },
    },
    bindings: {
      backend: { sha, releaseRoot, outputs: { 'dist/backend': digest } },
      frontend: { sha, releaseRoot, outputs: { 'dist/frontend': digest } },
    },
    before: {
      frontend: {
        pid: 2,
        restartCount: 0,
        startedAt: 1,
        startTime: {
          status: 'known',
          value: 1,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
        status: 'online',
        cwd: `${releaseRoot}/frontend`,
        executable: `${releaseRoot}/dist/frontend/server.js`,
        releaseSha: sha,
        releaseRoot,
        definitionCanonical: true,
      },
    },
    after: {
      backend: {
        pid: 1,
        restartCount: 1,
        startedAt: 2,
        startTime: {
          status: 'known',
          value: 2,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
        status: 'online',
        cwd: `${releaseRoot}/backend`,
        executable: `${releaseRoot}/dist/backend/index.js`,
        releaseSha: sha,
        releaseRoot,
        definitionCanonical: true,
      },
      frontend: {
        pid: 2,
        restartCount: 0,
        startedAt: 1,
        startTime: {
          status: 'known',
          value: 1,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
        status: 'online',
        cwd: `${releaseRoot}/frontend`,
        executable: `${releaseRoot}/dist/frontend/server.js`,
        releaseSha: sha,
        releaseRoot,
        definitionCanonical: true,
      },
    },
    operations: [],
    activatedAt: '2026-08-09T00:00:00.000Z',
  });
}

const processOutputs = {
  backend: ['dist/backend'],
  frontend: ['dist/frontend'],
};

describe('process activation evidence', () => {
  test('rejects non-canonical supervisor operation order', () => {
    const value = evidence();
    expect(() =>
      ProcessActivationEvidenceSchema.parse({
        ...value,
        operations: [
          { id: 'inspect', durationMs: 1 },
          { id: 'start-reload', durationMs: 1 },
        ],
      }),
    ).toThrow('canonical order');
  });

  test('accepts an exact selective result and rejects dynamic map drift', () => {
    validateSuccessfulProcessActivation({
      processOutputs,
      expectedSelectedProcesses: ['backend'],
      planDigest: digest,
      evidence: evidence(),
    });

    const extraAction = evidence();
    extraAction.actions.worker = 'skip';
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend'],
        evidence: extraAction,
      }),
    ).toThrow('Process action keys differ');

    const mutatedSkip = evidence();
    mutatedSkip.actions.frontend = 'reload';
    mutatedSkip.decisions.frontend = {
      action: 'reload',
      reason: 'same-target-refresh',
    };
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend'],
        evidence: mutatedSkip,
      }),
    ).toThrow('contradicts selection');

    const wrongOutputs = evidence();
    const frontendBinding = wrongOutputs.bindings.frontend;
    if (!frontendBinding) throw new Error('Frontend binding fixture is missing');
    frontendBinding.outputs = { 'dist/other': digest };
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend'],
        evidence: wrongOutputs,
      }),
    ).toThrow('binding outputs differ');

    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['frontend'],
        evidence: evidence(),
      }),
    ).toThrow('selection differs from expected plan');

    const unknownSelection = evidence();
    unknownSelection.selectedProcesses = ['backend', 'worker'];
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend', 'worker'],
        evidence: unknownSelection,
      }),
    ).toThrow('Process selection is unknown');

    const missingBefore = evidence();
    delete missingBefore.before.frontend;
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend'],
        evidence: missingBefore,
      }),
    ).toThrow('Skipped process instance changed');

    for (const field of ['pid', 'restartCount', 'startedAt']) {
      const restartedSkip = evidence();
      const frontend = restartedSkip.after.frontend;
      if (!frontend) throw new Error('Frontend snapshot fixture is missing');
      if (field === 'pid') frontend.pid += 1;
      if (field === 'restartCount') frontend.restartCount += 1;
      if (field === 'startedAt') frontend.startedAt += 1;
      expect(() =>
        validateSuccessfulProcessActivation({
          processOutputs,
          expectedSelectedProcesses: ['backend'],
          evidence: restartedSkip,
        }),
      ).toThrow('Skipped process instance changed');
    }
  });

  test('requires strategy-specific evidence only for a changed target binding', () => {
    const previousSha = 'c'.repeat(40);
    const changed = evidence();
    changed.actions.backend = 'reconcile';
    changed.decisions.backend = {
      action: 'reconcile',
      reason: 'target-binding-change',
    };
    changed.before.backend = {
      pid: 9,
      restartCount: 0,
      startedAt: 1,
      status: 'online',
      cwd: `/srv/example/releases/${previousSha}`,
      executable: `/srv/example/releases/${previousSha}/dist/backend/index.js`,
      releaseSha: previousSha,
      releaseRoot: `/srv/example/releases/${previousSha}`,
      definitionCanonical: true,
    };
    expect(
      ProcessActivationEvidenceSchema.parse({
        ...changed,
        targetBindingStrategy: 'disruptive',
        handoff: null,
        interruptionMs: null,
      }).interruptionMs,
    ).toBeNull();
    expect(() =>
      ProcessActivationEvidenceSchema.parse({
        ...changed,
        targetBindingStrategy: 'zero-downtime',
        handoff: null,
        interruptionMs: null,
      }),
    ).toThrow('requires handoff evidence');
    expect(
      ProcessActivationEvidenceSchema.parse({
        ...changed,
        targetBindingStrategy: 'disruptive',
        handoff: null,
        interruptionMs: 25,
      }).interruptionMs,
    ).toBe(25);

    const companionSha = 'd'.repeat(40);
    const mixed = structuredClone(changed);
    const frontendBinding = mixed.bindings.frontend;
    const frontendBefore = mixed.before.frontend;
    const frontendAfter = mixed.after.frontend;
    if (!frontendBinding || !frontendBefore || !frontendAfter) {
      throw new Error('Frontend mixed-binding fixture is incomplete');
    }
    frontendBinding.sha = companionSha;
    frontendBinding.releaseRoot = `/srv/example/releases/${companionSha}`;
    for (const snapshot of [frontendBefore, frontendAfter]) {
      snapshot.releaseSha = companionSha;
      snapshot.releaseRoot = `/srv/example/releases/${companionSha}`;
      snapshot.cwd = `/srv/example/releases/${companionSha}/frontend`;
      snapshot.executable = `/srv/example/releases/${companionSha}/dist/frontend/server.js`;
    }
    const mixedHandoff = {
      mode: 'target-binding',
      previousShas: [previousSha, companionSha].sort(),
      targetSha: sha,
      states: [
        'old-serving',
        'target-starting',
        'target-ready',
        'traffic-switched',
        'old-stopped',
      ],
    };
    expect(
      ProcessActivationEvidenceSchema.parse({
        ...mixed,
        targetBindingStrategy: 'zero-downtime',
        handoff: mixedHandoff,
        servingGeneration: 'target',
        interruptionMs: 0,
      }).handoff?.previousShas,
    ).toEqual([previousSha, companionSha].sort());
    expect(() =>
      ProcessActivationEvidenceSchema.parse({
        ...mixed,
        targetBindingStrategy: 'zero-downtime',
        handoff: { ...mixedHandoff, previousShas: [previousSha] },
        servingGeneration: 'target',
        interruptionMs: 0,
      }),
    ).toThrow('differ from the observed serving set');
  });

  test('assertExactKeys handles arbitrary key order without mutating expected and reports missing or extra keys with context', () => {
    const expected = ['worker', 'backend', 'frontend'];
    assertExactKeys('Process binding', expected, {
      frontend: 1,
      worker: 2,
      backend: 3,
    });
    expect(expected).toEqual(['worker', 'backend', 'frontend']);

    expect(() =>
      assertExactKeys('Process binding', expected, {
        backend: 1,
        frontend: 2,
      }),
    ).toThrow('Process binding keys differ: backend, frontend');

    expect(() =>
      assertExactKeys('Process binding', expected, {
        backend: 1,
        frontend: 2,
        worker: 3,
        extra: 4,
      }),
    ).toThrow('Process binding keys differ: backend, extra, frontend, worker');
  });

  test('both activation evidence validation and activation decision planning pass regardless of key order and fail with operation context on drift', async () => {
    const base = evidence();
    const reversedEvidence = ProcessActivationEvidenceSchema.parse({
      ...base,
      actions: { frontend: 'skip', backend: 'reload' },
      decisions: {
        frontend: { action: 'skip', reason: 'unselected' },
        backend: { action: 'reload', reason: 'same-target-refresh' },
      },
      bindings: {
        frontend: base.bindings.frontend,
        backend: base.bindings.backend,
      },
      after: {
        frontend: base.after.frontend,
        backend: base.after.backend,
      },
    });
    validateSuccessfulProcessActivation({
      processOutputs: {
        frontend: ['dist/frontend'],
        backend: ['dist/backend'],
      },
      expectedSelectedProcesses: ['backend'],
      planDigest: digest,
      evidence: reversedEvidence,
    });

    const missingBinding = structuredClone(reversedEvidence);
    delete missingBinding.bindings.frontend;
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs,
        expectedSelectedProcesses: ['backend'],
        planDigest: digest,
        evidence: missingBinding,
      }),
    ).toThrow('Process binding keys differ: backend');

    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const metadata = ReleaseMetadataSchema.parse({
      sha: fixture.sha,
      subject: 'fixture',
      runtime: { name: 'bun', version: Bun.version, lockfileSha256: digest },
      preparedAt: '2026-08-09T00:00:00.000Z',
      previousSha: null,
      activatedAt: null,
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'fixture', gates: [] },
      processActivation: null,
      processActivationIntent: null,
      activationPlan: null,
      routeCheckpoints: null,
    });
    const admission: ActivationAdmission = {
      layout,
      metadata,
      activeSha: null,
      sameRelease: false,
      targetBindingStrategy: 'disruptive',
      allNames: ['backend', 'frontend'],
      selected: new Set(['backend']),
      selectedProcesses: ['backend'],
      unselectedProcesses: ['frontend'],
      processOutputs,
      planDigest: digest,
      previouslyVerified: false,
    };
    const state: ActivationProcessState = {
      processContext: {
        project: fixture.project,
        sha: fixture.sha,
        releaseRoot: layout.releaseRoot,
        currentLink: layout.currentLink,
        stateRoot: layout.stateRoot,
      },
      before: {},
      maintenanceQuiescence: undefined,
      recoverySnapshots: {},
      candidateRouteCheckpoints: [],
      previousBindings: {},
    };
    const planWith = (decisions: Record<string, ReleaseProcessDecision>) =>
      planActivationActions(
        {
          ...fixture.options,
          project: {
            ...fixture.project,
            processSupervisor: {
              ...fixture.project.processSupervisor,
              plan: async () => decisions,
            },
          },
        },
        admission,
        state,
        base.bindings,
      );

    const planned = await planWith({
      frontend: { action: 'skip', reason: 'unselected' },
      backend: { action: 'reload', reason: 'same-target-refresh' },
    });
    expect(planned.actions).toEqual({ frontend: 'skip', backend: 'reload' });

    await expect(
      planWith({
        backend: { action: 'reload', reason: 'same-target-refresh' },
      }),
    ).rejects.toThrow('Process decision keys differ: backend');

    await expect(
      planWith({
        backend: { action: 'reload', reason: 'same-target-refresh' },
        frontend: { action: 'skip', reason: 'unselected' },
        worker: { action: 'skip', reason: 'unselected' },
      }),
    ).rejects.toThrow('Process decision keys differ: backend, frontend, worker');
  });
});
