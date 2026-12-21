import { readFile } from 'node:fs/promises';
import { AppError } from 'stitchkit/contract';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { GitShaSchema } from '../../../src/index.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from '../host-apps/contract.ts';
import { HostAppsEventSchema } from '../host-apps/contract-events.ts';
import type { createHostAppsOperator } from '../host-apps/operator.ts';
import {
  OutputWrittenAfterActivationSchema,
  outputsWrittenAfterActivation,
} from '../host-apps/output-writes.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  type ReadUnitSecurity,
  UnitIsolationReportSchema,
  unitIsolationOf,
} from '../host-apps/unit-isolation.ts';
import { readNodeTrafficSwitch } from '../node/read/traffic-switch-read.ts';
import { readNodeRunPolicy } from '../node/run-policy.ts';
import {
  readNodeMemoryPauses,
  unresolvedLeftDownStands,
} from '../run/node-memory-pauses.ts';
import {
  measureOutsideQueue,
  OutsideQueueEntrySchema,
  readOutsideQueuePolicy,
} from '../run/outside-queue.ts';
import {
  inspectNodeRuntimes,
  type NodeRuntimesReport,
  NodeRuntimesReportSchema,
  nodeRuntimesHealthy,
} from '../runtime/node-runtime-inventory.ts';
import {
  GitVersionCapabilitySchema,
  inspectGitVersionOutput,
  readGitVersionOutput,
} from '../system/git-version.ts';
import {
  type TrafficSwitchNodeReport,
  TrafficSwitchNodeReportSchema,
} from '../traffic-switch/node-report.ts';

function metricEvidenceIssues(snapshot: HostAppsSnapshot) {
  return snapshot.rows.flatMap((row) =>
    Object.entries(row.metricEvidence).flatMap(([metric, evidence]) =>
      evidence.status === 'measured'
        ? []
        : [{ selector: row.selector, metric, status: evidence.status }],
    ),
  );
}

export const HostAppsSelectionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('not-found') }),
  z.strictObject({ status: z.literal('ambiguous-target') }),
]);
export const HostAppsSnapshotOrSelectionSchema = z.union([
  HostAppsSnapshotSchema,
  HostAppsSelectionSchema,
]);
export const HostAppsEventEvidenceSchema = z.strictObject({
  status: z.enum(['ok', 'corrupt']),
  events: z.array(HostAppsEventSchema),
});
export const HostAppsDoctorSchema = z.strictObject({
  schema: z.literal('host-apps-doctor/v1'),
  status: z.enum(['ok', 'degraded']),
  catalogRevision: z.number().int().nonnegative(),
  git: GitVersionCapabilitySchema,
  errors: HostAppsSnapshotSchema.shape.errors,
  unresolvedRestartIntents: z.array(z.string()),
  metricEvidence: z.array(
    z.strictObject({
      selector: z.string().min(1),
      metric: z.enum([
        'cpuUsageNSec',
        'cpuPercent',
        'memoryCurrentBytes',
        'memoryPeakBytes',
        'memoryHighBytes',
        'memoryLimitBytes',
        'tasksCurrent',
      ]),
      status: z.enum([
        'warming',
        'reset',
        'stale',
        'unavailable',
        'observer-failed',
        'unsupported',
      ]),
    }),
  ),
  releasesNotRollbackable: z.array(
    z.strictObject({
      deployment: ReleaseObservationIdentitySchema,
      releaseSha: GitShaSchema,
      identity: ReleaseObservationIdentitySchema,
      reason: z.literal('sealed-under-another-identity'),
    }),
  ),
  /**
   * Serving output trees written after activation. The next release refuses to prove such a
   * predecessor at `activate`; the doctor names the tree while the remedy is still cheap.
   */
  outputsWrittenAfterActivation: z.array(OutputWrittenAfterActivationSchema),
  /**
   * Heavy work holding no place in the node's run queue, measured over the window the node
   * declares; `not-declared` where it declares no queue or no `outside-queue.json`.
   */
  outsideQueue: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('not-declared') }),
    z.strictObject({ status: z.literal('unreadable'), reason: z.string().min(1) }),
    z.strictObject({
      status: z.literal('measured'),
      windowSeconds: z.number().int().positive(),
      cpuPercent: z.number().int().positive(),
      entries: z.array(OutsideQueueEntrySchema),
    }),
  ]),
  /**
   * Release-memory stand pause state on this node. Active holds are normal while a run executes;
   * orphaned/unknown holds, unrecovered `left-down` stands or unreadable pause records degrade
   * doctor status so a stand left stopped never goes unnoticed.
   */
  standPauses: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('unmanaged') }),
    z.strictObject({
      status: z.literal('unavailable'),
      reason: z.string().min(1),
      detail: z.string().min(1),
    }),
    z.strictObject({
      status: z.literal('ok'),
      activeStands: z.array(z.string().min(1)),
      orphanedStands: z.array(z.string().min(1)),
      unknownStands: z.array(z.string().min(1)),
      unrecoveredStands: z.array(
        z.strictObject({
          name: z.string().min(1),
          endedAt: UtcInstantSchema,
          detail: z.string().min(1).nullable(),
        }),
      ),
    }),
  ]),
  /**
   * The node's traffic switch: declared or not, installed or not, its version beside DevKit's,
   * whether systemd holds its socket and whether it answers. Any finding degrades the doctor.
   */
  trafficSwitch: TrafficSwitchNodeReportSchema,
  /**
   * systemd's isolation score of each systemd unit the node runs and the settings that lower it.
   * Informational: it never degrades the doctor.
   */
  unitIsolation: UnitIsolationReportSchema,
  /**
   * Node-installed Bun runtime binaries under `<nodeStateRoot>/runtimes/` and the retained
   * releases holding each version. Missing, tampered, or unreadable runtime records degrade doctor.
   */
  nodeRuntimes: NodeRuntimesReportSchema,
});

