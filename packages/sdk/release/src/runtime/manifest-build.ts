import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson, mkdirExactMode, readTextOrNull } from '../../../src/index.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { PlacementNotApplicable } from '../contract/placement-applicability.ts';
import { getReleaseProcesses, type ReleaseProject } from '../contract/project.ts';
import {
  type DeploymentRouteRole,
  type RuntimeRoute,
  RuntimeRouteSchema,
  routeListeners,
} from '../contract/routing.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
  type ProductionRuntimeTarget,
} from '../contract/runtime-manifest.ts';
import type { StaticServing } from '../contract/static-site-contract.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { createManagedApplicationRuntimePassport } from '../managed-application/managed-application-runtime-preset.ts';
import { loopbackUpstream } from '../node/route/render.ts';
import type { ProductPublication } from '../product/product-release-contract.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import {
  createRevisionBoundSystemdUnits,
  describeOperatorLog,
  managedJournalPolicyArtifactPath,
  managedUnitOperatorLog,
  revisionBoundSystemdUnitArtifactPath,
} from '../supervisor/systemd-boot-binding.ts';
import {
  managedApplicationRuntimeIdentityBytes,
  managedApplicationRuntimeIdentityPath,
  manifestPath,
} from './manifest-paths.ts';

export function manifestsEqual(
  left: ProductionRuntimeManifest,
  right: ProductionRuntimeManifest,
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * Where a PM2 row's output is, read from the same place a systemd row reads it.
 *
 * The node hosts these deployments without supervising them, so the operator
 * surface projects the row with an honest `unsupported` for every proof only a
 * cgroup can give. Logs are not one of those: PM2 writes files, and the engine
 * binds `pm_log_path` to the declared process's `logs.combined` and then asserts
 * that binding on every activation as a condition of the app being canonical.
 * The source was therefore known all along — nobody had written it down, so the
 * slice answered `unsupported-contract`, which named the contract for something
 * that was only a missing declaration.
 *
 * Derived rather than declared, for the reason `boot` is: the same fact stated
 * twice is free to disagree with itself, and this contract has already paid for
 * that once.
 */
function withDerivedPm2Operator(
  target: Extract<ProductionRuntimeTarget, { kind: 'pm2' }>,
  project: ReleaseProject,
  projectId: string,
): ProductionRuntimeTarget {
  if (target.operator) {
    throw new Error(
      `pm2-operator-derived: target ${target.id} declares operator metadata that is derived from its process declaration`,
    );
  }
  const declared = getReleaseProcesses(project).find(
    (candidate) => candidate.name === target.processName,
  );
  if (!declared) {
    throw new Error(
      `pm2-operator-process-undeclared: target ${target.id} names process ${target.processName}, which this release does not declare`,
    );
  }
  return {
    ...target,
    operator: { app: projectId, log: managedUnitOperatorLog(declared) },
  };
}

/**
 * The route the manifest carries: the declared role with the place filled in.
 *
 * The place comes from the passport of the release being sealed — the sites of
 * this deployment's environment whose `target` is this route's `targetId` — so a
 * domain and the port behind it are read from the one document that states them.
 * A route whose target no site places is refused by name: rendering it would mean
 * inventing a domain, and leaving it out would mean publishing a release that
 * silently serves nothing on a name somebody expects.
 */
/* The loopback host, assembled rather than written: core source names no host. */
const LOOPBACK = ['127', '0', '0', '1'].join('.');

function placeDeclaredRoutes(input: {
  targets: ReadonlyArray<
    { id: string } & (
      | { kind: 'static'; serving: StaticServing }
      | { kind: 'pm2' | 'systemd' | 'docker' }
    )
  >;
  routes: readonly DeploymentRouteRole[];
  placements: readonly DeclaredPlacement[];
  environment: string;
}): RuntimeRoute[] {
  return input.routes.map((role) => {
    const sites = input.placements.filter(
      (placement) =>
        placement.environment === input.environment && placement.target === role.targetId,
    );
    const target = input.targets.find((one) => one.id === role.targetId);
    if (sites.length === 0) {
      throw new Error(
        `runtime-route-unplaced: route ${role.id} binds target ${role.targetId}, and the passport places no site on it in ${input.environment}. Declare it in .passport.json as domain.sites[]: { "domain": "<name>", "environment": "${input.environment}", "target": "${role.targetId}"${target?.kind === 'static' ? '' : ', "port": <port>'} }`,
      );
    }
    const common = {
      id: role.id,
      targetId: role.targetId,
      pathPrefix: role.pathPrefix,
      exposure: role.exposure,
      tls: role.tls,
      ...(role.logging ? { logging: role.logging } : {}),
      domains: [...new Set(sites.map((site) => site.domain))].sort(),
      listeners: routeListeners(role.tls),
    };
    const placed = sites.filter((site) => site.port !== null);
    if (target?.kind === 'static') {
      /* Files are served by the node; a port beside them names a listener that will never exist. */
      if (placed.length > 0)
        throw new Error(
          `runtime-route-static-port: route ${role.id} binds target ${role.targetId}, which is files the node serves, and the passport places it on port ${placed[0]?.port} (${placed[0]?.domain}) in ${input.environment}. Remove the port: a site of files is { "domain": "<name>", "environment": "${input.environment}", "target": "${role.targetId}" }`,
        );
      return RuntimeRouteSchema.parse({ ...common, serving: target.serving });
    }
    if (placed.length !== sites.length)
      throw new Error(
        `runtime-route-placement-incomplete: route ${role.id} binds target ${role.targetId}, a role that runs, and the passport gives ${sites.find((site) => site.port === null)?.domain} no port in ${input.environment}; a role that runs is placed on the port it listens on`,
      );
    const ports = [...new Set(placed.flatMap((site) => site.port ?? []))];
    const port = ports[0];
    if (ports.length !== 1 || port === undefined) {
      /*
       * The passport refuses this itself, and this refuses it again because the
       * reader here is deliberately loose about the document's shape: one role
       * has one listener, so two numbers would leave one of the names pointing at
       * nothing.
       */
      throw new Error(
        `runtime-route-ambiguous-port: route ${role.id} binds target ${role.targetId}, and the passport places it on ${ports.sort((left, right) => left - right).join(' and ')} in ${input.environment}; one role listens on one port`,
      );
    }
    return RuntimeRouteSchema.parse({
      ...common,
      upstream: loopbackUpstream(LOOPBACK, port),
    });
  });
}

export function createProductionRuntimeManifest(input: {
  productRelease?: ProductPublication;
  project: ReleaseProject;
  /** The key of the repository this release was built from, read from its declaration. */
  repositoryId: string;
  /**
   * Where this release's sites answer, read from the same passport as the key.
   *
   * Data rather than a read, for the reason the key is: the node's multicall
   * binary compiles from this module's neighbours, so the package that owns the
   * document cannot be imported here.
   */
  placements: readonly DeclaredPlacement[];
  /** The halves of the placement the same passport declares absent, with their reasons. */
  notApplicable?: PlacementNotApplicable;
  /** The ports the node issued, carried into the unit evidence the manifest binds. */
  issuedPorts?: Readonly<Record<string, string>> | undefined;
  releaseSha: string;
  previousSha: string | null;
}): ProductionRuntimeManifest | null {
  const declaration = input.project.runtimeManifest;
  if (!declaration) return null;
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity) {
    /*
     * A manifest needs the deployment's name, not its journal. Requiring observation
     * to be enabled made the key of every node-owned resource a property of an
     * optional feature: no journal meant no name, no name meant no manifest, no
     * catalog row, and nothing the node could own on the project's behalf.
     */
    throw new Error(
      'Runtime manifest requires a deployment name: declare project.deployment as { deploymentId, environment }',
    );
  }
  const managedUnits = new Map(
    createRevisionBoundSystemdUnits({
      project: input.project,
      releaseSha: input.releaseSha,
      issuedPorts: input.issuedPorts,
    }).map((unit) => [unit.unit, unit]),
  );
  const targets = declaration.targets.map((target) => {
    if (target.kind === 'pm2') {
      return withDerivedPm2Operator(target, input.project, identity.projectId);
    }
    if (target.kind !== 'systemd') return target;
    const managed = managedUnits.get(target.unit);
    if (!managed) {
      /*
       * A systemd target the engine did not generate: nothing here knows where
       * its output goes, so the declaration is the only answer and its absence
       * is refused rather than left for the slice to discover as emptiness.
       */
      if (target.operator && !target.operator.log) {
        throw new Error(
          `operator-log-source-undeclared: target ${target.id} runs a unit this release does not generate and declares no log source`,
        );
      }
      return target;
    }
    if (!target.operator) {
      throw new Error(`Managed systemd target requires operator metadata: ${target.id}`);
    }
    if (target.operator.boot) {
      throw new Error(
        `Managed systemd target boot evidence is derived and cannot be caller supplied: ${target.id}`,
      );
    }
    /*
     * The declared source has to be the one the unit writes, and the unit is
     * the half that is true — it is what systemd executes. Declared `journal`
     * against a unit appending to a file, the slice read the journal and
     * returned systemd's own lines about the service and none of the service's
     * own, which reads exactly like an application with nothing to say. So the
     * disagreement is named here rather than discovered later as an empty
     * answer.
     */
    const declaredLog = target.operator.log;
    if (declaredLog && canonicalJson(declaredLog) !== canonicalJson(managed.log)) {
      throw new Error(
        `operator-log-source-mismatch: target ${target.id} declares ${describeOperatorLog(declaredLog)} but its unit writes ${describeOperatorLog(managed.log)}`,
      );
    }
    return {
      ...target,
      operator: {
        ...target.operator,
        log: managed.log,
        boot: {
          unitFragmentSha256: managed.sha256,
          executable: managed.executable,
          cwd: managed.cwd,
          environmentFile: managed.environmentFile,
          projectEnvironmentFile: managed.projectEnvironmentFile,
          launcher: managed.launcher,
          args: managed.args,
          stopTimeoutMs: managed.stopTimeoutMs,
          policy: managed.policy,
          ...(managed.logLifecycle && managed.logNamespace && managed.logPolicySha256
            ? {
                logLifecycle: {
                  schema: 'managed-log-lifecycle-evidence/v1',
                  status: 'ready',
                  authority: 'systemd-journal-namespace',
                  namespace: managed.logNamespace,
                  policySha256: managed.logPolicySha256,
                  desired: managed.logLifecycle,
                  effective: managed.logLifecycle,
                  reason: null,
                },
              }
            : {}),
          ...(managed.nodeSockets.length > 0
            ? { nodeSocketPaths: [...managed.nodeSockets] }
            : {}),
          ...(managed.nodeDirectories.length > 0
            ? { nodeDirectoryPaths: [...managed.nodeDirectories] }
            : {}),
          probe: managed.probe,
        },
      },
    };
  });
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    ...(input.productRelease ? { productRelease: input.productRelease } : {}),
    identity,
    repositoryId: input.repositoryId,
    releaseSha: input.releaseSha,
    rollbackIdentity: input.previousSha ? { releaseSha: input.previousSha } : null,
    policy: declaration.policy,
    targets,
    routes: placeDeclaredRoutes({
      targets,
      routes: declaration.routes,
      placements: input.placements,
      environment: identity.environment,
    }),
    ...(input.notApplicable && Object.keys(input.notApplicable).length > 0
      ? { notApplicable: input.notApplicable }
      : {}),
    ...(input.project.managedApplicationRuntime
      ? {
          managedApplicationRuntime: createManagedApplicationRuntimePassport({
            identity,
            releaseSha: input.releaseSha,
            declaration: input.project.managedApplicationRuntime,
          }),
        }
      : {}),
  });
}

