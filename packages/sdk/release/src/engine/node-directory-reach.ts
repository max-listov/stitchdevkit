import { stat } from 'node:fs/promises';
import { metadataOutput } from '../../../src/accountability/support.ts';
import {
  type NodeDirectoryCapability,
  NodeDirectoryRefusal,
} from '../contract/node-directories.ts';
import type { ReleaseProject } from '../contract/project.ts';

/** Who a unit runs as: `User=`, its groups, and `Group=`. */
export interface UnitAccount {
  user: string;
  uid: number;
  /** The groups the process holds: `Group=` and the user's supplementary groups. */
  gids: readonly number[];
}

/** What the filesystem says of a node directory. */
interface NodeDirectoryOwnership {
  uid: number;
  gid: number;
  /** Permission bits, `0o700` for a directory only its owner enters. */
  mode: number;
}

/** What a unit must be able to do in a node directory: list it, read its files and remove them. */
const NEEDED = 0o7;

/**
 * Whether a unit reaches a node directory with the access it needs, and if not, why.
 *
 * `ReadWritePaths` lifts the sandbox's read-only mount over the directory; it does not lift the
 * directory's own mode. A unit that runs as root passes any mode only with the capabilities the
 * default sandbox empties (`CapabilityBoundingSet=`), so root without them is one more account
 * judged by owner, group and others, and a directory another account keeps at `700` is closed to it.
 */
export function judgeNodeDirectoryReach(input: {
  account: UnitAccount;
  /** The unit keeps its capabilities: `isolation.relax` names `capabilities`. */
  capabilities: boolean;
  directory: NodeDirectoryOwnership;
}): { reachable: true } | { reachable: false; held: string } {
  const { account, directory } = input;
  if (account.uid === 0 && input.capabilities) return { reachable: true };
  const bits =
    account.uid === directory.uid
      ? (directory.mode >> 6) & 0o7
      : account.gids.includes(directory.gid)
        ? (directory.mode >> 3) & 0o7
        : directory.mode & 0o7;
  if ((bits & NEEDED) === NEEDED) return { reachable: true };
  const through =
    account.uid === directory.uid
      ? 'as its owner'
      : account.gids.includes(directory.gid)
        ? 'through its group'
        : 'as another account';
  return {
    reachable: false,
    held: `${through} it holds ${describeBits(bits)} of rwx`,
  };
}

function describeBits(bits: number): string {
  if ((bits & 7) === 0) return 'none';
  return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
}

/** The account a unit runs as, read from the node's user database (`id`, `getent`). */
export async function readUnitAccount(user: string, group: string): Promise<UnitAccount> {
  const read = async (argv: [string, ...string[]]) => {
    const outcome = await metadataOutput(argv, '/');
    if (outcome.exitCode !== 0)
      throw new NodeDirectoryRefusal(
        'node-directory-account-unknown',
        `node-directory-account-unknown: ${argv.join(' ')} answered exit ${outcome.exitCode}; the node has no ${argv[0] === 'getent' ? `group ${group}` : `user ${user}`} for the unit to run as`,
      );
    return outcome.output.trim();
  };
  const uid = Number(await read(['id', '-u', user]));
  const groups = (await read(['id', '-G', user])).split(/\s+/u).map(Number);
  const groupGid = Number((await read(['getent', 'group', group])).split(':')[2]);
  return { user, uid, gids: [...new Set([groupGid, ...groups])] };
}

/** What the filesystem of this node says of a directory: its owner, its group and its mode. */
export async function readNodeDirectoryOwnership(
  target: string,
): Promise<NodeDirectoryOwnership> {
  const status = await stat(target);
  return { uid: status.uid, gid: status.gid, mode: status.mode & 0o7777 };
}

/** One systemd unit's account and directory requirements for admission checks. */
interface DeclaredSystemdUnit {
  name: string;
  user: string;
  group: string;
  capabilities: boolean;
  nodeDirectories: readonly NodeDirectoryCapability[];
}

