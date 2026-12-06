import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalDigest,
  describeSweptRunScratch,
  fileSha256,
  type GateToolIdentity,
  gateToolIdentity,
  mkdirExactMode,
  withRunScratch,
} from '../../../src/index.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { createLocalReleaseMemoryReclaimer } from '../build/local-memory-pause.ts';
import {
  measureSourceGate,
  type SourceGateOperation,
} from '../build/source-gate-timing.ts';
import { partitionReleaseGatesByExecution } from '../contract/commands.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  type RetiredDeploymentHandoff,
  withMaterializedRetiredHandoff,
} from '../deployment/retired-handoff.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import type { ExecutedCommandWitness } from '../engine/command-satisfaction.ts';
import {
  describeGateCacheOutcome,
  restoreGateCaches,
  saveGateCaches,
} from '../engine/gate-cache.ts';
import { gateStateEnvironment } from '../engine/gate-state.ts';
import {
  type TransportGateEvidence,
  TransportGateEvidenceSchema,
} from '../engine/schema-core.ts';
import { describePauseInterruption } from '../node/memory/pause-restore.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import {
  type ExecutedGateEvidence,
  executeOwnedReleaseGates,
  releaseGateDeclarationDigest,
  sealed,
} from '../plan/gate-execution.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseOrchestrationTiming } from '../release/result-schema.ts';
import { holdLocalCheckState, localCheckCacheRoot } from '../runner/local-check-cache.ts';
import { checkoutExactCommit, installAndGenerate } from './producer-workspace.ts';

export interface DirectSourceGateRun {
  gates: string[];
  timing: ReleaseOrchestrationTiming & { id: 'source-gates' };
  sourceDigest: string;
  toolIdentity: GateToolIdentity;
  execution: ExecutedGateEvidence;
}

export async function exactSourceDigest(input: {
  repositoryRoot: string;
  sha: string;
}): Promise<string> {
  const tree = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', `${input.sha}^{tree}`],
      cwd: input.repositoryRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  return canonicalDigest({ sha: input.sha, tree });
}

export function directGateDeclarationDigest(input: {
  project: ReleaseProject;
  sourceDigest: string;
  runnerSha256: string;
  toolIdentity: GateToolIdentity;
}): string {
  return canonicalDigest({
    sourceDigest: input.sourceDigest,
    runnerSha256: input.runnerSha256,
    toolIdentity: input.toolIdentity,
    declarationDigest: releaseGateDeclarationDigest(input.project),
  });
}

