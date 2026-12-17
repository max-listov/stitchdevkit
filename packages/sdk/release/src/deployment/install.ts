import { randomUUID } from 'node:crypto';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  acquireRunScratch,
  canonicalDigest,
  canonicalJson,
  lstatOrNull,
} from '../../../src/index.ts';
import { assertDeclaredBuildData, buildDataFingerprints } from '../build/build-data.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import {
  assertSingleCommandDeployConfig,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  assertReleasePlacementComplete,
  type ReleaseProject,
} from '../contract/project.ts';
import {
  pinDeclaredBuildData,
  resolveBuildInputFingerprints,
} from '../engine/build-inputs.ts';
import { readReleasePassportAtSha } from '../engine/declared-placements.ts';
import { validatePrivateRuntimeEnvironmentContent } from '../engine/env.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { preflightEngineProductRelease } from '../engine/product-release.ts';
import { assertRequestedCommit } from '../engine/stages/fetch-source.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { productPublicationTargetDigest } from '../product/product-release-contract.ts';
import { assertReleaseConfigurationCommitted } from '../release/configuration-commit.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';
import {
  DeploymentInstallPlanChanged,
  type DeploymentInstallResult,
  type DeploymentInstallSelection,
  type InstalledRelease,
  sealDeploymentInstallPlan,
} from './install-contract.ts';
import {
  assertDeploymentInstallEnvironmentPath,
  type DeploymentInstallEnvironmentInput,
} from './install-environment.ts';
import { installationProjectDigest } from './install-identity.ts';
import {
  selectInstallPublication,
  verifyInstallArtifact,
} from './install-publication.ts';
import { buildInstallRunner, runInstallRunner } from './install-runner.ts';
import {
  readInstalledDeployment,
  readInstallTarget,
  withInstallLock,
} from './install-target.ts';
import { assertPlacedSitesReadPorts } from './placement.ts';
import { assertServedPortsAdoptable } from './placement-binding.ts';
import { resolveDeploymentPlan } from './plan.ts';
import { deploymentPortRequests } from './port-adoption.ts';

async function resolveInstall(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  targetRoot?: string,
) {
  assertSingleCommandDeployConfig(config);
  const { project } = config;
  if (
    canonicalJson(resolveReleaseObservationIdentity(project)) !==
    canonicalJson(selection.deployment)
  )
    throw new Error('deployment-install-project-mismatch');
  if (!project.productRelease || !project.runtimeManifest || !project.hostApps?.enabled)
    throw new Error('deployment-install-requires-product-publication-and-host-catalog');
  if (
    resolveBuildMode(project) !== 'portable-artifact' ||
    project.deployment?.profile === 'development'
  )
    throw new Error('deployment-install-requires-portable-deployment');

  const target = await readInstallTarget({
    project,
    ...selection,
    ...(targetRoot === undefined ? {} : { targetRoot }),
  });
  const boundProject = { ...project, runtimeRoot: target.runtimeRoot };
  const selected = await selectInstallPublication({
    declaration: project.productRelease,
    version: selection.version,
  });
  const { release } = selected.publication;
  const source = {
    ...selected,
    artifactRoot: path.join(
      selection.artifactStore,
      release.identity.digest,
      selected.artifact.target,
    ),
  };
  const publicationDigest = productPublicationTargetDigest(
    source.publication,
    source.artifact.target,
  );
  if (publicationDigest === null)
    throw new Error('deployment-install-publication-target-missing');
  const sha = release.identity.sha;
  await assertRequestedCommit({ project, sha, snapshotBase: null, snapshotParent: null });
  const { runnerSha256 } = await assertReleaseConfigurationCommitted({
    runner: config,
    sha,
  });
  if (!runnerSha256) throw new Error('deployment-install-runner-digest-unavailable');
  const passport = await readReleasePassportAtSha({
    repositoryRoot: project.repositoryRoot,
    sha,
  });
  assertReleasePlacementComplete({ project, ...passport });
  assertPlacedSitesReadPorts({
    project,
    placements: passport.placements,
    environment: selection.deployment.environment,
  });
  // tolerates: traffic-switch policy is optional on nodes without a traffic switch; absent/unreadable falls back to null.
  const switchPolicy = await readTrafficSwitchNodePolicy(
    trafficSwitchNodeLayout(targetRoot === undefined ? undefined : { targetRoot })
      .policyFile,
  ).catch(() => null);
  const ports = deploymentPortRequests({
    project,
    placements: passport.placements,
    identity: selection.deployment,
    routes: (await readNodeRouteRegistry(target.profile.stateRoot)).routes,
    switchListen: switchPolicy?.listen ?? null,
  });
  await assertServedPortsAdoptable({
    stateRoot: target.profile.stateRoot,
    identity: selection.deployment,
    ports,
  });
  const componentPlan = await resolveDeploymentPlan({
    config: { ...config, project: boundProject },
    targetSha: sha,
    activeSha: null,
  });
  if (componentPlan?.kind !== 'full')
    throw new Error('deployment-install-requires-full-plan');
  if (selection.buildDataRoot) await assertBuildDataDirectory(selection.buildDataRoot);
  const buildData = assertDeclaredBuildData({
    declared: project.buildData,
    supplied: await pinDeclaredBuildData({
      project,
      buildDataRoot: selection.buildDataRoot,
    }),
  });
  if (buildData.status === 'refused')
    throw new Error(`${buildData.reason}: ${buildData.detail}`);
  const releasePlan = ComponentReleasePlanSchema.parse({
    ...componentPlan,
    buildInputFingerprints: {
      ...componentPlan.buildInputFingerprints,
      ...buildDataFingerprints(buildData.snapshots),
    },
  });
  const artifact = await verifyInstallArtifact({
    ...source,
    project: boundProject,
    plan: releasePlan,
  });
  const projectDigest = installationProjectDigest(project);
  const nodeDigest = canonicalDigest(target);
  const plan = sealDeploymentInstallPlan({
    schema: 'deployment-install-plan/v1',
    deployment: selection.deployment,
    target: {
      nodeId: target.node.nodeId,
      runtimeRoot: target.runtimeRoot,
      bindingDigest: canonicalDigest({
        nodeDigest,
        projectDigest,
        artifactStore: selection.artifactStore,
        buildDataRoot: selection.buildDataRoot,
        runnerSha256,
      }),
    },
    release: {
      requestedVersion: selection.version ?? null,
      version: release.version,
      tag: release.tag,
      sha,
      publicationDigest,
    },
    artifact,
    actions: {
      kind: 'adopt-and-activate',
      ports,
      releasePlan,
    },
  });
  const options = ReleaseOptionsSchema.parse({
    command: 'auto',
    sha,
    project: boundProject,
    runnerSha256,
    plan: releasePlan,
    buildDataRoot: selection.buildDataRoot,
    releaseArtifact: source.artifactRoot,
    deploymentInstall: {
      plan,
      publication: source.publication,
      projectDigest,
      nodeDigest,
    },
    nodeStateRoot: target.profile.stateRoot,
    nodeProfileFile: target.profileFile,
  });
  await preflightEngineProductRelease(options);
  const layout = createReleaseLayout(options);
  const installed = await readInstalledDeployment({ layout, plan, options });
  return { plan, options, source, layout, installed, target, runnerSha256 };
}

