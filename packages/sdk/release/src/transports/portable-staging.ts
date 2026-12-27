import { rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { releaseArtifactTransferFiles } from '../artifact/bundle.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import { TRANSPORT_ARTIFACT_DIRECTORY } from './artifact-channel.ts';
import { ARTIFACT_STREAM_SCRIPT } from './artifact-delivery.ts';
import type { TransportExecutables } from './executables.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { type SshTarget, targetSsh } from './target-ssh.ts';

/**
 * The launcher's files, including invocation evidence covered by its checksums. The built bytes
 * are not among them: they reach the staging by the artifact delivery, which sends what the node
 * lacks.
 */
export async function transferredArtifactFiles(
  root: string,
  withGateEvidence: boolean,
  withPublication: boolean,
  withReleaseIntent: boolean,
  extras?: { withActor?: boolean; withOperatorTiming?: boolean },
): Promise<string[]> {
  return [
    ...(await releaseArtifactTransferFiles(root)),
    'source.bundle',
    'release-plan.json',
    ...(withGateEvidence ? ['gate-evidence.json'] : []),
    ...(withPublication ? ['publication.json'] : []),
    ...(withReleaseIntent ? ['release-intent.json'] : []),
    ...(extras?.withActor ? ['actor.json'] : []),
    ...(extras?.withOperatorTiming ? ['operator-timing.json'] : []),
  ];
}

/** Whether this prepared transport directory carries built bytes. */
export async function transportCarriesArtifact(artifactRoot: string): Promise<boolean> {
  const entry = await orNullWhenAbsent(() =>
    stat(path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY)),
  );
  return entry?.isDirectory() === true;
}

/** Both transports use an ephemeral directory the launcher verifies and removes. */
export function ephemeralStagingRoot(): string {
  return `/tmp/stitchdevkit-release-${process.pid}-${Date.now()}`;
}

/**
 * Make the staging directory on the node and put the launcher's files there, with the artifact's
 * description when one travels, through one ssh connection as one tar stream.
 *
 * They went as three commands — `install -d`, `scp -r` of the launcher's files, `scp` of the
 * description — and `scp` (the SFTP protocol since OpenSSH 9) pays several round trips for every
 * file and a connection for every call: a site released from a Mac spent 15 s on 4.7 MB of launcher
 * files and 3.6 s on a 400 KB description, where one stream of the same bytes takes a fraction.
 */
export async function stageOnNode(input: {
  artifactRoot: string;
  projectRoot: string;
  target: SshTarget;
  remoteRoot: string;
  names: readonly string[];
  artifactDirectory: string | null;
  executables: Pick<TransportExecutables, 'ssh' | 'bash'>;
  signal?: AbortSignal;
}): Promise<void> {
  const list = path.join(input.artifactRoot, 'release-launcher.travel');
  await writeFile(list, input.names.map((name) => `${name}\0`).join(''));
  try {
    const unpack = await targetSsh({
      ssh: input.executables.ssh,
      target: input.target,
      remote: buildRemoteShellCommand([
        'sh',
        '-c',
        'install -d -m 700 "$1" && { [ -z "$2" ] || install -d -m 700 "$2"; } && exec tar -xf - --no-same-owner -C "$1"',
        'launcher-staging',
        input.remoteRoot,
        input.artifactDirectory ?? '',
      ]),
    });
    await runStageCommand({
      command: input.executables.bash,
      args: [
        '-c',
        ARTIFACT_STREAM_SCRIPT,
        'launcher-staging',
        input.artifactRoot,
        list,
        unpack.command,
        ...unpack.args,
      ],
      cwd: input.projectRoot,
      descendants: unpack.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      signal: input.signal,
    });
  } finally {
    await rm(list, { force: true });
  }
}
