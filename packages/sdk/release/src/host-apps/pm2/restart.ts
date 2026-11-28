import { STAGE_OUTPUT_MAX_BYTES, type StageCapture } from '../../engine/command.ts';
import type { HostAppsControlInvocation } from '../control-options.ts';
import { type HostAppsSleep, waitForHostAppsRead } from '../read-options.ts';
import type { HostAppsPm2ControlResult } from './contract.ts';
import { pm2CommandEnvironment } from './inventory.ts';
import { type Pm2HostProcess, samePm2HostInstance } from './process.ts';
import { canControlPm2Process, pm2ProcessScope, samePm2ProcessScope } from './scope.ts';

/** How often a restarted process is looked at again while waiting for it to come back online. */
const RESTART_POLL_MS = 250;

/** Selection owners fence authority before invoking this one manager execution path. */
export async function restartObservedPm2Process(input: {
  command: string;
  capture: StageCapture;
  selected: Pm2HostProcess;
  control: HostAppsControlInvocation;
  readCandidate: () => Promise<Pm2HostProcess | null>;
  sleep?: HostAppsSleep;
}): Promise<HostAppsPm2ControlResult> {
  const { selected, control } = input;
  const sleep = input.sleep ?? waitForHostAppsRead;
  control.signal.throwIfAborted();
  if (!canControlPm2Process(selected)) return { status: 'unsupported-contract' };
  const scope = pm2ProcessScope(selected);
  control.accepted = true;
  const result = await input.capture({
    command: input.command,
    args: ['restart', String(selected.pm_id)],
    cwd: '/',
    signal: control.signal,
    timeoutMs: control.timeoutMs,
    ...pm2CommandEnvironment(input.command, scope),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (result.exitCode !== 0) return { status: 'failed' };
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const current = await input.readCandidate();
    if (
      current &&
      samePm2ProcessScope(selected, current) &&
      current.name === selected.name &&
      current.pm_id === selected.pm_id &&
      current.pm2_env.status === 'online' &&
      !samePm2HostInstance(selected, current)
    )
      return { status: 'restarted' };
    await sleep(RESTART_POLL_MS, control.signal);
    control.signal.throwIfAborted();
  }
  return { status: 'not-ready', reason: 'readiness-timeout' };
}