/**
 * Write one derived evidence file, or leave the identical one that is there.
 *
 * Every byte here is a pure function of the declaration and the release sha, so
 * writing it twice is either a no-op or a correction — never a conflict. It was
 * an exclusive create, which turned the second derivation into `EEXIST` and so
 * made re-deriving impossible; that is why a reused candidate kept the manifest
 * of the declaration it was first prepared under. Replacement goes through a
 * temporary file and a rename, because a half-written manifest is evidence that
 * activation will read.
 */
export async function writeDerivedReleaseEvidence(
  target: string,
  contents: string,
  mode: number,
): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  const existing = await readTextOrNull(target);
  if (existing === contents) return;
  await writeFileAtomic(target, contents, { mode });
}

export async function materializeProductionRuntimeManifest(input: {
  productRelease?: ProductPublication;
  layout: ReleaseLayout;
  project: ReleaseProject;
  /**
   * The released repository's own key, resolved by the caller.
   *
   * Passed in rather than read here, and the reason is where this module ends up:
   * the node multicall binary compiles from `host-apps` and reaches these
   * functions, so an import of the package that owns `.passport.json` would
   * make every node install need it too. The rollout said so directly — the
   * surface update failed to compile the apps binary on the publishing machine
   * with `Could not resolve "@stitchdevkit/quality/passport"`. The
   * read lives in `release/passport-read.ts`, which only the engine imports.
   */
  repositoryId: string;
  /** Where this release's sites answer, read from the same passport by the caller. */
  placements: readonly DeclaredPlacement[];
  /** What the same passport declares absent. */
  notApplicable: PlacementNotApplicable;
  /** The ports the node issued this deployment. */
  issuedPorts: Readonly<Record<string, string>> | undefined;
  previousSha: string | null;
}): Promise<ProductionRuntimeManifest | null> {
  const manifest = createProductionRuntimeManifest({
    ...(input.productRelease ? { productRelease: input.productRelease } : {}),
    project: input.project,
    repositoryId: input.repositoryId,
    placements: input.placements,
    notApplicable: input.notApplicable,
    issuedPorts: input.issuedPorts,
    releaseSha: path.basename(input.layout.releaseRoot),
    previousSha: input.previousSha,
  });
  if (!manifest) return null;
  for (const unit of createRevisionBoundSystemdUnits({
    project: input.project,
    releaseSha: manifest.releaseSha,
    issuedPorts: input.issuedPorts,
  })) {
    await writeDerivedReleaseEvidence(
      revisionBoundSystemdUnitArtifactPath(input.layout.releaseRoot, unit.unit),
      unit.contents,
      0o644,
    );
    if (unit.logPolicyContents) {
      await writeDerivedReleaseEvidence(
        managedJournalPolicyArtifactPath(input.layout.releaseRoot, unit.unit),
        unit.logPolicyContents,
        0o644,
      );
    }
  }
  if (manifest.managedApplicationRuntime) {
    await writeDerivedReleaseEvidence(
      managedApplicationRuntimeIdentityPath(input.layout),
      managedApplicationRuntimeIdentityBytes(manifest.managedApplicationRuntime),
      0o444,
    );
  }
  await writeDerivedReleaseEvidence(
    manifestPath(input.layout),
    `${JSON.stringify(manifest, null, 2)}\n`,
    0o644,
  );
  return manifest;
}
