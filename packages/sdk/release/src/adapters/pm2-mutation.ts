import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import type { StopExitPolicy } from '../contract/stop-exit-policy.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import type {
  ProcessActivationProgress,
  ProcessStopEvidence,
} from '../process/process-activation-stop.ts';
import type { ProcessPredecessorStopTimeout } from '../process/process-activation-stop-timeout.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
} from '../process/process-binding.ts';
import {
  type ProcessDependency,
  processStopWaves,
} from '../process/process-stop-order.ts';
import { assertRuntimeGeneration, generationEnvironment } from '../runtime/generation.ts';
import { readRuntimeGeneration } from '../runtime/generation-read.ts';
import { pm2CliEnvironment } from '../supervisor/pm2-home.ts';
import type { Pm2MaintenanceQuiescence } from '../supervisor/pm2-maintenance-quiescence-contract.ts';
import type {
  Pm2PredecessorReplacementProbe,
  Pm2PredecessorReplacementRequest,
} from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { protectPm2PrivateState } from '../supervisor/pm2-private-state.ts';
import { pm2Launch } from './pm2-launch.ts';
import { PM2_LOG_WRITER_CONFIGURATION } from './pm2-log-writer.ts';
import { assertPm2IdentityReady, assertRetainedIdentity } from './pm2-os-identity.ts';
import { assertPm2PredecessorStopTimeoutsUnchanged } from './pm2-predecessor-stop-timeout.ts';
import { assertPm2PredecessorReplacementReleased } from './pm2-replacement-probe.ts';
import { pm2RestartPolicy } from './pm2-restart-policy.ts';
import { pm2ProcessEnvironment } from './pm2-runtime-environment.ts';
import { stopPm2Waves } from './pm2-stop.ts';
import type { Pm2StopRow } from './pm2-stop-instance.ts';

type Pm2StopProcess = ProcessDependency & {
  stopExitPolicy?: StopExitPolicy;
  wireServices?: readonly unknown[];
};

export function requiresPm2StopBarrier(
  processes: readonly Pm2StopProcess[],
  policies: Readonly<Record<string, ProcessStopEvidence['policy']>> | undefined,
) {
  return (
    processes.some(
      (process) =>
        (process.dependsOn?.length ?? 0) > 0 ||
        process.stopExitPolicy !== undefined ||
        (process.wireServices?.length ?? 0) > 0,
    ) || Object.keys(policies ?? {}).length > 0
  );
}

function alreadyStoppedNames(
  stale: readonly string[],
  stopProcesses: readonly Pm2StopProcess[],
  expectedInstances: Readonly<Record<string, Pm2StopRow>> | undefined,
  stopPolicies: Readonly<Record<string, ProcessStopEvidence['policy']>> | undefined,
): Set<string> {
  const withStopExitPolicy = new Set(
    stopProcesses
      .filter((process) => process.stopExitPolicy !== undefined)
      .map((process) => process.name),
  );
  return new Set(
    stale.filter(
      (name) =>
        !stopPolicies?.[name] &&
        !withStopExitPolicy.has(name) &&
        expectedInstances?.[name]?.pid === 0 &&
        expectedInstances?.[name]?.pm2_env.status === 'stopped',
    ),
  );
}

