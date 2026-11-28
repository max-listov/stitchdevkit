import {
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageCaptureInput,
  type StageOperatorInput,
  type StageRun,
} from '../engine/command.ts';

/** What every systemd host operation runs on: the unit root and the two command runners. */
export interface SystemdHostRuntime {
  systemdRoot: string;
  run: StageRun;
  capture: StageCapture;
}

/** A host command the operator sees, at the filesystem root with only `PATH` from the environment. */
export function hostRun(command: string, args: string[]): StageOperatorInput {
  return {
    command,
    args,
    cwd: '/',
    env: { PATH: Bun.env.PATH },
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    output: 'operator',
  };
}

/** A host question, at the filesystem root with only `PATH` from the environment. */
export function hostCapture(command: string, args: string[]): StageCaptureInput {
  return {
    command,
    args,
    cwd: '/',
    env: { PATH: Bun.env.PATH },
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  };
}
