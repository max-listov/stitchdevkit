import { runStageCommand, type StageCapture, type StageRun } from '../engine/command.ts';
import {
  isLaunchdBootstrapTransitionRace,
  launchctlCapture,
  launchctlRun,
  waitUntilLaunchdReleased,
} from '../supervisor/launchctl-stage.ts';
import {
  type LaunchdServiceState,
  parseLaunchdServiceState,
} from '../supervisor/launchd-service-state.ts';

export const RUNTIME_OWNER_LAUNCHD_LABEL = 'com.stitchdevkit.runtime-owner';

type LaunchdActivation = {
  status: 'active';
  manager: 'launchd';
  executable: string;
  bundleExecutable?: string | null;
  generation: string;
  pid: number;
  bootstrap: 'initial' | 'retried-transition-race';
  bootstrapAttempts: 1 | 2;
};

export type LaunchdController = {
  run: StageRun;
  capture: StageCapture;
  sleep?(milliseconds: number): Promise<void>;
};

/** Read-only generation proof, using the same service parser as activation. */
export async function readRuntimeOwnerLaunchAgent(input: {
  uid: number;
  controller?: Pick<LaunchdController, 'capture'>;
  signal?: AbortSignal;
}): Promise<{
  state: string | null;
  program: string | null;
  pid: number | null;
  arguments: string[];
}> {
  const observed = await (input.controller?.capture ?? runStageCommand)(
    launchctlCapture(
      ['print', `gui/${input.uid}/${RUNTIME_OWNER_LAUNCHD_LABEL}`],
      undefined,
      input.signal,
    ),
  );
  if (observed.exitCode !== 0) throw new Error('runtime-owner-launchd-read-failed');
  const {
    state,
    program,
    pid,
    arguments: args,
  } = parseLaunchdServiceState(observed.stdout);
  return { state, program, pid, arguments: args };
}

/** Replace and prove the user-domain runtime owner job as one idempotent transaction. */
export async function activateRuntimeOwnerLaunchAgent(input: {
  plist: string;
  executable: string;
  bundleExecutable?: string | null;
  generation: string;
  uid: number;
  controller?: LaunchdController;
}): Promise<LaunchdActivation> {
  const controller = input.controller ?? {
    run: runStageCommand,
    capture: runStageCommand,
  };
  const domain = `gui/${input.uid}`;
  const service = `${domain}/${RUNTIME_OWNER_LAUNCHD_LABEL}`;
  const previous = await controller.capture(launchctlCapture(['print', service]));
  const previousWasLoaded = previous.exitCode === 0;
  let released = !previousWasLoaded;
  if (previous.exitCode === 0) {
    await controller.run(launchctlRun(['bootout', service]));
    released = await waitUntilLaunchdReleased(controller, service);
    if (!released)
      throw new Error(
        'runtime-owner-launchd-activation-failed: label remained loaded after bootout',
      );
  }
  let bootstrap = await controller.capture(
    launchctlCapture(['bootstrap', domain, input.plist]),
  );
  let bootstrapAttempts: 1 | 2 = 1;
  if (isLaunchdBootstrapTransitionRace(previousWasLoaded, released, bootstrap)) {
    await (controller.sleep ?? Bun.sleep)(100);
    bootstrap = await controller.capture(
      launchctlCapture(['bootstrap', domain, input.plist]),
    );
    bootstrapAttempts = 2;
  }
  if (bootstrap.exitCode !== 0)
    throw new Error(
      `runtime-owner-launchd-bootstrap-failed: attempts=${bootstrapAttempts} exit=${bootstrap.exitCode} ` +
        `${bootstrap.stderr.trim() || bootstrap.stdout.trim() || 'no diagnostic'}`,
    );
  await controller.run(launchctlRun(['kickstart', '-k', service]));

  let last: LaunchdServiceState = {
    state: null,
    jobState: null,
    lastExitCode: null,
    properties: null,
    program: null,
    workingDirectory: null,
    pid: null,
    plist: null,
    arguments: [],
  };
  const expectedProgram = input.bundleExecutable ?? input.executable;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const observed = await controller.capture(launchctlCapture(['print', service]));
    if (observed.exitCode === 0) {
      last = parseLaunchdServiceState(observed.stdout);
      const matchesExecutable = input.bundleExecutable
        ? last.program === input.bundleExecutable &&
          last.arguments[0] === input.bundleExecutable &&
          last.arguments[1] === input.executable
        : last.program === input.executable;
      if (last.state === 'running' && matchesExecutable && last.pid !== null) {
        return {
          status: 'active',
          manager: 'launchd',
          executable: input.executable,
          ...(input.bundleExecutable ? { bundleExecutable: input.bundleExecutable } : {}),
          generation: input.generation,
          pid: last.pid,
          bootstrap: bootstrapAttempts === 1 ? 'initial' : 'retried-transition-race',
          bootstrapAttempts,
        };
      }
    }
    if (attempt < 99) await (controller.sleep ?? Bun.sleep)(50);
  }
  throw new Error(
    `runtime-owner-launchd-activation-failed: expected running ${expectedProgram}` +
      `${input.bundleExecutable ? ` (${input.executable})` : ''}, ` +
      `observed state=${last.state ?? 'unavailable'} program=${last.program ?? 'unavailable'} ` +
      `pid=${last.pid ?? 'unavailable'}`,
  );
}
