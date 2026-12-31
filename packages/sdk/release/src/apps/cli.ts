#!/usr/bin/env bun
import packageMetadata from '../../../package.json' with { type: 'json' };
import { isMissing } from '../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import type { HostAppRow } from '../host-apps/contract.ts';
import type { createHostAppsOperator } from '../host-apps/operator.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import { runTerminalCli } from '../terminal/terminal-cli.ts';
import { terminalCapabilities } from '../terminal/terminal-presentation.ts';
import type { AppsCommandContext } from './command-context.ts';
import type { AppsUnitController } from './console-control.ts';
import type { AppsPeerFetcher } from './console-nodes.ts';
import type { AppsReleaseEntry, WatchLocalReleases } from './console-releases.ts';
import type { AppsNodeActivity } from './console-telemetry.ts';
import type { DeploymentRootCommandLocation } from './deployment-root-commands.ts';
import type { AppsResidentCall } from './resident-authority.ts';

const DEPLOYMENT_FACTS_COMMANDS: ReadonlySet<string> = new Set([
  'deployment-facts',
  'deployment-layout',
  'deployment-directories',
]);
const DEPLOYMENT_NODE_COMMANDS: ReadonlySet<string> = new Set([
  'deployment-traffic',
  'deployment-env-keys',
]);
const DEPLOYMENT_HISTORY_COMMANDS: ReadonlySet<string> = new Set([
  'deployment-releases',
  'deployment-attempts',
  'deployment-superseded',
]);
const DEPLOYMENT_ROOT_COMMANDS: ReadonlySet<string> = new Set([
  'deployment-root-relocate',
  'deployment-retirement-state',
  'deployment-retired-manifest',
]);
const PORT_COMMANDS: ReadonlySet<string> = new Set([
  'occupant-transition',
  'ports',
  'ports-reconcile',
  'occupy',
]);
const OBSERVATION_RECOVERY_COMMANDS: ReadonlySet<string> = new Set([
  'observation-cutover-preview',
  'observation-cutover-recover',
  'observation-retired-source-preview',
  'observation-retired-source-recover',
]);
const ACTION_COMMANDS: ReadonlySet<string> = new Set([
  'audit',
  'events',
  'doctor',
  'reconcile',
  'identity-cutover-preview',
  'identity-cutover-execute',
  'start',
  'stop',
  'restart',
]);
const READ_COMMANDS: ReadonlySet<string> = new Set([
  'deployment-root',
  'exports',
  'list',
  'asset',
  'status',
  'top',
  'logs',
  'failures',
]);

