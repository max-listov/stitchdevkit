import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../packages/sdk/src/fs-presence.ts';
import type { TransactionShell } from './host-command.ts';

export const WORKSPACE_GIT_CONFIG = [
  'gc.auto=0',
  'maintenance.auto=false',
  'gc.autoDetach=false',
];

async function absent(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (cause) {
    if (isMissing(cause)) return true;
    throw cause;
  }
}

async function assertNoMaintenanceLocks(git: string): Promise<void> {
  for (const file of ['gc.pid', 'gc.pid.lock', 'objects/maintenance.lock']) {
    if (!(await absent(path.join(git, file))))
      throw new Error(`release-workspace-maintenance-active: ${file}`);
  }
}

function maintenanceCommand(argv: string[]): boolean {
  const executable = path.basename(argv[0] ?? '');
  if (/^git-(?:gc|maintenance|repack|pack-objects)$/.test(executable)) return true;
  if (executable !== 'git') return false;
  const withValue = new Set([
    '-c',
    '-C',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--config-env',
  ]);
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (withValue.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return ['gc', 'maintenance', 'repack', 'pack-objects'].includes(arg);
  }
  return false;
}

async function assertNoMaintenanceProcesses(workspace: string): Promise<void> {
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      // The release owner is root and sees every account. An unprivileged fixture
      // can inspect its own processes, without requiring access to unrelated users.
      const uid = process.getuid?.();
      if (uid !== undefined && uid !== 0 && (await stat(`/proc/${pid}`)).uid !== uid)
        continue;
      const cwd = await readlink(`/proc/${pid}/cwd`);
      if (cwd !== workspace && !cwd.startsWith(`${workspace}${path.sep}`)) continue;
      const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
      if (maintenanceCommand(argv)) {
        throw new Error(`release-workspace-maintenance-active: pid ${pid}`);
      }
    } catch (cause) {
      if (
        isMissing(cause) ||
        (cause instanceof Error && 'code' in cause && cause.code === 'ESRCH')
      )
        continue;
      /*
       * A process that was this account's when it was listed can execute a privileged program before
       * its directory is read, and then it is another account's: the same answer the uid check above
       * gives to every such process. The owner is root and cannot meet it, so a refusal there stays one.
       */
      const unreadable =
        cause instanceof Error &&
        'code' in cause &&
        (cause.code === 'EACCES' || cause.code === 'EPERM');
      if (unreadable && (process.getuid?.() ?? 0) !== 0) continue;
      throw cause;
    }
  }
}

/** A clone may inherit an already detached GC; changing its config does not stop that process. */
export async function assertWorkspaceMaintenanceIdle(workspace: string): Promise<void> {
  const git = path.join(workspace, '.git');
  if (!(await lstat(git)).isDirectory() || (await realpath(git)) !== git) {
    throw new Error('release-workspace-git-directory-untrusted');
  }
  await assertNoMaintenanceLocks(git);
  if (process.platform !== 'linux') return;
  // A daemonizing parent may disappear after the first PID snapshot. Its forked
  // child is then present in the next snapshot, or has published its GC lock.
  for (let pass = 0; pass < 2; pass++) {
    await assertNoMaintenanceProcesses(workspace);
    await assertNoMaintenanceLocks(git);
  }
}

/** Called only after the exact workspace verifier; these settings belong to this clone. */
export async function disableWorkspaceMaintenance(
  shell: TransactionShell,
  workspace: string,
): Promise<void> {
  await assertWorkspaceMaintenanceIdle(workspace);
  for (const setting of WORKSPACE_GIT_CONFIG) {
    const at = setting.indexOf('=');
    await shell.gateUser(
      ['git', 'config', '--local', setting.slice(0, at), setting.slice(at + 1)],
      workspace,
    );
  }
}