/** The node's queue and what it calls heavy outside it, measured once. */
async function outsideQueueOfNode(
  measure: typeof measureOutsideQueue,
): Promise<z.infer<typeof HostAppsDoctorSchema>['outsideQueue']> {
  let node: Awaited<ReturnType<typeof readNodeRunPolicy>>;
  let policy: Awaited<ReturnType<typeof readOutsideQueuePolicy>> = null;
  try {
    node = await readNodeRunPolicy();
    if (node?.policy.placement)
      policy = await readOutsideQueuePolicy(node.policyDirectory);
  } catch (error) {
    /* A policy the doctor cannot read is a finding of its own, not a doctor that stops answering. */
    return {
      status: 'unreadable',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const slice = node?.policy.placement?.slice;
  if (!slice || policy === null) return { status: 'not-declared' };
  return {
    status: 'measured',
    windowSeconds: policy.windowSeconds,
    cpuPercent: policy.cpuPercent,
    entries: await measure({ policy, slice }),
  };
}
function uniqueSortedStands(
  entries: ReadonlyArray<{ stands: readonly string[] }>,
): string[] {
  return [...new Set(entries.flatMap((entry) => entry.stands))].sort();
}

async function standPausesOfNode(
  readPauses: typeof readNodeMemoryPauses,
): Promise<z.infer<typeof HostAppsDoctorSchema>['standPauses']> {
  const snapshot = await readPauses();
  if (snapshot.status === 'unmanaged') return { status: 'unmanaged' };
  if (snapshot.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: snapshot.reason,
      detail: snapshot.detail,
    };
  }
  return {
    status: 'ok',
    activeStands: uniqueSortedStands(
      snapshot.pauses.filter((pause) => pause.state === 'active'),
    ),
    orphanedStands: uniqueSortedStands(
      snapshot.pauses.filter((pause) => pause.state === 'orphaned'),
    ),
    unknownStands: uniqueSortedStands(
      snapshot.pauses.filter((pause) => pause.state === 'unknown'),
    ),
    unrecoveredStands: unresolvedLeftDownStands(snapshot.history).map(
      ({ name, endedAt, detail }) => ({ name, endedAt, detail }),
    ),
  };
}

/**
 * The doctor's answer, built once for the command and the tool alike.
 *
 * Releases sealed under another identity are named rather than failed: after
 * an identity cutover they are expected, they are refused by name if a rollback
 * asks for one, and retention removes them on its own. A status that stayed
 * red for a state the contract declares would teach ignoring the next red.
 */
export async function hostAppsDoctor(
  operator: Pick<
    ReturnType<typeof createHostAppsOperator>,
    'snapshot' | 'eventEvidence' | 'pendingRestartIntents' | 'releasesOfAnotherIdentity'
  > &
    Partial<Pick<ReturnType<typeof createHostAppsOperator>, 'nodeRuntimes'>>,
  options?: {
    gitVersion?: () => Promise<string | null>;
    measureOutsideQueue?: typeof measureOutsideQueue;
    readMemoryPauses?: typeof readNodeMemoryPauses;
    inspectTrafficSwitch?: () => Promise<TrafficSwitchNodeReport>;
    inspectNodeRuntimes?: () => Promise<NodeRuntimesReport>;
    readUnitSecurity?: ReadUnitSecurity;
  },
): Promise<z.infer<typeof HostAppsDoctorSchema>> {
  const snapshot = await operator.snapshot();
  const eventEvidence = await operator.eventEvidence();
  const intents = new Set(await operator.pendingRestartIntents());
  const written = await outputsWrittenAfterActivation(snapshot);
  const outsideQueue = await outsideQueueOfNode(
    options?.measureOutsideQueue ?? measureOutsideQueue,
  );
  const standPauses = await standPausesOfNode(
    options?.readMemoryPauses ?? readNodeMemoryPauses,
  );
  const standPausesHealthy =
    standPauses.status === 'unmanaged' ||
    (standPauses.status === 'ok' &&
      standPauses.orphanedStands.length === 0 &&
      standPauses.unknownStands.length === 0 &&
      standPauses.unrecoveredStands.length === 0);
  const trafficSwitch = await (options?.inspectTrafficSwitch ?? readNodeTrafficSwitch)();
  const nodeRuntimes = await (
    options?.inspectNodeRuntimes ??
    operator.nodeRuntimes ??
    (() => inspectNodeRuntimes(hostAppsPlatformPaths({}).stateRoot))
  )();
  const git = inspectGitVersionOutput(
    await (options?.gitVersion ?? (() => readGitVersionOutput()))(),
  );
  return HostAppsDoctorSchema.parse({
    schema: 'host-apps-doctor/v1',
    status:
      snapshot.outcome === 'ok' &&
      eventEvidence.status === 'ok' &&
      git.status === 'supported' &&
      snapshot.rows.every(
        (row) =>
          row.state === 'running' ||
          row.state === 'scheduled' ||
          row.state === 'retired' ||
          (row.state === 'stopped' &&
            (row.management === 'declared' ||
              row.management === 'ad-hoc' ||
              row.incident === 'operator-stopped')),
      ) &&
      intents.size === 0 &&
      written.length === 0 &&
      (outsideQueue.status === 'not-declared' ||
        (outsideQueue.status === 'measured' && outsideQueue.entries.length === 0)) &&
      standPausesHealthy &&
      trafficSwitch.findings.length === 0 &&
      trafficSwitch.services.length === 0 &&
      (trafficSwitch.parity?.length ?? 0) === 0 &&
      nodeRuntimesHealthy(nodeRuntimes)
        ? 'ok'
        : 'degraded',
    catalogRevision: snapshot.catalogRevision,
    git,
    errors: snapshot.errors,
    unresolvedRestartIntents: [...intents].sort(),
    metricEvidence: metricEvidenceIssues(snapshot),
    releasesNotRollbackable: (await operator.releasesOfAnotherIdentity()).map(
      (entry) => ({
        ...entry,
        reason: 'sealed-under-another-identity',
      }),
    ),
    outputsWrittenAfterActivation: written,
    outsideQueue,
    standPauses,
    trafficSwitch,
    unitIsolation: await unitIsolationOf(
      snapshot.rows.flatMap((row) =>
        row.unit?.endsWith('.service') && row.state !== 'retired' ? [row.unit] : [],
      ),
      options?.readUnitSecurity,
    ),
    nodeRuntimes,
  });
}

export const HostAppsStreamedSchema = z.strictObject({
  schema: z.literal('host-apps-streamed/v1'),
  exitCode: z.number().int(),
});

export const AbsoluteJsonFileSchema = absolutePath(
  'request file must be an absolute path',
);

export async function readJsonRequest(target: string): Promise<unknown> {
  let contents: string;
  try {
    contents = await readFile(AbsoluteJsonFileSchema.parse(target), 'utf8');
  } catch (error) {
    const failure = z
      .object({ code: z.enum(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR']) })
      .safeParse(error);
    if (!failure.success) throw error;
    throw new AppError('REQUEST_FILE_UNAVAILABLE', {
      message: 'The request file cannot be read.',
      status: 400,
      hint: `Check the absolute request-file path and read permissions (${failure.data.code}).`,
    });
  }
  try {
    return JSON.parse(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AppError('REQUEST_FILE_INVALID', {
      message: 'The request file does not contain valid JSON.',
      status: 400,
      hint: 'Correct the request file and run the command again.',
    });
  }
}
