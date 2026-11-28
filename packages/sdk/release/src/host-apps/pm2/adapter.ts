import path from 'node:path';
import { canonicalDigest } from '../../../../src/index.ts';
import { runStageCommand, type StageCapture } from '../../engine/command.ts';
import type { ReleaseOfAnotherIdentity } from '../../release/sealed-identity.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from '../contract.ts';
import {
  type HostAppFailureEventSlice,
  HostAppFailureEventSliceSchema,
  type HostAppsEvent,
  type HostAppsLogSlice,
  type HostAppsReconcileReceipt,
  HostAppsReconcileReceiptSchema,
} from '../contract-events.ts';
import type { HostAppsControlOptions } from '../control-options.ts';
import {
  executeHostAppsIdentityCutover,
  previewHostAppsIdentityCutover,
} from '../identity-cutover.ts';
import type {
  HostAppsIdentityCutoverExecuteRequest,
  HostAppsIdentityCutoverRequest,
} from '../identity-cutover-contract.ts';
import { readNodeIdentity } from '../node-identity.ts';
import type { HostAppsPresentations } from '../presentation.ts';
import type { HostAppsProfile } from '../profile.ts';
import type { HostAppsReadOptions, HostAppsSleep } from '../read-options.ts';
import type { HostAppsRestartObservation } from '../restart-observation.ts';
import { createPm2FileLogReader } from './logs.ts';
import {
  type Pm2OperatorContext,
  type ResolvedPm2Process,
  unresolvedTargetReason,
} from './operator-context.ts';
import { pm2LogSlice } from './operator-logs.ts';
import { restartPm2Target } from './operator-restart.ts';
import { pm2PassportProjects } from './passport-project.ts';
import {
  matchingPm2HostProcesses,
  pm2HostProcessRow,
  pm2InventoryFacts,
} from './process.ts';
import { createPm2InventoryReader, type Pm2InventoryReader } from './scoped-inventory.ts';

