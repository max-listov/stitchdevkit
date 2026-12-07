#!/usr/bin/env -S bun --no-env-file
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadOnDemand } from '../../../../src/load-on-demand.ts';
import { preparePublicationRead } from '../../publication/runs-head.ts';
import { NodeCliUsageError } from '../release/cli-arguments.ts';
import {
  answerNodeCommand,
  flushNodeProcessStreams,
  type NodeCommandOutput,
  runNodeCommandMain,
} from './answer.ts';
import { installCompleteNodeCliOutput } from './cli-output.ts';
import {
  INTERNAL_NODE_MULTICALL_COMMAND,
  isNodeMulticallCommand,
  NODE_WORKLOAD_GUARD_COMMAND,
  type NodeMulticallCommand,
} from './multicall-commands.ts';

type NodeCommandRunner = (args: string[], output?: NodeCommandOutput) => Promise<unknown>;

/*
 * Each command loads its own module when it is the one invoked.
 *
 * Every command of the node is one executable, and it used to import all of
 * them before choosing one: measured on a development node, 2026-09-29, the
 * bare start of `publication-runs-read` cost 0.35 s of CPU whatever it was
 * asked — `--help` included — and a consumer polling it every fifteen seconds on
 * four nodes spent 3 % of a core on answers of 128 bytes. The graph a command
 * needs is its own; the other commands are paid by nobody now.
 */

const RUNNERS: Readonly<Record<NodeMulticallCommand, NodeCommandRunner>> = {
  devkit: async (args) =>
    (await loadOnDemand(() => import('../../devkit-cli.ts'))).runDevkitCli({ args }),
  'devkit-dev': async (args, output) => {
    const [{ runDevkitDev }, { DevStandRunnerRefusal }] = await Promise.all([
      loadOnDemand(() => import('../../dev-stand/bin.ts')),
      loadOnDemand(() => import('../../dev-stand/contract.ts')),
    ]);
    try {
      return await runDevkitDev({
        cwd: process.cwd(),
        args,
        hostSurface: true,
        ...(output?.write ? { write: (line) => output.write?.(`${line}\n`) } : {}),
      });
    } catch (error) {
      if (!(error instanceof DevStandRunnerRefusal)) throw error;
      (output?.writeError ?? ((text) => process.stderr.write(text)))(
        `error: ${error.message}\n`,
      );
      return 1;
    }
  },
  'node-workload-run': async (args) =>
    (
      await loadOnDemand(() => import('../../run/workload/launch-cli.ts'))
    ).runNodeWorkloadLaunch(args),
  apps: async (args) =>
    (await loadOnDemand(() => import('../../apps/cli.ts'))).runHostAppsCli({ args }),
  'event-capture': async (args) =>
    (
      await loadOnDemand(() => import('../../host-apps/event-capture-cli.ts'))
    ).runHostAppsEventCaptureCli({
      args,
      env: Bun.env,
    }),
  'node-release-runs-read': async (args) =>
    (
      await loadOnDemand(() => import('../release/runs-read-cli.ts'))
    ).runNodeReleaseRunsRead({ args }),
  'node-maintenance-receipt-read': async (args) =>
    (
      await loadOnDemand(() => import('../read/maintenance-receipt-read-cli.ts'))
    ).runNodeMaintenanceReceiptRead({
      args,
    }),
  'node-release-log-follow': async (args) =>
    (
      await loadOnDemand(() => import('../release/log-follow-cli.ts'))
    ).runNodeReleaseLogFollow({ args }),
  'node-locator-read': async (args) =>
    (await loadOnDemand(() => import('../read/locator-read-cli.ts'))).runNodeLocatorRead({
      args,
    }),
  'node-observation-sources-read': async (args) =>
    (
      await loadOnDemand(() => import('../observation/sources-read-cli.ts'))
    ).runNodeObservationSourcesRead({
      args,
    }),
  'node-abandoned-runs': async (args) =>
    (
      await loadOnDemand(() => import('../release/abandoned-runs-cli.ts'))
    ).runNodeAbandonedRuns({
      args,
    }),
  'node-epoch': async (args) =>
    (await loadOnDemand(() => import('../../epochs/node-cli.ts'))).runNodeEpoch({ args }),
  'node-release-gc-status': async (args) =>
    (
      await loadOnDemand(() => import('../release/gc-status-cli.ts'))
    ).runNodeReleaseGcStatus({ args }),
  'node-log-rotate': async (args) =>
    (await loadOnDemand(() => import('../release/log-rotate-cli.ts'))).runNodeLogRotate({
      args,
    }),
  'node-dev-stand': async (args) =>
    (await loadOnDemand(() => import('../dev-stands/cli.ts'))).runNodeDevStandCli(args),
  'node-policy': async (args) =>
    (await loadOnDemand(() => import('../policy/cli.ts'))).runNodePolicyCli({ args }),
  'node-stand-pauses-read': async (args) =>
    (
      await loadOnDemand(() => import('../memory/stand-pauses-read-cli.ts'))
    ).runNodeStandPausesRead({ args }),
  'node-wire-service-status': async (args) =>
    (
      await loadOnDemand(() => import('../service/wire-service-status-cli.ts'))
    ).runNodeWireServiceStatus({ args }),
  'node-service-withdraw': async (args) =>
    (
      await loadOnDemand(() => import('../service/withdraw-cli.ts'))
    ).runNodeServiceWithdraw({ args }),
  'node-service-declare': async (args) =>
    (await loadOnDemand(() => import('../service/declare-cli.ts'))).runNodeServiceDeclare(
      { args },
    ),
  'node-surface-update': async (args) =>
    (
      await loadOnDemand(() => import('../update/surface-update-cli.ts'))
    ).runNodeSurfaceUpdate({
      args,
    }),
  'node-unit-declare': async (args) =>
    (await loadOnDemand(() => import('../unit-declare-cli.ts'))).runNodeUnitDeclare({
      args,
    }),
  'publication-observe': async (args) =>
    (
      await loadOnDemand(() => import('../../publication/observe-cli.ts'))
    ).runPublicationObserve({ args }),
  'publication-candidate': async (args) =>
    (
      await loadOnDemand(() => import('../../publication/candidate-cli.ts'))
    ).runPublicationCandidate({ args }),
  'publication-runs-read': async (args) => {
    const prepared = await preparePublicationRead({ args });
    if (prepared.head !== null) {
      console.log(prepared.head);
      return 0;
    }
    return (
      await loadOnDemand(() => import('../../publication/runs-read-cli.ts'))
    ).runPublicationRunsRead({ args, prepared });
  },
  'deployment-retire': async (args) =>
    (
      await loadOnDemand(() => import('../../deployment/retire-cli.ts'))
    ).runDeploymentRetireCli({
      args,
    }),
  'observation-journal-reseal': async (args) =>
    (
      await loadOnDemand(() => import('../observation/journal-reseal-cli.ts'))
    ).runObservationJournalResealCli({ args }),
  'deployment-register': async (args) =>
    (
      await loadOnDemand(() => import('../../deployment/register-cli.ts'))
    ).runDeploymentRegister({ args }),
  'node-read-service': async (args) => {
    if (args.length === 2 && args[0] === '--check-catalog' && args[1]) {
      await (
        await loadOnDemand(() => import('../native-process-proof.ts'))
      ).assertNodeNativeProcessProof();
      await (
        await loadOnDemand(() => import('../../host-apps/catalog.ts'))
      ).readHostAppsCatalog(args[1]);
      return 0;
    }
    if (args.length !== 0)
      throw new NodeCliUsageError(
        args[0] === '--help' || args[0] === '-h'
          ? args[0]
          : args[0] === '--check-catalog'
            ? '--check-catalog takes one catalog file'
            : `Unsupported option: ${args[0] ?? '<missing>'}`,
        { '--check-catalog': 'string' },
        args.length === 1 && (args[0] === '--help' || args[0] === '-h'),
      );
    return (
      await loadOnDemand(() => import('../resident/node-read-run.ts'))
    ).runResidentNodeReadService();
  },
};

