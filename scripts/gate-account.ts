import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { requireExitZero, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { runHomeFolder } from '../packages/sdk/src/devkit-folders.ts';
import { readReleasePublisherProfile } from './release/publisher.ts';

/**
 * The account the gate stages run as, so a local gate proves what the release proves.
 *
 * The root controller retains its privilege for the mandatory native and packed native lanes and hands ordinary
 * stages to this account. The gates an operator runs and the gates a release runs are the same
 * command, so permissions, package resolution and fixture ownership are tested under one identity.
 */
export async function declaredGateAccount(
  deps: {
    uid?: () => number;
    readProfile?: () => Promise<{ gateUser: string } | null>;
  } = {},
): Promise<string | null> {
  if ((deps.uid ?? (() => process.getuid?.() ?? -1))() !== 0) return null;
  return (await (deps.readProfile ?? readReleasePublisherProfile)())?.gateUser ?? null;
}

/**
 * The numeric identity of the gate account, for a scratch taken on its behalf.
 *
 * The run's scratch lives in its owner's root (`<tmp>/stitchdevkit-<uid>`, mode 0700). A gate
 * started as root for the gate account has to take its scratch in the account's root, not in
 * its own: the account could neither enter root's, nor sweep what a killed run left in it.
 */
async function gateAccountIds(account: string): Promise<{ uid: number; gid: number }> {
  const ask = async (flag: '-u' | '-g'): Promise<number> => {
    const answer = await runFiniteCommand({
      argv: ['id', flag, account],
      cwd: '/',
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 } },
      timeoutMs: 30_000,
    });
    requireExitZero(answer, `id ${flag} ${account}`);
    const id = Number(answer.stdout.toString().trim());
    if (!Number.isSafeInteger(id) || id < 0)
      throw new Error(
        `gate-account-id-unreadable: id ${flag} ${account} answered no number`,
      );
    return id;
  };
  return { uid: await ask('-u'), gid: await ask('-g') };
}

/** The real home directory of `account` from the host passwd database, or null when unreadable. */
export async function gateAccountHome(account: string): Promise<string | null> {
  const answer = await runFiniteCommand({
    argv: ['getent', 'passwd', account],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4096 } },
    timeoutMs: 30_000,
  });
  if (answer.exitCode !== 0) return null;
  const home = answer.stdout.toString().trim().split(':')[5];
  return home?.startsWith('/') ? home : null;
}

/**
 * The unprivileged account the root gate controller demotes ordinary stages to: the node's
 * declared `gateUser`, or the invoking `SUDO_USER` when the machine declares no publisher profile.
 */
export async function resolveGateAccount(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<{ account: string; owner: { uid: number; gid: number } } | null> {
  const sudoAccount = environment.SUDO_USER;
  const account =
    (await declaredGateAccount()) ??
    (sudoAccount && sudoAccount !== 'root' ? sudoAccount : null);
  if (account === null) return null;
  return { account, owner: await gateAccountIds(account) };
}

/**
 * Give the gate account the run's scratch, and a home of its own inside it.
 *
 * By the account's numeric user and primary group, never `<account>:<account>`: a primary group
 * is not named after its user everywhere (`nobody` is in `nogroup`), and the name form then
 * fails the whole run at `chown`.
 */
export async function handToGateAccount(input: {
  scratch: string;
  account: string;
}): Promise<{ home: string }> {
  const home = path.join(input.scratch, 'gate-home');
  await mkdir(home, { recursive: true });
  const { uid, gid } = await gateAccountIds(input.account);
  const owned = await runFiniteCommand({
    argv: ['chown', '-R', `${uid}:${gid}`, input.scratch],
    cwd: input.scratch,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(owned, `chown the gate scratch to ${input.account}`);
  return { home };
}

/** One stage's command as the gate account: the run's environment, the account's own home. */
export function asGateAccount(
  argv: readonly [string, ...string[]],
  input: { account: string; home: string },
): [string, ...string[]] {
  return [
    'runuser',
    '-u',
    input.account,
    '--',
    'env',
    `HOME=${input.home}`,
    `XDG_STATE_HOME=${runHomeFolder('state', { HOME: input.home })}`,
    `USER=${input.account}`,
    `LOGNAME=${input.account}`,
    ...argv,
  ];
}

/**
 * Give the snapshot its own copy of the checkout's loose objects before it changes hands.
 *
 * The snapshot is a shared clone: it reads the checkout's objects in place. Objects written by a
 * process with a private umask — a file staged from an editor — sit in directories only root can
 * enter, and the gate account then reads the staged tree as missing (`:path missing`). Packed
 * objects are readable already; the loose ones are copied (measured: 8,843 files, 83 MB).
 */
export async function copyLooseObjects(input: {
  checkout: string;
  snapshot: string;
}): Promise<void> {
  const objectsOf = async (root: string) => {
    const answer = await runFiniteCommand({
      argv: ['git', 'rev-parse', '--git-path', 'objects'],
      cwd: root,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4096 } },
      timeoutMs: 30_000,
    });
    requireExitZero(answer, 'git rev-parse --git-path objects');
    return path.resolve(root, answer.stdout.toString().trim());
  };
  const [from, to] = await Promise.all([
    objectsOf(input.checkout),
    objectsOf(input.snapshot),
  ]);
  for (const directory of await readdir(from)) {
    if (!/^[0-9a-f]{2}$/.test(directory)) continue;
    await cp(path.join(from, directory), path.join(to, directory), {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  }
}
