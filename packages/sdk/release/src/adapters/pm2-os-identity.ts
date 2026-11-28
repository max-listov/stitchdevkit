import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeOsIdentity } from '../contract/runtime-os-identity.ts';
import { runStageCommand } from '../engine/command.ts';
import type { RuntimeGeneration } from '../runtime/generation-contract.ts';

/** Check real, effective, saved and filesystem credentials, not PM2's claimed configuration. */
export async function assertPm2OsIdentity(
  pid: number,
  identity: RuntimeOsIdentity,
): Promise<void> {
  if (process.platform !== 'linux') throw new Error('pm2-os-identity-requires-linux');
  const status = await readFile(`/proc/${pid}/status`, 'utf8');
  const values = (field: string) => {
    const line = status.split('\n').find((entry) => entry.startsWith(`${field}:`));
    if (!line) throw new Error(`pm2-os-identity-unavailable: ${pid} ${field}`);
    return line
      .slice(field.length + 1)
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  };
  const uids = values('Uid');
  const gids = values('Gid');
  if (
    uids.length !== 4 ||
    gids.length !== 4 ||
    uids.some((uid) => uid !== identity.uid) ||
    gids.some((gid) => gid !== identity.gid) ||
    values('Groups').some((gid) => gid !== identity.gid)
  ) {
    throw new Error(
      `pm2-os-identity-differs: pid ${pid}, expected uid ${identity.uid} gid ${identity.gid}`,
    );
  }
}

/**
 * A generation is started forward only under the identity the project requires. A failed release
 * returning to its predecessor is the exception: that generation ran under the identity it
 * retained, and refusing it would leave the unverified candidate serving with no way back.
 */
export function assertRetainedIdentity(input: {
  name: string;
  required: RuntimeOsIdentity | undefined;
  retained: RuntimeOsIdentity | undefined;
  restoresPredecessor: boolean;
}): void {
  const { name, required, retained } = input;
  if (input.restoresPredecessor || !required) return;
  if (retained?.uid === required.uid && retained?.gid === required.gid) return;
  throw new Error(
    `pm2-runtime-identity-cutover-refused: ${name}; the retained generation must declare the required uid/gid before it can be started`,
  );
}

/** Host accounts/ACL are provisioned by the node owner. A release refuses an unsafe binding. */
export async function assertPm2IdentityReady(
  generation: RuntimeGeneration,
): Promise<void> {
  const identity = generation.process.osIdentity;
  if (!identity) return;
  if (process.platform !== 'linux') throw new Error('pm2-os-identity-requires-linux');
  const capture = async (command: string, args: string[]) =>
    runStageCommand({
      command,
      args,
      cwd: '/',
      pathPolicy: 'bounded-system',
      env: {},
      envPolicy: 'declared-only',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 }, exit: 'require-zero' },
      timeoutMs: 30_000,
    });
  const account = (await capture('getent', ['passwd', String(identity.uid)])).stdout
    .trim()
    .split(':');
  if (
    account.length !== 7 ||
    Number(account[2]) !== identity.uid ||
    Number(account[3]) !== identity.gid ||
    !/\/(?:nologin|false)$/.test(account[6] ?? '')
  )
    throw new Error(
      `pm2-os-identity-account-unsafe: uid ${identity.uid} requires a locked service account with the declared primary group`,
    );
  const group = (await capture('getent', ['group', String(identity.gid)])).stdout
    .trim()
    .split(':');
  if (group.length !== 4 || /^(?:root|sudo|wheel|docker|adm)$/.test(group[0] ?? ''))
    throw new Error(`pm2-os-identity-group-unsafe: gid ${identity.gid}`);
  const probe = (args: string[]) =>
    capture('setpriv', [
      `--reuid=${identity.uid}`,
      `--regid=${identity.gid}`,
      '--clear-groups',
      '--no-new-privs',
      '--',
      ...args,
    ]);
  await probe(['test', '-x', generation.boot.interpreter ?? generation.boot.executable]);
  await probe(['test', '-r', generation.boot.executable]);
  const mutable = generation.process.runtimeStatePaths.map((entry) =>
    path.join(generation.releaseRoot, entry),
  );
  const exclude = mutable.flatMap((entry) => ['-path', entry, '-prune', '-o']);
  const writable = await probe([
    'find',
    generation.releaseRoot,
    ...exclude,
    '-writable',
    '-print',
    '-quit',
  ]);
  if (writable.stdout.trim())
    throw new Error(
      `pm2-runtime-code-writable: ${generation.process.name}: ${path.relative(generation.releaseRoot, writable.stdout.trim()) || '.'}`,
    );
  for (const target of [...mutable, ...Object.values(generation.process.statePathsEnv)])
    await probe(['test', '-w', target]);
}
