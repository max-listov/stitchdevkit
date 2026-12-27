import { canonicalDigest } from '../../../src/canonical-json.ts';
import { assertReleasePlacementComplete } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import {
  assertNoConflictingMaintenance,
  readDatabaseMaintenanceEvidence,
} from './database-maintenance-state.ts';
import { readReleasePassportAtSha } from './declared-placements.ts';
import { clearUnsettledInitialRelease } from './initial-recovery.ts';
import {
  nodeBindingEnvironment,
  nodeBindingStandbyPorts,
  readExistingReleaseRuntimeProject,
  resolveNodeBinding,
} from './node-binding.ts';
import { withResolvedNodeDirectoryGrants } from './node-directories.ts';
import { assertNodeDirectoriesReachable } from './node-directory-reach.ts';
import { withResolvedNodeRuntimeLauncher } from './node-runtime-launcher.ts';
import { withResolvedNodeSocketGrants } from './node-sockets.ts';
import { withResolvedNodeTrafficSwitchAddress } from './node-traffic-switch.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { withReleaseRoleAddresses } from './role-addresses.ts';
import { validateRollbackTarget } from './rollback-target.ts';
import { assertServingComposition } from './serving-composition-admission.ts';
import { assertRequestedCommit, fetchReleaseSource } from './stages/fetch-source.ts';

export type ReleaseAdmission = {
  options: ReleaseOptions;
  source: { status: 'ready' } | { status: 'failed'; cause: unknown };
};

async function assertMaintenanceAdmission(options: ReleaseOptions): Promise<void> {
  await assertNoConflictingMaintenance(options);
  if ((await readDatabaseMaintenanceEvidence(options))?.status === 'manual-required')
    throw new Error(
      'Database maintenance requires explicit recovery before a new release',
    );
}

/** Existing runtime guards precede source import; exact source precedes every assignment. */
export async function admitRelease(input: ReleaseOptions): Promise<ReleaseAdmission> {
  const existingProject = await readExistingReleaseRuntimeProject(
    input.project,
    input.nodeStateRoot,
  );
  const existing = existingProject ? { ...input, project: existingProject } : null;
  if (existing) await assertMaintenanceAdmission(existing);
  if (
    input.command !== 'rollback' &&
    input.command !== 'verify' &&
    input.plan?.servingComposition
  )
    await assertServingComposition({
      runtimeRoot: releaseRuntimeRoot(existing?.project ?? input.project),
      expected: input.plan.servingComposition,
      completed: {
        sha: input.sha,
        planDigest: canonicalDigest(input.plan),
        verificationReportFile: (existing?.project ?? input.project)
          .verificationReportFile,
      },
    });

  let placements: DeclaredPlacement[];
  try {
    if (input.command === 'rollback') {
      if (!existing) throw new Error('Rollback requires an existing owned runtime root');
      await validateRollbackTarget(existing);
    }
    // Retained deploy and rollback are offline; only new candidates import source.
    if (input.deploymentInstall) await assertRequestedCommit(input);
    else if (input.command !== 'deploy' && input.command !== 'rollback')
      await fetchReleaseSource(input);
    const passport = await readReleasePassportAtSha({
      repositoryRoot: input.project.repositoryRoot,
      sha: input.sha,
    });
    /*
     * A new candidate states its whole placement before the node issues it anything; a
     * retained release or a rollback was sealed by the engine that admitted it.
     */
    if (input.command !== 'deploy' && input.command !== 'rollback')
      assertReleasePlacementComplete({ project: input.project, ...passport });
    placements = passport.placements;
  } catch (cause) {
    // Keep the ordinary attempt/failure/GC lifecycle on a known root. A fresh
    // node has no root to write into and must not issue one for a rejected source.
    if (!existing || input.deploymentInstall) throw cause;
    return { options: existing, source: { status: 'failed', cause } };
  }

  const binding = await resolveNodeBinding({
    project: input.project,
    placements,
    sha: input.sha,
    ...(input.nodeStateRoot ? { nodeStateRoot: input.nodeStateRoot } : {}),
    ...(input.nodeRuntimeBase ? { nodeRuntimeBase: input.nodeRuntimeBase } : {}),
    ...(input.nodePortRange ? { nodePortRange: input.nodePortRange } : {}),
    ...(input.deploymentInstall
      ? {
          approvedPlacement: {
            runtimeRoot: input.deploymentInstall.plan.target.runtimeRoot,
            ports: input.deploymentInstall.plan.actions.ports,
          },
        }
      : {}),
  });
  // The root and ports issued by the node travel together into every stage.
  const boundProject =
    input.project.runtimeRoot === binding.runtimeRoot
      ? input.project
      : { ...input.project, runtimeRoot: binding.runtimeRoot };
  const issuedPorts = nodeBindingEnvironment(binding);
  const options: ReleaseOptions = {
    ...input,
    project: await withResolvedNodeRuntimeLauncher({
      project: await withResolvedNodeTrafficSwitchAddress(
        await withResolvedNodeDirectoryGrants(
          await withResolvedNodeSocketGrants(
            withReleaseRoleAddresses(boundProject, { placements, issuedPorts }),
            input.nodeProfileFile,
          ),
          input.nodeProfileFile,
        ),
        input.nodeProfileFile,
      ),
      sha: input.sha,
      command: input.command,
      nodeStateRoot: input.nodeStateRoot,
    }),
    nodeIssuedPorts: issuedPorts,
    nodeIssuedStandbyPorts: nodeBindingStandbyPorts(binding),
    nodeIssuedDatabase: binding.database,
  };
  // Refuse missing systemd User=/Group= accounts and unreachable node directories before prepare/migrate/activate.
  await assertNodeDirectoriesReachable(options.project);
  // A newly issued root is checked too; existing roots are rechecked after binding.
  await assertMaintenanceAdmission(options);
  if (
    (input.command === 'auto' || input.command === 'bootstrap') &&
    !input.deploymentInstall &&
    !input.plan?.servingComposition
  ) {
    await clearUnsettledInitialRelease(options);
  }
  return { options, source: { status: 'ready' } };
}
