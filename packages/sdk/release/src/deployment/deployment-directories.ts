import { z } from 'zod';
import {
  type NodeDirectoryCapability,
  NodeDirectoryCapabilitySchema,
} from '../contract/node-directories.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  declaredNodeDirectoryCapabilities,
  grantNodeDirectories,
} from '../engine/node-directories.ts';
import {
  declaredSystemdUnits,
  readNodeDirectoryOwnership,
  readUnitAccount,
} from '../engine/node-directory-reach.ts';

const AccountSchema = z.strictObject({
  user: z.string().min(1),
  group: z.string().min(1),
  uid: z.number().int().nonnegative(),
  gids: z.array(z.number().int().nonnegative()),
});

/**
 * `deployment-directories-read/v1`: what a node says of the directories a deployment's units ask
 * for and of the accounts they run as. The node answers facts only; whoever asked judges them with
 * the judgement the release applies at admission (`assertNodeDirectoriesReachable`), so a check on
 * another machine and the release on the node cannot disagree about one directory.
 */
export const DeploymentDirectoriesReadSchema = z.strictObject({
  schema: z.literal('deployment-directories-read/v1'),
  directories: z.array(
    z.strictObject({
      capability: NodeDirectoryCapabilitySchema,
      target: z.string().min(1),
      uid: z.number().int().nonnegative(),
      gid: z.number().int().nonnegative(),
      mode: z.number().int().nonnegative(),
    }),
  ),
  accounts: z.array(AccountSchema),
});
export type DeploymentDirectoriesRead = z.infer<typeof DeploymentDirectoriesReadSchema>;

/** One account a unit runs as, written `user:group` on the command line. */
export interface DeploymentDirectoryAccount {
  user: string;
  group: string;
}

/** The accounts of every managed systemd unit, each once. */
function declaredSystemdUnitAccounts(
  project: Pick<ReleaseProject, 'processSupervisor'>,
): DeploymentDirectoryAccount[] {
  const seen = new Map<string, DeploymentDirectoryAccount>();
  for (const unit of declaredSystemdUnits(project)) {
    seen.set(`${unit.user}:${unit.group}`, { user: unit.user, group: unit.group });
  }
  return [...seen.values()];
}

/** What a deployment asks the node about its directories: the capabilities and the accounts. */
export function nodeDirectoryQuestion(
  project: Pick<ReleaseProject, 'processSupervisor'>,
): {
  capabilities: NodeDirectoryCapability[];
  accounts: DeploymentDirectoryAccount[];
} {
  return {
    capabilities: declaredNodeDirectoryCapabilities(project),
    accounts: declaredSystemdUnitAccounts(project),
  };
}

/**
 * The node's half of `apps deployment-directories`: the directory its profile grants each
 * capability, with its owner and mode, and the uid and groups of each account. A capability the
 * profile does not grant, or a directory that is not there, is refused in the words the release
 * uses for it.
 */
export async function readThisNodeDeploymentDirectories(input: {
  capabilities: readonly NodeDirectoryCapability[];
  accounts: readonly DeploymentDirectoryAccount[];
  profileFile?: string;
}): Promise<DeploymentDirectoriesRead> {
  const grants =
    input.capabilities.length === 0
      ? {}
      : await grantNodeDirectories(input.capabilities, input.profileFile);
  const directories = await Promise.all(
    Object.entries(grants).map(async ([capability, target]) => ({
      capability: NodeDirectoryCapabilitySchema.parse(capability),
      target,
      ...(await readNodeDirectoryOwnership(target)),
    })),
  );
  const accounts = await Promise.all(
    input.accounts.map(async ({ user, group }) => {
      const account = await readUnitAccount(user, group);
      return { user, group, uid: account.uid, gids: [...account.gids] };
    }),
  );
  return { schema: 'deployment-directories-read/v1', directories, accounts };
}
