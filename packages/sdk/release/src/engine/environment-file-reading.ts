import path from 'node:path';
import { EnvError } from 'stitchkit/env';
import { readEnvFile } from 'stitchkit/env/file';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';

/**
 * The private file's grammar is the application's: `readEnvFile` of `stitchkit/env/file`, which
 * accepts only lines that Bun, Node and `dotenv` read alike and refuses every other line by its
 * number. DevKit reads the file the way the application that loads it will, so a line the
 * application would refuse at its start is refused before the release switches to it.
 *
 * A refusal names the file and the line, never the line's text: the text may be a secret.
 */
function refusalOf(error: unknown, label: string): Error {
  if (!(error instanceof EnvError))
    return error instanceof Error ? error : new Error(String(error));
  const issue = error.issues[0];
  const message = issue?.message ?? 'cannot be read';
  if (issue?.reason === 'file-invalid')
    return new Error(`environment-content-syntax-error: ${label} ${message}`, {
      cause: error,
    });
  if (issue?.reason === 'file-missing')
    return new Error(`environment-file-missing: ${label} ${message}`, { cause: error });
  if (message === 'is not valid UTF-8')
    return new Error(`environment-content-invalid-encoding: ${label} ${message}`, {
      cause: error,
    });
  if (message.startsWith('is larger than'))
    return new Error(`environment-content-too-large: ${label} ${message}`, {
      cause: error,
    });
  return new Error(`environment-file-unreadable: ${label} ${message}`, { cause: error });
}

/**
 * The assignments of an environment file on disk, by the application's grammar. A value holding
 * a NUL byte is refused besides, by its name: no process environment can carry one.
 */
export function readEnvironmentFile(
  file: string,
  label: string = file,
): Record<string, string> {
  let values: Record<string, string>;
  try {
    values = { ...readEnvFile({ path: path.resolve(file), required: true }) };
  } catch (error) {
    throw refusalOf(error, label);
  }
  const carriesNul = Object.keys(values).filter((name) => values[name]?.includes('\0'));
  if (carriesNul.length > 0)
    throw new Error(
      `environment-content-invalid-encoding: ${label} contains NUL byte in ${carriesNul.join(', ')}`,
    );
  return values;
}

/**
 * The assignments of environment text that is not a file yet: a payload an install carries, a
 * document on stdin. `stitchkit/env/file` reads a file and nothing else, so the bytes are written
 * `0600` into a run scratch directory (`0700`, swept if this process dies) and read there.
 */
export async function readEnvironmentText(
  bytes: Uint8Array,
  label: string,
): Promise<Record<string, string>> {
  return withRunScratch({ prefix: 'devkit-environment-text' }, async (scratch) => {
    const file = path.join(scratch.root, 'environment');
    await writeFileExactMode(file, bytes, { mode: 0o600, flag: 'wx' });
    return readEnvironmentFile(file, label);
  });
}
