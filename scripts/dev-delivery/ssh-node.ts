import path from 'node:path';
import { z } from 'zod';
import {
  hostTrafficSwitchArchitecture,
  type TrafficSwitchArchitecture,
  type TrafficSwitchAsset,
} from '../../packages/sdk/release/src/traffic-switch/node-install.ts';
import {
  targetScp,
  targetSsh,
} from '../../packages/sdk/release/src/transports/target-ssh.ts';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import { shellQuote } from '../../packages/sdk/src/shell-quote.ts';
import { OUTPUT_LIMIT } from './output-limit.ts';
import {
  assertSafeSshHost,
  type PackedDevBuild,
  REPOSITORY_ROOT,
  SSH_TIMEOUT_MS,
} from './pack.ts';
import {
  buildSshDeliverScript,
  buildSshRemoteRunner,
  buildSshRestoreScript,
  SSH_REMOTE_RUNNER_FILE,
} from './ssh-scripts.ts';

interface SshTransportOptions {
  /** Override the `ssh` binary (e.g. a local shell shim standing in for `ssh` in tests). */
  sshCommand?: string;
  /** Override the `scp` binary (e.g. a local copy shim standing in for `scp` in tests). */
  scpCommand?: string;
  /** Explicit subprocess environment for `ssh`/`scp` calls. */
  environment?: 'ambient' | { declared: Record<string, string> };
  /** Optional staged target root passed through to the remote runner. */
  targetRoot?: string;
  /** Optional home directory passed through to the remote runner. */
  homeDirectory?: string;
  /** Prebuilt remote runner bundle path to reuse across multiple SSH calls. */
  remoteRunnerPath?: string;
}

/**
 * A development node is entered like a release target (`transports/target-ssh.ts`): no agent, X11
 * or port forwarding, DevKit's own connection master, and never a prompt. Nothing here needs more:
 * the remote scripts reach no other host, and their `sudo` asks no password of the session.
 */
const DEV_NODE_CONNECTION = { connectTimeoutSeconds: 20 };

async function runSshCommand(input: {
  sshCommand: string;
  host: string;
  remoteCommand: string;
  environment: 'ambient' | { declared: Record<string, string> };
  timeoutMs: number;
  maxBytes?: number;
  stdin?: Uint8Array;
}) {
  const remote = await targetSsh({
    ssh: input.sshCommand,
    target: { sshHost: input.host },
    remote: input.remoteCommand,
    headless: DEV_NODE_CONNECTION,
  });
  return await runFiniteCommand({
    argv: [remote.command, ...remote.args],
    cwd: REPOSITORY_ROOT,
    ...(input.stdin ? { stdin: input.stdin } : {}),
    environment: input.environment,
    descendants: remote.descendants,
    output: { capture: { maxBytes: input.maxBytes ?? OUTPUT_LIMIT } },
    timeoutMs: input.timeoutMs,
  });
}

async function createRemoteStagingDir(input: {
  sshCommand: string;
  host: string;
  environment: 'ambient' | { declared: Record<string, string> };
}): Promise<string> {
  const remoteTmpCmd = await runSshCommand({
    ...input,
    remoteCommand: 'mktemp -d /tmp/stitchdevkit-devbuild-XXXXXX',
    maxBytes: 65_536,
    timeoutMs: 30_000,
  });
  requireExitZero(remoteTmpCmd, `ssh mktemp on ${input.host}`);
  return commandText(remoteTmpCmd, 'stdout', { trim: true });
}

async function copyFileToRemote(input: {
  scpCommand: string;
  host: string;
  localPath: string;
  remotePath: string;
  environment: 'ambient' | { declared: Record<string, string> };
  label: string;
}): Promise<void> {
  const transfer = await targetScp({
    scp: input.scpCommand,
    target: { sshHost: input.host },
    sources: [input.localPath],
    destination: input.remotePath,
    headless: DEV_NODE_CONNECTION,
  });
  const copied = await runFiniteCommand({
    argv: [transfer.command, ...transfer.args],
    cwd: REPOSITORY_ROOT,
    environment: input.environment,
    descendants: transfer.descendants,
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: SSH_TIMEOUT_MS,
  });
  requireExitZero(copied, input.label);
}

async function cleanupRemoteStagingDir(input: {
  sshCommand: string;
  host: string;
  remoteDir: string;
  environment: 'ambient' | { declared: Record<string, string> };
}): Promise<void> {
  // tolerates: best-effort cleanup of remote staging directory on SSH exit.
  await runSshCommand({
    sshCommand: input.sshCommand,
    host: input.host,
    remoteCommand: `rm -rf ${shellQuote(input.remoteDir)}`,
    environment: input.environment,
    maxBytes: 65_536,
    timeoutMs: 30_000,
  }).catch(() => undefined);
}

