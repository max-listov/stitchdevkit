import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { observeProcessInstance } from 'stitchkit/process';
import type { Pm2App } from '../src/adapters/pm2-definition.ts';
import { readAuthenticatedPm2PredecessorBinding } from '../src/adapters/pm2-predecessor-binding.ts';
import { resolvePm2PredecessorReplacements } from '../src/adapters/pm2-predecessor-replacement.ts';
import { verifyPm2PredecessorStopTimeouts } from '../src/adapters/pm2-predecessor-stop-timeout.ts';
import {
  type Pm2StopRow,
  stopInstanceDigest,
} from '../src/adapters/pm2-stop-instance.ts';
import {
  adoptedRuntimeStatePathsForPredecessor,
  readAuthenticatedPm2PredecessorForContext,
  resolvePm2StopPolicies,
} from '../src/adapters/pm2-stop-policy.ts';
import { Pm2StopPolicyRetirementSchema } from '../src/adapters/pm2-stop-policy-retirement-contract.ts';
import {
  pm2StopPolicyRetirementFile,
  readPm2StopPolicyRetirement,
} from '../src/adapters/pm2-stop-policy-retirement-store.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessActivationPlan,
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  type PredecessorStopPolicyAdoption,
  PredecessorStopPolicyAdoptionSchema,
  type StopExitPolicy,
} from '../src/contract/stop-exit-policy.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import type { Pm2PredecessorReplacementRequest } from '../src/supervisor/pm2-predecessor-replacement-contract.ts';
import {
  RETIREMENT_PROCESS,
  retirementActivation,
  retirementIdentity,
  retirementMetadata,
} from './fixtures/pm2-stop-policy-retirement-state.ts';
import { createReleaseFixture } from './project-fixture.ts';

const ROUTE_CACHE = 'web/.next/server/route-cache';
const SIGNAL_POLICY: StopExitPolicy = {
  kind: 'signal-exit-code',
  codes: [130, 143],
};

