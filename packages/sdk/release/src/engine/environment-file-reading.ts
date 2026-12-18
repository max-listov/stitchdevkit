import path from 'node:path';
import { EnvError } from 'stitchkit/env';
import { parseEnvFileText, readEnvFile } from 'stitchkit/env/file';

/**
 * The private file's grammar is the application's: `readEnvFile` and `parseEnvFileText` of
 * `stitchkit/env/file`, which accept only lines that Bun, Node and `dotenv` read alike and refuse
 * every other line by its number. DevKit reads the file the way the application that loads it will,
 * so a line the application would refuse at its start is refused before the release switches to it.
 *
 * A refusal names the file and the line, never the line's text: the text may be a secret.
 */
function refusalOf(error: unknown, label: string): Error {
  if (!EnvError.is(error))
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

/** The bound `stitchkit/env/file` reads a file by (`ENV_FILE_MAX_BYTES`, which its entry does not export). */
const ENVIRONMENT_TEXT_MAX_BYTES = 256 * 1024;

/** A value holding a NUL byte is refused by its name: no process environment can carry one. */
function withoutNul(
  values: Record<string, string>,
  label: string,
): Record<string, string> {
  const carriesNul = Object.keys(values).filter((name) => values[name]?.includes('\0'));
  if (carriesNul.length > 0)
    throw new Error(
      `environment-content-invalid-encoding: ${label} contains NUL byte in ${carriesNul.join(', ')}`,
    );
  return values;
}

/** The text of environment bytes, refused by DevKit's codes as `readEnvFile` refuses a file's. */
function environmentTextOf(bytes: Uint8Array, label: string): string {
  if (bytes.byteLength > ENVIRONMENT_TEXT_MAX_BYTES)
    throw new Error(
      `environment-content-too-large: ${label} is larger than ${ENVIRONMENT_TEXT_MAX_BYTES / 1024} KiB`,
    );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`environment-content-invalid-encoding: ${label} is not valid UTF-8`);
  }
}

/**
 * The assignments of an environment file on disk, by the application's grammar. A value holding
 * a NUL byte is refused besides, by its name.
 */
export function readEnvironmentFile(
  file: string,
  label: string = file,
): Record<string, string> {
  const absolute = path.resolve(file);
  let values: Record<string, string>;
  try {
    values = { ...readEnvFile(absolute, { required: true }).values };
  } catch (error) {
    throw refusalOf(error, label);
  }
  return withoutNul(values, label);
}

/**
 * The assignments of environment text that is not a file yet: a payload an install carries or a
 * document on stdin. Parsed in memory through `parseEnvFileText` after the same size bound and
 * strict UTF-8 decoding a file gets, with no temporary file written to disk.
 */
export function readEnvironmentText(
  bytes: Uint8Array,
  label: string,
): Record<string, string> {
  const text = environmentTextOf(bytes, label);
  let values: Record<string, string>;
  try {
    values = { ...parseEnvFileText(text, { source: label }) };
  } catch (error) {
    throw refusalOf(error, label);
  }
  return withoutNul(values, label);
}