// load-on-demand: one call runs one command, and each command loads its own code.
async function loadAppsCommandsForSubcommand(input: {
  readonly subcommand: string | undefined;
  readonly context: AppsCommandContext;
  readonly observationRecovery?: { catalogFile: string; stateRoot: string };
  readonly deploymentRootLocation?: DeploymentRootCommandLocation;
  readonly portStateRoot?: () => Promise<string>;
  readonly portNginx?: () => Promise<string | null>;
}) {
  const { subcommand } = input;
  if (subcommand === 'deployment-launcher') {
    const { appsDeploymentLauncherCommand } = await loadOnDemand(
      () => import('./deployment-launcher-command.ts'),
    );
    return appsDeploymentLauncherCommand();
  }
  if (subcommand === 'deployment-evidence') {
    const { appsDeploymentEvidenceCommand } = await loadOnDemand(
      () => import('./deployment-evidence-command.ts'),
    );
    return appsDeploymentEvidenceCommand();
  }
  if (subcommand === 'deployment-release') {
    const { appsDeploymentReleaseCommand } = await loadOnDemand(
      () => import('./deployment-release-command.ts'),
    );
    return appsDeploymentReleaseCommand();
  }
  if (subcommand && DEPLOYMENT_FACTS_COMMANDS.has(subcommand)) {
    const { appsDeploymentFactsCommands } = await loadOnDemand(
      () => import('./deployment-facts-commands.ts'),
    );
    return appsDeploymentFactsCommands();
  }
  if (subcommand && DEPLOYMENT_NODE_COMMANDS.has(subcommand)) {
    const { appsDeploymentNodeCommands } = await loadOnDemand(
      () => import('./deployment-node-commands.ts'),
    );
    return appsDeploymentNodeCommands();
  }
  if (subcommand && DEPLOYMENT_HISTORY_COMMANDS.has(subcommand)) {
    const { appsDeploymentHistoryCommands } = await loadOnDemand(
      () => import('./deployment-history-commands.ts'),
    );
    return appsDeploymentHistoryCommands();
  }
  if (subcommand && DEPLOYMENT_ROOT_COMMANDS.has(subcommand)) {
    const { appsDeploymentRootCommands } = await loadOnDemand(
      () => import('./deployment-root-commands.ts'),
    );
    return appsDeploymentRootCommands(input.deploymentRootLocation);
  }
  if (subcommand && PORT_COMMANDS.has(subcommand)) {
    const { appsPortCommands } = await loadOnDemand(() => import('./port-commands.ts'));
    return appsPortCommands({
      ...(input.portStateRoot ? { stateRoot: input.portStateRoot } : {}),
      ...(input.portNginx ? { effectiveNginx: input.portNginx } : {}),
    });
  }
  if (subcommand && OBSERVATION_RECOVERY_COMMANDS.has(subcommand)) {
    const { observationCutoverRecoveryCommands } = await loadOnDemand(
      () => import('../node/observation/cutover/observation-cutover-recovery-cli.ts'),
    );
    return observationCutoverRecoveryCommands(input.observationRecovery);
  }
  if (subcommand && ACTION_COMMANDS.has(subcommand)) {
    const { appsActionCommands } = await loadOnDemand(
      () => import('./action-commands.ts'),
    );
    return appsActionCommands(input.context);
  }
  if (subcommand && READ_COMMANDS.has(subcommand)) {
    const { appsReadCommands } = await loadOnDemand(() => import('./read-commands.ts'));
    return appsReadCommands(input.context);
  }
  const [
    { observationCutoverRecoveryCommands },
    { appsReadCommands },
    { appsDeploymentFactsCommands },
    { appsDeploymentEvidenceCommand },
    { appsDeploymentLauncherCommand },
    { appsDeploymentReleaseCommand },
    { appsDeploymentNodeCommands },
    { appsDeploymentHistoryCommands },
    { appsDeploymentRootCommands },
    { appsActionCommands },
    { appsPortCommands },
  ] = await Promise.all([
    loadOnDemand(
      () => import('../node/observation/cutover/observation-cutover-recovery-cli.ts'),
    ),
    loadOnDemand(() => import('./read-commands.ts')),
    loadOnDemand(() => import('./deployment-facts-commands.ts')),
    loadOnDemand(() => import('./deployment-evidence-command.ts')),
    loadOnDemand(() => import('./deployment-launcher-command.ts')),
    loadOnDemand(() => import('./deployment-release-command.ts')),
    loadOnDemand(() => import('./deployment-node-commands.ts')),
    loadOnDemand(() => import('./deployment-history-commands.ts')),
    loadOnDemand(() => import('./deployment-root-commands.ts')),
    loadOnDemand(() => import('./action-commands.ts')),
    loadOnDemand(() => import('./port-commands.ts')),
  ]);
  return [
    ...observationCutoverRecoveryCommands(input.observationRecovery),
    ...appsReadCommands(input.context),
    ...appsDeploymentFactsCommands(),
    ...appsDeploymentEvidenceCommand(),
    ...appsDeploymentLauncherCommand(),
    ...appsDeploymentReleaseCommand(),
    ...appsDeploymentNodeCommands(),
    ...appsDeploymentHistoryCommands(),
    ...appsDeploymentRootCommands(input.deploymentRootLocation),
    ...appsActionCommands(input.context),
    ...appsPortCommands({
      ...(input.portStateRoot ? { stateRoot: input.portStateRoot } : {}),
      ...(input.portNginx ? { effectiveNginx: input.portNginx } : {}),
    }),
  ];
}