async function withRemoteRunnerStaging<T>(
  input: { host: string } & SshTransportOptions,
  action: (context: {
    remoteDir: string;
    sshCommand: string;
    scpCommand: string;
    environment: 'ambient' | { declared: Record<string, string> };
  }) => Promise<T>,
): Promise<T> {
  const sshCommand = input.sshCommand ?? 'ssh';
  const scpCommand = input.scpCommand ?? 'scp';
  const environment = input.environment ?? 'ambient';
  const runner =
    input.remoteRunnerPath !== undefined
      ? { path: input.remoteRunnerPath, release: async () => {} }
      : await buildSshRemoteRunner();
  try {
    const remoteDir = await createRemoteStagingDir({
      sshCommand,
      host: input.host,
      environment,
    });
    try {
      await copyFileToRemote({
        scpCommand,
        host: input.host,
        localPath: runner.path,
        remotePath: `${remoteDir}/${SSH_REMOTE_RUNNER_FILE}`,
        environment,
        label: `scp dev remote runner to ${input.host}`,
      });
      return await action({ remoteDir, sshCommand, scpCommand, environment });
    } finally {
      await cleanupRemoteStagingDir({
        sshCommand,
        host: input.host,
        remoteDir,
        environment,
      });
    }
  } finally {
    await runner.release();
  }
}

async function runRemoteShellScript(input: {
  sshCommand: string;
  host: string;
  script: string;
  environment: 'ambient' | { declared: Record<string, string> };
  label: string;
}): Promise<Record<string, unknown>> {
  const res = await runSshCommand({
    sshCommand: input.sshCommand,
    host: input.host,
    remoteCommand: 'sh -s',
    stdin: new TextEncoder().encode(input.script),
    environment: input.environment,
    timeoutMs: SSH_TIMEOUT_MS,
  });
  requireExitZero(res, input.label);
  return JSON.parse(commandText(res, 'stdout', { trim: true }));
}

/** Deliver a packed dev build over SSH (or execute read-only remote guard checks when `confirm` is false). */
const RemoteTrafficSwitchProbeSchema = z.strictObject({
  declared: z.boolean(),
  platform: z.string().min(1),
  arch: z.string().min(1),
});

export async function deliverDevBuildViaSsh(
  input: {
    host: string;
    build: PackedDevBuild;
    confirm: boolean;
    allowProduction: boolean;
    resolveTrafficSwitch?: (
      arch: TrafficSwitchArchitecture,
    ) => Promise<TrafficSwitchAsset>;
  } & SshTransportOptions,
): Promise<Record<string, unknown>> {
  const host = assertSafeSshHost(input.host);
  const treePackages = input.build.treePackages ?? [];
  return await withRemoteRunnerStaging(
    { ...input, host },
    async ({ remoteDir, sshCommand, scpCommand, environment }) => {
      let trafficSwitch: TrafficSwitchAsset | undefined;
      if (input.confirm && input.resolveTrafficSwitch !== undefined) {
        const probeJson = await runRemoteShellScript({
          sshCommand,
          host,
          environment,
          label: `ssh inspect dev delivery target on ${host}`,
          script: buildSshDeliverScript({
            remoteDir,
            version: input.build.version,
            buildHash: input.build.buildHash,
            allowProduction: input.allowProduction,
            dryRun: true,
            ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
            ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
          }),
        });
        const probe = RemoteTrafficSwitchProbeSchema.parse(probeJson.trafficSwitch);
        if (probe.platform === 'linux' && probe.declared) {
          const arch = hostTrafficSwitchArchitecture(probe.arch);
          if (arch === null) {
            throw new Error(`traffic-switch-architecture-unknown: ${probe.arch}`);
          }
          trafficSwitch = await input.resolveTrafficSwitch(arch);
        }
      }
      if (input.confirm) {
        await copyFileToRemote({
          scpCommand,
          host,
          localPath: input.build.tarballPath,
          remotePath: `${remoteDir}/${input.build.tarballName}`,
          environment,
          label: `scp dev tarball to ${host}`,
        });
        for (const archive of treePackages) {
          await copyFileToRemote({
            scpCommand,
            host,
            localPath: archive,
            remotePath: `${remoteDir}/${path.basename(archive)}`,
            environment,
            label: `scp ${path.basename(archive)} to ${host}`,
          });
        }
        if (trafficSwitch !== undefined) {
          await copyFileToRemote({
            scpCommand,
            host,
            localPath: trafficSwitch.path,
            remotePath: `${remoteDir}/${path.basename(trafficSwitch.path)}`,
            environment,
            label: `scp traffic switch to ${host}`,
          });
        }
      }
      const outputJson = await runRemoteShellScript({
        sshCommand,
        host,
        environment,
        label: input.confirm
          ? `ssh apply dev build on ${host}`
          : `ssh dry-run dev build on ${host}`,
        script: buildSshDeliverScript({
          remoteDir,
          ...(input.confirm
            ? {
                tarballName: input.build.tarballName,
                treePackageNames: treePackages.map((archive) => path.basename(archive)),
              }
            : {}),
          ...(trafficSwitch !== undefined
            ? {
                trafficSwitchAssetName: path.basename(trafficSwitch.path),
                trafficSwitchSha256: trafficSwitch.sha256,
              }
            : {}),
          version: input.build.version,
          buildHash: input.build.buildHash,
          allowProduction: input.allowProduction,
          dryRun: !input.confirm,
          ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
          ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
        }),
      });
      if (!input.confirm) {
        return {
          host,
          status: 'dry-run',
          buildHash: input.build.buildHash,
          generationName: input.build.generationName,
          previousReleaseVersion: outputJson.previousReleaseVersion ?? null,
        };
      }
      if (outputJson.devBuildFailure !== undefined) {
        throw new Error(
          `dev-delivery-ssh-status-unreadable: ${host} reported devBuildFailure=${String(outputJson.devBuildFailure)}`,
        );
      }
      const observedHash =
        typeof outputJson.devBuild === 'object' &&
        outputJson.devBuild !== null &&
        'buildHash' in outputJson.devBuild &&
        typeof outputJson.devBuild.buildHash === 'string'
          ? outputJson.devBuild.buildHash
          : null;
      if (observedHash !== input.build.buildHash) {
        throw new Error(
          `dev-delivery-ssh-hash-mismatch: ${host} reported devBuild.buildHash=${String(observedHash)}, expected ${input.build.buildHash}`,
        );
      }
      return {
        host,
        status: 'delivered',
        buildHash: input.build.buildHash,
        observedDevBuildHash: observedHash,
        ...(trafficSwitch !== undefined
          ? {
              trafficSwitchVersion: trafficSwitch.version,
              trafficSwitchSha256: trafficSwitch.sha256,
            }
          : {}),
      };
    },
  );
}

