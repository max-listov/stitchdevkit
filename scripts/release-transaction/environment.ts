import os from 'node:os';
import path from 'node:path';
import {
  defaultPublicationRoot,
  type HeldNodeRun,
  hostAppsPlatformPaths,
  measureReleaseHeadroom,
  type NodeRunPlace,
  nodeRunEnvelope,
  readNodeRunPolicy,
  releaseHeadroomRefusal,
  releaseHeadroomRequirement,
} from 'stitchdevkit/release';
import { admitReleaseHeadroom } from '../../packages/sdk/release/src/node/memory/headroom-admission.ts';
import {
  pauseForRelease,
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../../packages/sdk/release/src/node/memory/stand-pause.ts';
import { releaseMemoryListDrift } from '../../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import {
  formatRunProgressEnvironment,
  RUN_PROGRESS_ENVIRONMENT,
} from '../../packages/sdk/src/run-progress-contract.ts';
import { GATE_RUNTIME_MAX_SECONDS, type GateScope } from '../gate-scope.ts';
import { readScopeMemory, type ScopeMemoryReader } from '../gate-scope-memory.ts';
import type { ReleaseOwnerProfile } from './contract.ts';
import { besideGatesMemoryMb } from './gate-run.ts';
import { type HostCommand, runHostCommand } from './host-command.ts';
import { verifyReleaseOwnerInstallationPolicy } from './operator-policy.ts';

/** The system scope the gates run in, and the command prefix that opens it. */
export interface GateSystemScope {
  wrapper: readonly string[];
  scope: GateScope | null;
  /** The scope's `MemoryMax`, which a refusal names when the run reached it; `null` without a scope. */
  memoryMb: number | null;
  /**
   * The run the gates are inside, as `DEVKIT_NODE_RUN` names it: the release took the node's
   * place before its clock started, so the gates in its scope take no second one and wait behind
   * nobody. `null` without a scope.
   */
  held: HeldNodeRun | null;
  /**
   * Run-progress lineage (`DEVKIT_RUN_PROGRESS`) linking `stitchdevkit-gates` to the
   * release transaction's admitted queue slot and system scope.
   */
  progressEnvironment?: Readonly<Record<string, string>>;
}

/**
 * Everything the transaction takes from the machine it runs on, in one place.
 *
 * The transaction decides nothing from these: they are the owner's uid, the roots
 * its records are written under, the three questions only the node can answer
 * (does it hold the headroom, is the installation the sealed one, where do the
 * gates run) and the door every subprocess goes through. Production fills them in
 * `productionEnvironment`; a test fills them with a temporary layout and a
 * recording host, and the transaction runs unchanged over them.
 */
export interface TransactionEnvironment {
  host: HostCommand;
  /** The uid every owner-written file must belong to: root on a node. */
  ownerUid: number;
  /** Where the operator journal's publication projection is appended. */
  publicationRoot: string;
  /** Where the node's own publication registry lives. */
  nodeStateRoot: string;
  /**
   * Return the stands an earlier release left paused, then, when the gates are still to run,
   * hold the headroom they need. A run past its gates measures nothing: it runs none of them.
   */
  headroom(profile: ReleaseOwnerProfile, need: { gates: boolean }): Promise<void>;
  installationPolicy(profile: ReleaseOwnerProfile): Promise<void>;
  gateScope(): Promise<GateSystemScope>;
  /** What the system recorded about a gate scope's memory since `since`, read when its run failed. */
  scopeMemory: ScopeMemoryReader;
  /**
   * Whether the node holds, beside the gates it is about to start, a command that takes
   * `memoryMb`: `null` when it does, the reading when it does not. Asked before the gates take
   * their memory, so the answer counts their whole budget and the command together.
   */
  roomBesideGates(memoryMb: number): Promise<string | null>;
  /** Seconds since this run of the transaction began, before it paused a stand or cloned. */
  elapsedSeconds(): number;
  /** Cancellation signal from the release process lifetime (`SIGTERM`/`SIGINT`/`SIGHUP` or caller exit). */
  signal?: AbortSignal;
}

/**
 * What the transaction itself takes from the node between its admission and the start of the
 * gates, in megabytes: the clone of the candidate and the frozen install. Measured: a release
 * admitted with 9.50 GiB to spare read 9.06 GiB ten seconds later, so the stands stayed and the
 * smoke lost its place beside the gates by 0.44 GiB. The admission asks for twice that on top.
 */
const BEFORE_GATES_MEMORY_MB = 1_024;

async function assertReleaseHeadroom(
  profile: ReleaseOwnerProfile,
  need: { gates: boolean },
): Promise<void> {
  /* Stands an earlier release paused and never returned come back before anything is measured. */
  await recoverReleaseMemoryPause({
    records: path.join(profile.stateRoot, RELEASE_MEMORY_PAUSES),
    report: (line) => console.error(line),
  });
  if (!need.gates) return;
  const policy = (await readNodeRunPolicy())?.policy;
  const budget = policy?.budget;
  if (!budget) return;
  const slice = policy?.placement?.slice;
  const measure = async () =>
    releaseHeadroomRefusal({
      measured: await measureReleaseHeadroom(profile.stateRoot, slice ? { slice } : {}),
      required: releaseHeadroomRequirement(budget),
      subject: 'release',
    });
  const report = (line: string) => console.error(line);
  /* Short of memory, the stands this machine lets a release pause give theirs first. */
  const records = path.join(profile.stateRoot, RELEASE_MEMORY_PAUSES);
  await admitReleaseHeadroom({
    measure,
    /* Stands are paused for the smoke to run beside the gates too: it is a minute of every release. */
    prefers: async () => {
      const reading = await roomBesideGates(
        besideGatesMemoryMb() + BEFORE_GATES_MEMORY_MB,
      );
      return reading === null
        ? null
        : `the smoke would run after the gates, not beside them — ${reading}`;
    },
    async pause(refusal) {
      const memory = readReleaseMemory(
        path.dirname(hostAppsPlatformPaths({}).profileFile),
      );
      if (!memory) return;
      report(`→ release memory: ${refusal}`);
      await pauseForRelease({ memory, report, records });
      /* A release short of memory is where a list that fell behind the machine costs a run. */
      const drift = await releaseMemoryListDrift(memory);
      if (drift !== null) report(`→ release memory: ${drift.said}`);
    },
  });
}

