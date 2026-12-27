import path from 'node:path';
import { z } from 'zod';
import { BoundedFileReadError } from '../../../../src/bounded-file.ts';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { CommandStartError, overranCommandBound } from '../../../../src/command-error.ts';
import type { StageCapture } from '../../engine/command.ts';
import { DEFAULT_HOST_APPS_CATALOG_FILE } from '../../host-apps/catalog.ts';
import type { HostAppsSnapshot } from '../../host-apps/contract.ts';
import type { HostAppsDriver } from '../../host-apps/driver-contract.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { RunWorkloadError } from '../../run/workload/errors.ts';
import { KernelFileLockTimeoutError } from '../../system/kernel-file-lock.ts';
import type { NodeEventCursor } from '../events/cursor.ts';
import { PauseHistoryReadError } from '../memory/pause-history.ts';
import { PauseContextReadError, PauseRecordReadError } from '../memory/pause-records.ts';
import { StandStateUnreadableError } from '../memory/stand-state-unreadable.ts';
import { ObservationIndexRefusedError } from '../observation/release-state.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import { markValidatedNodeSnapshot } from '../resident/validated-snapshots.ts';
import { NodeSettingsRefusal } from '../settings/node-settings.ts';
import { NodeStateLockTimeoutError } from '../state-lock.ts';
import {
  NODE_SNAPSHOT_SCHEMA_ID,
  NODE_SNAPSHOT_SECTION_NAMES,
  type NodeSnapshotReadInput,
  NodeSnapshotReadInputSchema,
  type NodeSnapshotSectionName,
  type NodeSnapshotWriter,
  NodeSnapshotWriterSchema,
  type SectionMajorsWriter,
} from './contract.ts';
import {
  buildAppsSection,
  buildNodeSection,
  loadSnapshotProfile,
  type SnapshotContext,
} from './providers-core.ts';
import {
  buildGateSection,
  buildScheduledSection,
  buildStandsSection,
  buildTrafficSwitchSection,
  buildUnitsSection,
  type ExtraProvidersOptions,
} from './providers-extra.ts';
import {
  buildMemorySection,
  buildReleasesSection,
  buildRunsSection,
} from './providers-releases-runs.ts';
import type {
  AppsSectionDataWriter,
  MemorySectionDataWriter,
} from './section-contracts.ts';

const SUPPORTED_MAJOR_V1: SectionMajorsWriter = {
  served: 1,
  supported: [1],
  retiring: [],
};

const KNOWN_SECTIONS = new Map<string, NodeSnapshotSectionName>(
  NODE_SNAPSHOT_SECTION_NAMES.map((name) => [name, name]),
);

interface AssembleNodeSnapshotOptions extends ExtraProvidersOptions {
  readonly profileFile?: string;
  readonly stateRoot?: string;
  readonly catalogFile?: string;
  /** The publication journal; the platform's own (`hostAppsPlatformPaths`) when none is named. */
  readonly publicationRoot?: string;
  readonly devkitVersion: string;
  readonly now?: () => Date;
  readonly driver?: HostAppsDriver;
  readonly capture?: StageCapture;
  readonly readEventHeadCursor?: () => Promise<NodeEventCursor | null>;
  readonly readHostAppsSnapshot: () => Promise<HostAppsSnapshot>;
  readonly readObservationState?: () => Promise<{
    state: IndexState;
  }>;
  readonly maxConcurrentReads?: number;
  readonly maxWaitingReads?: number;
  readonly maxSnapshotBytes?: number;
}

type UnavailableReason =
  | 'corrupt-state'
  | 'permission-denied'
  | 'supervisor-unavailable'
  | 'timeout'
  | 'read-failed';

