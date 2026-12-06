#!/usr/bin/env bun
import { AppError } from 'stitchkit/contract';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { isMissing } from '../../../src/fs-presence.ts';
import type { createHostAppsOperator } from '../host-apps/operator.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import { createInstalledHostAppsOperator } from '../host-apps/runtime.ts';
import { observationCutoverRecoveryCommands } from '../node/observation/cutover/observation-cutover-recovery-cli.ts';
import { runTerminalCli } from '../terminal/terminal-cli.ts';
import { terminalCapabilities } from '../terminal/terminal-presentation.ts';
import { appsActionCommands } from './action-commands.ts';
import {
  appsDeploymentRootCommands,
  type DeploymentRootCommandLocation,
} from './deployment-root-commands.ts';
import { appsPortCommands } from './port-commands.ts';
import { appsReadCommands } from './read-commands.ts';
import {
  type AppsResidentCall,
  withResidentReadAuthority,
} from './resident-authority.ts';

export async function runHostAppsCli(input: {
  args: string[];
  observationRecovery?: { catalogFile: string; stateRoot: string };
  isTTY?: boolean;
  term?: string;
  noColor?: string | null;
  write?: (value: string) => void;
  stderr?: (value: string) => void;
  operator?: ReturnType<typeof createHostAppsOperator>;
  refreshMs?: number;
  maxRefreshes?: number;
  readKey?: () => string | null;
  columns?: () => number;
  rows?: () => number;
  residentRead?: AppsResidentCall;
  /** The state root the port commands read and write; the installed command reads its profile. */
  portStateRoot?: () => Promise<string>;
  /** Override node paths for deployment-root relocation in tests; installed CLI reads its profile. */
  deploymentRootLocation?: DeploymentRootCommandLocation;
}): Promise<number> {
  const write =
    input.write ??
    ((value: string) => {
      process.stdout.write(value);
    });
  const stderr =
    input.stderr ??
    ((value: string) => {
      process.stderr.write(value);
    });
  let exitCode = 0;
  async function resolveOperator() {
    let installed: ReturnType<typeof createHostAppsOperator>;
    try {
      installed = input.operator ?? (await createInstalledHostAppsOperator());
    } catch (error) {
      if (isMissing(error))
        throw new AppError('NODE_NOT_CONFIGURED', {
          message: 'This node has no installed apps profile.',
          status: 503,
          hint: 'Install the DevKit node surface before using apps.',
        });
      throw error;
    }
    if (input.operator && !input.residentRead)
      return {
        ...installed,
        snapshot: (options: HostAppsReadOptions = {}) => installed.snapshot(options),
        failureEventSlice: (
          target: string,
          limit = 100,
          cursor?: string,
          options: HostAppsReadOptions = {},
        ) => installed.failureEventSlice(target, limit, cursor, options),
      };
    return withResidentReadAuthority(installed, input.residentRead);
  }
  let operatorPromise: ReturnType<typeof resolveOperator> | undefined;
  const capabilities = terminalCapabilities({
    term: input.term,
    noColor: input.noColor,
    ...(input.isTTY !== undefined
      ? { stdinTty: input.isTTY, stdoutTty: input.isTTY }
      : {}),
  });
  const context = {
    ...input,
    write,
    interactive: capabilities.interactive,
    operator: () => (operatorPromise ??= resolveOperator()),
  };
  await runTerminalCli({
    name: 'apps',
    version: packageMetadata.version,
    argv: input.args,
    stdout: write,
    stderr,
    exit: (code) => {
      exitCode = code;
    },
    defaultCommand: 'list',
    commandSettings: {
      exports: { positionals: ['binRoot'] },
      'deployment-root': { positionals: ['projectId', 'deploymentId', 'environment'] },
      'deployment-root-relocate': {
        positionals: ['projectId', 'deploymentId', 'environment'],
      },
      'deployment-retirement-state': {
        positionals: ['projectId', 'deploymentId', 'environment'],
      },
      'deployment-retired-manifest': {
        positionals: ['projectId', 'deploymentId', 'environment'],
      },
      list: { positionals: [] },
      asset: { positionals: ['sha256'] },
      audit: { positionals: ['requestId'] },
      status: { positionals: ['target'] },
      logs: { aliases: { f: 'follow' }, positionals: ['target'] },
      top: { positionals: [] },
      events: { positionals: ['target'] },
      failures: { positionals: ['target'] },
      doctor: { positionals: [] },
      reconcile: { positionals: [] },
      'identity-cutover-preview': { positionals: ['requestFile'] },
      'identity-cutover-execute': { positionals: ['requestFile'] },
      'observation-cutover-preview': { positionals: ['receiptId'] },
      'observation-cutover-recover': {
        positionals: ['receiptId', 'expectedPreviewDigest'],
      },
      'observation-retired-source-preview': { positionals: [] },
      'observation-retired-source-recover': { positionals: [] },
      restart: { positionals: ['target'] },
      ports: { positionals: [] },
      occupy: { positionals: [] },
    },
    commands: [
      ...observationCutoverRecoveryCommands(input.observationRecovery),
      ...appsReadCommands(context),
      ...appsDeploymentRootCommands(input.deploymentRootLocation),
      ...appsActionCommands(context),
      ...appsPortCommands(input.portStateRoot ? { stateRoot: input.portStateRoot } : {}),
    ],
  });
  return exitCode;
}

if (import.meta.main)
  process.exitCode = await runHostAppsCli({ args: Bun.argv.slice(2) });
