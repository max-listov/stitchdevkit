import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { NODE_PROFILE_FILE } from '../settings/places.ts';
import { verifyRegularFileInsideRoot } from './anchored-walk.ts';
import { resolveWakeDeclaration } from './contract.ts';
import {
  discoverNodeUnitStands,
  mutateDevStandsState,
  readDevStandsState,
  resolveDevStandsStateRoot,
  withDevStandLock,
} from './policy-store.ts';
import { runDeclaredWakeCommand } from './wake-command.ts';

/** What thawing a parked stand ran before its roles start. */
export interface DevStandThaw {
  readonly standId: string;
  readonly commands: readonly string[];
}

async function presentOrNull(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Puts back what a park removed before a stand's roles start from its repository (`devkit dev up`,
 * `restart`, and every surface that reaches them). A parked stand's tree has no `node_modules`, and
 * roles started without it fail at their first import, so the stand's own wake install (and build,
 * when it declares one) runs first, as its owner, under the stand's lock, so a park cannot remove
 * the tree while it is put back. Only a stand the node parked since its last wake is thawed: a tree
 * that still has its dependencies, one that never had them, a directory no installed stand owns and
 * a host that is not a node are left as they are (`null`).
 */
export async function thawParkedStand(input: {
  cwd: string;
  platform: NodeJS.Platform;
  policyDir: string;
  systemdUnitDir: string;
  now?: () => Date;
}): Promise<DevStandThaw | null> {
  if (input.platform !== 'linux') return null;
  /* The usual `up`, in a tree that has its dependencies, reads nothing of the node. */
  if ((await presentOrNull(path.join(input.cwd, 'node_modules'))) !== null) return null;
  const profileFile = path.join(input.policyDir, NODE_PROFILE_FILE);
  if ((await presentOrNull(profileFile)) === null) return null;
  const stateRoot = await resolveDevStandsStateRoot({ profileFile });
  const parked = new Set(
    Object.entries((await readDevStandsState(stateRoot)).stands).flatMap(
      ([id, record]) =>
        record.lastPark !== null &&
        (record.lastWake === null || record.lastPark.at > record.lastWake.at)
          ? [id]
          : [],
    ),
  );
  if (parked.size === 0) return null;
  /* Only the stands with units can be started; the policy's checkouts are not walked. */
  const config = await discoverNodeUnitStands(profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  // tolerates: a working directory that does not resolve is matched as given.
  const cwd = await realpath(input.cwd).catch(() => path.resolve(input.cwd));
  let owning: { stand: (typeof config.stands)[number]; root: string } | null = null;
  for (const stand of config.stands) {
    if (stand.roles.length === 0 || !parked.has(stand.id)) continue;
    // tolerates: a stand whose root does not resolve owns no working directory.
    const root = await realpath(stand.projectRoot).catch(() => null);
    if (root === null || (cwd !== root && !cwd.startsWith(`${root}/`))) continue;
    if (owning === null || root.length > owning.root.length) owning = { stand, root };
  }
  if (owning === null || !owning.stand.recoverablePaths.includes('node_modules'))
    return null;
  const { stand, root } = owning;
  if ((await presentOrNull(path.join(root, 'node_modules'))) !== null) return null;
  const wake = resolveWakeDeclaration(stand);
  return await withDevStandLock(stateRoot, stand.id, async () => {
    await verifyRegularFileInsideRoot(root, wake.lockfile);
    const steps = [
      { label: 'install', argv: wake.install },
      ...(wake.build ? [{ label: 'build', argv: wake.build }] : []),
    ];
    for (const step of steps)
      await runDeclaredWakeCommand({
        label: step.label,
        argv: step.argv,
        cwd: root,
        timeoutMs: wake.commandTimeoutMs,
      });
    /* Woken now: the idle clock starts again, or the next sweep parks it before anyone works. */
    const at = (input.now?.() ?? new Date()).toISOString();
    await mutateDevStandsState(stateRoot, (state) => {
      const prior = state.stands[stand.id];
      state.stands[stand.id] = {
        state: 'hot',
        since: at,
        pin: prior?.pin ?? null,
        extendedUntil: prior?.extendedUntil ?? null,
        lastPark: prior?.lastPark ?? null,
        lastWake: { at, verifiedUrls: [] },
      };
    });
    return { standId: stand.id, commands: steps.map((step) => step.argv.join(' ')) };
  });
}
