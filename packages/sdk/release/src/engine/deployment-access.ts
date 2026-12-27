import { chmod, chown, lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  type DeploymentReader,
  deploymentReaderAclEntry,
} from '../contract/deployment-readers.ts';
import { CANDIDATE_GATE_HANDOFF_DIRECTORY } from '../contract/environment.ts';
import { parseSystemdServiceIdentity } from '../supervisor/systemd-service-identity.ts';
import { resolvePosixOwner } from '../system/os-identity.ts';
import {
  boundedEngineCommandPath,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';

/**
 * Who may enter a deployment: its owner (root, which runs the engine) and the group its units run
 * as. Nobody else crosses the runtime root, so nobody else lists `releases`, reads a release's
 * code, its build output, its unit files or its manifests, or follows a path into `state`.
 *
 * The barrier is the directories, not the files. The release tree is written by tools that choose
 * their own modes and owners — `bun install` hard-links files out of its cache, so a file in
 * `node_modules` keeps the cache's owner and mode whatever the directory around it asks for
 * (measured: under a `2750 root:<unit group>` directory and umask `027` such a file was
 * `0640 root:root`, and the unit's account was refused it). Inside the barrier the tree is
 * readable (`RELEASE_UMASK`), and the account that reads it is the only one that can reach it.
 *
 * A unit running as root admits group root, which leaves the deployment to root alone.
 *
 * Accounts that only read the releases — the node's web server serving files from them — are named
 * by the deployment (`deploymentReaders`) and let across the runtime root alone, by a POSIX ACL
 * entry `--x`. Chosen over a shared group by measurement: a group would have to hold the web
 * server's account and the units' together, which means changing the node's accounts, and the
 * group crosses `state` too; the ACL entry needs no account changed and stops at the root's
 * children, where `state` admits nobody but the units (measured on ext4: a named `--x` entry on a
 * `0710` root let `www-data` read a release file, kept `state` closed to it, kept `daemon` out, and
 * survived a later `chmod 0710`, which sets the ACL mask to `--x`).
 */
export const DEPLOYMENT_BARRIER_MODE = 0o710;

export const DEPLOYMENT_ACCESS_TOOLS: readonly string[] = ['getfacl', 'setfacl'];

/** The package that brings the ACL tools, for a remediation that lists them among others. */
export function accessToolsPackage(missing: readonly string[]): string {
  return DEPLOYMENT_ACCESS_TOOLS.some((tool) => missing.includes(tool))
    ? ` (${DEPLOYMENT_ACCESS_TOOLS.join(' and ')} come with the package acl)`
    : '';
}

/**
 * Verifies that the POSIX ACL tools used by `adoptDeploymentAccess` and `restoreDeploymentAccess`
 * are executable on the same bounded system PATH that `acl()` uses. Called before activation stops
 * live units so a host missing the `acl` package refuses early instead of interrupting service.
 */
export function assertDeploymentAccessToolsAvailable(
  lookup?: (tool: string) => string | null,
): void {
  const resolveTool =
    lookup ?? ((tool: string) => Bun.which(tool, { PATH: boundedEngineCommandPath() }));
  const missing = DEPLOYMENT_ACCESS_TOOLS.filter((tool) => resolveTool(tool) === null);
  if (missing.length > 0) {
    throw new Error(
      `deployment-access-tools-missing: required ACL tool(s) unavailable on bounded system PATH: ${missing.join(', ')}; install the \`acl\` package on the target node before deploying`,
    );
  }
}

/**
 * The directories every unit crosses to its code and its runtime state, outermost first. They are
 * shared by every release of the deployment, so their group is the deployment's, not a release's:
 * it is set when a release is activated (`adoptDeploymentAccess`) and nowhere else.
 */
export function deploymentBarrier(runtimeRoot: string): string[] {
  const root = path.resolve(runtimeRoot);
  return [
    root,
    path.join(root, 'state'),
    path.join(root, 'state', 'runtime'),
    path.join(root, 'state', 'runtime', 'releases'),
  ];
}

/**
 * The one group the units of a release run as, read from the unit files the release carries
 * (`.release/systemd/<unit>`): the units that will run are those files, whatever declaration a
 * later command is run with. A rollback therefore admits the group of the release it returns to.
 *
 * Units running as root add nothing; a release of root units alone admits group root. Two
 * different groups cannot share one barrier without admitting a third party, so they are refused.
 */
export async function releaseUnitGroup(input: {
  /** Each unit with the release whose unit file it runs. */
  units: readonly { unit: string; releaseRoot: string }[];
  resolveOwner?: (user: string, group: string) => Promise<{ uid: number; gid: number }>;
}): Promise<number> {
  const resolveOwner = input.resolveOwner ?? resolvePosixOwner;
  const groups = new Map<number, string>();
  for (const { unit, releaseRoot } of input.units) {
    const contents = await readFile(
      path.join(releaseRoot, '.release', 'systemd', unit),
      'utf8',
    );
    const account = parseSystemdServiceIdentity(contents);
    if (!account)
      throw new Error(`release-unit-account-missing: ${unit} names no User= and Group=`);
    if (account.user === 'root') continue;
    const { gid } = await resolveOwner(account.user, account.group);
    groups.set(gid, account.group);
  }
  if (groups.size > 1)
    throw new Error(
      `release-unit-groups-diverge: the units of this release run as groups ${[...groups.values()].sort().join(', ')}; a deployment admits one group, so run its units under one group`,
    );
  return groups.keys().next().value ?? 0;
}

/** What a barrier directory was before an activation changed it, so a failed one can put it back. */
export interface DeploymentAccessRecord {
  path: string;
  gid: number;
  mode: number;
  /** The runtime root's named ACL entries (`getfacl --numeric`), on its record alone. */
  acl?: string[];
}

async function acl(args: string[], what: string): Promise<string> {
  const result = await runStageCommand({
    command: args[0] ?? '',
    args: args.slice(1),
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (result.exitCode !== 0)
    throw new Error(
      `deployment-readers-acl-failed: ${what}: ${args.join(' ')} exited ${result.exitCode}: ${result.stderr.trim()}`,
    );
  return result.stdout;
}

/** The named user and group entries of a directory's ACL, numerically, as `setfacl` takes them. */
async function extendedAcl(directory: string): Promise<string[]> {
  const listed = await acl(
    ['getfacl', '--omit-header', '--absolute-names', '--numeric', '--', directory],
    `reading the ACL of ${directory}`,
  );
  return listed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(user|group):[^:]+:/.test(line));
}

/**
 * Makes `readers` the only named entries of the runtime root's ACL: each crosses it (`--x`), and a
 * reader the deployment no longer names is taken off. No readers leaves the root without an
 * extended ACL at all.
 */
async function setDeploymentReaders(
  runtimeRoot: string,
  readers: readonly DeploymentReader[],
): Promise<void> {
  await acl(['setfacl', '--remove-all', '--', runtimeRoot], `clearing ${runtimeRoot}`);
  if (readers.length === 0) return;
  await acl(
    [
      'setfacl',
      '--modify',
      readers.map(deploymentReaderAclEntry).join(','),
      '--',
      runtimeRoot,
    ],
    `admitting the deployment's readers to ${runtimeRoot}`,
  );
}

/**
 * Grants the candidate units' group read-only traversal and file read access to the
 * revision-bound `candidate-handoff` tree while leaving symlinks untouched and removing
 * group write and world access bits.
 */
async function grantGroupReadOnlyTree(directory: string, gid: number): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = path.join(directory, entry.name);
    const meta = await lstat(entryPath);
    if (meta.isSymbolicLink()) continue;
    await chown(entryPath, meta.uid, gid);
    if (meta.isDirectory()) {
      await chmod(entryPath, ((meta.mode & 0o777) | 0o050) & ~0o027);
      await grantGroupReadOnlyTree(entryPath, gid);
    } else if (meta.isFile()) {
      await chmod(entryPath, ((meta.mode & 0o777) | 0o040) & ~0o027);
    }
  }
}

