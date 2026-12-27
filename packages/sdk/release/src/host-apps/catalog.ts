import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { machineFolders } from '../../../src/devkit-folders.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { isGitSha } from '../../../src/wire-primitives.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type {
  NotApplicableDeployment,
  PlacementNotApplicable,
} from '../contract/placement-applicability.ts';
import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import { assertCatalogReaderCompatible } from '../read-only/catalog-reader-compatibility.ts';
import {
  readSealedReleaseIdentity,
  sameReleaseIdentity,
} from '../release/sealed-identity.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { type HostAppsCatalog, HostAppsCatalogSchema } from './contract.ts';
import { clearOperatorStoppedForDeployment } from './operator-stopped.ts';
import { hostAppsPlatformPaths } from './paths.ts';

export const DEFAULT_HOST_APPS_CATALOG_FILE = path.join(
  machineFolders().data,
  'apps/catalog.json',
);

/**
 * The catalog of the node this process is acting as, not of the machine.
 *
 * The absolute constant above is the machine's, which is right until a node is
 * staged under a target root — then its lane state moved with it and its
 * catalog did not, so one reader was answering about the staged node and the
 * other about whatever machine it happened to run on. Two statements of one
 * fact, free to disagree, and disagreeing exactly where a test believes it is
 * isolated.
 */
export function defaultHostAppsCatalogFile(targetRoot?: string): string {
  return path.join(
    hostAppsPlatformPaths({ ...(targetRoot ? { targetRoot } : {}) }).stateRoot,
    'catalog.json',
  );
}

/**
 * The catalog a release joins, or `null` when there is none to join.
 *
 * A node's catalog lives under its state root, which the release learns from the node's profile; that
 * is where the cleanup converges it and where the operator surface reads it, so it is where the release
 * registers. A deployment that runs under systemd with no node context is on a machine installed before
 * node profiles, and joins that machine's catalog. One with no systemd target and no node context
 * leaves no node state behind.
 */
export function hostAppsCatalogFileFor(input: {
  nodeStateRoot?: string | undefined;
  manifest: Pick<HostAppsCatalog['deployments'][number], 'targets'>;
}): string | null {
  if (input.nodeStateRoot) return path.join(input.nodeStateRoot, 'catalog.json');
  return input.manifest.targets.some((target) => target.kind === 'systemd')
    ? defaultHostAppsCatalogFile()
    : null;
}

function emptyCatalog(): HostAppsCatalog {
  return { schema: 'host-apps-catalog/v1', revision: 0, deployments: [] };
}

