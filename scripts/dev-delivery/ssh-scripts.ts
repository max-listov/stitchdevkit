import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import { acquireRunScratch } from '../../packages/sdk/src/run-scratch.ts';
import { shellQuote } from '../../packages/sdk/src/shell-quote.ts';
import { OUTPUT_LIMIT } from './output-limit.ts';
import { PACK_TIMEOUT_MS, REPOSITORY_ROOT } from './pack.ts';

export const SSH_REMOTE_RUNNER_FILE = 'dev-delivery-remote.mjs';
const REMOTE_CLI_ENTRY = path.resolve(import.meta.dir, 'remote-cli.ts');

/** Bundle `scripts/dev-delivery/remote-cli.ts` in a bounded Bun subprocess for SSH execution. */
export async function buildSshRemoteRunner(
  input: { runtime?: string; outputPath?: string } = {},
): Promise<{ path: string; release: () => Promise<void> }> {
  const runtime = input.runtime ?? process.execPath;
  const scratch =
    input.outputPath === undefined
      ? await acquireRunScratch({ prefix: 'devkit-devbuild-runner' })
      : null;
  const outputPath =
    input.outputPath ??
    path.join(scratch?.root ?? REPOSITORY_ROOT, SSH_REMOTE_RUNNER_FILE);
  try {
    const built = await runFiniteCommand({
      argv: [runtime, 'build', REMOTE_CLI_ENTRY, '--target=bun', '--outfile', outputPath],
      cwd: REPOSITORY_ROOT,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: PACK_TIMEOUT_MS,
    });
    requireExitZero(built, 'bun build dev-delivery remote runner');
    return {
      path: outputPath,
      release: async () => {
        if (scratch !== null) await scratch.release();
      },
    };
  } catch (error) {
    if (scratch !== null) await scratch.release();
    throw error;
  }
}

function sshShellPrelude(input: {
  targetRoot?: string;
  homeDirectory?: string;
  dryRun?: boolean;
}): string[] {
  const isStagedTargetRoot =
    input.targetRoot !== undefined && path.resolve(input.targetRoot) !== '/';
  const lines = [
    'set -eu',
    'if ! command -v bun >/dev/null 2>&1 && [ -x "$HOME/.bun/bin/bun" ]; then PATH="$HOME/.bun/bin:$PATH"; export PATH; fi',
  ];
  if (!input.dryRun) {
    lines.push(
      'if ! command -v devkit >/dev/null 2>&1 && [ -x "$HOME/.local/bin/devkit" ]; then PATH="$HOME/.local/bin:$PATH"; export PATH; fi',
    );
  }
  if (input.targetRoot !== undefined) {
    lines.push(`DEVKIT_NODE_ROOT=${shellQuote(path.resolve(input.targetRoot))}`);
    lines.push('export DEVKIT_NODE_ROOT');
  }
  if (input.homeDirectory !== undefined) {
    lines.push(`HOME=${shellQuote(path.resolve(input.homeDirectory))}`);
    lines.push('export HOME');
  }
  if (!input.dryRun) {
    lines.push('OS="$(uname -s)"');
    lines.push(
      isStagedTargetRoot
        ? 'SUDO=""'
        : `if [ "$OS" = "Darwin" ] || [ -n "\${DEVKIT_NODE_ROOT:-}" ] || [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi`,
    );
  }
  lines.push('BUN_BIN="$(command -v bun)"');
  return lines;
}

