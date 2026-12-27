import path from 'node:path';
import type { createWireClient, WireClient } from '@stitchwire/client';
import type {
  readOriginHostLabel,
  readOriginIssuerNode,
} from '../../../src/consumer-update/origin-host.ts';
import type { readConsumerOriginProfile } from '../../../src/consumer-update/origin-profile.ts';
import type {
  deliverConsumerUpdateAdmission,
  requestConsumerUpdateCancellation,
} from '../../../src/consumer-update/owner-admission.ts';
import {
  type ConsumerUpdateRunRequest,
  ConsumerUpdateRunRequestSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import type {
  createConsumerUpdateLaunch,
  prepareConsumerUpdateTarget,
} from '../../../src/consumer-update/owner-launch.ts';
import type {
  readConsumerUpdateLease,
  readInstalledConsumerUpdateController,
} from '../../../src/consumer-update/owner-state.ts';
import type { readHostAppsProfile } from '../host-apps/profile.ts';
import type { readGithubReleaseHead } from '../node/update/source-github-releases.ts';
import type { readNodeZone } from '../node/zone.ts';
import type { ConsumerChanges } from './breaking-changes.ts';
import type { ConsumerUpdateChild, startConsumerUpdateChild } from './child.ts';
import {
  type ConsumerUpdateRunResult,
  ConsumerUpdateRunResultSchema,
} from './run-contract.ts';

export type ConsumerUpdateWire = Pick<
  WireClient,
  'invokeService' | 'stream' | 'close'
> & {
  status: (
    options?: Parameters<WireClient['status']>[0],
  ) => Promise<
    Pick<Awaited<ReturnType<WireClient['status']>>, 'nodeId'> &
      Partial<Pick<Awaited<ReturnType<WireClient['status']>>, 'nodes'>>
  >;
};

/** What a run is given: the request and the seams a test replaces. */
export interface ConsumerUpdateRunInput {
  request: ConsumerUpdateRunRequest;
  signal?: AbortSignal;
  onDiagnostic?: (detail: string) => void;
  prepare?: typeof prepareConsumerUpdateTarget;
  createLaunch?: typeof createConsumerUpdateLaunch;
  readLease?: typeof readConsumerUpdateLease;
  cancel?: typeof requestConsumerUpdateCancellation;
  deliver?: typeof deliverConsumerUpdateAdmission;
  readController?: typeof readInstalledConsumerUpdateController;
  readProfile?: typeof readHostAppsProfile;
  readOriginProfile?: typeof readConsumerOriginProfile;
  readGithubHead?: typeof readGithubReleaseHead;
  bunExecutable?: string;
  npmRegistry?: string;
  readOriginHost?: typeof readOriginHostLabel;
  readOriginIssuer?: typeof readOriginIssuerNode;
  wire?: (options: Parameters<typeof createWireClient>[0]) => ConsumerUpdateWire;
  /** The machine's zone, read before an issuer on another node is asked. */
  readZone?: typeof readNodeZone;
  spawn?: typeof startConsumerUpdateChild;
  /** The pause before an issuer that asked to be asked again is; cancellation ends it. */
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** One update run while it launches, waits for its worker and settles. */
export interface ConsumerUpdateRun {
  readonly input: ConsumerUpdateRunInput;
  readonly request: ConsumerUpdateRunRequest;
  readonly start: number;
  consumerRoot: string;
  launchId: string | null;
  child: ConsumerUpdateChild | undefined;
  release: (() => Promise<void>) | undefined;
  wire: ConsumerUpdateWire | undefined;
  suite: ConsumerUpdateRunResult['suite'];
  npmRelease: ConsumerUpdateRunResult['npmRelease'];
  issuerNode: string | null;
  /** What changes for the consumer on the way to the target; null until it is known. */
  changes: ConsumerChanges | null;
  /** Mechanical migrations planned, applied, or warned during the run. */
  appliedMigrations: ConsumerUpdateRunResult['appliedMigrations'];
  completed: boolean;
  exitCode: number;
  diagnosticFailure: string | null;
}

export function openConsumerUpdateRun(input: ConsumerUpdateRunInput): ConsumerUpdateRun {
  const request = ConsumerUpdateRunRequestSchema.parse(input.request);
  return {
    input,
    request,
    start: Date.now(),
    consumerRoot: path.resolve(request.root),
    launchId: null,
    child: undefined,
    release: undefined,
    wire: undefined,
    suite: null,
    npmRelease: undefined,
    issuerNode: request.issuer ?? null,
    changes: null,
    appliedMigrations: undefined,
    completed: false,
    exitCode: 1,
    diagnosticFailure: null,
  };
}

/** A diagnostic that cannot be delivered is remembered, and fails an otherwise good run. */
export function diagnose(run: ConsumerUpdateRun, detail: string): void {
  try {
    run.input.onDiagnostic?.(detail);
  } catch (error) {
    run.diagnosticFailure = `consumer-update-diagnostic-unavailable:${String(error)}`;
  }
}

export function runResult(
  run: ConsumerUpdateRun,
  status: ConsumerUpdateRunResult['status'],
  detail: string,
  outcome: ConsumerUpdateRunResult['outcome'] = null,
): ConsumerUpdateRunResult {
  return ConsumerUpdateRunResultSchema.parse({
    schema: 'consumer-update-run/v1',
    status,
    consumerRoot: run.consumerRoot,
    issuer: run.issuerNode,
    launchId: run.launchId,
    workerPid: run.child?.pid ?? null,
    suite: run.suite,
    ...(run.npmRelease ? { npmRelease: run.npmRelease } : {}),
    ...(run.changes ? { changes: run.changes } : {}),
    ...(run.appliedMigrations !== undefined
      ? { appliedMigrations: run.appliedMigrations }
      : {}),
    outcome,
    exitCode: run.exitCode,
    detail: detail.slice(0, 4096),
    elapsedMs: Date.now() - run.start,
  });
}
