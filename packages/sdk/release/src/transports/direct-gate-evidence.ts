import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { gateToolIdentity } from '../../../src/gate-attestation.ts';
import type { GateToolIdentity } from '../../../src/gate-tool-identity.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { describeSweptRunScratch } from '../../../src/run-scratch-sweep.ts';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { createLocalReleaseMemoryReclaimer } from '../build/local-memory-pause.ts';
import {
  measureSourceGate,
  type SourceGateOperation,
} from '../build/source-gate-timing.ts';
import { partitionReleaseGatesByExecution } from '../contract/commands.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import type { RetiredDeploymentHandoff } from '../deployment/retired-handoff.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { gateStateEnvironment } from '../engine/gate-state.ts';
import {
  type TransportGateEvidence,
  TransportGateEvidenceSchema,
} from '../engine/schema-core.ts';
import { describePauseInterruption } from '../node/memory/pause-restore.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import {
  type ExecutedGateEvidence,
  releaseGateDeclarationDigest,
  sealed,
} from '../plan/gate-execution.ts';
import type { GateMeasurement } from '../plan/gate-measurement-contract.ts';
import { measuringGates } from '../plan/gate-measurements.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseOrchestrationTiming } from '../release/result-schema.ts';
import { localCheckCacheRoot } from '../runner/local-check-cache.ts';
import { checkoutExactCommit, installAndGenerate } from './producer-workspace.ts';
import {
  recordSourceGateProof,
  type SourceGateProof,
  type SourceGateProofOrigin,
} from './source-gate-proof.ts';
import { gatedWithToolCaches } from './source-gate-tool-caches.ts';

export interface DirectSourceGateRun {
  gates: string[];
  timing: ReleaseOrchestrationTiming & { id: 'source-gates' };
  sourceDigest: string;
  toolIdentity: GateToolIdentity;
  execution: ExecutedGateEvidence;
}

/** A green run of the same tree this release counts instead of running its source gates. */
export interface ReusedSourceGateRun {
  gates: string[];
  timing: ReleaseOrchestrationTiming & { id: 'source-gates' };
  sourceDigest: string;
  toolIdentity: GateToolIdentity;
  reused: SourceGateProof;
}

/**
 * Where this machine keeps what the source gates of a project carry between runs: the tool caches
 * and the records of green runs. This user's local-check state of the project, unless the deploy
 * configuration names another root; `release:check` keeps its own there too.
 */