export function createPm2HostAppsOperator(input: {
  profile: HostAppsProfile;
  capture?: StageCapture;
  now?: () => Date;
  sleep?: HostAppsSleep;
  inventory?: Pm2InventoryReader;
}) {
  const capture: StageCapture = input.capture ?? runStageCommand;
  /*
   * Where PM2 actually is on this node.
   *
   * The bare name resolves through the bounded system path, which is right for
   * a system install and wrong for every machine where PM2 lives inside a
   * version manager — there the observer reported `unavailable` for a fleet
   * that was running perfectly well, and nothing in the profile could say
   * otherwise. A node that knows where its PM2 is says so.
   */
  const pm2 = input.profile.pm2Command ?? 'pm2';
  const now = input.now ?? (() => new Date());
  const readFileLogs = createPm2FileLogReader({
    directory: path.join(input.profile.stateRoot, 'log-cursors'),
    now,
  });

  /* `apps` reads: a host whose PM2 is down is not given one by the listing. */
  const readProcesses =
    input.inventory ??
    createPm2InventoryReader({
      ...(input.capture ? { capture: input.capture } : {}),
      pm2Command: pm2,
      ...(input.profile.observedScopes?.pm2
        ? { scopes: input.profile.observedScopes.pm2 }
        : {}),
    });

  /**
   * Who this machine is, on a transitional node too.
   *
   * The catalog operator has always read the identity; this one never did, so
   * `apps` on a PM2 node printed "no identity installed" about a node that had
   * one — the header answering the single question it exists to answer with the
   * word "none". The identity is a fact of the node, not of the adapter.
   */
  async function nodeHeader(): Promise<{ nodeId: string; assignedAt: string } | null> {
    const identity = await readNodeIdentity(input.profile.stateRoot);
    return identity.status === 'installed'
      ? { nodeId: identity.identity.nodeId, assignedAt: identity.identity.assignedAt }
      : null;
  }

  async function snapshot(options: HostAppsReadOptions = {}): Promise<HostAppsSnapshot> {
    options.signal?.throwIfAborted();
    const capturedAt = now();
    const node = await nodeHeader();
    const read = await readProcesses(options);
    options.signal?.throwIfAborted();
    if (read.status !== 'ok') {
      return HostAppsSnapshotSchema.parse({
        schema: 'host-apps-snapshot/v2',
        node,
        catalogRevision: 0,
        revisionSha256: canonicalDigest({
          mode: input.profile.mode,
          status: 'unavailable',
        }),
        capturedAt: capturedAt.toISOString(),
        outcome: 'degraded',
        rows: [],
        errors: [{ deployment: input.profile.nodeId, outcome: 'adapter-unavailable' }],
      });
    }
    const projects = await pm2PassportProjects(read.processes);
    const rows = read.processes.map((process) =>
      pm2HostProcessRow(input.profile, process, capturedAt.getTime(), projects),
    );
    return HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v2',
      node,
      catalogRevision: 0,
      revisionSha256: canonicalDigest({
        mode: input.profile.mode,
        nodeId: input.profile.nodeId,
        scopes: read.scopes,
        processes: read.processes.map(pm2InventoryFacts),
        rejected: read.rejected,
      }),
      capturedAt: capturedAt.toISOString(),
      outcome: read.rejected.length > 0 ? 'degraded' : 'ok',
      rows,
      errors: read.rejected.map((row) => ({
        deployment: `${input.profile.nodeId}/pm2-row-${row.index}`,
        outcome: 'adapter-unavailable',
      })),
    });
  }

  async function resolve(
    target: string,
    options: HostAppsReadOptions = {},
  ): Promise<ResolvedPm2Process> {
    options.signal?.throwIfAborted();
    const read = await readProcesses(options);
    options.signal?.throwIfAborted();
    if (read.status !== 'ok' || read.rejected.length > 0)
      return { status: 'unavailable' };
    const projects = await pm2PassportProjects(read.processes);
    const rows = read.processes.map((process) =>
      pm2HostProcessRow(input.profile, process, now().getTime(), projects),
    );
    const matches = matchingPm2HostProcesses({
      profile: input.profile,
      rows,
      processes: read.processes,
      target,
      projects,
    });
    if (matches.length === 0) return { status: 'not-found' };
    if (matches.length > 1) return { status: 'ambiguous-target' };
    const matched = matches[0];
    if (!matched) return { status: 'not-found' };
    return {
      status: 'ok',
      process: matched,
      row: pm2HostProcessRow(input.profile, matched, now().getTime(), projects),
      revisionSha256: canonicalDigest({
        mode: input.profile.mode,
        nodeId: input.profile.nodeId,
        scopes: read.scopes,
        processes: read.processes.map(pm2InventoryFacts),
        rejected: read.rejected,
      }),
    };
  }

  const context: Pm2OperatorContext = {
    profile: input.profile,
    capture,
    pm2,
    sleep: input.sleep,
    resolve,
  };

  const logSlice = (
    target: string,
    lines = 100,
    cursor?: string,
    options: HostAppsReadOptions = {},
  ): Promise<HostAppsLogSlice> =>
    pm2LogSlice(context, readFileLogs, target, lines, cursor, options);

  async function logs(target: string, lines = 100): Promise<string[]> {
    const result = await logSlice(target, lines);
    return result.status === 'ok' ? result.lines : [];
  }

  async function failureEventSlice(
    target: string,
    _limit = 100,
    _cursor?: string,
    options: HostAppsReadOptions = {},
  ): Promise<HostAppFailureEventSlice> {
    const selected = await resolve(target, options);
    return HostAppFailureEventSliceSchema.parse({
      schema: 'host-app-failure-event-slice/v1',
      status: 'unavailable',
      reason:
        selected.status === 'ok'
          ? 'unsupported-contract'
          : unresolvedTargetReason(selected),
    });
  }

  async function reconcile(): Promise<HostAppsReconcileReceipt> {
    return HostAppsReconcileReceiptSchema.parse({
      schema: 'host-apps-reconcile-receipt/v1',
      at: now().toISOString(),
      catalogRevision: 0,
      revisionSha256: canonicalDigest(input.profile),
      outcome: 'ok',
      targets: [],
    });
  }

  const catalogFile = path.join(input.profile.stateRoot, 'catalog.json');
  const identityCutoverPreview = (request: HostAppsIdentityCutoverRequest) =>
    previewHostAppsIdentityCutover({
      stateRoot: input.profile.stateRoot,
      catalogFile,
      request,
      now,
    });
  const identityCutoverExecute = (request: HostAppsIdentityCutoverExecuteRequest) =>
    executeHostAppsIdentityCutover({
      stateRoot: input.profile.stateRoot,
      catalogFile,
      request,
      now,
    });

  return {
    snapshot,
    restart: (
      target: string,
      observed?: HostAppsRestartObservation,
      options: HostAppsControlOptions = {},
    ) => restartPm2Target(context, target, observed, options),
    events: async (_target?: string, _limit = 100) => [],
    eventEvidence: async (
      _target?: string,
      _limit = 100,
    ): Promise<{ status: 'ok' | 'corrupt'; events: HostAppsEvent[] }> => ({
      status: 'ok',
      events: [],
    }),
    pendingRestartIntents: async () => [],
    logs,
    logSlice,
    failureEventSlice,
    reconcile,
    identityCutoverPreview,
    identityCutoverExecute,
    /* The PM2 profile reads no catalog history, so it holds no retained release to judge. */
    releasesOfAnotherIdentity: async (): Promise<ReleaseOfAnotherIdentity[]> => [],
    /* Its rows name a release root from the process's own environment, which is not a declaration. */
    presentations: async (): Promise<HostAppsPresentations> => new Map(),
  };
}