function classifyUnavailableReason(error: unknown): UnavailableReason {
  const code =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
      ? error.code
      : '';
  if (code === 'EACCES' || code === 'EPERM') {
    return 'permission-denied';
  }
  if (
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    error instanceof BoundedFileReadError ||
    error instanceof PauseRecordReadError ||
    error instanceof PauseContextReadError ||
    error instanceof PauseHistoryReadError ||
    error instanceof ObservationIndexRefusedError ||
    error instanceof NodeSettingsRefusal ||
    (error instanceof RunWorkloadError && error.code === 'run-node-profile-unreadable')
  ) {
    return 'corrupt-state';
  }
  if (
    code === 'ETIMEDOUT' ||
    overranCommandBound(error, 'timeout') ||
    error instanceof KernelFileLockTimeoutError ||
    error instanceof NodeStateLockTimeoutError ||
    (error instanceof Error &&
      (error.name === 'AbortError' || error.name === 'TimeoutError'))
  ) {
    return 'timeout';
  }
  if (error instanceof CommandStartError || error instanceof StandStateUnreadableError) {
    return 'supervisor-unavailable';
  }
  return 'read-failed';
}

function sectionRevisionOf(name: NodeSnapshotSectionName, data: unknown): string {
  if (name === 'node' && typeof data === 'object' && data !== null) {
    const stable: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (key !== 'observedAt') stable[key] = value;
    }
    return canonicalDigest({ section: name, major: 1, data: stable });
  }
  if (name === 'trafficSwitch' && typeof data === 'object' && data !== null) {
    const stable: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (key === 'l7' && typeof value === 'object' && value !== null) {
        const stableL7: Record<string, unknown> = {};
        for (const [l7Key, l7Val] of Object.entries(value)) {
          if (l7Key !== 'capturedAt') stableL7[l7Key] = l7Val;
        }
        stable[key] = stableL7;
      } else {
        stable[key] = value;
      }
    }
    return canonicalDigest({ section: name, major: 1, data: stable });
  }
  return canonicalDigest({ section: name, major: 1, data });
}

function checkAcceptedMajor(
  name: string,
  accept: Record<string, number[]> | undefined,
): { ok: true; major: 1 } | { ok: false; requestedMajors: number[] } {
  const requested = accept?.[name];
  if (requested === undefined) {
    // Default to the oldest supported major (v1) so older readers never receive a surprise bump.
    return { ok: true, major: 1 };
  }
  if (requested.includes(1)) return { ok: true, major: 1 };
  return { ok: false, requestedMajors: [...requested] };
}

function wrapOkOrUnchanged<Data>(input: {
  name: NodeSnapshotSectionName;
  data: Data;
  knownRevision: string | undefined;
  observedAt: string;
}): {
  envelope:
    | {
        schema: string;
        status: 'unchanged';
        revision: string;
        observedAt: string;
        majors: SectionMajorsWriter;
      }
    | {
        schema: string;
        status: 'ok';
        revision: string;
        observedAt: string;
        majors: SectionMajorsWriter;
        data: Data;
      };
  revision: string;
} {
  const revision = sectionRevisionOf(input.name, input.data);
  const schema = `${input.name}/v1`;
  if (input.knownRevision === revision) {
    return {
      envelope: {
        schema,
        status: 'unchanged',
        revision,
        observedAt: input.observedAt,
        majors: SUPPORTED_MAJOR_V1,
      },
      revision,
    };
  }
  return {
    envelope: {
      schema,
      status: 'ok',
      revision,
      observedAt: input.observedAt,
      majors: SUPPORTED_MAJOR_V1,
      data: input.data,
    },
    revision,
  };
}

/**
 * Assembles `node-snapshot/v1` across independent sections with strict fault isolation:
 * - captures `eventCursor` BEFORE reading any section (at-least-once list+watch invariant);
 * - any failing section degrades only itself to `unavailable` without failing siblings;
 * - honors `sections`, `known` (`unchanged`), and `accept` (`unsupported-major`).
 */
