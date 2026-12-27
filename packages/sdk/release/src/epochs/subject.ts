import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import type {
  DeploymentRouteLoggingPolicy,
  NodeRouteLoggingOwnership,
} from '../contract/route-logging.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { readDeploymentRootRegistry } from '../deployment/roots.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import type { NodeReleaseObservationEvent } from '../node/observation/release-contract.ts';
import { createNodeReleaseObservationExporter } from '../node/observation/release-exporter.ts';
import { foldNodeReleaseRuns, type NodeReleaseRun } from '../node/release/runs.ts';
import type { NodeReleaseRunsLane } from '../node/release/runs-read-cli.ts';
import type { NodeRouteDomainPolicy } from '../node/route/domain-policy.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../runtime/manifest-registry.ts';

type EpochSubjectFailure =
  | 'deployment-not-on-node'
  | 'no-active-release'
  | 'manifest-unreadable'
  | 'manifest-digest-mismatch'
  | 'manifest-identity-mismatch';

export class EpochSubjectError extends Error {
  readonly code: EpochSubjectFailure;
  constructor(code: EpochSubjectFailure, options?: ErrorOptions) {
    super(code, options);
    this.name = 'EpochSubjectError';
    this.code = code;
  }
}

/** Where a systemd target's logs live as declared in the runtime manifest. */
export type EpochSystemdLog =
  { kind: 'file'; relativePath: string } | { kind: 'journal'; namespace: string | null };

/** What the epoch layer needs to know about one deployment: where it lives and what serves. */
export interface EpochSubject {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  releaseSha: string;
  activatedAt: string;
  /** `log` is `null` when the manifest declared no operator log source for the unit. */
  systemdTargets: { id: string; unit: string; log: EpochSystemdLog | null }[];
  /** Targets whose logs this layer does not read, named so their absence is visible. */
  unreadTargets: { id: string; kind: 'docker' }[];
  routes: {
    id: string;
    domains: string[];
    logging: DeploymentRouteLoggingPolicy | null;
  }[];
}

/** Identity -> runtime root -> the manifest the registry says is serving, verified against its digest. */
export async function resolveEpochSubject(input: {
  identity: ReleaseObservationIdentity;
  nodeStateRoot: string;
}): Promise<EpochSubject> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const key = canonicalJson(identity);
  const registry = await readDeploymentRootRegistry(input.nodeStateRoot);
  const assignment = registry.deployments.find(
    (deployment) => canonicalJson(deployment.identity) === key,
  );
  if (!assignment) throw new EpochSubjectError('deployment-not-on-node');
  const { runtimeRoot } = assignment;
  const active = await readActiveRuntimeManifestSet(runtimeRoot);
  const entry = active.manifests.find(
    (candidate) => canonicalJson(candidate.identity) === key,
  );
  if (!entry) throw new EpochSubjectError('no-active-release');

  const file = path.join(
    runtimeRoot,
    'releases',
    entry.releaseSha,
    RUNTIME_MANIFEST_RELATIVE_PATH,
  );
  const source = await readManifestSource(file);
  if (digestRuntimeManifestSource(source) !== entry.manifestSha256)
    throw new EpochSubjectError('manifest-digest-mismatch');
  const manifest = ProductionRuntimeManifestSchema.parse(JSON.parse(source));
  if (
    manifest.releaseSha !== entry.releaseSha ||
    canonicalJson(manifest.identity) !== key
  )
    throw new EpochSubjectError('manifest-identity-mismatch');

  const subject: EpochSubject = {
    identity,
    runtimeRoot,
    releaseSha: entry.releaseSha,
    activatedAt: entry.activatedAt,
    systemdTargets: [],
    unreadTargets: [],
    routes: manifest.routes.map((route) => ({
      id: route.id,
      domains: route.domains,
      logging: route.logging ?? null,
    })),
  };
  for (const target of manifest.targets) {
    if (target.kind === 'systemd') {
      const log = target.operator?.log;
      subject.systemdTargets.push({
        id: target.id,
        unit: target.unit,
        log:
          log?.kind === 'file'
            ? { kind: 'file', relativePath: log.relativePath }
            : log?.kind === 'journal'
              ? { kind: 'journal', namespace: log.namespace ?? null }
              : null,
      });
    } else if (target.kind === 'docker') {
      subject.unreadTargets.push({ id: target.id, kind: 'docker' });
    }
  }
  return subject;
}

