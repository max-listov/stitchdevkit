import type { StageCapture } from '../engine/command.ts';
import { encodeSystemdAbsolutePath } from '../supervisor/systemd-unit-values.ts';
import { hostCapture } from './systemd-host-runtime.ts';

/**
 * What systemd hands a process from an environment file, asked of systemd itself.
 *
 * A unit of this engine loads the deployment's private file by `EnvironmentFile=`, and systemd
 * reads that file by its own grammar: a backslash in a bare value is an escape, a `#` after a
 * value is part of it, `\n` in double quotes stays two characters, and `export NAME=` is not an
 * assignment. The application's grammar (`stitchkit/env/file`) reads each of those otherwise, so a
 * file both accept can still give the process one value and the application's reader another.
 * Rather than a second copy of systemd's grammar, the reading is taken from systemd: a transient
 * unit with the file as its only `EnvironmentFile=` runs `env -0` as a dynamic user without a
 * network, and its output is the environment systemd built. The values stay in this process; a
 * refusal names variables, never values.
 */
export async function readEnvironmentFileAsSystemd(
  capture: StageCapture,
  file: string,
): Promise<Record<string, string>> {
  const question = hostCapture('systemd-run', [
    '--quiet',
    '--collect',
    '--wait',
    '--pipe',
    `--property=EnvironmentFile=${encodeSystemdAbsolutePath(file, 'EnvironmentFile')}`,
    '--property=DynamicUser=yes',
    '--property=PrivateNetwork=yes',
    '/usr/bin/env',
    '-0',
  ]);
  const answer = await capture({
    ...question,
    output: { capture: { ...question.output.capture, trim: false }, exit: 'judge' },
  });
  if (answer.exitCode !== 0)
    throw new Error(
      `environment-file-unread-by-systemd: systemd did not start a process with ${file} as its EnvironmentFile= (systemd-run exited ${answer.exitCode}${answer.stderr.trim() ? `: ${answer.stderr.trim().split('\n')[0]}` : ''})`,
    );
  const environment: Record<string, string> = {};
  for (const entry of answer.stdout.split('\0')) {
    const separator = entry.indexOf('=');
    if (separator > 0)
      environment[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return environment;
}