export async function mutateProcesses(input: {
  context: ReleaseProcessContext;
  bindings: Record<string, ReleaseProcessBinding>;
  actions: Record<string, ReleaseProcessAction>;
  registeredNames: Set<string>;
  /** The private file the operation read; every process this mutation starts receives it. */
  privateEnvironment: PrivateRuntimeEnvironment;
  activationEnvironment?: Readonly<Record<string, string>>;
  stopProcesses?: readonly Pm2StopProcess[];
  stopEvidence?: ProcessStopEvidence[];
  expectedInstances?: Readonly<Record<string, Pm2StopRow>>;
  stopPolicies?: Readonly<Record<string, ProcessStopEvidence['policy']>>;
  maintenanceQuiescence?: Pm2MaintenanceQuiescence;
  stopTimeoutInstances?: Readonly<Record<string, Pm2StopRow>>;
  stopTimeoutEvidence?: ProcessPredecessorStopTimeout[];
  predecessorReplacements?: Readonly<Record<string, Pm2PredecessorReplacementRequest>>;
  replacementProbe?: Pm2PredecessorReplacementProbe;
  checkpoint?: () => Promise<void>;
  /** The processes return to the generation that served; see `assertRetainedIdentity`. */
  restoresPredecessor?: boolean;
  beforeCandidateStart?: (names: readonly string[]) => Promise<void>;
  beforeStop?: (name: string) => Promise<void>;
  progress?: ProcessActivationProgress;
  onOperation?: (id: 'delete' | 'start-reload', durationMs: number) => void;
  onPredecessorStop?: () => void;
}): Promise<Pick<Record<'delete' | 'start-reload', number>, 'delete' | 'start-reload'>> {
  const stopProcesses = input.stopProcesses ?? getReleaseProcesses(input.context.project);
  const mutation = planPm2Mutation(input.actions, input.registeredNames, stopProcesses);
  const { reconcile, reload, stale } = mutation;
  const environment = { ...pm2CliEnvironment(), ...input.activationEnvironment };
  /* PM2 keeps every started app's environment in its daemon and its dump: close them first. */
  if (reconcile.length + reload.length > 0) await protectPm2PrivateState(environment);
  const apps = [];
  for (const name of [...reconcile, ...reload]) {
    const binding = input.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);

    const generation = binding.runtimeGeneration
      ? assertRuntimeGeneration(
          binding.runtimeGeneration,
          name,
          binding,
          input.context.stateRoot,
        )
      : await readRuntimeGeneration(input.context, name, binding);
    const allowsPriorPrefix =
      input.restoresPredecessor === true ||
      input.context.activation?.purpose === 'rollback' ||
      input.context.activation?.purpose === 'recovery';
    const processEnvironment = pm2ProcessEnvironment({
      privateEnvironment: input.privateEnvironment,
      generationEnvironment: generationEnvironment(
        input.context,
        name,
        {
          ...binding,
          runtimeGeneration: generation,
        },
        allowsPriorPrefix ? { allowPriorReleasePrefix: true } : undefined,
      ),
      activationEnvironment: input.activationEnvironment,
    });
    const launch = pm2Launch(generation.boot);
    assertRetainedIdentity({
      name,
      required: input.context.project.processes.find((entry) => entry.name === name)
        ?.osIdentity,
      retained: generation.process.osIdentity,
      restoresPredecessor:
        input.restoresPredecessor === true ||
        input.context.activation?.purpose === 'recovery',
    });
    await assertPm2IdentityReady(generation);
    apps.push({
      ...PM2_LOG_WRITER_CONFIGURATION,
      name,
      ...(generation.process.osIdentity
        ? {
            uid: generation.process.osIdentity.uid,
            gid: generation.process.osIdentity.gid,
          }
        : {}),
      script: launch.script,
      args: launch.args,
      interpreter: launch.interpreter,
      ...(launch.interpreterArgs.length > 0
        ? { interpreter_args: launch.interpreterArgs }
        : {}),
      cwd: generation.boot.cwd,
      ...(generation.process.stopTimeoutMs === undefined
        ? {}
        : { kill_timeout: generation.process.stopTimeoutMs }),
      ...pm2RestartPolicy(generation.process.restart),
      out_file: path.join(input.context.stateRoot, generation.process.logs.out),
      error_file: path.join(input.context.stateRoot, generation.process.logs.error),
      log_file: path.join(input.context.stateRoot, generation.process.logs.combined),
      env: processEnvironment,
    });
  }
  await mkdir(path.join(input.context.stateRoot, 'runtime'), { recursive: true });
  const directory = await mkdtemp(
    path.join(input.context.stateRoot, 'runtime', 'pm2-activation-'),
  );
  const ecosystemFile = path.join(directory, 'ecosystem.json');
  try {
    await writeFileAtomic(ecosystemFile, JSON.stringify({ apps }), { mode: 0o600 });
    const checkStopTimeouts = async (names: readonly string[]) => {
      const rows = Object.fromEntries(
        Object.entries(input.stopTimeoutInstances ?? {}).filter(([name]) =>
          names.includes(name),
        ),
      );
      await assertPm2PredecessorStopTimeoutsUnchanged({
        context: input.context,
        rows,
        evidence: input.stopTimeoutEvidence ?? [],
      });
    };
    await checkStopTimeouts([...stale, ...reload]);
    const deleteStartedAt = Date.now();
    /* The CLI carries what PM2 needs and the activation's own; each app's environment is its ecosystem `env`. */
    try {
      if (stale.length > 0) {
        if (
          requiresPm2StopBarrier(stopProcesses, input.stopPolicies) ||
          Object.keys(input.maintenanceQuiescence?.entries ?? {}).length > 0 ||
          stale.some((name) => input.stopTimeoutInstances?.[name] !== undefined) ||
          Object.keys(input.predecessorReplacements ?? {}).length
        ) {
          await stopPm2Waves({
            context: input.context,
            maintenanceQuiescence: input.maintenanceQuiescence,
            waves: mutation.stopWaves,
            environment,
            evidence: input.stopEvidence ?? [],
            expectedInstances: input.expectedInstances,
            policies: input.stopPolicies,
            replacements: input.predecessorReplacements,
            replacementProbe: input.replacementProbe,
            checkpoint: input.checkpoint,
            beforeStop: async (name) => {
              await checkStopTimeouts([name]);
              await input.beforeStop?.(name);
            },
            recheckBeforeStop: input.beforeStop !== undefined,
            alreadyStopped: alreadyStoppedNames(
              stale,
              stopProcesses,
              input.expectedInstances,
              input.stopPolicies,
            ),
            onStopIssued: () => {
              input.onPredecessorStop?.();
              if (input.progress) input.progress.predecessorStop = 'attempted';
            },
          });
        } else {
          input.onPredecessorStop?.();
          if (input.progress) input.progress.predecessorStop = 'attempted';
          for (const name of stale)
            input.stopEvidence?.push({
              name,
              wave: 0,
              pid: input.expectedInstances?.[name]?.pid || null,
              startedAt: new Date().toISOString(),
              completedAt: null,
              exitCode: null,
              signal: null,
              status: 'unverified',
              commandIssued: true,
              observedStopped: null,
            });
          await runStageCommand({
            command: 'pm2',
            args: ['delete', ...stale],
            cwd: input.context.releaseRoot,
            env: environment,
            envPolicy: 'captured',
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          });
        }
      }
    } finally {
      input.onOperation?.('delete', Date.now() - deleteStartedAt);
    }
    const deleteDurationMs = Date.now() - deleteStartedAt;
    const startReloadStartedAt = Date.now();
    try {
      const replacements = input.stopEvidence?.filter((stop) => stop.replacement) ?? [];
      for (const stop of replacements) {
        if (!stop.replacement || !input.replacementProbe)
          throw new Error('Replacement evidence unavailable');
        await assertPm2PredecessorReplacementReleased({
          context: input.context,
          evidence: stop.replacement,
          probe: input.replacementProbe,
        });
      }
      if (reconcile.length > 0) await input.beforeCandidateStart?.(reconcile);
      if (input.progress && (reconcile.length > 0 || reload.length > 0))
        input.progress.candidateStart = 'attempted';
      await input.checkpoint?.();
      if (reconcile.length > 0) {
        await runStageCommand({
          command: 'pm2',
          args: ['start', ecosystemFile, '--only', reconcile.join(','), '--update-env'],
          cwd: input.context.releaseRoot,
          env: environment,
          envPolicy: 'captured',
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
      }
      if (reload.length > 0) {
        await checkStopTimeouts(reload);
        await input.beforeCandidateStart?.(reload);
        await runStageCommand({
          command: 'pm2',
          args: ['reload', ecosystemFile, '--only', reload.join(','), '--update-env'],
          cwd: input.context.releaseRoot,
          env: environment,
          envPolicy: 'captured',
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
      }
    } finally {
      input.onOperation?.('start-reload', Date.now() - startReloadStartedAt);
    }
    return {
      delete: deleteDurationMs,
      'start-reload': Date.now() - startReloadStartedAt,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function planPm2Mutation(
  actions: Record<string, ReleaseProcessAction>,
  registeredNames: Set<string>,
  processes: readonly Pm2StopProcess[] = Object.keys(actions).map((name) => ({
    name,
  })),
): {
  reconcile: string[];
  reload: string[];
  stale: string[];
  stopWaves: string[][];
  save: boolean;
} {
  const wire = new Set(
    processes
      .filter((process) => process.wireServices?.length)
      .map((process) => process.name),
  );
  const reconcile = Object.entries(actions)
    .filter(
      ([name, action]) =>
        action === 'reconcile' || (action === 'reload' && wire.has(name)),
    )
    .map(([name]) => name)
    .sort();
  const reload = Object.entries(actions)
    .filter(([name, action]) => action === 'reload' && !wire.has(name))
    .map(([name]) => name)
    .sort();
  const stale = reconcile.filter((name) => registeredNames.has(name));
  const stopWaves = processStopWaves(processes, new Set(stale), registeredNames);
  return {
    reconcile,
    reload,
    stale,
    stopWaves,
    save: reconcile.length > 0 || reload.length > 0,
  };
}