export async function executeDirectSourceGateRun(input: {
  project: ReleaseProject;
  projectRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  /** Carries the envelope on failure as well as success. */
  onTiming?: (timing: DirectSourceGateRun['timing']) => void;
  /** Where declared gate caches live between runs; this user's local-check state by default. */
  gateCacheStateRoot?: string;
  /** Stops the local source gates when a parallel prewarm has already refused the release. */
  signal?: AbortSignal;
  /** Verified retired-deployment handoff for relocated pre-activation source gates. */
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<DirectSourceGateRun | null> {
  const declared = partitionReleaseGatesByExecution(input.project, input.plan).source;
  if (declared.length === 0) return null;
  input.signal?.throwIfAborted();
  activeReleaseProgress()?.enter('local');
  /*
   * The workspace is a full clone plus its own installed dependencies — 2.7 and
   * 5.0 GB were measured on a shared host — and a `finally` gives that back for
   * every ending except the one that actually happened: a run killed by a
   * signal never reaches it. Two of those in a day left 7.7 GB behind, the disk
   * fell to 1.8 GB free, and the next three runs failed inside a database with
   * no space to write, which reads exactly like a defect in the code under test.
   *
   * So the directory is held the way this repository already holds the others:
   * removed on every exit the process can observe, including a signal, and
   * swept by the next run of the same prefix when the process was killed with
   * one it cannot. No new mechanism — the mechanism existed and this, the
   * largest producer of scratch in the engine, was not using it.
   */
  /*
   * The bench is the operator's machine, where no node admits builds: a command
   * declaring `buildResourceLimits` — install, generate or a gate — has nothing
   * to enforce them and was refused outright. It runs as a local check does,
   * reported `not-enforced`; the limits keep their meaning on the node.
   */
  const reclaimer = createLocalReleaseMemoryReclaimer({
    runContext: {
      admissionId: null,
      label: `${input.project.id}-deploy-source-gates`,
      project: input.project.id,
      kind: 'release',
    },
  });
  let interrupted = false;
  let interruptionDetail: string | undefined;
  try {
    return await runLocalBuildResourceCheck(
      async () => {
        const startedAt = new Date();
        const operations: SourceGateOperation[] = [];
        let timing: DirectSourceGateRun['timing'];
        let run: Omit<DirectSourceGateRun, 'timing'>;
        try {
          run = await withRunScratch(
            {
              prefix: DIRECT_GATE_SCRATCH_PREFIX,
              onSweep: (swept) => console.log(`→ ${describeSweptRunScratch(swept)}`),
              onCleanupOperation: (operation) => operations.push(operation),
            },
            (scratch) => {
              const acquiredAt = new Date();
              operations.push({
                id: 'workspace-acquire',
                startedAt: startedAt.toISOString(),
                finishedAt: acquiredAt.toISOString(),
                durationMs: acquiredAt.getTime() - startedAt.getTime(),
                status: 'succeeded',
                detail: null,
              });
              return directSourceGateRun({ ...input, scratch: scratch.root, operations });
            },
          );
        } finally {
          const finishedAt = new Date();
          timing = {
            id: 'source-gates',
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: finishedAt.getTime() - startedAt.getTime(),
            operations,
          };
          input.onTiming?.(timing);
        }
        return { ...run, timing };
      },
      { reclaimMemory: reclaimer.reclaim },
    );
  } catch (error) {
    interrupted = true;
    interruptionDetail = describePauseInterruption(error);
    throw error;
  } finally {
    await reclaimer.restore(
      interrupted ? { interrupted: true, detail: interruptionDetail ?? null } : undefined,
    );
  }
}

/** The prefix these workspaces are named with, stated once and swept by name. */
const DIRECT_GATE_SCRATCH_PREFIX = 'devkit-direct-gates';

/**
 * What a gate run may take beyond its checkout: dependencies linked from the
 * package manager's cache, generated code, build outputs, test scratch.
 */
const GATE_WORKSPACE_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Refuse a gate run the disk cannot hold, before it writes anything.
 *
 * The runs share a host with agent sessions, development servers and a
 * database. One that filled the disk failed every neighbour with `ENOSPC` and
 * then reported its own failure as a defect in the code under test. Measured
 * here: the checkout is the tree at the release SHA, and the reserve covers the
 * rest.
 */
export async function assertGateWorkspaceFits(input: {
  projectRoot: string;
  scratch: string;
  sha: string;
  freeBytes?: (directory: string) => Promise<number>;
  signal?: AbortSignal;
}): Promise<void> {
  const listing = (
    await runStageCommand({
      command: 'git',
      args: ['ls-tree', '-r', '-l', input.sha],
      cwd: input.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
      output: {
        capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES },
        exit: 'require-zero',
      },
    })
  ).stdout;
  let treeBytes = 0;
  for (const line of listing.split('\n')) {
    const size = Number(line.split(/\s+/)[3]);
    if (Number.isFinite(size)) treeBytes += size;
  }
  const free = await (
    input.freeBytes ??
    (async (directory: string) => {
      const stats = await statfs(directory);
      return stats.bavail * stats.bsize;
    })
  )(input.scratch);
  const needed = treeBytes + GATE_WORKSPACE_RESERVE_BYTES;
  if (free < needed) {
    const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(2);
    throw new Error(
      `gate-workspace-would-not-fit: ${gib(free)} GiB free under ${input.scratch}, and a gate run needs ${gib(treeBytes)} GiB for the checkout plus ${gib(GATE_WORKSPACE_RESERVE_BYTES)} GiB reserve. Nothing was written; free space and run again.`,
    );
  }
}

async function directSourceGateRun(input: {
  project: ReleaseProject;
  projectRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  scratch: string;
  operations: SourceGateOperation[];
  gateCacheStateRoot?: string;
  signal?: AbortSignal;
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<Omit<DirectSourceGateRun, 'timing'>> {
  input.signal?.throwIfAborted();
  const workspace = path.join(input.scratch, 'workspace');
  /* The scratch goes with the run, and the gates' state with it. */
  const stateRoot = path.join(input.scratch, 'state');
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  const stateEnvironment = gateStateEnvironment({ project: input.project, stateRoot });
  const generated = await measureSourceGate(
    input.operations,
    'workspace-prepare',
    async () => {
      input.signal?.throwIfAborted();
      await assertGateWorkspaceFits({
        projectRoot: input.projectRoot,
        scratch: input.scratch,
        sha: input.sha,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.signal?.throwIfAborted();
      await checkoutExactCommit({
        projectRoot: input.projectRoot,
        workspace,
        sha: input.sha,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.signal?.throwIfAborted();
      return installAndGenerate({
        project: input.project,
        projectRoot: input.projectRoot,
        workspace,
        stateEnvironment,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
  );
  input.signal?.throwIfAborted();
  const execution = await gatedWithToolCaches({
    ...input,
    workspace,
    generated,
    stateEnvironment,
  });
  input.signal?.throwIfAborted();
  return {
    gates: [...execution.gates],
    execution,
    sourceDigest: await measureSourceGate(input.operations, 'source-digest', () =>
      exactSourceDigest({
        repositoryRoot: workspace,
        sha: input.sha,
      }),
    ),
    toolIdentity: await measureSourceGate(input.operations, 'tool-identity', async () =>
      gateToolIdentity(),
    ),
  };
}

/**
 * Run the source gates between the restore and the save of the gate caches the project declares.
 *
 * The clone is fresh for every release, so without this a tool's incremental state never
 * outlived one run: a type check of 79 s and 6.7 GiB cold ran that way every time, where 5.5 s
 * and 1.1 GiB were enough with its build info. The caches are kept where this user's local
 * checks keep their state, under the same lock and the same retirement by age, and are restored
 * and saved by the functions a node uses: one key, one manifest, one pruning rule. A project
 * that declares none takes the path it always took.
 */
async function gatedWithToolCaches(input: {
  project: ReleaseProject;
  plan: ComponentReleasePlan;
  workspace: string;
  operations: SourceGateOperation[];
  generated: ExecutedCommandWitness | null;
  gateCacheStateRoot?: string;
  stateEnvironment: Record<string, string>;
  signal?: AbortSignal;
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<ExecutedGateEvidence> {
  const gates = (alreadyExecuted: readonly NonNullable<typeof input.generated>[]) =>
    measureSourceGate(input.operations, 'gate-execution', () =>
      withMaterializedRetiredHandoff(
        input.retiredHandoff,
        (handoffEnv) =>
          executeOwnedReleaseGates({
            project: input.project,
            projectRoot: input.workspace,
            plan: input.plan,
            executing: 'source',
            env: { ...input.stateEnvironment, ...handoffEnv },
            ...(input.signal ? { signal: input.signal } : {}),
            ...(alreadyExecuted.length ? { alreadyExecuted } : {}),
          }),
        { repositoryRoot: input.workspace },
      ),
    );
  if (input.project.gateCaches.length === 0)
    return gates(input.generated ? [input.generated] : []);
  const stateRoot =
    input.gateCacheStateRoot ?? path.join(localCheckCacheRoot(), input.project.id);
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  /* The engine's identity in the key: on a node it is the runner's digest, here the installed suite. */
  const suite = `suite-${
    z
      .object({ version: z.string().min(1) })
      .parse(await Bun.file(path.join(devkitPackageRoot, 'package.json')).json()).version
  }`;
  let held = false;
  const cached = holdLocalCheckState(
    stateRoot,
    async () => {
      held = true;
      const restored = await measureSourceGate(
        input.operations,
        'gate-cache-restore',
        () =>
          restoreGateCaches({
            project: input.project,
            releaseRoot: input.workspace,
            stateRoot,
            runnerSha256: suite,
            planKind: input.plan.kind,
            plannedGates: partitionReleaseGatesByExecution(input.project, input.plan)
              .source,
          }),
        (outcomes) => outcomes.map(describeGateCacheOutcome).join(', ') || null,
      );
      /* An attempted restore can replace workspace files; the generate witness is then void. */
      const execution = await gates(
        input.generated && restored.every((outcome) => outcome.skipped)
          ? [input.generated]
          : [],
      );
      input.signal?.throwIfAborted();
      /*
       * The gates have passed, and the cache is an accelerator kept in the operator's home: a full
       * disk there, or another release of the project publishing the same entry at this moment,
       * costs the next run its warm start and never this release its verdict.
       */
      await measureSourceGate(
        input.operations,
        'gate-cache-save',
        () =>
          saveGateCaches({
            project: input.project,
            releaseRoot: input.workspace,
            stateRoot,
            runnerSha256: suite,
          }).then(
            () => null,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          ),
        (failure) => (failure === null ? null : `not saved: ${failure}`),
      );
      return execution;
    },
    input.signal,
  );
  try {
    return await cached;
  } catch (error) {
    if (held || input.signal?.aborted) throw error;
    /* The state could not be held (a removal has its lock): the gates run cold, as before caches. */
    console.log(
      `→ gate caches not used: ${error instanceof Error ? error.message : String(error)}`,
    );
    return gates(input.generated ? [input.generated] : []);
  }
}

export async function runnerDigest(file: string): Promise<string> {
  return fileSha256(file);
}

export function sealDirectGateEvidence(input: {
  run: DirectSourceGateRun;
  project: ReleaseProject;
  plan: ComponentReleasePlan;
  sha: string;
  invocationId: string;
  runnerSha256: string;
}): TransportGateEvidence {
  if (
    !sealed(input.run.execution) ||
    input.run.execution.declarationDigest !==
      releaseGateDeclarationDigest(input.project) ||
    canonicalDigest(input.run.gates) !== canonicalDigest(input.run.execution.gates)
  )
    throw new Error('Direct gate evidence requires engine-issued execution');
  const content = {
    schemaVersion: 4,
    sha: input.sha,
    gates: input.run.gates,
    timing: input.run.timing,
    sourceDigest: input.run.sourceDigest,
    gatePlanDigest: directGateDeclarationDigest({
      project: input.project,
      sourceDigest: input.run.sourceDigest,
      runnerSha256: input.runnerSha256,
      toolIdentity: input.run.toolIdentity,
    }),
    runnerSha256: input.runnerSha256,
    toolIdentity: input.run.toolIdentity,
    provenance: {
      kind: 'direct-operator',
      runId: `direct-${input.invocationId}`,
      invocationId: input.invocationId,
      executor: 'operator-node',
    },
  };
  return TransportGateEvidenceSchema.parse({
    ...content,
    evidenceDigest: canonicalDigest(content),
  });
}

export function assertDirectGateEvidenceIntact(
  evidence: Extract<TransportGateEvidence, { schemaVersion: 3 }>,
): void {
  const { evidenceDigest, ...content } = evidence;
  if (canonicalDigest(content) !== evidenceDigest) {
    throw new Error('Direct gate evidence digest mismatch');
  }
}
