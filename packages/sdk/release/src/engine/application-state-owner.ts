import { chown, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { posixPathsOverlap } from '../contract/paths.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { resolvePosixOwner } from '../system/os-identity.ts';
import { operatorLine } from './command-output.ts';
import type { ReleaseLayout } from './layout.ts';

/** The state directory the engine keeps its own records of a deployment in. */
const ENGINE_STATE_DIRECTORY = 'runtime';

/**
 * The state directories a project declared for its application: the declared ones without those
 * the engine, the logs and the build caches are written to by whoever releases.
 */
export function applicationStateDirectories(project: ReleaseProject): string[] {
  const written = [
    ENGINE_STATE_DIRECTORY,
    ...project.processes.flatMap(({ logs }) => [logs.out, logs.error, logs.combined]),
    ...(project.prepareCache ? [project.prepareCache.statePath] : []),
    ...(project.buildCaches ?? []).map((cache) => cache.statePath),
  ];
  return project.stateDirectories.filter(
    (directory) => !written.some((other) => posixPathsOverlap(directory, other)),
  );
}

/** The one account the units of a project run as; null when it is root or they differ. */
function unitAccount(project: ReleaseProject): { user: string; group: string } | null {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return null;
  const accounts = new Map<string, { user: string; group: string }>();
  for (const { boot } of Object.values(bindings.processes))
    if (boot && boot.user !== 'root')
      accounts.set(`${boot.user}:${boot.group}`, { user: boot.user, group: boot.group });
  const [account, ...others] = accounts.values();
  return account !== undefined && others.length === 0 ? account : null;
}

/**
 * Gives the application the state directories it was declared, while they are still empty.
 *
 * A release runs as root and makes them as root, and a unit runs as an account of its own: its
 * first write to `state/data` ended in `EACCES`. A directory that holds anything, or that already
 * belongs to somebody else, is an operator's arrangement and stays as it is.
 */
export async function giveApplicationItsState(input: {
  project: ReleaseProject;
  layout: Pick<ReleaseLayout, 'stateRoot'>;
  geteuid?: () => number | undefined;
  resolveOwner?: typeof resolvePosixOwner;
  chown?: (target: string, uid: number, gid: number) => Promise<void>;
}): Promise<void> {
  const account = unitAccount(input.project);
  const geteuid = input.geteuid ?? (() => process.geteuid?.());
  if (account === null || geteuid() !== 0) return;
  const owner = await (input.resolveOwner ?? resolvePosixOwner)(
    account.user,
    account.group,
  );
  for (const directory of applicationStateDirectories(input.project)) {
    const target = path.join(input.layout.stateRoot, directory);
    const present = await orNullWhenAbsent(() => stat(target));
    if (present === null || present.uid === owner.uid) continue;
    if (present.uid !== geteuid() || (await readdir(target)).length > 0) continue;
    await (input.chown ?? chown)(target, owner.uid, owner.gid);
    operatorLine(`✓ state directory of ${account.user}: ${target}`);
  }
}
