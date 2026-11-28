import { writeFile } from 'node:fs/promises';
import { observeProcessInstance } from 'stitchkit/process';

/**
 * Writes beside a PID file the record a start through the stand writes: which process held the
 * number then. A role is `running` only against that record, so a test that stands a living
 * process in for a started role writes both.
 */
export async function recordPidfileInstance(pidFile: string, pid: number): Promise<void> {
  const observed = await observeProcessInstance(pid);
  if (observed.state !== 'observed')
    throw new Error(`process ${pid} has no observable instance`, {
      cause: observed.cause,
    });
  await writeFile(
    `${pidFile}.instance.json`,
    `${JSON.stringify({ pid, instance: observed.instance })}\n`,
  );
}

/** A PID file and its record, for a process a test started itself. */
export async function writeRecordedPidfile(pidFile: string, pid: number): Promise<void> {
  await writeFile(pidFile, `${pid}\n`);
  await recordPidfileInstance(pidFile, pid);
}