export async function readHostAppsCatalog(catalogFile: string): Promise<HostAppsCatalog> {
  const bytes = await readFile(catalogFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return bytes === null ? emptyCatalog() : HostAppsCatalogSchema.parse(JSON.parse(bytes));
}

/** The release runtime roots of the deployments a node's catalog names, each once. */
export async function catalogRuntimeRoots(catalogFile: string): Promise<string[]> {
  const catalog = await readHostAppsCatalog(catalogFile);
  return [...new Set(catalog.deployments.map((deployment) => deployment.runtimeRoot))];
}

export async function withHostAppsCatalogLock<T>(
  catalogFile: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withKernelFileLock(`${catalogFile}.lock`, action, signal);
}

export async function writeHostAppsCatalogUnderLock(
  catalogFile: string,
  catalog: HostAppsCatalog,
): Promise<void> {
  await assertCatalogReaderCompatible(
    catalogFile,
    `${JSON.stringify(catalog, null, 2)}\n`,
  );
  await writeFileAtomic(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

/**
 * The one runtime root that cannot be desired state.
 *
 * The catalog says what should be running after the next reboot, so every row
 * is a promise the node then tries to keep. A root inside a temporary directory
 * cannot be kept by anyone: the tree is gone by design, often before the
 * process that wrote the row has exited. Measured on a development node — a
 * test filed its fixture deployment into the real catalog and the real
 * observation lane, and both carried a `/tmp` runtime root as an ordinary
 * deployment for a day. Nothing looked at it and said the obvious thing.
 *
 * The mechanism that let the test write there is closed; this is the other
 * half, and it is not a heuristic about tidy paths. A temporary directory is
 * the single place about which the system already knows that nothing survives.
 */
function insideTemporaryDirectory(target: string): string | null {
  for (const directory of temporaryDirectories()) {
    const relative = path.relative(directory, path.resolve(target));
    if (!(relative.startsWith('..') || path.isAbsolute(relative) || relative === ''))
      return directory;
  }
  return null;
}

/**
 * The process's own temporary directory and the machine's shared one, each also as it resolves.
 *
 * On Linux they are usually the same `/tmp`. On macOS `tmpdir()` is a per-user directory under
 * `/var/folders` while `/tmp` is a link to `/private/tmp`, and a guard that asked only the
 * first was blind to the second — the one a person types.
 */
export function temporaryDirectories(): string[] {
  const named = [tmpdir(), '/tmp'].map((directory) => path.resolve(directory));
  const resolved = named.flatMap((directory) => {
    try {
      return [realpathSync(directory)];
    } catch {
      // tolerates: a temporary directory that does not exist on this host; nothing can be inside it.
      return [];
    }
  });
  return [...new Set([...named, ...resolved])];
}

export function impossibleRuntimeRoot(
  runtimeRoot: string,
  catalogFile: string,
): string | null {
  /*
   * The pair decides, not the path. A catalog that itself lives in a temporary
   * directory belongs to something temporary — a fixture, a node staged under a
   * root for the length of a run — and a temporary runtime root is the correct
   * answer there. What cannot be true is a durable catalog promising to keep
   * something that is deleted by design.
   */
  const temporary = insideTemporaryDirectory(runtimeRoot);
  if (temporary === null) return null;
  if (insideTemporaryDirectory(catalogFile) !== null) return null;
  return (
    `deployment-runtime-root-temporary: ${runtimeRoot} is inside ${temporary} ` +
    `while ${catalogFile} is not. The catalog is desired state and a temporary directory is ` +
    'the one place nothing survives, so this row could never be a deployment anybody keeps.'
  );
}

type CatalogRelease = HostAppsCatalog['deployments'][number]['releases'][number];
type CatalogTarget = CatalogRelease['targets'][number];

/**
 * What a target takes from its host: the unit or the container whose name nothing
 * else on that host can carry. Two deployments that name one of these are two claims on one service.
 * A static target takes no such name: its files lie under its own deployment's runtime root, and
 * the names it answers on are its routes, which the node's route registry holds apart.
 */
function describeTargetClaim(target: CatalogTarget): string | null {
  if (target.kind === 'systemd') return `systemd unit ${target.unit}`;
  if (target.kind === 'docker') return `container ${target.containerName}`;
  return null;
}

/**
 * The deployment, if any, that already holds a service this manifest also names.
 *
 * A row for another identity that names the same unit, process or container is not an update of
 * that row: registering would hand the second deployment the first one's service, and the first
 * deployment's next restart, rollback or retirement would act on the second one's. Every release
 * a deployment still retains counts, since a rollback brings its targets back.
 */
function foreignClaim(
  current: HostAppsCatalog,
  identityKey: string,
  targets: readonly CatalogTarget[],
): { claim: string; holder: string } | null {
  const claimed = new Map<string, string>();
  for (const entry of current.deployments) {
    if (canonicalJson(entry.identity) === identityKey) continue;
    const holder = `${entry.identity.projectId}/${entry.identity.deploymentId}/${entry.identity.environment}`;
    for (const target of [
      ...entry.targets,
      ...entry.releases.flatMap((release) => release.targets),
    ]) {
      const claim = describeTargetClaim(target);
      if (claim !== null) claimed.set(claim, holder);
    }
  }
  for (const target of targets) {
    const claim = describeTargetClaim(target);
    const holder = claim === null ? undefined : claimed.get(claim);
    if (claim !== null && holder !== undefined) return { claim, holder };
  }
  return null;
}

/**
 * Write down, on each earlier release, the identity it was sealed under when it
 * is not this deployment's. A cutover marks its own rows; this is how a node cut
 * over before the mark existed gets the same rows at its next registration.
 */
async function markReleasesOfAnotherIdentity(
  releases: readonly CatalogRelease[],
  runtimeRoot: string,
  identity: ReleaseObservationIdentity,
): Promise<CatalogRelease[]> {
  return Promise.all(
    releases.map(async (release) => {
      if (release.identity) return release;
      const sealed = await readSealedReleaseIdentity(
        path.join(runtimeRoot, 'releases', release.releaseSha),
      );
      return sealed && !sameReleaseIdentity(sealed, identity)
        ? { ...release, identity: sealed }
        : release;
    }),
  );
}

export async function registerHostAppsDeployment(input: {
  catalogFile: string;
  runtimeRoot: string;
  manifest: ProductionRuntimeManifest;
  registeredAt?: string;
  /** Preflight computes the same candidate and checks the live reader without publishing it. */
  checkOnly?: boolean;
}): Promise<HostAppsCatalog> {
  const runtimeRoot = path.resolve(input.runtimeRoot);
  const impossible = impossibleRuntimeRoot(runtimeRoot, input.catalogFile);
  if (impossible) throw new Error(impossible);
  const missingBootBinding = input.manifest.targets.find(
    (target) =>
      target.kind === 'systemd' &&
      target.lifecycle === 'continuous' &&
      target.operator?.boot === undefined,
  );
  if (missingBootBinding) {
    throw new Error(
      `Continuous host app target requires exact boot binding: ${missingBootBinding.id}`,
    );
  }
  return withHostAppsCatalogLock(input.catalogFile, async () => {
    const current = await readHostAppsCatalog(input.catalogFile);
    const identityKey = canonicalJson(input.manifest.identity);
    const previous = current.deployments.find(
      (entry) => canonicalJson(entry.identity) === identityKey,
    );
    if (previous && previous.runtimeRoot !== runtimeRoot) {
      throw new Error('Host apps deployment identity changed runtime root');
    }
    /*
     * One root, one deployment. The catalog forbade an identity from moving its own
     * root and said nothing about two identities sharing one — and `releases/`,
     * `state/` and `current` are all derived from that root, so the second
     * deployment's release would have silently overwritten the first one's active
     * link.
     */
    const occupant = current.deployments.find(
      (entry) =>
        entry.runtimeRoot === runtimeRoot &&
        canonicalJson(entry.identity) !== identityKey,
    );
    if (occupant) {
      throw new Error(
        `Host apps runtime root already belongs to another deployment: ${runtimeRoot} is ${occupant.identity.projectId}/${occupant.identity.deploymentId}/${occupant.identity.environment}`,
      );
    }
    const foreign = foreignClaim(current, identityKey, input.manifest.targets);
    if (foreign)
      throw new Error(
        `Host apps target already belongs to another deployment: ${foreign.claim} is ${foreign.holder}`,
      );
    const deployments = current.deployments.filter(
      (entry) => canonicalJson(entry.identity) !== identityKey,
    );
    deployments.push({
      identity: input.manifest.identity,
      releaseSha: input.manifest.releaseSha,
      ...(input.manifest.repositoryId === undefined
        ? {}
        : { repositoryId: input.manifest.repositoryId }),
      runtimeRoot,
      targets: input.manifest.targets,
      routes: input.manifest.routes,
      ...(input.manifest.notApplicable
        ? { notApplicable: input.manifest.notApplicable }
        : {}),
      releases: [
        ...(await markReleasesOfAnotherIdentity(
          previous?.releases ?? [],
          runtimeRoot,
          input.manifest.identity,
        )),
        { releaseSha: input.manifest.releaseSha, targets: input.manifest.targets },
      ]
        .filter(
          (release, index, values) =>
            values.findLastIndex(
              (candidate) => candidate.releaseSha === release.releaseSha,
            ) === index,
        )
        .sort((left, right) => left.releaseSha.localeCompare(right.releaseSha)),
      ownedSystemdTargets: [
        ...(previous?.ownedSystemdTargets ?? []),
        ...input.manifest.targets.flatMap((target) =>
          target.kind === 'systemd' ? [{ id: target.id, unit: target.unit }] : [],
        ),
      ]
        .filter(
          (target, index, values) =>
            values.findIndex((candidate) => candidate.unit === target.unit) === index,
        )
        .sort((left, right) => left.unit.localeCompare(right.unit)),
      registeredAt: input.registeredAt ?? new Date().toISOString(),
    });
    deployments.sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    );
    const next = HostAppsCatalogSchema.parse({
      ...current,
      revision: current.revision + 1,
      deployments,
    });
    if (input.checkOnly)
      await assertCatalogReaderCompatible(
        input.catalogFile,
        `${JSON.stringify(next, null, 2)}\n`,
      );
    else {
      await writeHostAppsCatalogUnderLock(input.catalogFile, next);
      await clearOperatorStoppedForDeployment({
        stateRoot: path.dirname(input.catalogFile),
        identity: input.manifest.identity,
      });
    }
    return next;
  });
}

/**
 * Make the node catalog describe the release roots that retention can still serve.
 *
 * Registration intentionally remembers every activated generation until cleanup
 * has proved which roots remain. Cleanup is the only authority that can shorten
 * that history: its completed capacity plan already accounts for the active
 * binding, explicit rollback pins and unresolved intents. Keeping catalog rows
 * after their roots were removed turns healthy retention into compatibility
 * corruption, while guessing from directory names would race the same cleanup.
 */
export async function convergeHostAppsDeploymentReleases(input: {
  catalogFile: string;
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  retainedReleaseShas: readonly string[];
}): Promise<{
  catalog: HostAppsCatalog;
  removedReleaseShas: string[];
}> {
  const retainedReleaseShas = [...new Set(input.retainedReleaseShas)].sort();
  if (retainedReleaseShas.length === 0) {
    throw new Error('Host apps retained release set must not be empty');
  }
  if (retainedReleaseShas.some((sha) => !isGitSha(sha))) {
    throw new Error('Host apps retained release set contains an invalid SHA');
  }
  const runtimeRoot = path.resolve(input.runtimeRoot);
  return withHostAppsCatalogLock(input.catalogFile, async () => {
    const current = await readHostAppsCatalog(input.catalogFile);
    const identityKey = canonicalJson(input.identity);
    const deployment = current.deployments.find(
      (entry) => canonicalJson(entry.identity) === identityKey,
    );
    if (!deployment) return { catalog: current, removedReleaseShas: [] };
    if (deployment.runtimeRoot !== runtimeRoot) {
      throw new Error('Host apps deployment identity changed runtime root');
    }
    const retained = new Set(retainedReleaseShas);
    const releases = deployment.releases.filter((release) =>
      retained.has(release.releaseSha),
    );
    const removedReleaseShas = deployment.releases
      .filter((release) => !retained.has(release.releaseSha))
      .map((release) => release.releaseSha)
      .sort();
    if (removedReleaseShas.length === 0) {
      return { catalog: current, removedReleaseShas };
    }
    if (releases.length === 0) {
      throw new Error('Host apps retention convergence would remove every release');
    }
    const deployments = current.deployments.map((entry) =>
      canonicalJson(entry.identity) === identityKey ? { ...entry, releases } : entry,
    );
    const next = HostAppsCatalogSchema.parse({
      ...current,
      revision: current.revision + 1,
      deployments,
    });
    await writeHostAppsCatalogUnderLock(input.catalogFile, next);
    return { catalog: next, removedReleaseShas };
  });
}

/**
 * Take a deployment out of the catalog.
 *
 * The half `registerHostAppsDeployment` never had. Retirement removes the route
 * and the processes and then has to remove the row that says this node serves
 * this deployment — without it the operator keeps reporting a deployment that was
 * deliberately taken away, which is the same defect as a missing tombstone seen
 * from the other side.
 *
 * Idempotent by construction: a deployment that is not in the catalog is already
 * unregistered, and saying so is the whole answer.
 */
export async function unregisterHostAppsDeployment(input: {
  catalogFile: string;
  identity: ReleaseObservationIdentity;
}): Promise<{
  catalog: HostAppsCatalog;
  removed: boolean;
  removedRuntimeRoot: string | null;
  removedReleaseSha: string | null;
}> {
  return withHostAppsCatalogLock(input.catalogFile, async () => {
    const current = await readHostAppsCatalog(input.catalogFile);
    const identityKey = canonicalJson(input.identity);
    const previous = current.deployments.find(
      (entry) => canonicalJson(entry.identity) === identityKey,
    );
    const deployments = current.deployments.filter(
      (entry) => canonicalJson(entry.identity) !== identityKey,
    );
    if (!previous || deployments.length === current.deployments.length) {
      return {
        catalog: current,
        removed: false,
        removedRuntimeRoot: null,
        removedReleaseSha: null,
      };
    }
    const next = HostAppsCatalogSchema.parse({
      ...current,
      revision: current.revision + 1,
      deployments,
    });
    await writeHostAppsCatalogUnderLock(input.catalogFile, next);
    await clearOperatorStoppedForDeployment({
      stateRoot: path.dirname(input.catalogFile),
      identity: input.identity,
    });
    return {
      catalog: next,
      removed: true,
      removedRuntimeRoot: previous.runtimeRoot,
      removedReleaseSha: previous.releaseSha ?? null,
    };
  });
}

/**
 * The deployments that declare a half of their placement absent, with their reasons.
 *
 * A node read answers with this beside what the deployments declared, so a reader tells a
 * deployment with nothing to place from one whose declaration is missing.
 */
export function catalogNotApplicable(
  catalog: HostAppsCatalog,
  half: keyof PlacementNotApplicable,
): NotApplicableDeployment[] {
  return catalog.deployments.flatMap((deployment) => {
    const reason = deployment.notApplicable?.[half];
    return reason === undefined ? [] : [{ identity: deployment.identity, reason }];
  });
}