/** The manifest file must be a real file in real directories, or its digest vouches for a path someone redirected. */
async function readManifestSource(file: string): Promise<string> {
  try {
    if ((await realpath(path.dirname(file))) !== path.dirname(file))
      throw new Error('manifest directory is a symlink');
    if (!(await lstat(file)).isFile()) throw new Error('manifest is not a regular file');
    return await readFile(file, 'utf8');
  } catch (cause) {
    throw new EpochSubjectError('manifest-unreadable', { cause });
  }
}

/** Route log ownership as the node's profile declares it; `null` when the node owns none. */
export async function readNodeRouteLogOwnership(
  input: Parameters<typeof readHostAppsProfile>[0] = {},
): Promise<
  | (NodeRouteLoggingOwnership & { domainPolicies?: readonly NodeRouteDomainPolicy[] })
  | null
> {
  const routes = (await readHostAppsProfile(input)).routes;
  return routes?.logging
    ? {
        ...routes.logging,
        ...(routes.domainPolicies ? { domainPolicies: routes.domainPolicies } : {}),
      }
    : null;
}

const RELEASE_RUN_PAGE_RECORDS = 500;
const RELEASE_RUN_MAX_PAGES = 200;

export interface ReleaseRunsRead {
  runs: NodeReleaseRun[];
  /** Occurrence time of the oldest record the node's journal still holds; `null` when it holds none. */
  coverageStartsAt: string | null;
  /**
   * True when the journal cannot vouch for the whole window: it is empty, begins after
   * `since`, or the walk stopped early. The node keeps a bounded journal, so a long epoch
   * outlives it and the runs of its first weeks exist only in the epoch's own journal file.
   */
  gap: boolean;
  stoppedBecause: string | null;
}

/** The deployment's release runs from the node's journal, walked to its end. */
export async function readReleaseRuns(input: {
  identity: ReleaseObservationIdentity;
  since: string;
  exporter?: NodeReleaseRunsLane;
}): Promise<ReleaseRunsRead> {
  const exporter = input.exporter ?? createNodeReleaseObservationExporter();
  await exporter.reconcile();
  const events: NodeReleaseObservationEvent[] = [];
  let after: string | null = null;
  let stoppedBecause: string | null = null;
  for (let pages = 0; ; pages++) {
    if (pages === RELEASE_RUN_MAX_PAGES) {
      stoppedBecause = 'page-budget';
      break;
    }
    const page = await exporter.read({ after, limit: RELEASE_RUN_PAGE_RECORDS });
    if (page.status !== 'ok') {
      stoppedBecause = page.status;
      break;
    }
    events.push(...page.records);
    if (
      page.records.length === 0 ||
      page.nextCursor === null ||
      page.nextCursor === after
    )
      break;
    after = page.nextCursor;
  }
  const first = events.at(0);
  const coverageStartsAt = first?.event.occurredAt ?? null;
  const key = canonicalJson(input.identity);
  const runs = foldNodeReleaseRuns(events).filter(
    (run) =>
      canonicalJson(run.identity) === key &&
      Date.parse(run.lastEventAt) >= Date.parse(input.since),
  );
  return {
    runs,
    coverageStartsAt,
    gap:
      stoppedBecause !== null ||
      coverageStartsAt === null ||
      Date.parse(coverageStartsAt) > Date.parse(input.since),
    stoppedBecause,
  };
}