export async function runNodeMulticall(input: {
  command: string;
  args: string[];
  write?: (text: string) => void;
  writeError?: (text: string) => void;
}): Promise<number> {
  const run = isNodeMulticallCommand(input.command) ? RUNNERS[input.command] : undefined;
  if (!run) {
    (input.writeError ?? ((text) => process.stderr.write(text)))(
      `unknown node command: ${input.command}\n`,
    );
    return 2;
  }
  return answerNodeCommand(input.command, () => run(input.args, input), input);
}

if (import.meta.main) {
  const output = installCompleteNodeCliOutput();
  /*
   * A compiled Bun executable currently normalizes `Bun.argv[0]` to `bun`.
   * The kernel command line preserves the symlink the operator actually ran;
   * `process.argv0` is the portable fallback on nodes without procfs.
   */
  const kernelArgv =
    process.platform === 'linux'
      ? readFileSync('/proc/self/cmdline').toString('utf8').split('\0').filter(Boolean)
      : null;
  const invokedAs = path.basename(kernelArgv?.[0] || process.argv0 || process.execPath);
  const bunArgs = Bun.argv.slice(1);
  const args = kernelArgv
    ? kernelArgv.slice(1)
    : bunArgs[0]?.includes('$bunfs') ||
        path.basename(bunArgs[0] ?? '') === 'stitchdevkit-node'
      ? bunArgs.slice(1)
      : bunArgs;
  /**
   * Node update entrypoints may abandon an unresolved promise on deadline or signal grace; exit
   * explicitly once streams flush so leftover handles neither pin the process nor hold locks.
   * Resident services (`node-read-service`) and debug throws (`completed === false`) are untouched.
   */
  const FORCE_EXIT_COMMANDS = new Set(['devkit', 'node-surface-update']);
  let completed = false;
  try {
    await runNodeCommandMain(invokedAs, async () => {
      if (invokedAs === INTERNAL_NODE_MULTICALL_COMMAND) {
        await (
          await loadOnDemand(() => import('../../run/project/project-runner.ts'))
        ).runProjectRunChild(args[0]);
        return 0;
      }
      if (invokedAs === NODE_WORKLOAD_GUARD_COMMAND)
        return (
          await loadOnDemand(() => import('../../run/workload/guard-cli.ts'))
        ).runNodeWorkloadGuard(args);
      return runNodeMulticall({ command: invokedAs, args });
    });
    completed = true;
  } finally {
    await output.flush();
  }
  if (completed && FORCE_EXIT_COMMANDS.has(invokedAs)) {
    await flushNodeProcessStreams();
    process.exit(process.exitCode ?? 0);
  }
}
