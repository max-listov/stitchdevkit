import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  describeBaselineIdentityMismatch,
  type EpochBaseline,
  type UnavailableLogSource,
} from './baseline-contract.ts';
import { EpochBaselineConflictError, readActiveBaseline } from './baseline-store.ts';
import type { ExtraLogDeclaration } from './declaration-contract.ts';
import type { EpochJournalReader } from './journal-reader.ts';
import { collectLogInventory, nodeOwnedRouteLogs } from './log-files.ts';
import type {
  NodeEpochRefusal,
  NodeEpochRefusalCode,
  NodeEpochRequest,
  NodeEpochResponse,
  NodeEpochWindowResult,
} from './node-contract.ts';
import { NodeEpochRefusalCodeSchema } from './node-contract.ts';
import { writeEpochBaseline } from './open-baseline.ts';
import { EpochOpenRefusal } from './open-refusal.ts';
import { executeReset, previewReset } from './reset.ts';
import type { ResetHost } from './reset-host.ts';
import { EpochResetRefusal } from './reset-refusal.ts';
import { processResources } from './resources.ts';
import {
  type EpochSubject,
  EpochSubjectError,
  type ReleaseRunsRead,
  readNodeRouteLogOwnership,
  readReleaseRuns,
  resolveEpochSubject,
} from './subject.ts';
import { readSystemdResources } from './systemd-resources.ts';
import { readEpochWindow } from './window.ts';
import { windowSources } from './window-sources.ts';

/** What the node-side operations read from the machine; a test hands them a staged node. */
export interface NodeEpochEnvironment {
  uid: () => number | undefined;
  nodeStateRoot: string;
  now: () => Date;
  /** The IANA zone the host's nginx writes its error log in. */
  timeZone: string;
  resolveSubject: (identity: ReleaseObservationIdentity) => Promise<EpochSubject>;
  routeOwnership: typeof readNodeRouteLogOwnership;
  readSystemd: typeof readSystemdResources;
  readRuns: (input: {
    identity: ReleaseObservationIdentity;
    since: string;
  }) => Promise<ReleaseRunsRead>;
  inspectWriters?: ResetHost['inspectWriters'];
  readJournal?: EpochJournalReader;
}

export function installedNodeEpochEnvironment(): NodeEpochEnvironment {
  const nodeStateRoot = hostAppsPlatformPaths({}).stateRoot;
  return {
    uid: () => process.getuid?.(),
    nodeStateRoot,
    now: () => new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    resolveSubject: (identity) => resolveEpochSubject({ identity, nodeStateRoot }),
    routeOwnership: () => readNodeRouteLogOwnership(),
    readSystemd: (targets) => readSystemdResources(targets),
    readRuns: (input) => readReleaseRuns(input),
  };
}

const ROOT_UID = 0;
const MS_PER_SECOND = 1000;
/** A project with no node-owned route logs and no declared nginx file has no web source at all; the audit says so. */
const NGINX_UNAVAILABLE: UnavailableLogSource = {
  origin: 'nginx',
  reason: 'route-logging-not-node-owned',
};

function refusal(code: NodeEpochRefusalCode, detail: string): NodeEpochRefusal {
  return { schema: 'node-epoch-refusal/v1', code, detail };
}

/** The typed refusal an expected failure maps to; `null` for anything else, which stays an error. */
function refusalOf(error: unknown): NodeEpochRefusal | null {
  if (error instanceof EpochSubjectError)
    return refusal(
      NodeEpochRefusalCodeSchema.parse(`epoch-subject-${error.code}`),
      error.message,
    );
  if (error instanceof EpochResetRefusal)
    return refusal(
      NodeEpochRefusalCodeSchema.parse(`epoch-reset-${error.code}`),
      error.message,
    );
  if (error instanceof EpochOpenRefusal) return refusal(error.code, error.message);
  if (error instanceof EpochBaselineConflictError)
    return refusal('epoch-baseline-conflict', error.message);
  return null;
}

async function hostFor(
  env: NodeEpochEnvironment,
  identity: ReleaseObservationIdentity,
  extraLogs: readonly ExtraLogDeclaration[],
): Promise<{ subject: EpochSubject; host: ResetHost }> {
  const subject = await env.resolveSubject(identity);
  const ownership = await env.routeOwnership();
  const host: ResetHost = {
    subject,
    routeLogs: ownership
      ? nodeOwnedRouteLogs({ subject, ownership, nodeStateRoot: env.nodeStateRoot })
      : [],
    extraLogs,
    protectedPaths: ownership ? [ownership.securityAccessFile] : [],
    now: env.now,
    ...(env.inspectWriters ? { inspectWriters: env.inspectWriters } : {}),
  };
  return { subject, host };
}

/** The host stamps a baseline to the second, the precision a journal header is written in. */
function wholeSeconds(now: () => Date): () => Date {
  return () => new Date(Math.floor(now().getTime() / MS_PER_SECOND) * MS_PER_SECOND);
}

/** The node's journal is bounded and may be unreadable: either way the window says which, rather than listing no releases. */
async function readRuns(
  env: NodeEpochEnvironment,
  identity: ReleaseObservationIdentity,
  since: string,
): Promise<NodeEpochWindowResult['runs']> {
  try {
    const read = await env.readRuns({ identity, since });
    return {
      status: 'ok',
      runs: read.runs.map((run) => ({
        sha: run.sha,
        state: run.state,
        startedAt: run.startedAt,
        lastEventAt: run.lastEventAt,
        terminal: run.terminal,
        verified: run.verified,
      })),
      gap: read.gap,
      coverageStartsAt: read.coverageStartsAt,
    };
  } catch (cause) {
    return {
      status: 'unavailable',
      reason: describeFailure(cause),
    };
  }
}