// load-on-demand: a caller that brings its own operator reads neither the host nor its consoles.
export async function runHostAppsCli(input: {
  args: string[];
  observationRecovery?: { catalogFile: string; stateRoot: string };
  isTTY?: boolean;
  term?: string;
  noColor?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  write?: (value: string) => void;
  stderr?: (value: string) => void;
  operator?: ReturnType<typeof createHostAppsOperator>;
  refreshMs?: number;
  maxRefreshes?: number;
  readKey?: () => string | null;
  columns?: () => number;
  rows?: () => number;
  residentRead?: AppsResidentCall;
  readNodeActivity?: (
    options?: HostAppsReadOptions,
  ) => Promise<AppsNodeActivity | undefined>;
  controlUnits?: AppsUnitController;
  configPath?: string;
  policyDir?: string;
  peerFetcher?: AppsPeerFetcher;
  readLocalDomains?: (
    rows: readonly HostAppRow[],
    activity?: AppsNodeActivity,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  readLocalReleases?: (localNodeId: string) => Promise<readonly AppsReleaseEntry[]>;
  watchLocalReleases?: WatchLocalReleases;
  /** The state root the port commands read and write; the installed command reads its profile. */
  portStateRoot?: () => Promise<string>;
  /** The nginx configuration `ports-reconcile` reads; the installed command asks `nginx -T`. */
  portNginx?: () => Promise<string | null>;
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
      installed =
        input.operator ??
        (await (
          await loadOnDemand(() => import('../host-apps/runtime.ts'))
        ).createInstalledHostAppsOperator());
    } catch (error) {
      if (isMissing(error)) {
        const { AppError } = await loadOnDemand(() => import('stitchkit/contract'));
        throw new AppError('NODE_NOT_CONFIGURED', {
          message: 'This node has no installed apps profile.',
          status: 503,
          hint: 'Install the DevKit node surface before using apps.',
        });
      }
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
    const { withResidentReadAuthority } = await loadOnDemand(
      () => import('./resident-authority.ts'),
    );
    return withResidentReadAuthority(installed, input.residentRead);
  }
  let operatorPromise: ReturnType<typeof resolveOperator> | undefined;
  const capabilities = terminalCapabilities({
    ...(input.env !== undefined ? { env: input.env } : {}),
    term: input.term,
    noColor: input.noColor,
    ...(input.isTTY !== undefined
      ? { stdinTty: input.isTTY, stdoutTty: input.isTTY }
      : {}),
  });
  const useLiveTelemetry = input.operator === undefined;
  const readNodeActivity =
    input.readNodeActivity ??
    (useLiveTelemetry
      ? async (options?: HostAppsReadOptions) =>
          (
            await loadOnDemand(() => import('./console-telemetry.ts'))
          ).readAppsNodeActivity(input.residentRead, options)
      : undefined);
  const peerFetcher =
    input.peerFetcher ??
    (useLiveTelemetry
      ? {
          fetchSnapshot: async (alias, options) =>
            (await loadOnDemand(() => import('./console-nodes.ts')))
              .createSshPeerFetcher()
              .fetchSnapshot(alias, options),
          fetchReleases: async (alias, nodeId, options) =>
            (await loadOnDemand(() => import('./console-nodes.ts')))
              .createSshPeerFetcher()
              .fetchReleases(alias, nodeId, options),
        }
      : undefined);
  const readLocalDomains =
    input.readLocalDomains ??
    (useLiveTelemetry
      ? async (rows: readonly HostAppRow[], activity?: AppsNodeActivity) =>
          (
            await loadOnDemand(() => import('./console-domains.ts'))
          ).resolveLocalRowDomains(rows, activity)
      : undefined);
  const readLocalReleases =
    input.readLocalReleases ??
    (useLiveTelemetry
      ? async (localNodeId: string) =>
          (
            await loadOnDemand(() => import('./console-releases.ts'))
          ).readLocalReleaseEntries(localNodeId)
      : undefined);
  // load-on-demand: only the console shows releases, and every other command starts without the history.
  const watchLocalReleases =
    input.watchLocalReleases ??
    (useLiveTelemetry
      ? async (changed: () => void) =>
          (await loadOnDemand(() => import('./console-releases.ts'))).watchLocalReleases(
            changed,
          )
      : undefined);
  const context: AppsCommandContext = {
    ...input,
    write,
    interactive: capabilities.interactive,
    operator: () => (operatorPromise ??= resolveOperator()),
    ...(readNodeActivity ? { readNodeActivity } : {}),
    ...(peerFetcher ? { peerFetcher } : {}),
    ...(readLocalDomains ? { readLocalDomains } : {}),
    ...(readLocalReleases ? { readLocalReleases } : {}),
    ...(watchLocalReleases ? { watchLocalReleases } : {}),
  };
  const commands = await loadAppsCommandsForSubcommand({
    subcommand: input.args[0],
    context,
    ...(input.observationRecovery
      ? { observationRecovery: input.observationRecovery }
      : {}),
    ...(input.deploymentRootLocation
      ? { deploymentRootLocation: input.deploymentRootLocation }
      : {}),
    ...(input.portStateRoot ? { portStateRoot: input.portStateRoot } : {}),
    ...(input.portNginx ? { portNginx: input.portNginx } : {}),
  });
  const allCommandSettings: Record<
    string,
    { positionals?: string[]; aliases?: Record<string, string> }
  > = {
    exports: { positionals: ['binRoot'] },
    'deployment-root': { positionals: ['projectId', 'deploymentId', 'environment'] },
    'deployment-facts': { positionals: ['projectId', 'deploymentId', 'environment'] },
    'deployment-traffic': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-evidence': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-layout': { positionals: ['projectId', 'deploymentId', 'environment'] },
    'deployment-directories': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-env-keys': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-releases': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-attempts': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-superseded': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-release': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
    'deployment-launcher': {
      positionals: ['projectId', 'deploymentId', 'environment'],
    },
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
    logs: { aliases: { f: 'follow', n: 'lines' }, positionals: ['target'] },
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
    start: { positionals: ['target'] },
    stop: { positionals: ['target'] },
    restart: { positionals: ['target'] },
    ports: { positionals: [] },
    'ports-reconcile': { positionals: ['projects'] },
    occupy: { positionals: [] },
  };
  const loadedNames = new Set(commands.map((command) => command.name));
  const commandSettings = Object.fromEntries(
    Object.entries(allCommandSettings).filter(([name]) => loadedNames.has(name)),
  );
  await runTerminalCli({
    name: 'apps',
    title: 'DevKit',
    version: packageMetadata.version,
    argv: input.args,
    stdout: write,
    stderr,
    exit: (code) => {
      exitCode = code;
    },
    ...(loadedNames.has('list') ? { defaultCommand: 'list' } : {}),
    commandSettings,
    commands,
  });
  return exitCode;
}

if (import.meta.main)
  process.exitCode = await runHostAppsCli({ args: Bun.argv.slice(2) });
