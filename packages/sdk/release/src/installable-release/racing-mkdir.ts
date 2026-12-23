import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { currentProcessEnvironment } from '../../../src/command.ts';

/*
 * The `mkdir` of uutils (coreutils of Ubuntu 26.04) looks whether the folder is there, makes it, and
 * calls it a success when the folder appeared in between: two runs are both told they made it. An
 * installer that takes such a folder for its lock is let through twice, but only now and then, so a
 * proof on the real program passes by luck. This one always loses the race.
 */
const RACING_MKDIR = `#!/bin/bash
for argument in "$@"; do
  case "$argument" in -p|--parents) exec /bin/mkdir "$@" ;; esac
done
target="\${!#}"
if [ -e "$target" ]; then exec /bin/mkdir "$@"; fi
sleep 0.3
if /bin/mkdir "$@" 2>/dev/null || [ -d "$target" ]; then exit 0; fi
exec /bin/mkdir "$@"
`;

/** The environment with that `mkdir` first on the PATH; `programs` is the folder it is written to. */
export async function environmentWithRacingMkdir(
  programs: string,
  environment: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  await mkdir(programs, { recursive: true });
  await writeFileAtomic(path.join(programs, 'mkdir'), RACING_MKDIR, { mode: 0o755 });
  const ambient = environment.PATH ?? currentProcessEnvironment().PATH ?? '/usr/bin:/bin';
  return { PATH: `${programs}:${ambient}` };
}
