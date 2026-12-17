import path from 'node:path';
import { EnvError } from 'stitchkit/env';
// biome-ignore lint/performance/noNamespaceImport: which StitchKit this is is asked of its exports, and a named import of one it lacks does not bundle.
import * as envFile from 'stitchkit/env/file';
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
 * `stitchkit/env/file` before 0.146.0: `readEnvFile({ path, required })` answers the record, and
 * nothing reads text.
 */
export interface FileReadingEnvFile {
  readEnvFile(options: {
    path: string;
    required: boolean;
  }): Readonly<Record<string, string>>;
}

/**
 * `stitchkit/env/file` from 0.146.0 on: `readEnvFile(path, { required })` answers `{ values }`, and
 * `parseEnvFileText` reads text by the same grammar.
 *
 * DevKit pins the earlier one, while a consumer on a previewed StitchKit pins every copy in its
 * install root, DevKit's included, to the later one, and the release engine is bundled against the
 * application's own StitchKit. So DevKit asks which one it was given, until the later one is
 * published and becomes its floor.
 */
export interface TextReadingEnvFile {
  readEnvFile(
    path: string,
    options: { required: boolean },
  ): { readonly values: Readonly<Record<string, string>> };
  parseEnvFileText(
    text: string,
    options: { source: string },
  ): Readonly<Record<string, string>>;
}

/** The bound `stitchkit/env/file` reads a file by (`ENV_FILE_MAX_BYTES`, which its entry does not export). */
const ENVIRONMENT_TEXT_MAX_BYTES = 256 * 1024;

function readsText(
  module: FileReadingEnvFile | TextReadingEnvFile,
): module is TextReadingEnvFile {
  return typeof Reflect.get(module, 'parseEnvFileText') === 'function';
}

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

/** The two readers DevKit has of environment files, over the `stitchkit/env/file` it was given. */
export function environmentReading(module: FileReadingEnvFile | TextReadingEnvFile) {
  /**
   * The assignments of an environment file on disk, by the application's grammar. A value holding
   * a NUL byte is refused besides, by its name.
   */
  function readEnvironmentFile(
    file: string,
    label: string = file,
  ): Record<string, string> {
    const absolute = path.resolve(file);
    let values: Record<string, string>;
    try {
      values = readsText(module)
        ? { ...module.readEnvFile(absolute, { required: true }).values }
        : { ...module.readEnvFile({ path: absolute, required: true }) };
    } catch (error) {
      throw refusalOf(error, label);
    }
    return withoutNul(values, label);
  }

  /**
   * The assignments of environment text that is not a file yet: a payload an install carries, a
   * document on stdin. A StitchKit with `parseEnvFileText` reads the text after the bound and the
   * decoding a file gets; an earlier one reads a file and nothing else, so there the bytes are
   * written `0600` into a run scratch directory (`0700`, swept if this process dies) and read there.
   */
  async function readEnvironmentText(
    bytes: Uint8Array,
    label: string,
  ): Promise<Record<string, string>> {
    if (readsText(module)) {
      const text = environmentTextOf(bytes, label);
      let values: Record<string, string>;
      try {
        values = { ...module.parseEnvFileText(text, { source: label }) };
      } catch (error) {
        throw refusalOf(error, label);
      }
      return withoutNul(values, label);
    }
    return withRunScratch({ prefix: 'devkit-environment-text' }, async (scratch) => {
      const file = path.join(scratch.root, 'environment');
      await writeFileExactMode(file, bytes, { mode: 0o600, flag: 'wx' });
      return readEnvironmentFile(file, label);
    });
  }

  return { readEnvironmentFile, readEnvironmentText };
}

/*
 * The namespace is the StitchKit this process resolved, whichever of the two shapes it has; its
 * declared type is the pinned one's, so it is read as either.
 */
const installed: FileReadingEnvFile | TextReadingEnvFile = envFile;

export const { readEnvironmentFile, readEnvironmentText } = environmentReading(installed);