export function operatorStateRoot(input: {
  project: RepositoryReleaseProject;
  operatorStateRoot?: string | undefined;
}): string {
  return input.operatorStateRoot ?? path.join(localCheckCacheRoot(), input.project.id);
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
  project: RepositoryReleaseProject;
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
  /** The repository half: source gates run in a clone of the commit and read nothing of a node. */
  project: RepositoryReleaseProject;
  projectRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  /** Carries the envelope on failure as well as success. */
  onTiming?: (timing: DirectSourceGateRun['timing']) => void;
  /** Where the gate caches and the records of green runs live between runs (`operatorStateRoot`). */
  stateRoot: string;
  /** The name a later release counting this run reads it under. */
  runId: string;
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
        const gates: GateMeasurement[] = [];
        let timing: DirectSourceGateRun['timing'];
        let run: Omit<DirectSourceGateRun, 'timing'>;
        try {
          run = await measuringGates(gates, () =>
            withRunScratch(
              {
                prefix: DIRECT_GATE_SCRATCH_PREFIX,
                onSweep: (swept) => operatorLine(`→ ${describeSweptRunScratch(swept)}`),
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
                return directSourceGateRun({
                  ...input,
                  scratch: scratch.root,
                  operations,
                });
              },
            ),
          );
        } finally {
          const finishedAt = new Date();
          timing = {
            id: 'source-gates',
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: finishedAt.getTime() - startedAt.getTime(),
            operations,
            ...(gates.length > 0 ? { gates } : {}),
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
  project: RepositoryReleaseProject;
  projectRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  scratch: string;
  operations: SourceGateOperation[];
  stateRoot: string;
  runId: string;
  signal?: AbortSignal;
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<Omit<DirectSourceGateRun, 'timing'>> {
  input.signal?.throwIfAborted();
  const workspace = path.join(input.scratch, 'workspace');
  /* The scratch goes with the run, and the gates' state with it. */
  const gateState = path.join(input.scratch, 'state');
  const stateEnvironment = gateStateEnvironment({
    project: input.project,
    stateRoot: gateState,
  });
  const generated = await measureSourceGate(
    input.operations,
    'workspace-prepare',
    async () => {
      input.signal?.throwIfAborted();
      await mkdirExactMode(gateState, { mode: 0o750, recursive: true });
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
  const { execution, warm } = await gatedWithToolCaches({
    ...input,
    workspace,
    generated,
    stateEnvironment,
  });
  input.signal?.throwIfAborted();
  const run = {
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
  await recordGreenRun({ ...input, workspace, gates: run.gates, warm });
  return run;
}

/**
 * Keep the green run for a later release of the same tree (`findSourceGateProof`). A run that read
 * a retired deployment's handed-over state read something besides its tree, and is not kept. The
 * record is an accelerator in the operator's home: a failure to write it is said and costs the
 * next release its count, never this one its verdict.
 */
async function recordGreenRun(input: {
  project: RepositoryReleaseProject;
  sha: string;
  workspace: string;
  stateRoot: string;
  runId: string;
  gates: readonly string[];
  warm: boolean;
  operations: SourceGateOperation[];
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<void> {
  if (input.gates.length === 0) return;
  await measureSourceGate(
    input.operations,
    'proof-record',
    async () => {
      if (input.retiredHandoff)
        return 'not recorded: the gates read a retired deployment';
      return recordSourceGateProof({
        stateRoot: input.stateRoot,
        project: input.project,
        repositoryRoot: input.workspace,
        sha: input.sha,
        gates: input.gates,
        fromScratch: !input.warm,
        runId: input.runId,
      }).then(
        (outcome) =>
          outcome === 'recorded'
            ? `recorded ${input.runId}`
            : 'not recorded: a gate reads the network',
        (error: unknown) =>
          `not recorded: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
    (detail) => detail,
  );
}

export async function runnerDigest(file: string): Promise<string> {
  return fileSha256(file);
}

export function sealDirectGateEvidence(input: {
  run: DirectSourceGateRun | ReusedSourceGateRun;
  project: ReleaseProject;
  plan: ComponentReleasePlan;
  sha: string;
  invocationId: string;
  runnerSha256: string;
}): TransportGateEvidence {
  const reusedFrom: SourceGateProofOrigin | null =
    'reused' in input.run
      ? { runId: input.run.reused.runId, recordedAt: input.run.reused.recordedAt }
      : null;
  if ('reused' in input.run) {
    if (
      input.run.reused.declarationDigest !==
        releaseGateDeclarationDigest(input.project) ||
      canonicalDigest(input.run.gates) !== canonicalDigest(input.run.reused.gates)
    )
      throw new Error('Reused gate evidence does not match the recorded run');
  } else if (
    !sealed(input.run.execution) ||
    input.run.execution.declarationDigest !==
      releaseGateDeclarationDigest(input.project) ||
    canonicalDigest(input.run.gates) !== canonicalDigest(input.run.execution.gates)
  )
    throw new Error('Direct gate evidence requires engine-issued execution');
  /* What each gate spent is the release result's to report; the evidence proves the run, not its cost. */
  const { gates: _spent, ...timing } = input.run.timing;
  const content = {
    schemaVersion: 4,
    sha: input.sha,
    gates: input.run.gates,
    timing,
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
      ...(reusedFrom ? { reusedFrom } : {}),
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
