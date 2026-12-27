#!/usr/bin/env bun
import path from 'node:path';
import { trafficSwitchAssetOf } from '../../packages/sdk/release/src/host-apps/install/traffic-switch.ts';
import {
  NODE_UPDATE_COMPILE_TIMEOUT_MS,
  NODE_UPDATE_INSTALL_TIMEOUT_MS,
} from '../../packages/sdk/release/src/node/update/apply.ts';
import {
  type NodeUpdateResult,
  NodeUpdateResultSchema,
} from '../../packages/sdk/release/src/node/update/contract.ts';
import { formatDevGenerationName } from '../../packages/sdk/release/src/node/update/dev-build.ts';
import { describeFailure } from '../../packages/sdk/release/src/terminal/failure-text.ts';
import type { TrafficSwitchAsset } from '../../packages/sdk/release/src/traffic-switch/node-install.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import { fileSha256OrNull } from '../../packages/sdk/src/file-sha256.ts';
import { parseJsonOrNull } from '../../packages/sdk/src/json-text.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../packages/sdk/src/node-target-root.ts';
import { Sha256HexSchema } from '../../packages/sdk/src/wire-primitives.ts';
import { deliverDevBuildLocally, restoreLocalDevBuild } from './local-node.ts';
import { OUTPUT_LIMIT } from './output-limit.ts';
import type { PackedDevBuild } from './pack.ts';

type RemoteCliArgs =
  | {
      command: 'deliver';
      tarball: string | undefined;
      version: string;
      buildHash: string;
      treePackages: readonly string[];
      allowProduction: boolean;
      dryRun: boolean;
      targetRoot: string | undefined;
      homeDirectory: string | undefined;
      trafficSwitch: TrafficSwitchAsset | null;
    }
  | {
      command: 'restore';
      dryRun: boolean;
      targetRoot: string | undefined;
      homeDirectory: string | undefined;
    };

function requireOptionValue(
  args: readonly string[],
  index: number,
  flag: string,
): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0) {
    throw new Error(`dev-delivery-remote-missing-value: ${flag} requires a value`);
  }
  return value;
}

export function parseRemoteDevDeliveryArgs(args: readonly string[]): RemoteCliArgs {
  const [command, ...rest] = args;
  let tarball: string | undefined;
  let version: string | undefined;
  let buildHash: string | undefined;
  const treePackages: string[] = [];
  let allowProduction = false;
  let dryRun = false;
  let targetRoot: string | undefined;
  let homeDirectory: string | undefined;
  let trafficSwitchAsset: string | undefined;
  let trafficSwitchSha256: string | undefined;

  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (flag === '--allow-production') {
      allowProduction = true;
    } else if (flag === '--dry-run') {
      dryRun = true;
    } else if (flag === '--tarball') {
      tarball = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--tree-package') {
      treePackages.push(path.resolve(requireOptionValue(rest, index, flag)));
      index++;
    } else if (flag === '--version') {
      version = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--build-hash') {
      buildHash = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--target-root') {
      targetRoot = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--home-directory') {
      homeDirectory = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--traffic-switch-asset') {
      trafficSwitchAsset = requireOptionValue(rest, index, flag);
      index++;
    } else if (flag === '--traffic-switch-sha256') {
      trafficSwitchSha256 = requireOptionValue(rest, index, flag);
      index++;
    } else {
      throw new Error(`dev-delivery-remote-unknown-option: ${String(flag)}`);
    }
  }

  if (command === 'deliver') {
    if (!version || !buildHash || (!dryRun && !tarball)) {
      throw new Error(
        'dev-delivery-remote-usage: deliver requires --version, --build-hash and (unless --dry-run) --tarball',
      );
    }
    if (!Sha256HexSchema.safeParse(buildHash).success) {
      throw new Error(
        'dev-delivery-remote-build-hash-invalid: --build-hash must be the whole SHA-256 of the tarball, 64 characters',
      );
    }
    const trafficSwitch = trafficSwitchAssetOf({
      asset: trafficSwitchAsset,
      sha256: trafficSwitchSha256,
    });
    if (trafficSwitch !== null) {
      const checkedSha = Sha256HexSchema.safeParse(trafficSwitch.sha256);
      if (!checkedSha.success) {
        throw new Error(
          'dev-delivery-remote-traffic-switch-invalid: --traffic-switch-sha256 must be a sha256 hex digest',
        );
      }
      if (trafficSwitch.version !== version) {
        throw new Error(
          `dev-delivery-remote-traffic-switch-version-mismatch: got ${trafficSwitch.version}, expected ${version}`,
        );
      }
    }
    return {
      command: 'deliver',
      tarball,
      version,
      buildHash,
      treePackages,
      allowProduction,
      dryRun,
      targetRoot,
      homeDirectory,
      trafficSwitch,
    };
  }

  if (command === 'restore') {
    if (trafficSwitchAsset !== undefined || trafficSwitchSha256 !== undefined) {
      throw new Error(
        'dev-delivery-remote-unknown-option: --traffic-switch-asset/--traffic-switch-sha256 apply to deliver only',
      );
    }
    return {
      command: 'restore',
      dryRun,
      targetRoot,
      homeDirectory,
    };
  }

  throw new Error(`dev-delivery-remote-unknown-command: ${String(command ?? '')}`);
}