type ActiveBaselineRead =
  { baseline: EpochBaseline | null } | { refusal: NodeEpochRefusal };

/** Reads `active.json` and verifies its placement identity against the requested deployment. */
async function readVerifiedActiveBaseline(
  runtimeRoot: string,
  expected: ReleaseObservationIdentity,
): Promise<ActiveBaselineRead> {
  const baseline = await readActiveBaseline(runtimeRoot);
  if (!baseline) return { baseline: null };
  const mismatch = describeBaselineIdentityMismatch(baseline, expected);
  if (mismatch !== null)
    return { refusal: refusal('epoch-baseline-identity-mismatch', mismatch) };
  return { baseline };
}

async function readWindow(
  env: NodeEpochEnvironment,
  request: Extract<NodeEpochRequest, { op: 'window' }>,
  baseline: EpochBaseline,
): Promise<NodeEpochWindowResult | NodeEpochRefusal> {
  const { subject, host } = await hostFor(env, request.identity, request.extras);
  const inventory = await collectLogInventory(host);
  const now = env.now();
  const epochStart = Date.parse(baseline.startedAt);
  const windowFrom = Math.min(
    now.getTime(),
    Math.max(epochStart, Date.parse(request.from)),
  );
  const window = await readEpochWindow({
    epochStart: baseline.startedAt,
    windowFrom: new Date(windowFrom).toISOString(),
    to: now.toISOString(),
    sources: windowSources(inventory),
    limits: { nginxErrorTimeZone: env.timeZone },
    ...(env.readJournal ? { readJournal: env.readJournal } : {}),
  });
  const runs = await readRuns(env, request.identity, new Date(windowFrom).toISOString());
  const resources = processResources({
    systemd: await env.readSystemd(subject.systemdTargets),
    subject,
  });
  const current = await readVerifiedActiveBaseline(subject.runtimeRoot, request.identity);
  if ('refusal' in current) return current.refusal;
  if (!current.baseline || canonicalJson(current.baseline) !== canonicalJson(baseline)) {
    return refusal(
      'epoch-baseline-conflict',
      current.baseline
        ? `active baseline changed during window scan: was ${baseline.epochId} (${baseline.startedAt}), now ${current.baseline.epochId} (${current.baseline.startedAt})`
        : `active baseline ${baseline.epochId} disappeared during window scan`,
    );
  }
  const hasNginx =
    host.routeLogs.length > 0 || request.extras.some((extra) => extra.kind !== 'app');
  return {
    schema: 'node-epoch-window/v1',
    baseline,
    window,
    runs,
    resources,
    logs: {
      unavailable: hasNginx
        ? inventory.unavailable
        : [...inventory.unavailable, NGINX_UNAVAILABLE],
      blocked: inventory.blocked,
    },
  };
}

async function dispatch(
  request: NodeEpochRequest,
  env: NodeEpochEnvironment,
): Promise<NodeEpochResponse> {
  if (request.op === 'subject') {
    const subject = await env.resolveSubject(request.identity);
    return {
      schema: 'node-epoch-subject/v1',
      identity: subject.identity,
      releaseSha: subject.releaseSha,
      activatedAt: subject.activatedAt,
      hostTime: env.now().toISOString(),
    };
  }
  if (request.op === 'baseline-write') {
    const open = await writeEpochBaseline({
      resolveSubject: env.resolveSubject,
      request: request.request,
      now: wholeSeconds(env.now),
    });
    return { schema: 'node-epoch-baseline-write/v1', open };
  }
  if (request.op === 'baseline-read' || request.op === 'window') {
    const subject = await env.resolveSubject(request.identity);
    const read = await readVerifiedActiveBaseline(subject.runtimeRoot, request.identity);
    if ('refusal' in read) return read.refusal;
    if (request.op === 'baseline-read')
      return { schema: 'node-epoch-baseline/v1', baseline: read.baseline };
    if (!read.baseline)
      return refusal('epoch-not-open', 'the node holds no epoch baseline');
    return readWindow(env, request, read.baseline);
  }
  const { host } = await hostFor(env, request.identity, request.extras);
  if (request.op === 'reset-preview')
    return { schema: 'node-epoch-reset-preview/v1', preview: await previewReset(host) };
  return {
    schema: 'node-epoch-reset-execute/v1',
    outcome: await executeReset(host, { digest: request.digest }),
  };
}

/**
 * One operation of `node-epoch`, as root.
 *
 * The command changes root-owned state (a baseline, the project's log files), so anyone
 * else is refused before a request is looked at. Failures a caller can act on come back
 * as typed refusals; anything else is an error whose cause reaches the node's log.
 */
export async function executeNodeEpoch(
  request: NodeEpochRequest,
  env: NodeEpochEnvironment,
): Promise<NodeEpochResponse> {
  if (env.uid() !== ROOT_UID)
    return refusal('epoch-requires-root', 'node-epoch runs as root on the node');
  try {
    return await dispatch(request, env);
  } catch (error) {
    const refused = refusalOf(error);
    if (refused) return refused;
    throw error;
  }
}
