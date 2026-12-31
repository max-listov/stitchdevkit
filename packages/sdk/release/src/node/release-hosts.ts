import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { z } from 'zod';
import { discoverPeerNodes } from '../apps/console-config.ts';
import { runStageCommand } from '../engine/command.ts';
import { targetSsh, targetSshConfiguration } from '../transports/target-ssh.ts';

/** What ssh itself exits with when it did not get in; any other code is the host's own answer. */
const SSH_DID_NOT_ENTER = 255;

const CONNECT_TIMEOUT_SECONDS = 10;
const PROBE_TIMEOUT_MS = 30_000;

/**
 * `release-hosts/v1`: how this machine enters each host its projects are released to.
 *
 * - `own-key`: it enters with a key of its own, so a release needs nobody else.
 * - `agent-only`: it enters while an ssh agent answers and not without one. An agent forwarded from
 *   another computer goes with that computer, and no release can be made until it is back.
 * - `this-machine`: the alias names this machine, and a release to it goes without ssh.
 * - `unreachable`: it did not enter either way, so nothing is known about the keys.
 */
export const ReleaseHostsSchema = z.strictObject({
  schema: z.literal('release-hosts/v1'),
  hosts: z.array(
    z.strictObject({
      host: z.string().min(1),
      projects: z.array(z.string().min(1)),
      entry: z.enum(['own-key', 'agent-only', 'this-machine', 'unreachable']),
      /** What ssh said when it did not get in without an agent; `null` otherwise. */
      said: z.string().nullable(),
    }),
  ),
});
export type ReleaseHosts = z.infer<typeof ReleaseHostsSchema>;

/** Whether the address ssh would connect to is one of this machine's own. */
async function isThisMachine(ssh: string, host: string): Promise<boolean> {
  const command = await targetSshConfiguration({ ssh, target: { sshHost: host } });
  const resolved = await runStageCommand({
    command: command.command,
    args: command.args,
    cwd: process.cwd(),
    descendants: 'terminate-after-leader',
    timeoutMs: PROBE_TIMEOUT_MS,
    output: { capture: { maxBytes: 262_144 }, exit: 'judge' },
  });
  const named = /^hostname (\S+)$/m.exec(resolved.stdout)?.[1];
  if (resolved.exitCode !== 0 || named === undefined) return false;
  let addresses: string[];
  try {
    addresses = (await lookup(named, { all: true })).map(({ address }) => address);
  } catch {
    /* tolerates: a name nobody resolves is no address of this machine, and ssh says so itself next. */
    return false;
  }
  const own = Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).map(({ address }) => address),
  );
  return addresses.some((address) => own.includes(address));
}

async function enters(input: {
  ssh: string;
  host: string;
  sshAgent: 'none' | 'allowed';
}): Promise<{ entered: boolean; said: string }> {
  const command = await targetSsh({
    ssh: input.ssh,
    target: { sshHost: input.host, sshAgent: input.sshAgent },
    remote: 'true',
    headless: { connectTimeoutSeconds: CONNECT_TIMEOUT_SECONDS },
    controlMaster: 'no',
  });
  const answer = await runStageCommand({
    command: command.command,
    cwd: process.cwd(),
    /* A master that is already open would answer for a key nobody asked: `ControlMaster=no` joins one. */
    args: ['-o', 'ControlPath=none', ...command.args],
    descendants: command.descendants,
    timeoutMs: PROBE_TIMEOUT_MS,
    output: { capture: { maxBytes: 65_536 }, exit: 'judge' },
  });
  return {
    entered: answer.exitCode !== SSH_DID_NOT_ENTER,
    said: answer.stderr.trim().split('\n').at(-1)?.trim() ?? '',
  };
}

/** Ask every host a deployment of this machine is bound to whether it opens without an ssh agent. */
export async function inspectReleaseHosts(
  input: { policyDirectory?: string; ssh?: string } = {},
): Promise<ReleaseHosts> {
  const { nodes, projectNodes } = await discoverPeerNodes(input.policyDirectory);
  const ssh = input.ssh ?? 'ssh';
  const hosts = await Promise.all(
    nodes.map(async (host): Promise<ReleaseHosts['hosts'][number]> => {
      const projects = [...projectNodes]
        .filter(([, bound]) => bound.includes(host))
        .map(([project]) => project)
        .sort();
      if (await isThisMachine(ssh, host))
        return { host, projects, entry: 'this-machine', said: null };
      const alone = await enters({ ssh, host, sshAgent: 'none' });
      if (alone.entered) return { host, projects, entry: 'own-key', said: null };
      const withAgent = await enters({ ssh, host, sshAgent: 'allowed' });
      return {
        host,
        projects,
        entry: withAgent.entered ? 'agent-only' : 'unreachable',
        said: alone.said === '' ? 'ssh gave no reason' : alone.said,
      };
    }),
  );
  return { schema: 'release-hosts/v1', hosts };
}

/** The same for a person, with what to do about each host. */
export function describeReleaseHosts(found: ReleaseHosts): string {
  if (found.hosts.length === 0)
    return 'No project of this machine is bound to a host it releases to.';
  return found.hosts
    .map(({ host, projects, entry, said }) => {
      const whose = `${host} (${projects.join(', ')})`;
      if (entry === 'own-key') return `✓ ${whose}: opens with a key of this machine`;
      if (entry === 'this-machine') return `✓ ${whose}: is this machine`;
      if (entry === 'unreachable')
        return `✗ ${whose}: did not open, with an ssh agent or without one: ${said}`;
      return [
        `✗ ${whose}: opens only while an ssh agent answers: ${said}`,
        `  Without the computer that holds the agent these projects cannot be released from here. Give this machine a key for this host: IdentityFile, IdentitiesOnly yes and IdentityAgent none in its Host entry, and sshAgent: 'none' in the declaration of each project.`,
      ].join('\n');
    })
    .join('\n');
}
