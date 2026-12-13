import { beforeEach } from 'bun:test';
import type { CapturedCommand, StageCaptureInput } from '../../src/engine/command.ts';
import { runRelease as runReleaseOnHost } from '../../src/engine/release.ts';
import { supervisorHandoffCapture } from '../../src/engine/stages/supervisor-handoff.ts';

/*
 * A release fixture whose supervisor is a test double still declares PM2 targets in its
 * runtime manifest, so the release after it hands those targets off: `pm2 stop`, then `pm2 delete`
 * and `pm2 save`, or `pm2 start` again, from the engine. Sent to the host's PM2 they made an activation test depend on
 * a daemon it never meant to use, shared by every worker of the run and started lazily by
 * whichever command came first. This runner answers them here and keeps what was asked.
 */

/** Every handoff command the releases of the current test asked for, in order. */
export const handoffCommands: string[][] = [];

/* Per test, so an assertion reads what its own releases asked for, under any order or rerun. */
beforeEach(() => {
  handoffCommands.length = 0;
});

async function answer(input: StageCaptureInput): Promise<CapturedCommand> {
  handoffCommands.push([input.command, ...input.args]);
  return { exitCode: 0, stdout: '', stderr: '' };
}

/** `runRelease`, with the PM2 handoff answered by this module instead of the host's PM2. */
export function runRelease(
  ...args: Parameters<typeof runReleaseOnHost>
): ReturnType<typeof runReleaseOnHost> {
  return supervisorHandoffCapture.run(answer, () => runReleaseOnHost(...args));
}