/** Every managed systemd unit (continuous processes with boot bindings and scheduled roles). */
export function declaredSystemdUnits(
  project: Pick<ReleaseProject, 'processSupervisor'>,
): DeclaredSystemdUnit[] {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return [];
  const units: DeclaredSystemdUnit[] = [];
  for (const [name, binding] of Object.entries(bindings.processes)) {
    const boot = binding.boot;
    if (!boot) continue;
    units.push({
      name,
      user: boot.user,
      group: boot.group,
      capabilities:
        boot.policy?.isolation?.relax.some((entry) => entry.setting === 'capabilities') ??
        false,
      nodeDirectories: boot.nodeDirectories ?? [],
    });
  }
  for (const [name, binding] of Object.entries(bindings.schedules ?? {})) {
    units.push({
      name,
      user: binding.user,
      group: binding.group,
      capabilities:
        binding.policy?.isolation?.relax.some(
          (entry) => entry.setting === 'capabilities',
        ) ?? false,
      nodeDirectories: binding.nodeDirectories,
    });
  }
  return units;
}

/**
 * Every managed systemd unit's `User=`/`Group=` exists on the node, and every unit that declares a
 * node directory reaches it, or the release is refused at admission before `prepare`, `migrate` or
 * `activate` changes anything. Missing accounts would otherwise fail mid-activation, and a unit
 * that cannot enter its node directory would start and fail on its first file after the switch.
 */
export async function assertNodeDirectoriesReachable(
  project: Pick<ReleaseProject, 'processSupervisor' | 'nodeDirectoryGrants'>,
  read: {
    account: (user: string, group: string) => Promise<UnitAccount>;
    ownership: (target: string) => Promise<NodeDirectoryOwnership>;
  } = { account: readUnitAccount, ownership: readNodeDirectoryOwnership },
): Promise<void> {
  const units = declaredSystemdUnits(project);
  if (units.length === 0) return;
  const grants = project.nodeDirectoryGrants;
  const resolvedAccounts = new Map<string, UnitAccount>();
  const refusals: string[] = [];
  for (const unit of units) {
    const key = `${unit.user}:${unit.group}`;
    let account = resolvedAccounts.get(key);
    if (!account) {
      account = await read.account(unit.user, unit.group);
      resolvedAccounts.set(key, account);
    }
    if (grants === undefined || unit.nodeDirectories.length === 0) continue;
    for (const capability of unit.nodeDirectories) {
      const target = grants[capability];
      if (target === undefined) continue;
      const directory = await read.ownership(target);
      const verdict = judgeNodeDirectoryReach({
        account,
        capabilities: unit.capabilities,
        directory,
      });
      if (verdict.reachable) continue;
      refusals.push(
        describeRefusal({
          process: unit.name,
          capability,
          target,
          account,
          directory,
          capabilities: unit.capabilities,
          held: verdict.held,
        }),
      );
    }
  }
  if (refusals.length > 0)
    throw new NodeDirectoryRefusal(
      'node-directory-unreachable',
      `node-directory-unreachable: ${refusals.join('; ')}`,
    );
}

function describeRefusal(input: {
  process: string;
  capability: NodeDirectoryCapability;
  target: string;
  account: UnitAccount;
  directory: NodeDirectoryOwnership;
  capabilities: boolean;
  held: string;
}): string {
  const { account, directory } = input;
  const mode = directory.mode.toString(8).padStart(3, '0');
  const sandbox =
    account.uid === 0 && !input.capabilities
      ? ' and its sandbox empties the capabilities (CapabilityBoundingSet=) root would pass the mode with'
      : '';
  const fix =
    account.uid === 0
      ? `give ${account.user} the directory through its owner or group, or relax the isolation setting 'capabilities' with its reason`
      : `give ${account.user} the directory through its group (uid ${directory.uid}, gid ${directory.gid})`;
  return `${input.process} cannot use ${input.capability} (${input.target}, owner uid ${directory.uid} gid ${directory.gid}, mode ${mode}): it runs as ${account.user} (uid ${account.uid})${sandbox}, and ${input.held}; ${fix}`;
}
