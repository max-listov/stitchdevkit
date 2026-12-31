import path from 'node:path';
import { lstatOrNullSync } from '../../../../src/fs-presence.ts';
import type {
  DevStandRoleDeclaration,
  DevStandRoleObservation,
  NodeDevStandDeclaration,
} from './contract.ts';
import type { DevStandNextCacheEntryRefusal } from './next-cache-schema.ts';

/** Whether the declared recoverable paths of a stand name `relativePath` or a directory around it. */
function isDeclaredRecoverable(
  stand: NodeDevStandDeclaration,
  relativePath: string,
): boolean {
  return stand.recoverablePaths.some(
    (declared) =>
      relativePath === declared ||
      relativePath.startsWith(`${declared}/`) ||
      /* `.next` of a checkout policy is the output of Next.js, in a package as in the root. */
      (declared === '.next' && stand.roles.length === 0),
  );
}

/**
 * Whether the stand comes back without the build: it builds on waking, it develops with `next dev`,
 * or its declaration names the output as recoverable. A role that serves the build with nothing to
 * make it again needs it.
 */
function comesBackWithoutBuild(
  stand: NodeDevStandDeclaration,
  owning: readonly DevStandRoleDeclaration[],
  relativePath: string,
): boolean {
  if (stand.wake?.build !== undefined) return true;
  if (isDeclaredRecoverable(stand, relativePath)) return true;
  return (
    owning.some((role) => role.nextMode === 'dev') &&
    !owning.some((role) => role.nextMode === 'build')
  );
}

/**
 * Why a Next.js build stays: it goes only from a stand that sleeps, which is one the node may park,
 * with every role stopped and its declared recoverable directories already gone, and only when the
 * stand can come back without it. A stand that declares nothing recoverable keeps everything.
 */
export function evaluateNextBuildGuard(input: {
  stand: NodeDevStandDeclaration;
  permanent: boolean;
  owningRoles: readonly DevStandRoleDeclaration[];
  observations: readonly DevStandRoleObservation[];
  relativePath: string;
}): Extract<DevStandNextCacheEntryRefusal, 'stand-awake' | 'needed-to-start'> | null {
  const { stand } = input;
  const stopped = new Set(
    input.observations.filter((role) => role.status === 'stopped').map((role) => role.id),
  );
  if (
    input.permanent ||
    stand.recoverablePaths.length === 0 ||
    stand.roles.some((role) => !stopped.has(role.id)) ||
    stand.recoverablePaths.some(
      (declared) => lstatOrNullSync(path.join(stand.projectRoot, declared)) !== null,
    )
  )
    return 'stand-awake';
  return comesBackWithoutBuild(stand, input.owningRoles, input.relativePath)
    ? null
    : 'needed-to-start';
}