async function nextTransitionFixture(input?: {
  prepopulateRouteCacheBeforeActivation?: boolean;
}) {
  const f = await createReleaseFixture();
  const stateRoot = path.join(f.runtimeRoot, 'state');
  const currentLink = path.join(f.runtimeRoot, 'current');
  const oldSha = f.sha;
  const fixedSha = 'b'.repeat(40);
  const nextSha = 'c'.repeat(40);
  const oldRoot = path.join(f.runtimeRoot, 'releases', oldSha);
  const fixedRoot = path.join(f.runtimeRoot, 'releases', fixedSha);
  const nextRoot = path.join(f.runtimeRoot, 'releases', nextSha);

  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  for (const root of [oldRoot, fixedRoot, nextRoot]) {
    await mkdir(path.join(root, 'web/.next/server/app'), { recursive: true });
    await writeFile(path.join(root, 'web/start.js'), 'console.log("next");\n');
    await writeFile(path.join(root, 'web/.next/BUILD_ID'), 'build-1\n');
    await writeFile(
      path.join(root, 'web/.next/server/app/index.html'),
      '<html>ok</html>\n',
    );
  }
  if (input?.prepopulateRouteCacheBeforeActivation) {
    await mkdir(path.join(oldRoot, ROUTE_CACHE), { recursive: true });
    await writeFile(path.join(oldRoot, ROUTE_CACHE, 'seed.meta'), '{"seed":true}\n');
  }

  let servingSnapshot: ReleaseProcessSnapshot | null = null;
  const supervisor: ReleaseProcessSupervisor = {
    id: 'pm2',
    capabilities: { targetBindingHandoff: false },
    async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
      return servingSnapshot ? { [RETIREMENT_PROCESS]: servingSnapshot } : {};
    },
    async plan() {
      return {
        [RETIREMENT_PROCESS]: { action: 'reconcile', reason: 'target-binding-change' },
      };
    },
    async activate() {
      throw new Error('Unexpected supervisor activation in unit fixture');
    },
    async assertHealthy() {},
  };

  const oldProject = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor,
    processes: [
      {
        name: RETIREMENT_PROCESS,
        cwd: 'web',
        executable: 'web/start.js',
        outputs: ['web/start.js', 'web/.next'],
        runtimeStatePaths: [],
        stateRootEnv: [],
        logs: {
          out: 'logs/web-out.log',
          error: 'logs/web-err.log',
          combined: 'logs/web-combined.log',
        },
      },
    ],
  });
  const oldContext: ReleaseProcessContext = {
    project: oldProject,
    sha: oldSha,
    releaseRoot: oldRoot,
    stateRoot,
    currentLink,
  };
  const old = await retirementIdentity(oldContext, 101);
  const oldActivation = retirementActivation({
    sha: oldSha,
    binding: old.binding,
    snapshot: old.snapshot,
  });
  await retirementMetadata(oldContext, oldActivation);

  // Runtime writes Next.js route-cache entries after activation, mutating `.next`.
  await mkdir(path.join(oldRoot, ROUTE_CACHE), { recursive: true });
  await writeFile(
    path.join(oldRoot, ROUTE_CACHE, 'robots.txt.body'),
    'User-agent: *\nAllow: /\n',
  );
  await writeFile(
    path.join(oldRoot, ROUTE_CACHE, 'sitemap.xml.body'),
    '<urlset></urlset>\n',
  );

  const oldGeneration = old.snapshot.runtimeGeneration;
  if (!oldGeneration) throw new Error('Fixture old generation missing');

  const adoptionWithPaths: PredecessorStopPolicyAdoption = {
    processName: RETIREMENT_PROCESS,
    sha: oldSha,
    generationDigest: oldGeneration.digest,
    policy: SIGNAL_POLICY,
    adoptedRuntimeStatePaths: [ROUTE_CACHE],
  };

  const adoptionWithoutPaths: PredecessorStopPolicyAdoption = {
    processName: RETIREMENT_PROCESS,
    sha: oldSha,
    generationDigest: oldGeneration.digest,
    policy: SIGNAL_POLICY,
  };

  const fixedProject = defineReleaseProject({
    ...oldProject,
    processActivation: {
      ...oldProject.processActivation,
      predecessorStopPolicyAdoptions: [adoptionWithPaths],
    },
    processes: oldProject.processes.map((entry) => ({
      ...entry,
      stopExitPolicy: SIGNAL_POLICY,
      runtimeStatePaths: [ROUTE_CACHE],
    })),
  });
  const fixedContext: ReleaseProcessContext = {
    project: fixedProject,
    sha: fixedSha,
    releaseRoot: fixedRoot,
    stateRoot,
    currentLink,
  };
  const fixed = await retirementIdentity(fixedContext, 202);
  servingSnapshot = fixed.snapshot;
  const fixedActivation = retirementActivation({
    sha: fixedSha,
    binding: fixed.binding,
    snapshot: fixed.snapshot,
    before: old.snapshot,
    predecessorBinding: old.binding,
  });
  await retirementMetadata(fixedContext, fixedActivation);
  await writeFile(path.join(stateRoot, 'logs/web-err.log'), '');
  await writeFile(path.join(stateRoot, 'logs/web-combined.log'), '');
  await symlink(fixedRoot, currentLink);

  const nextContext: ReleaseProcessContext = {
    project: fixedProject,
    sha: nextSha,
    releaseRoot: nextRoot,
    stateRoot,
    currentLink,
  };
  const options = ReleaseOptionsSchema.parse({
    command: 'verify',
    sha: fixedSha,
    project: fixedProject,
  });

  return {
    oldRoot,
    fixedRoot,
    oldProject,
    oldContext,
    old,
    oldGeneration,
    fixedProject,
    fixedContext,
    fixed,
    nextContext,
    options,
    adoptionWithPaths,
    adoptionWithoutPaths,
  };
}