/**
 * Gives the deployment's barrier to `gid`: each directory keeps its owner, takes the group and
 * `DEPLOYMENT_BARRIER_MODE`. Directories not made yet are left to whoever makes them. Returns what
 * was there before.
 *
 * Called by an activation once the previous release's units are stopped and before the next ones
 * start: the one moment no unit depends on the group being either. A rehearsal or a prepare never
 * calls it, so a release being prepared cannot take the state of the release that serves.
 */
export async function adoptDeploymentAccess(
  runtimeRoot: string,
  gid: number,
  readers: readonly DeploymentReader[],
  options?: { stateReaders?: readonly DeploymentReader[] },
): Promise<DeploymentAccessRecord[]> {
  const previous: DeploymentAccessRecord[] = [];
  const root = path.resolve(runtimeRoot);
  const stateDir = path.join(root, 'state');
  const stateReaders = options?.stateReaders ?? [];
  for (const directory of deploymentBarrier(runtimeRoot)) {
    const before = await orNullWhenAbsent(() => stat(directory));
    if (before === null) continue;
    const directoryReaders =
      directory === root ? readers : directory === stateDir ? stateReaders : undefined;
    previous.push({
      path: directory,
      gid: before.gid,
      mode: before.mode & 0o7777,
      ...(directoryReaders !== undefined ? { acl: await extendedAcl(directory) } : {}),
    });
    await chown(directory, before.uid, gid);
    if (directoryReaders !== undefined)
      await setDeploymentReaders(directory, directoryReaders);
    await chmod(directory, DEPLOYMENT_BARRIER_MODE);
  }
  const handoffRoot = path.join(root, CANDIDATE_GATE_HANDOFF_DIRECTORY);
  const handoffBefore = await orNullWhenAbsent(() => lstat(handoffRoot));
  if (handoffBefore?.isDirectory() && !handoffBefore.isSymbolicLink()) {
    previous.push({
      path: handoffRoot,
      gid: handoffBefore.gid,
      mode: handoffBefore.mode & 0o7777,
    });
    await chown(handoffRoot, handoffBefore.uid, gid);
    await chmod(handoffRoot, DEPLOYMENT_BARRIER_MODE);
    await grantGroupReadOnlyTree(handoffRoot, gid);
  }
  return previous;
}

/** Puts back what `adoptDeploymentAccess` changed, for the units a failed activation restarts. */
export async function restoreDeploymentAccess(
  previous: readonly DeploymentAccessRecord[],
): Promise<void> {
  for (const record of previous) {
    const current = await stat(record.path);
    await chown(record.path, current.uid, record.gid);
    if (record.acl !== undefined) {
      await acl(
        ['setfacl', '--remove-all', '--', record.path],
        `restoring ${record.path}`,
      );
      if (record.acl.length > 0)
        await acl(
          ['setfacl', '--modify', record.acl.join(','), '--', record.path],
          `restoring the readers of ${record.path}`,
        );
    }
    await chmod(record.path, record.mode);
  }
}