/** Restore a remote SSH node back to its signed release (or run read-only remote checks when `confirm` is false). */
export async function restoreDevBuildViaSsh(
  input: {
    host: string;
    confirm: boolean;
  } & SshTransportOptions,
): Promise<Record<string, unknown>> {
  const host = assertSafeSshHost(input.host);
  return await withRemoteRunnerStaging(
    { ...input, host },
    async ({ remoteDir, sshCommand, environment }) => {
      const outputJson = await runRemoteShellScript({
        sshCommand,
        host,
        environment,
        label: input.confirm
          ? `ssh restore on ${host}`
          : `ssh dry-run restore on ${host}`,
        script: buildSshRestoreScript({
          remoteDir,
          dryRun: !input.confirm,
          ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
          ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
        }),
      });
      if (!input.confirm) {
        return {
          host,
          status: outputJson.status === 'already-release' ? 'already-release' : 'dry-run',
          restoredVersion: outputJson.restoredVersion ?? null,
        };
      }
      if (outputJson.devBuildFailure !== undefined) {
        throw new Error(
          `dev-restore-ssh-status-unreadable: ${host} reported devBuildFailure=${String(outputJson.devBuildFailure)}`,
        );
      }
      if (outputJson.devBuild !== null && outputJson.devBuild !== undefined) {
        throw new Error(
          `dev-restore-ssh-still-active: ${host} still reports devBuild after signed restore`,
        );
      }
      return {
        host,
        status: 'restored',
        installedVersion: outputJson.installedVersion ?? null,
        hold: outputJson.hold ?? null,
      };
    },
  );
}

/** Query remote `devkit status --json` over SSH for `dev:status --ssh`. */
export async function inspectDevStatusViaSsh(
  rawHost: string,
  options: Pick<SshTransportOptions, 'sshCommand' | 'environment'> = {},
): Promise<Record<string, unknown>> {
  const host = assertSafeSshHost(rawHost);
  const res = await runSshCommand({
    sshCommand: options.sshCommand ?? 'ssh',
    host,
    remoteCommand: 'devkit status --json',
    environment: options.environment ?? 'ambient',
    timeoutMs: 30_000,
  });
  requireExitZero(res, `ssh status on ${host}`);
  const status = JSON.parse(commandText(res, 'stdout', { trim: true }));
  return {
    host,
    installedVersion: status.installedVersion ?? null,
    selfVerification: status.selfVerification ?? null,
    hold: status.hold ?? null,
    devBuild: status.devBuild ?? null,
    keyRing: status.keyRing ?? null,
    ...(status.devBuildFailure !== undefined
      ? { devBuildFailure: status.devBuildFailure }
      : {}),
  };
}
