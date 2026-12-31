import { chmod, lstat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { CommandDescendants } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { takeRunScratchRoot } from '../../../src/run-scratch-root.ts';
import type { SshAgentPolicySchema } from '../contract/ssh-agent-policy.ts';

/**
 * The one place that knows how DevKit enters a host over ssh: the release target of a project
 * (`project.sshHost`), the node an epoch command asks, the signed store a node updates from and
 * the node a development build is delivered to (`scripts/dev-delivery`).
 *
 * Every `ssh`, every `scp` and the `--rsh` of every `rsync` take their options from here, after
 * the executable (`TransportExecutables` stays where a test puts its stand-in) and before the host,
 * so whatever the machine's `~/.ssh/config` says for that host, a command line option wins: ssh
 * takes the first value it obtains, and the command line is read before any configuration file.
 *
 * - **No forwarding, ever.** `ForwardAgent=no`, `ForwardX11=no`, `ClearAllForwardings=yes`,
 *   `GSSAPIDelegateCredentials=no` and `Tunnel=no`. A host DevKit releases to may belong to
 *   somebody else, and an agent forwarded to it lets whoever is root there use every key the agent
 *   holds for as long as the session lasts — on every machine those keys open; delegated Kerberos
 *   credentials are the same gift. `ClearAllForwardings` takes away the port forwardings
 *   (`LocalForward`, `RemoteForward`, `DynamicForward`); the agent, X11, credentials and the tun
 *   device have options of their own.
 * - **DevKit's own connection master.** An operator's configuration commonly multiplexes
 *   (`ControlMaster auto`, `ControlPersist`), and a client that joins an existing master gets that
 *   master's session: one opened earlier with agent forwarding keeps the agent socket open on the
 *   host whatever this command line says, and one opened with the operator's agent makes a
 *   release that "enters with its own key" ride on the operator's authentication. So DevKit opens
 *   its own masters, under a private directory of its own (`/tmp/stitchdevkit-<uid>/ssh`, mode
 *   0700), and never joins anybody else's; a master it opens keeps the repeated calls of one
 *   release cheap and closes itself `CONTROL_PERSIST_SECONDS` after its last session. Each master
 *   authenticates on its own, so an agent, a passphrase or a security key's touch is asked when
 *   DevKit opens one — and a headless call (`BatchMode`) cannot ask at all.
 * - **The agent for authentication is the target's decision.** `sshAgent: 'none'` adds
 *   `IdentityAgent=none`: the host is entered with the key the machine's ssh configuration names
 *   for that `Host` (`IdentityFile` with `IdentitiesOnly yes`; without them ssh offers the
 *   account's default `~/.ssh/id_*`), never with an agent, so a release does not depend on whoever
 *   has an agent connected to the machine. A key path is a fact of the machine, not of the
 *   repository, and so it lives in the machine's `Host` entry and never in a declaration. A master
 *   opened with an agent is not joined by a call that refuses one: the policy is part of the
 *   socket's name.
 *
 * A hop the `Host` entry names (`ProxyJump`, `ProxyCommand`) is a second ssh that OpenSSH starts
 * with that hop's own `Host` options, not these: it opens no session, so nothing is forwarded to
 * it, but whether it authenticates with an agent is the hop's own entry's decision.
 */

/** Whether an ssh agent may authenticate DevKit to the host; forwarding it is refused either way. */
export type SshAgentPolicy = z.infer<typeof SshAgentPolicySchema>;

/** A host DevKit enters over ssh, as a release declaration names it. */
export interface SshTarget {
  sshHost: string;
  /** Absent means `'allowed'`. */
  sshAgent?: SshAgentPolicy | undefined;
}

/** A command that never waits for a person: no prompt, and a bound on the connection itself. */
interface HeadlessSsh {
  connectTimeoutSeconds: number;
}

/** How long DevKit's own master stays after its last session. */
export const CONTROL_PERSIST_SECONDS = 120;

/**
 * Why an ssh call may leave a process behind: the master it opened outlives it on purpose, under
 * DevKit's own control path, and goes by itself when idle.
 */
const MASTER_OUTLIVES_THE_CALL = `DevKit's own ssh ControlPersist master (its private ControlPath, ${CONTROL_PERSIST_SECONDS} s idle) serves the next connection`;

/** An ssh or scp invocation for one of the runners: the executable, its argv and what it leaves. */
export interface TargetCommand {
  command: string;
  args: string[];
  descendants: CommandDescendants;
}

/**
 * The private directory DevKit's masters listen in.
 *
 * Under the account's run scratch root in `/tmp` (taken `0700` and refused when it is a link or
 * another account's), not under the platform's temporary directory: a unix socket path is limited
 * to about a hundred bytes, macOS's per-user temporary directory alone takes half of that, and ssh
 * adds a 17-byte suffix while it binds. Here the longest path is well inside the limit.
 */
export async function sshControlDirectory(temporary = '/tmp'): Promise<string> {
  const root = await takeRunScratchRoot({ temporary });
  const directory = path.join(root, 'ssh');
  await mkdirExactMode(directory, { mode: 0o700, recursive: true });
  const found = await lstat(directory);
  if (found.isSymbolicLink() || !found.isDirectory())
    throw new Error(
      `ssh-control-directory-not-a-directory: ${directory} is not a plain directory`,
    );
  const uid = process.getuid?.();
  if (uid !== undefined && found.uid !== uid)
    throw new Error(
      `ssh-control-directory-foreign: ${directory} belongs to uid ${found.uid}, not ${uid}`,
    );
  if ((found.mode & 0o077) !== 0) await chmod(directory, 0o700);
  return directory;
}

/** The options every DevKit ssh, scp and rsync transport carries, in the order they are given. */
export async function targetSshOptions(
  target: SshTarget,
  headless?: HeadlessSsh,
  options?: { readonly controlMaster?: 'auto' | 'no' },
): Promise<string[]> {
  const agent = target.sshAgent ?? 'allowed';
  const controlMaster = options?.controlMaster ?? 'auto';
  const controlPath = path.join(
    await sshControlDirectory(),
    `${agent === 'none' ? 'keys' : 'agent'}-%C`,
  );
  return [
    ...['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes'],
    ...['GSSAPIDelegateCredentials=no', 'Tunnel=no'],
    `ControlMaster=${controlMaster}`,
    `ControlPath=${controlPath}`,
    ...(controlMaster === 'auto' ? [`ControlPersist=${CONTROL_PERSIST_SECONDS}`] : []),
    ...(agent === 'none' ? ['IdentityAgent=none'] : []),
    ...(headless
      ? ['BatchMode=yes', `ConnectTimeout=${headless.connectTimeoutSeconds}`]
      : []),
  ].flatMap((option) => ['-o', option]);
}

/** `ssh <options> -- <host> <remote command>`; the remote command is one string a shell parses. */
export async function targetSsh(input: {
  ssh: string;
  target: SshTarget;
  remote: string;
  headless?: HeadlessSsh;
  controlMaster?: 'auto' | 'no';
}): Promise<TargetCommand> {
  const controlMaster = input.controlMaster ?? 'auto';
  return {
    command: input.ssh,
    args: [
      ...(await targetSshOptions(input.target, input.headless, { controlMaster })),
      '--',
      input.target.sshHost,
      input.remote,
    ],
    descendants:
      controlMaster === 'no'
        ? 'terminate-after-leader'
        : { leave: MASTER_OUTLIVES_THE_CALL },
  };
}

/** `ssh <options> -G -- <host>`: what ssh would connect to and with what, printed without connecting. */
export async function targetSshConfiguration(input: {
  ssh: string;
  target: SshTarget;
}): Promise<TargetCommand> {
  return {
    command: input.ssh,
    args: [...(await targetSshOptions(input.target)), '-G', '--', input.target.sshHost],
    descendants: 'terminate-after-leader',
  };
}

/**
 * `scp <options> [-r] -- <sources…> <host>:<destination>`. The destination is the remote path as
 * scp reads it: a directory ending in `/` keeps each source's name, a file path names the copy.
 *
 * scp gives its own ssh `-oControlMaster=no` before these options, so it joins DevKit's master
 * when one is open and never opens one: it leaves nothing behind, and nothing of it outlives it.
 */
export async function targetScp(input: {
  scp: string;
  target: SshTarget;
  sources: readonly string[];
  destination: string;
  recursive?: boolean;
  headless?: HeadlessSsh;
}): Promise<TargetCommand> {
  return {
    command: input.scp,
    args: [
      ...(await targetSshOptions(input.target, input.headless)),
      ...(input.recursive ? ['-r'] : []),
      '--',
      ...input.sources,
      `${input.target.sshHost}:${input.destination}`,
    ],
    descendants: 'terminate-after-leader',
  };
}

/**
 * One word of rsync's remote-shell string. rsync splits that string on spaces and keeps a quoted
 * word whole, with no backslash escapes; a quote doubled inside a quoted word is one quote
 * (rsync(1), `--rsh`). A POSIX shell quoting (`'\''`) is not what rsync reads.
 */
function rsyncRemoteShellWord(word: string): string {
  return `'${word.replaceAll("'", "''")}'`;
}

/**
 * The remote shell of an rsync that reaches the host, `--rsh '<ssh>' '<option>' …`: the same
 * executable and options as for ssh, as one string in rsync's own quoting.
 */
export async function targetRsh(input: {
  ssh: string;
  target: SshTarget;
  headless?: HeadlessSsh;
}): Promise<{ args: string[]; descendants: { leave: string } }> {
  return {
    args: [
      '--rsh',
      [input.ssh, ...(await targetSshOptions(input.target, input.headless))]
        .map(rsyncRemoteShellWord)
        .join(' '),
    ],
    descendants: { leave: MASTER_OUTLIVES_THE_CALL },
  };
}