type ResolvedDeploymentInstall = Awaited<ReturnType<typeof resolveInstall>>;

async function confirmInstall(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  digest: string,
  targetRoot?: string,
) {
  let resolved: ResolvedDeploymentInstall;
  try {
    resolved = await resolveInstall(config, selection, targetRoot);
  } catch (cause) {
    throw new DeploymentInstallPlanChanged(null, cause);
  }
  if (resolved.plan.digest !== digest)
    throw new DeploymentInstallPlanChanged(resolved.plan.digest);
  return resolved;
}

export async function planDeploymentInstall(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  targetRoot?: string,
): Promise<DeploymentInstallResult> {
  const { plan, installed } = await resolveInstall(config, selection, targetRoot);
  return { schema: 'deployment-install-result/v1', status: 'planned', plan, installed };
}

export async function applyDeploymentInstall(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  digest: string,
  environment?: DeploymentInstallEnvironmentInput,
  targetRoot?: string,
): Promise<DeploymentInstallResult> {
  const reviewed = await confirmInstall(config, selection, digest, targetRoot);
  if (environment !== undefined) {
    await assertDeploymentInstallEnvironmentPath({
      targetPath: environment.targetPath,
      declaredPath: reviewed.layout.environmentFile,
    });
    await validatePrivateRuntimeEnvironmentContent(
      environment.bytes,
      'deployment-install environment',
    );
  }
  if (reviewed.installed) {
    return withInstallLock(
      reviewed.layout.runtimeRoot,
      config.project.lockWaitSeconds,
      async () => {
        const installed = await assertInstallInputsUnchanged(
          config,
          selection,
          reviewed,
          targetRoot,
        );
        if (!installed) throw new DeploymentInstallPlanChanged(null);
        return installResult(reviewed, 'already-installed', installed);
      },
    );
  }
  return stageConfirmedRelease(config, selection, reviewed, environment, targetRoot);
}

function installResult(
  approved: ResolvedDeploymentInstall,
  status: 'installed' | 'already-installed',
  installed: InstalledRelease,
): DeploymentInstallResult {
  return {
    schema: 'deployment-install-result/v1',
    status,
    plan: approved.plan,
    installed,
  };
}