describe('predecessor stop-policy adoption with adoptedRuntimeStatePaths', () => {
  test('unblocks mutated Next.js route-cache predecessor cryptographically and retires on verified successor', async () => {
    const f = await nextTransitionFixture();

    // Without adoptedRuntimeStatePaths, mutated route-cache still refuses.
    const withoutAdoptedProject = defineReleaseProject({
      ...f.fixedProject,
      processActivation: {
        ...f.fixedProject.processActivation,
        predecessorStopPolicyAdoptions: [f.adoptionWithoutPaths],
      },
    });
    await expect(
      resolvePm2StopPolicies({
        context: { ...f.fixedContext, project: withoutAdoptedProject },
        names: [RETIREMENT_PROCESS],
        snapshots: { [RETIREMENT_PROCESS]: f.old.snapshot },
      }),
    ).rejects.toThrow('pm2-stop-policy-bytes-unproven');

    // With adoptedRuntimeStatePaths, predecessor authenticates bit-for-bit against binding.outputs.
    expect(
      await adoptedRuntimeStatePathsForPredecessor(
        f.fixedContext,
        RETIREMENT_PROCESS,
        f.oldGeneration,
      ),
    ).toEqual([ROUTE_CACHE]);

    const resolved = await resolvePm2StopPolicies({
      context: f.fixedContext,
      names: [RETIREMENT_PROCESS],
      snapshots: { [RETIREMENT_PROCESS]: f.old.snapshot },
    });
    expect(resolved[RETIREMENT_PROCESS]).toMatchObject({
      source: 'predecessor-adoption',
      generationDigest: f.oldGeneration.digest,
      contract: SIGNAL_POLICY,
    });

    // Full verification of the successor carrying stopExitPolicy + runtimeStatePaths retires the adoption.
    const report = await verifyRelease(f.options, {});
    expect(report.sha).toBe(f.fixedContext.sha);
    const receipt = await readPm2StopPolicyRetirement(
      f.fixedContext,
      f.adoptionWithPaths,
    );
    expect(receipt?.scope.adoption.adoptedRuntimeStatePaths).toEqual([ROUTE_CACHE]);

    // After retirement, adoptedRuntimeStatePathsForPredecessor returns undefined and old predecessor is refused.
    expect(
      await adoptedRuntimeStatePathsForPredecessor(
        f.nextContext,
        RETIREMENT_PROCESS,
        f.oldGeneration,
      ),
    ).toBeUndefined();
    await expect(
      resolvePm2StopPolicies({
        context: f.nextContext,
        names: [RETIREMENT_PROCESS],
        snapshots: { [RETIREMENT_PROCESS]: f.old.snapshot },
      }),
    ).rejects.toThrow('pm2-stop-policy-adoption-retired-predecessor');

    // Successor authenticates cleanly without using adoptedRuntimeStatePaths.
    const nextResolved = await resolvePm2StopPolicies({
      context: f.nextContext,
      names: [RETIREMENT_PROCESS],
      snapshots: { [RETIREMENT_PROCESS]: f.fixed.snapshot },
    });
    expect(nextResolved[RETIREMENT_PROCESS]).toMatchObject({
      source: 'generation',
      generationDigest: f.fixed.snapshot.runtimeGeneration?.digest,
      contract: SIGNAL_POLICY,
    });
  });

  test('negative control: tampering outside adoptedRuntimeStatePaths still fails closed', async () => {
    const f = await nextTransitionFixture();
    await writeFile(
      path.join(f.oldRoot, 'web/.next/server/app/index.html'),
      '<html>tampered</html>\n',
    );
    await expect(
      resolvePm2StopPolicies({
        context: f.fixedContext,
        names: [RETIREMENT_PROCESS],
        snapshots: { [RETIREMENT_PROCESS]: f.old.snapshot },
      }),
    ).rejects.toThrow('pm2-stop-policy-bytes-unproven');
  });

  test('negative control: adopted path that already contained files at activation fails closed', async () => {
    const f = await nextTransitionFixture({
      prepopulateRouteCacheBeforeActivation: true,
    });
    await expect(
      readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, f.oldGeneration, {
        adoptedRuntimeStatePaths: [ROUTE_CACHE],
      }),
    ).rejects.toThrow('pm2-predecessor-binding-unproven');
  });

  test('negative control: rejects non-canonical paths, executable coverage, outside-output paths, and missing successor runtimeStatePaths', async () => {
    const f = await nextTransitionFixture();
    for (const invalidPath of [
      'web/.next/',
      'web/.next/.',
      'web/.next//server/route-cache',
      '../web/.next/server/route-cache',
      'web\\.next\\server\\route-cache',
      '.',
    ]) {
      expect(
        PredecessorStopPolicyAdoptionSchema.safeParse({
          ...f.adoptionWithPaths,
          adoptedRuntimeStatePaths: [invalidPath],
        }).success,
      ).toBeFalse();
      await expect(
        readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, f.oldGeneration, {
          adoptedRuntimeStatePaths: [invalidPath],
        }),
      ).rejects.toThrow('invalid adopted runtimeStatePaths entry');
    }

    // Even when normal output has NOT drifted, invalid adoptedRuntimeStatePaths is unconditionally rejected.
    const cleanGeneration = f.fixed.snapshot.runtimeGeneration;
    if (!cleanGeneration) throw new Error('Clean generation missing');
    await expect(
      readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, cleanGeneration, {
        adoptedRuntimeStatePaths: ['web/.next/'],
      }),
    ).rejects.toThrow('invalid adopted runtimeStatePaths entry');
    await expect(
      readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, cleanGeneration, {
        adoptedRuntimeStatePaths: ['outside/route-cache'],
      }),
    ).rejects.toThrow('outside predecessor outputs');
    await expect(
      readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, cleanGeneration, {
        adoptedRuntimeStatePaths: ['web/start.js'],
      }),
    ).rejects.toThrow('outside predecessor outputs');

    // Executable strictly nested inside a directory output cannot be covered by adoptedRuntimeStatePaths.
    const nestedExecGeneration = {
      ...cleanGeneration,
      process: {
        ...cleanGeneration.process,
        executable: 'web/server/start.js',
        outputs: ['web'],
      },
    };
    await expect(
      readAuthenticatedPm2PredecessorBinding(RETIREMENT_PROCESS, nestedExecGeneration, {
        adoptedRuntimeStatePaths: ['web/server'],
      }),
    ).rejects.toThrow('cannot cover executable');

    // Declaration refuses adoptedRuntimeStatePaths not also declared on candidate process.runtimeStatePaths.
    expect(() =>
      defineReleaseProject({
        ...f.fixedProject,
        processes: f.fixedProject.processes.map((entry) => ({
          ...entry,
          runtimeStatePaths: [],
        })),
      }),
    ).toThrow(
      `adopted runtime state path ${ROUTE_CACHE} must also be declared in process ${RETIREMENT_PROCESS} runtimeStatePaths`,
    );
  });

  test('negative control: retirement schema refuses successor missing adoptedRuntimeStatePaths and corrupt receipt fails closed', async () => {
    const f = await nextTransitionFixture();
    await verifyRelease(f.options, {});
    const receipt = await readPm2StopPolicyRetirement(
      f.fixedContext,
      f.adoptionWithPaths,
    );
    if (!receipt) throw new Error('Expected retirement receipt');
    const successorGen = receipt.successor.snapshot.runtimeGeneration;
    if (!successorGen) throw new Error('Expected successor generation');
    const strippedSuccessorGen = {
      ...successorGen,
      process: { ...successorGen.process, runtimeStatePaths: [] },
    };
    const mutatedContent = {
      ...receipt,
      successor: {
        ...receipt.successor,
        snapshot: {
          ...receipt.successor.snapshot,
          runtimeGeneration: strippedSuccessorGen,
        },
        binding: {
          ...receipt.successor.binding,
          runtimeGeneration: strippedSuccessorGen,
        },
      },
    };
    const { digest: _unused, ...withoutDigest } = mutatedContent;
    expect(
      Pm2StopPolicyRetirementSchema.safeParse({
        ...withoutDigest,
        digest: canonicalDigest(withoutDigest),
      }).success,
    ).toBeFalse();

    // Corrupting the persisted retirement receipt fails closed in adoptedRuntimeStatePathsForPredecessor.
    const receiptPath = path.join(
      f.fixedContext.stateRoot,
      pm2StopPolicyRetirementFile(f.fixedContext, f.adoptionWithPaths),
    );
    await writeFile(receiptPath, '{corrupt json');
    await expect(
      adoptedRuntimeStatePathsForPredecessor(
        f.nextContext,
        RETIREMENT_PROCESS,
        f.oldGeneration,
      ),
    ).rejects.toThrow('pm2-stop-policy-retirement-unproven');
  });

  test('verifyPm2PredecessorStopTimeouts authenticates adopted route-cache predecessor instead of failing instance-unproven', async () => {
    const f = await nextTransitionFixture();
    const withTimeoutProject = defineReleaseProject({
      ...f.fixedProject,
      processes: f.fixedProject.processes.map((entry) => ({
        ...entry,
        stopTimeoutMs: 15_000,
      })),
    });
    const withTimeoutContext: ReleaseProcessContext = {
      ...f.fixedContext,
      project: withTimeoutProject,
      activation: {
        purpose: 'activation',
        sha: f.fixedContext.sha,
        invocationId: null,
        attemptId: '22222222-2222-4222-8222-222222222222',
        activationId: '33333333-3333-4333-8333-333333333333',
      },
    };
    const fixedWithTimeout = await retirementIdentity(withTimeoutContext, 202);
    const liveOldSnapshot: ReleaseProcessSnapshot = {
      ...f.old.snapshot,
      pid: process.pid,
    };
    const liveApp = (killTimeout: number): Pm2App => ({
      name: RETIREMENT_PROCESS,
      pm_id: 19,
      pid: process.pid,
      pm2_env: {
        status: 'online',
        pm_cwd: f.oldGeneration.boot.cwd,
        pm_exec_path: f.oldGeneration.boot.executable,
        exec_interpreter: f.oldGeneration.boot.interpreter ?? 'none',
        kill_timeout: killTimeout,
        pm_uptime: 1,
        restart_time: 0,
        pm_out_log_path: path.join(f.oldContext.stateRoot, 'logs/web-out.log'),
        pm_err_log_path: path.join(f.oldContext.stateRoot, 'logs/web-err.log'),
        pm_log_path: path.join(f.oldContext.stateRoot, 'logs/web-combined.log'),
        DEVKIT_RELEASE_SHA: f.oldGeneration.sha,
        DEVKIT_RELEASE_ROOT: f.oldGeneration.releaseRoot,
      },
    });
    const activationPlan: ReleaseProcessActivationPlan = {
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [RETIREMENT_PROCESS],
      bindings: { [RETIREMENT_PROCESS]: fixedWithTimeout.binding },
      before: { [RETIREMENT_PROCESS]: liveOldSnapshot },
      actions: { [RETIREMENT_PROCESS]: 'reconcile' },
      async switchCurrent() {},
    };

    // Without adoptedRuntimeStatePaths, mutated route-cache causes instance-unproven.
    const withoutAdopted = defineReleaseProject({
      ...withTimeoutProject,
      processActivation: {
        ...withTimeoutProject.processActivation,
        predecessorStopPolicyAdoptions: [f.adoptionWithoutPaths],
      },
    });
    await expect(
      verifyPm2PredecessorStopTimeouts({
        context: { ...withTimeoutContext, project: withoutAdopted },
        activation: activationPlan,
        names: [RETIREMENT_PROCESS],
        apps: [liveApp(15_000)],
        snapshots: { [RETIREMENT_PROCESS]: liveOldSnapshot },
        evidence: [],
      }),
    ).rejects.toThrow('pm2-predecessor-stop-timeout-instance-unproven');

    // With adoptedRuntimeStatePaths and sufficient live kill_timeout, admission succeeds.
    const admitted = await verifyPm2PredecessorStopTimeouts({
      context: withTimeoutContext,
      activation: activationPlan,
      names: [RETIREMENT_PROCESS],
      apps: [liveApp(15_000)],
      snapshots: { [RETIREMENT_PROCESS]: liveOldSnapshot },
      evidence: [],
    });
    expect(admitted[RETIREMENT_PROCESS]?.pm_id).toBe(19);

    // With adoptedRuntimeStatePaths and short live kill_timeout, reports the true insufficient timeout (not instance-unproven).
    await expect(
      verifyPm2PredecessorStopTimeouts({
        context: withTimeoutContext,
        activation: activationPlan,
        names: [RETIREMENT_PROCESS],
        apps: [liveApp(1_600)],
        snapshots: { [RETIREMENT_PROCESS]: liveOldSnapshot },
        evidence: [],
      }),
    ).rejects.toThrow('pm2-predecessor-stop-timeout-insufficient');
  });

  test('retireVerifiedPm2StopPolicyAdoptions skips retirement when retained successor omits an adopted path', async () => {
    const f = await nextTransitionFixture();
    // Build a successor generation that carries stopExitPolicy but omits ROUTE_CACHE.
    const unfixedSuccessorProject = defineReleaseProject({
      ...f.oldProject,
      processes: f.oldProject.processes.map((entry) => ({
        ...entry,
        stopExitPolicy: SIGNAL_POLICY,
        runtimeStatePaths: [],
      })),
    });
    const unfixedSuccessorContext: ReleaseProcessContext = {
      ...f.fixedContext,
      project: unfixedSuccessorProject,
    };
    const unfixedSuccessor = await retirementIdentity(unfixedSuccessorContext, 203);
    const unfixedActivation = retirementActivation({
      sha: f.fixedContext.sha,
      binding: unfixedSuccessor.binding,
      snapshot: unfixedSuccessor.snapshot,
      before: f.old.snapshot,
      predecessorBinding: f.old.binding,
    });
    await retirementMetadata(unfixedSuccessorContext, unfixedActivation);
    const projectObservingUnfixed = defineReleaseProject({
      ...f.fixedProject,
      processSupervisor: {
        ...f.fixedProject.processSupervisor,
        async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
          return { [RETIREMENT_PROCESS]: unfixedSuccessor.snapshot };
        },
      },
    });
    await verifyRelease(
      ReleaseOptionsSchema.parse({
        command: 'verify',
        sha: f.fixedContext.sha,
        project: projectObservingUnfixed,
      }),
      {},
    );
    expect(
      await readPm2StopPolicyRetirement(
        { ...f.fixedContext, project: projectObservingUnfixed },
        f.adoptionWithPaths,
      ),
    ).toBeNull();
  });

  test('shared context helper and resolvePm2PredecessorReplacements honor adoptedRuntimeStatePaths', async () => {
    const f = await nextTransitionFixture();
    expect(
      (
        await readAuthenticatedPm2PredecessorForContext(
          f.fixedContext,
          RETIREMENT_PROCESS,
          f.oldGeneration,
        )
      ).sha,
    ).toBe(f.oldGeneration.sha);

    const observedInstance = await observeProcessInstance(process.pid);
    if (observedInstance.state !== 'observed') {
      throw new Error('Expected native process instance for current test process');
    }
    const row: Pm2StopRow = {
      name: RETIREMENT_PROCESS,
      pm_id: 19,
      pid: process.pid,
      pm2_env: {
        status: 'online',
        pm_cwd: f.oldGeneration.boot.cwd,
        pm_exec_path: f.oldGeneration.boot.executable,
        exec_interpreter: f.oldGeneration.boot.interpreter ?? 'none',
        kill_timeout: 6000,
        pm_uptime: 1,
        restart_time: 0,
        DEVKIT_RELEASE_SHA: f.oldGeneration.sha,
        DEVKIT_RELEASE_ROOT: f.oldGeneration.releaseRoot,
      },
    };
    const liveOldSnapshot: ReleaseProcessSnapshot = {
      ...f.old.snapshot,
      pid: process.pid,
    };
    const replacementRequest: Pm2PredecessorReplacementRequest = {
      candidateSha: f.fixedContext.sha,
      processName: RETIREMENT_PROCESS,
      sha: f.oldGeneration.sha,
      generationDigest: f.oldGeneration.digest,
      pid: process.pid,
      instance: observedInstance.instance,
      instanceDigest: stopInstanceDigest(row),
      acceptsDisruptiveInterruption: true,
      reason: 'Transition predecessor with mutated route-cache',
    };
    const activationContext: ReleaseProcessContext = {
      ...f.fixedContext,
      activation: {
        purpose: 'activation',
        sha: f.fixedContext.sha,
        invocationId: null,
        attemptId: '44444444-4444-4444-8444-444444444444',
        activationId: '55555555-5555-4555-8555-555555555555',
      },
    };
    const probe = {
      id: 'clear-probe',
      command: {
        executable: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({status:"clear"}))'],
      },
      timeoutMs: 5_000,
    };
    const activationInput: ReleaseProcessActivationInput = {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: [RETIREMENT_PROCESS],
      bindings: { [RETIREMENT_PROCESS]: f.fixed.binding },
      before: { [RETIREMENT_PROCESS]: liveOldSnapshot },
      actions: { [RETIREMENT_PROCESS]: 'reconcile' },
      predecessorReplacements: [replacementRequest],
      async checkpoint() {},
      async switchCurrent() {},
    };

    const withoutAdopted = defineReleaseProject({
      ...f.fixedProject,
      processActivation: {
        ...f.fixedProject.processActivation,
        predecessorStopPolicyAdoptions: [f.adoptionWithoutPaths],
      },
    });
    await expect(
      resolvePm2PredecessorReplacements({
        context: { ...activationContext, project: withoutAdopted },
        activation: activationInput,
        snapshots: { [RETIREMENT_PROCESS]: liveOldSnapshot },
        rows: { [RETIREMENT_PROCESS]: row },
        probe,
      }),
    ).rejects.toThrow('pm2-predecessor-binding-unproven');

    const resolved = await resolvePm2PredecessorReplacements({
      context: activationContext,
      activation: activationInput,
      snapshots: { [RETIREMENT_PROCESS]: liveOldSnapshot },
      rows: { [RETIREMENT_PROCESS]: row },
      probe,
    });
    expect(resolved[RETIREMENT_PROCESS]?.generationDigest).toBe(f.oldGeneration.digest);
  });
});