/**
 * The share of contended CPU a release's gates take against every other run of the slice, which
 * systemd weighs at 100: ten to one. Two releases of 0.277.1 with green gates were refused
 * as `release-budget-exceeded` 42 s late. One of them ran on a node at load 26–30 on twelve
 * cores, from the slice's other sessions. Every stage was a third slower, including the ones
 * that compile nothing: `test:native` took 153.9 s against 113.7, and `test:runtime-generations`
 * 179.0 s against 129.6. The release has a budget and the work beside it has none. So when
 * the CPU is contended, the release takes the larger share. A weight only divides contended
 * time, so an idle node runs the gates exactly as before.
 */
export const RELEASE_GATE_CPU_WEIGHT = 1_000;

/**
 * The system scope the gates run in, when the node places runs there.
 *
 * The gates run as an unprivileged user, and only root opens a scope in a
 * system slice — so it is opened here, around the whole gate command, and the
 * gate recognises the scope it was started in. A node that places runs in the
 * user's own manager needs nothing from here; one whose placement cannot be
 * imposed stops the release before its gates rather than running them unbounded.
 */
async function gateSystemScope(
  grantedPlace?: Extract<NodeRunPlace, { status: 'granted' }>,
): Promise<GateSystemScope> {
  const none: GateSystemScope = { wrapper: [], scope: null, memoryMb: null, held: null };
  if (grantedPlace !== undefined) {
    const progressEnvironment =
      grantedPlace.admissionId && grantedPlace.progressRoot
        ? {
            [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
              root: grantedPlace.progressRoot,
              runId: grantedPlace.admissionId,
              parentId: null,
              admissionId: grantedPlace.admissionId,
              namedRunId: null,
              label: null,
              project: grantedPlace.project ?? 'stitchdevkit',
              scope: grantedPlace.held
                ? { unit: grantedPlace.held.unit, manager: grantedPlace.held.manager }
                : null,
              visibility: grantedPlace.progressVisibility ?? 'group',
            }),
          }
        : undefined;
    if (
      grantedPlace.held === null ||
      grantedPlace.held.manager !== 'system' ||
      grantedPlace.wrapper.length === 0
    ) {
      return progressEnvironment ? { ...none, progressEnvironment } : none;
    }
    return {
      wrapper: grantedPlace.wrapper,
      scope: { unit: grantedPlace.held.unit, manager: 'system' },
      memoryMb: grantedPlace.memoryMb,
      held: grantedPlace.held,
      ...(progressEnvironment ? { progressEnvironment } : {}),
    };
  }
  const envelope = await nodeRunEnvelope(undefined, {
    runtimeMaxSeconds: GATE_RUNTIME_MAX_SECONDS,
    cpuWeight: RELEASE_GATE_CPU_WEIGHT,
  });
  if (envelope === null) return none;
  if (envelope.status === 'refused')
    throw new Error(`${envelope.reason}: ${envelope.detail}`);
  if (envelope.manager !== 'system') return none;
  if (envelope.wrapper.length === 0) return none;
  return {
    wrapper: envelope.wrapper,
    scope: { unit: envelope.unit, manager: 'system' },
    memoryMb: envelope.budget.memoryMb,
    held: {
      unit: envelope.unit,
      manager: 'system',
      scratchBytes: envelope.budget.scratchMb * 1_024 * 1_024,
      cpuPercent: envelope.budget.cpuPercent,
    },
  };
}

async function roomBesideGates(memoryMb: number): Promise<string | null> {
  const policy = (await readNodeRunPolicy())?.policy;
  if (!policy?.budget) return 'the node declares no run budget to count it against';
  const slice = policy.placement?.slice;
  const measured = await measureReleaseHeadroom(os.tmpdir(), slice ? { slice } : {});
  const needed = (policy.budget.memoryMb + memoryMb) * 1_024 * 1_024;
  const gib = (bytes: number) => `${(bytes / 1_024 ** 3).toFixed(2)} GiB`;
  return measured.availableMemoryBytes >= needed
    ? null
    : `${gib(measured.availableMemoryBytes)} available${measured.memoryLimitedBy ? ` in ${measured.memoryLimitedBy}` : ''}, ${gib(needed)} needed for both`;
}

export function productionEnvironment(
  signal?: AbortSignal,
  grantedPlace?: Extract<NodeRunPlace, { status: 'granted' }>,
): TransactionEnvironment {
  const startedAt = performance.now();
  return {
    host: (input) => runHostCommand({ ...input, ...(signal ? { signal } : {}) }),
    ownerUid: 0,
    publicationRoot: defaultPublicationRoot(),
    nodeStateRoot: hostAppsPlatformPaths({}).stateRoot,
    headroom: assertReleaseHeadroom,
    installationPolicy: verifyReleaseOwnerInstallationPolicy,
    gateScope: () => gateSystemScope(grantedPlace),
    scopeMemory: readScopeMemory,
    roomBesideGates,
    elapsedSeconds: () => (performance.now() - startedAt) / 1_000,
    ...(signal ? { signal } : {}),
  };
}