/** Recheck after staging, and once more with the same lock as the ordinary release launcher. */
async function assertInstallInputsUnchanged(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  approved: ResolvedDeploymentInstall,
  targetRoot?: string,
): Promise<InstalledRelease | null> {
  try {
    const target = await readInstallTarget({
      project: config.project,
      ...selection,
      ...(targetRoot === undefined ? {} : { targetRoot }),
    });
    if (canonicalDigest(target) !== canonicalDigest(approved.target))
      throw new Error('deployment-install-target-changed');
    const installed = await readInstalledDeployment(approved);
    await preflightEngineProductRelease(approved.options);
    const declaration = config.project.productRelease;
    if (!declaration) throw new Error('deployment-install-publication-missing');
    const selected = await selectInstallPublication({ ...selection, declaration });
    if (
      productPublicationTargetDigest(selected.publication, selected.artifact.target) !==
      approved.plan.release.publicationDigest
    )
      throw new Error('deployment-install-publication-changed');
    return installed;
  } catch (cause) {
    throw new DeploymentInstallPlanChanged(null, cause);
  }
}

async function stageConfirmedRelease(
  config: ReleaseDeployConfig<ReleaseProject>,
  selection: DeploymentInstallSelection,
  approved: ResolvedDeploymentInstall,
  environment?: DeploymentInstallEnvironmentInput,
  targetRoot?: string,
): Promise<DeploymentInstallResult> {
  const { plan, options } = approved;
  const scratch = await acquireRunScratch({ prefix: 'devkit-deployment-install' });
  try {
    const releaseArtifact = path.join(scratch.root, 'release-artifact');
    await cp(approved.source.artifactRoot, releaseArtifact, { recursive: true });
    const artifact = await verifyInstallArtifact({
      ...approved.source,
      artifactRoot: releaseArtifact,
      project: options.project,
      plan: plan.actions.releasePlan,
    }).catch((cause: unknown) => {
      throw new DeploymentInstallPlanChanged(null, cause);
    });
    if (canonicalJson(artifact) !== canonicalJson(plan.artifact))
      throw new DeploymentInstallPlanChanged(null);
    const buildDataRoot = await stageBuildData(approved, scratch.root);
    const runnerRoot = path.join(scratch.root, 'runner');
    await buildInstallRunner(
      { ...config, project: options.project, artifactRoot: runnerRoot },
      options.sha,
      approved.runnerSha256,
    );
    await assertInstallInputsUnchanged(config, selection, approved, targetRoot);
    return await installStagedRelease(
      config.projectRoot,
      approved,
      {
        releaseArtifact,
        buildDataRoot,
        runnerRoot,
      },
      environment,
      targetRoot,
    );
  } finally {
    // A scratch cleanup refusal belongs on stderr even if activation already succeeded.
    await scratch.release().catch((cause: unknown) => {
      console.error('deployment-install-scratch-cleanup-failed', cause);
    });
  }
}

async function assertBuildDataDirectory(directory: string): Promise<void> {
  if (!(await lstatOrNull(directory))?.isDirectory())
    throw new Error('deployment-install-build-data-root-not-a-directory');
}

async function stageBuildData(approved: ResolvedDeploymentInstall, scratch: string) {
  const { buildDataRoot } = approved.options;
  if (!buildDataRoot) return undefined;
  const staged = path.join(scratch, 'build-data');
  try {
    await assertBuildDataDirectory(buildDataRoot);
    await cp(buildDataRoot, staged, { recursive: true });
    await assertBuildDataDirectory(staged);
    await resolveBuildInputFingerprints(
      { ...approved.options, buildDataRoot: staged },
      { allowPendingContent: true },
    );
    return staged;
  } catch (cause) {
    throw new DeploymentInstallPlanChanged(null, cause);
  }
}

async function installStagedRelease(
  projectRoot: string,
  approved: ResolvedDeploymentInstall,
  staged: {
    releaseArtifact: string;
    buildDataRoot: string | undefined;
    runnerRoot: string;
  },
  environment?: DeploymentInstallEnvironmentInput,
  targetRoot?: string,
): Promise<DeploymentInstallResult> {
  const { options } = approved;
  const invocationId = randomUUID();
  const { releaseArtifact } = staged;
  const environmentProvision = environment
    ? {
        targetPath: path.resolve(environment.targetPath),
        contentSha256: sha256Hex(environment.bytes),
      }
    : undefined;
  await runInstallRunner({
    projectRoot,
    runnerRoot: staged.runnerRoot,
    options: {
      ...options,
      invocationId,
      releaseArtifact,
      buildDataRoot: staged.buildDataRoot,
      deploymentInstall: options.deploymentInstall
        ? {
            ...options.deploymentInstall,
            ...(environmentProvision ? { environmentProvision } : {}),
          }
        : undefined,
    },
    ...(environment ? { environmentBytes: environment.bytes } : {}),
    ...(targetRoot === undefined ? {} : { targetRoot }),
  });
  return withInstallLock(
    approved.layout.runtimeRoot,
    options.project.lockWaitSeconds,
    async () => {
      const actual = await readInstalledDeployment({
        ...approved,
        options: { ...options, releaseArtifact },
      });
      if (!actual) throw new Error('deployment-install-verification-missing');
      return installResult(
        approved,
        actual.invocationId === invocationId ? 'installed' : 'already-installed',
        actual,
      );
    },
  );
}
