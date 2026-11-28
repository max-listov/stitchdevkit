import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalDigest } from '../../../src/index.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { validatePrivateRuntimeEnvironmentContent } from '../engine/env.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { productPublicationTargetDigest } from '../product/product-release-contract.ts';
import { readActiveRuntimeManifestSet } from '../runtime/manifest-registry.ts';
import {
  assertDeploymentInstallEnvironmentPath,
  provisionDeploymentEnvironment,
} from './install-environment.ts';
import { installationProjectDigest } from './install-identity.ts';
import { selectInstallPublication } from './install-publication.ts';
import {
  assertInstallPortClaims,
  readInstalledDeployment,
  readInstallTarget,
  sameDeployment,
  withInstallLock,
} from './install-target.ts';

/** The process applying the release owns admission, the deploy lock and activation. */
export async function runConfirmedInstallation(
  options: ReleaseOptions,
  run: () => Promise<void>,
  environmentBytes?: Uint8Array,
): Promise<void> {
  const approval = options.deploymentInstall;
  const declaration = options.project.productRelease;
  const stateRoot = options.nodeStateRoot;
  if (!approval || !declaration || !stateRoot)
    throw new Error('deployment-install-runner-input-missing');
  const { plan } = approval;
  const { runtimeRoot, nodeId } = plan.target;
  if (
    !sameDeployment(
      resolveReleaseObservationIdentity(options.project),
      plan.deployment,
    ) ||
    installationProjectDigest(options.project) !== approval.projectDigest
  )
    throw new Error('deployment-install-plan-changed: runner configuration differs');
  const bound = { ...options, project: { ...options.project, runtimeRoot } };
  const layout = createReleaseLayout(bound);
  const provision = approval.environmentProvision;
  const checkCurrent = async () => {
    try {
      const target = await readInstallTarget({
        project: options.project,
        deployment: plan.deployment,
        nodeId,
      });
      if (
        canonicalDigest(target) !== approval.nodeDigest ||
        target.runtimeRoot !== runtimeRoot ||
        target.profile.stateRoot !== stateRoot ||
        target.profileFile !== options.nodeProfileFile
      )
        throw new Error('node binding differs');
      await assertInstallPortClaims(stateRoot, plan);
      const installed = await readInstalledDeployment({
        layout,
        options: bound,
        plan,
      });
      const { publication } = await selectInstallPublication({
        declaration,
        version: plan.release.requestedVersion ?? undefined,
      });
      if (
        productPublicationTargetDigest(publication, declaration.target) !==
        plan.release.publicationDigest
      )
        throw new Error('publication differs from the confirmed target');
      return installed;
    } catch (cause) {
      throw new Error('deployment-install-plan-changed: confirmed inputs differ', {
        cause,
      });
    }
  };
  await checkCurrent();
  if (provision !== undefined) {
    if (environmentBytes === undefined) {
      throw new Error('deployment-install-environment-bytes-missing');
    }
    if (sha256Hex(environmentBytes) !== provision.contentSha256) {
      throw new Error('deployment-install-environment-digest-mismatch');
    }
    if (path.resolve(provision.targetPath) !== layout.environmentFile) {
      throw new Error('deployment-install-environment-path-mismatch');
    }
    await assertDeploymentInstallEnvironmentPath({
      targetPath: provision.targetPath,
      declaredPath: layout.environmentFile,
    });
    validatePrivateRuntimeEnvironmentContent(
      environmentBytes,
      'deployment-install environment',
    );
  } else if (environmentBytes !== undefined) {
    throw new Error('deployment-install-environment-provision-unexpected');
  }
  await withInstallLock(runtimeRoot, options.project.lockWaitSeconds, async () => {
    const installed = await checkCurrent();
    if (installed !== null) return;
    const provisioned =
      provision !== undefined && environmentBytes !== undefined
        ? await provisionDeploymentEnvironment({
            runtimeRoot,
            targetPath: provision.targetPath,
            declaredPath: layout.environmentFile,
            bytes: environmentBytes,
            expectedSha256: provision.contentSha256,
            invocationId: options.invocationId ?? randomUUID(),
          })
        : null;
    try {
      await run();
    } catch (error) {
      if (provisioned !== null) {
        let alreadyPublished = false;
        try {
          const activeSet = await readActiveRuntimeManifestSet(runtimeRoot);
          alreadyPublished = activeSet.manifests.some(
            (entry) =>
              entry.releaseSha === options.sha &&
              sameDeployment(entry.identity, plan.deployment),
          );
        } catch (publicationCheckError) {
          throw new AggregateError(
            [error, publicationCheckError],
            'deployment-install failed and active runtime manifest publication status could not be verified',
            { cause: error },
          );
        }
        if (!alreadyPublished) {
          try {
            await provisioned.restore();
          } catch (restoreError) {
            throw new AggregateError(
              [error, restoreError],
              'deployment-install failed and environment restoration failed',
              { cause: error },
            );
          }
        }
      }
      throw error;
    }
  });
}