/** Build the POSIX sh wrapper executed over SSH for `dev:deliver --ssh`. Pure JSON on stdout only. */
export function buildSshDeliverScript(input: {
  remoteDir: string;
  tarballName?: string;
  /** Names of the tree packages copied beside the tarball. */
  treePackageNames?: readonly string[];
  version: string;
  buildHash: string;
  allowProduction: boolean;
  dryRun?: boolean;
  runnerName?: string;
  targetRoot?: string;
  homeDirectory?: string;
  trafficSwitchAssetName?: string;
  trafficSwitchSha256?: string;
}): string {
  const dryRun = input.dryRun === true;
  if (!dryRun && !input.tarballName) {
    throw new Error('dev-delivery-ssh-missing-tarball: tarballName is required');
  }
  if (
    (input.trafficSwitchAssetName === undefined) !==
    (input.trafficSwitchSha256 === undefined)
  ) {
    throw new Error(
      'dev-delivery-ssh-traffic-switch-incomplete: trafficSwitchAssetName and trafficSwitchSha256 are given together',
    );
  }
  const runnerPath = `${input.remoteDir}/${input.runnerName ?? SSH_REMOTE_RUNNER_FILE}`;
  const runnerArgs = ['deliver'];
  if (dryRun) {
    runnerArgs.push('--dry-run');
  } else {
    runnerArgs.push('--tarball', '"$TARBALL"');
    for (const name of input.treePackageNames ?? [])
      runnerArgs.push('--tree-package', shellQuote(`${input.remoteDir}/${name}`));
  }
  runnerArgs.push('--version', '"$BASE_VERSION"', '--build-hash', '"$BUILD_HASH"');
  if (input.allowProduction) runnerArgs.push('--allow-production');
  if (input.targetRoot !== undefined) {
    runnerArgs.push('--target-root', shellQuote(path.resolve(input.targetRoot)));
  }
  if (input.homeDirectory !== undefined) {
    runnerArgs.push('--home-directory', shellQuote(path.resolve(input.homeDirectory)));
  }
  if (!dryRun && input.trafficSwitchAssetName && input.trafficSwitchSha256) {
    runnerArgs.push(
      '--traffic-switch-asset',
      '"$SWITCH_ASSET"',
      '--traffic-switch-sha256',
      '"$SWITCH_SHA256"',
    );
  }
  const lines = [
    ...sshShellPrelude({
      dryRun,
      ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    }),
    `REMOTE_RUNNER=${shellQuote(runnerPath)}`,
  ];
  if (!dryRun && input.tarballName) {
    lines.push(`TARBALL=${shellQuote(`${input.remoteDir}/${input.tarballName}`)}`);
  }
  if (!dryRun && input.trafficSwitchAssetName && input.trafficSwitchSha256) {
    lines.push(
      `SWITCH_ASSET=${shellQuote(`${input.remoteDir}/${input.trafficSwitchAssetName}`)}`,
      `SWITCH_SHA256=${shellQuote(input.trafficSwitchSha256)}`,
    );
  }
  lines.push(
    `BASE_VERSION=${shellQuote(input.version)}`,
    `BUILD_HASH=${shellQuote(input.buildHash)}`,
  );
  if (dryRun) {
    lines.push(`"$BUN_BIN" "$REMOTE_RUNNER" ${runnerArgs.join(' ')}`);
  } else {
    lines.push(`$SUDO "$BUN_BIN" "$REMOTE_RUNNER" ${runnerArgs.join(' ')} >&2`);
    lines.push('devkit status --json');
  }
  return lines.join('\n');
}

/** Build the POSIX sh wrapper executed over SSH for `dev:restore --ssh`. Pure JSON on stdout only. */
export function buildSshRestoreScript(
  input: {
    remoteDir?: string;
    runnerName?: string;
    dryRun?: boolean;
    targetRoot?: string;
    homeDirectory?: string;
  } = {},
): string {
  const dryRun = input.dryRun === true;
  const runnerLine =
    input.remoteDir !== undefined
      ? `REMOTE_RUNNER=${shellQuote(`${input.remoteDir}/${input.runnerName ?? SSH_REMOTE_RUNNER_FILE}`)}`
      : `REMOTE_RUNNER="\${DEVKIT_REMOTE_RUNNER:?missing remote runner}"`;
  const runnerArgs = ['restore'];
  if (dryRun) runnerArgs.push('--dry-run');
  if (input.targetRoot !== undefined) {
    runnerArgs.push('--target-root', shellQuote(path.resolve(input.targetRoot)));
  }
  if (input.homeDirectory !== undefined) {
    runnerArgs.push('--home-directory', shellQuote(path.resolve(input.homeDirectory)));
  }
  const lines = [
    ...sshShellPrelude({
      dryRun,
      ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    }),
    runnerLine,
  ];
  if (dryRun) {
    lines.push(`"$BUN_BIN" "$REMOTE_RUNNER" ${runnerArgs.join(' ')}`);
  } else {
    lines.push(`$SUDO "$BUN_BIN" "$REMOTE_RUNNER" ${runnerArgs.join(' ')} >&2`);
    lines.push('devkit status --json');
  }
  return lines.join('\n');
}