function ambientEnvironmentWithOverrides(overrides: {
  targetRoot?: string;
  homeDirectory?: string;
}) {
  const additions: Record<string, string> = {};
  if (overrides.targetRoot !== undefined) {
    additions[NODE_ROOT_ENVIRONMENT] = path.resolve(overrides.targetRoot);
  }
  if (overrides.homeDirectory !== undefined) {
    additions.HOME = path.resolve(overrides.homeDirectory);
  }
  return ambientEnvironmentWithoutInspector(additions);
}

/** Invoke the remote host's installed `devkit update --json` CLI for canonical signed restore. */
async function runInstalledDevkitUpdate(input: {
  targetRoot?: string;
  homeDirectory?: string;
}): Promise<NodeUpdateResult> {
  const result = await runFiniteCommand({
    argv: ['devkit', 'update', '--json'],
    cwd: '/',
    environment: ambientEnvironmentWithOverrides({
      ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: NODE_UPDATE_COMPILE_TIMEOUT_MS + NODE_UPDATE_INSTALL_TIMEOUT_MS,
  });
  const stdoutText = commandText(result, 'stdout', { trim: true });
  const parsed = NodeUpdateResultSchema.safeParse(parseJsonOrNull(stdoutText));
  if (parsed.success) {
    if (result.exitCode !== 0 && ['updated', 'current'].includes(parsed.data.status)) {
      throw new Error(
        `dev-restore-update-failed: devkit update exited ${String(result.exitCode)} despite status=${parsed.data.status}`,
      );
    }
    return parsed.data;
  }
  const stderrText = commandText(result, 'stderr', { trim: true });
  const detail = stderrText || stdoutText || 'no output';
  throw new Error(
    `dev-restore-update-failed: devkit update exited ${String(result.exitCode ?? result.signal ?? 'unknown')}: ${detail}`,
  );
}

/** Execute one remote dev-delivery or dev-restore command using the shared local implementation. */
export async function runRemoteDevDeliveryCli(
  args: readonly string[],
  report?: (line: string) => void,
): Promise<Record<string, unknown>> {
  const parsed = parseRemoteDevDeliveryArgs(args);
  if (parsed.command === 'deliver') {
    const tarballPath = parsed.tarball !== undefined ? path.resolve(parsed.tarball) : '';
    const received = tarballPath ? await fileSha256OrNull(tarballPath) : null;
    if (received !== null && received !== parsed.buildHash) {
      throw new Error(
        `dev-delivery-remote-tarball-mismatch: ${tarballPath} has the SHA-256 ${received}, and --build-hash says ${parsed.buildHash}; nothing was installed`,
      );
    }
    const build: PackedDevBuild = {
      version: parsed.version,
      buildHash: parsed.buildHash,
      generationName: formatDevGenerationName(parsed.version, parsed.buildHash),
      tarballName: tarballPath ? path.basename(tarballPath) : '',
      tarballPath,
      suiteRoot: tarballPath ? path.dirname(tarballPath) : '',
      treePackages: parsed.treePackages,
      release: async () => {},
    };
    return await deliverDevBuildLocally({
      build,
      confirm: !parsed.dryRun,
      allowProduction: parsed.allowProduction,
      sourceLabel: 'working-tree-ssh',
      runtime: process.execPath,
      ...(report ? { report } : {}),
      ...(parsed.trafficSwitch !== null
        ? {
            trafficSwitch: {
              ...parsed.trafficSwitch,
              path: path.resolve(parsed.trafficSwitch.path),
            },
          }
        : {}),
      ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
      ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
    });
  }

  return await restoreLocalDevBuild({
    confirm: !parsed.dryRun,
    ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
    ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
    runUpdate: () =>
      runInstalledDevkitUpdate({
        ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
        ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
      }),
  });
}

if (import.meta.main) {
  try {
    /* stdout is the one JSON answer, and what it is doing meanwhile goes beside it. */
    const result = await runRemoteDevDeliveryCli(Bun.argv.slice(2), (line) =>
      process.stderr.write(`${line}\n`),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${describeFailure(error)}\n`);
    process.exit(1);
  }
}