export async function assembleNodeSnapshot(
  rawInput: NodeSnapshotReadInput,
  options: AssembleNodeSnapshotOptions,
): Promise<NodeSnapshotWriter> {
  const input = NodeSnapshotReadInputSchema.parse(rawInput);
  const now = options.now ?? (() => new Date());

  // Capture event stream head BEFORE assembling any section so list+watch never misses a change.
  let eventCursor: NodeEventCursor | null = null;
  if (options.readEventHeadCursor) {
    try {
      eventCursor = await options.readEventHeadCursor();
    } catch {
      // tolerates: unavailable event journal still allows snapshot assembly with null eventCursor.
      eventCursor = null;
    }
  }

  const observedAt = now().toISOString();
  // tolerates: unreadable node profile still allows section providers with explicit paths to run.
  const profile = await loadSnapshotProfile(options.profileFile).catch(() => null);
  const stateRoot =
    options.stateRoot ??
    profile?.stateRoot ??
    path.dirname(options.catalogFile ?? DEFAULT_HOST_APPS_CATALOG_FILE);
  const catalogFile = options.catalogFile ?? path.join(stateRoot, 'catalog.json');

  const context: SnapshotContext = {
    profileFile: options.profileFile,
    profile,
    stateRoot,
    catalogFile,
    publicationRoot: options.publicationRoot ?? hostAppsPlatformPaths({}).publicationRoot,
    devkitVersion: options.devkitVersion,
    observedAt,
    now,
    driver: options.driver,
    capture: options.capture,
    readHostAppsSnapshot: options.readHostAppsSnapshot,
    readObservationState: options.readObservationState,
    maxConcurrentReads: options.maxConcurrentReads ?? 8,
    maxWaitingReads: options.maxWaitingReads ?? 4,
    maxSnapshotBytes: options.maxSnapshotBytes ?? 2_097_152,
  };

  const requestedNames: readonly string[] = input.sections ?? [
    ...NODE_SNAPSHOT_SECTION_NAMES,
  ];
  const requestedKnown = new Set<NodeSnapshotSectionName>();
  const unknownRequested: string[] = [];
  for (const name of requestedNames) {
    const knownName = KNOWN_SECTIONS.get(name);
    if (knownName !== undefined) {
      requestedKnown.add(knownName);
    } else {
      unknownRequested.push(name);
    }
  }

  let sharedHostAppsPromise: Promise<HostAppsSnapshot> | null = null;
  const getHostAppsSnapshot = () => {
    if (sharedHostAppsPromise === null) {
      sharedHostAppsPromise = context.readHostAppsSnapshot();
    }
    return sharedHostAppsPromise;
  };

  const sections: Record<string, unknown> = {};
  const revisionMap: Record<string, string> = {};
  let bootId: string | null = null;
  let resolvedNodeId = profile?.nodeId ?? 'node';

  for (const unknownName of unknownRequested) {
    sections[unknownName] = {
      status: 'unsupported',
      reason: 'unknown-section',
      observedAt,
    };
    revisionMap[unknownName] = 'unsupported';
  }

  async function runIsolated(
    name: NodeSnapshotSectionName,
    producer: () => Promise<
      | { status: 'ok'; data: unknown }
      | {
          status: 'unavailable';
          reason: UnavailableReason;
          detail: string;
        }
      | {
          status: 'not-applicable';
          reason:
            | 'no-scheduled-roles'
            | 'not-declared'
            | 'unsupported-platform'
            | 'feature-disabled';
        }
    >,
  ): Promise<void> {
    if (!requestedKnown.has(name)) return;
    const majorCheck = checkAcceptedMajor(name, input.accept);
    if (!majorCheck.ok) {
      sections[name] = {
        status: 'unsupported',
        reason: 'unsupported-major',
        requestedMajors: majorCheck.requestedMajors,
        majors: SUPPORTED_MAJOR_V1,
        observedAt,
      };
      revisionMap[name] = 'unsupported-major';
      return;
    }
    try {
      const produced = await producer();
      if (produced.status === 'unavailable') {
        sections[name] = {
          status: 'unavailable',
          reason: produced.reason,
          detail: produced.detail.slice(0, 1_024) || produced.reason,
          observedAt,
          majors: SUPPORTED_MAJOR_V1,
        };
        revisionMap[name] = `unavailable:${produced.reason}`;
        return;
      }
      if (produced.status === 'not-applicable') {
        sections[name] = {
          status: 'not-applicable',
          reason: produced.reason,
          observedAt,
          majors: SUPPORTED_MAJOR_V1,
        };
        revisionMap[name] = `not-applicable:${produced.reason}`;
        return;
      }
      const wrapped = wrapOkOrUnchanged({
        name,
        data: produced.data,
        knownRevision: input.known?.[name],
        observedAt,
      });
      sections[name] = wrapped.envelope;
      revisionMap[name] = wrapped.revision;
    } catch (error) {
      const reason = classifyUnavailableReason(error);
      const detail = (error instanceof Error ? error.message : String(error)).slice(
        0,
        1_024,
      );
      sections[name] = {
        status: 'unavailable',
        reason,
        detail: detail.length > 0 ? detail : reason,
        observedAt,
        majors: SUPPORTED_MAJOR_V1,
      };
      revisionMap[name] = `unavailable:${reason}`;
    }
  }

  let memoryDataForStands: MemorySectionDataWriter | null = null;
  let appsDataForStands: AppsSectionDataWriter | null = null;
  const activeRunScopes = new Map<string, string>();

  // Phase 1: independent core sections + memory/runs (which feed stands/units joins).
  await Promise.all([
    runIsolated('node', async () => {
      const built = await buildNodeSection(context);
      bootId = built.bootId;
      resolvedNodeId = built.data.nodeId;
      return { status: 'ok', data: built.data };
    }),
    runIsolated('apps', async () => {
      const hostApps = await getHostAppsSnapshot();
      const data = await buildAppsSection(context, hostApps);
      appsDataForStands = data;
      return { status: 'ok', data };
    }),
    runIsolated('releases', async () => ({
      status: 'ok',
      data: await buildReleasesSection(context),
    })),
    runIsolated('runs', async () => {
      const built = await buildRunsSection(context);
      if (built.status === 'ok') {
        for (const run of built.data.active) {
          if (run.scopeUnit) activeRunScopes.set(run.scopeUnit, run.label);
        }
      }
      return built;
    }),
    runIsolated('memory', async () => {
      const built = await buildMemorySection(context);
      if (built.status === 'ok') memoryDataForStands = built.data;
      return built;
    }),
    runIsolated('gate', async () => ({
      status: 'ok',
      data: await buildGateSection(context, options),
    })),
    runIsolated('trafficSwitch', async () => buildTrafficSwitchSection(context, options)),
    runIsolated('scheduled', async () => {
      const hostApps = await getHostAppsSnapshot();
      return buildScheduledSection(hostApps);
    }),
  ]);

  // Phase 2: sections that join memory pauses or active run scopes.
  await Promise.all([
    runIsolated('stands', async () =>
      buildStandsSection(context, options, {
        memory: memoryDataForStands,
        apps: appsDataForStands,
      }),
    ),
    runIsolated('units', async () => {
      // tolerates: failed host-apps snapshot still allows listing and attributing host systemd units.
      const hostApps = await getHostAppsSnapshot().catch(() => null);
      return buildUnitsSection(context, options, hostApps, activeRunScopes);
    }),
  ]);

  const revision = canonicalDigest(revisionMap);
  return markValidatedNodeSnapshot(
    NodeSnapshotWriterSchema.parse({
      schema: NODE_SNAPSHOT_SCHEMA_ID,
      nodeId: resolvedNodeId,
      bootId,
      observedAt,
      revision,
      eventCursor,
      sections,
    }),
  );
}
