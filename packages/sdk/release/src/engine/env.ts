import { readFile, stat } from 'node:fs/promises';
import { parse } from 'dotenv';
import { z } from 'zod';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';

const ReleaseEnvironmentSchema = z.record(z.string(), z.string());

/** Maximum size accepted for a private runtime environment payload (256 KiB). */
export const PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES = 256 * 1024;

/**
 * One assignment, in the grammar `dotenv` reads a file by: the value is quoted one of three ways,
 * each of which may span lines and hold its own quote behind a backslash, or it is bare and ends
 * at a comment or the line. The alternatives are its own, so a value accepted here is the value it
 * reads. Two things are narrower on purpose: the name is one a process environment can carry, and
 * the separator is `=`.
 */
const DOTENV_ASSIGNMENT =
  /[ \t]*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*?(?:(?<quoted>\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`)|(?<bare>[^#\r\n]+))?\s*(?:#.*)?$/my;

/**
 * Refuses what `dotenv` would read without complaint and not as written.
 *
 * It skips a line it cannot read as an assignment, so a misspelt line is a variable that is
 * silently absent. It reads a quote that is never closed, or one followed by more text, as a bare
 * value that begins with the quote character. Both are refused here, by line and never by content:
 * the text is a secret.
 */
function assertValidDotenvSyntax(text: string, sourceLabel: string): void {
  if (text.includes('\u2028') || text.includes('\u2029')) {
    throw new Error(
      `environment-content-invalid-encoding: ${sourceLabel} contains unsupported Unicode line separator`,
    );
  }
  /* `dotenv` reads the file with its line endings made one kind first. */
  const source = text.replace(/\r\n?/g, '\n');
  const lineOf = (offset: number) => source.slice(0, offset).split('\n').length;
  let offset = 0;
  while (offset < source.length) {
    const lineEnd = source.indexOf('\n', offset);
    const line = source.slice(offset, lineEnd === -1 ? source.length : lineEnd).trim();
    if (line === '' || line.startsWith('#')) {
      if (lineEnd === -1) break;
      offset = lineEnd + 1;
      continue;
    }
    DOTENV_ASSIGNMENT.lastIndex = offset;
    const match = DOTENV_ASSIGNMENT.exec(source);
    if (!match) {
      throw new Error(
        `environment-content-syntax-error: ${sourceLabel} line ${lineOf(offset)} is not a valid assignment`,
      );
    }
    const bare = match.groups?.bare?.trimStart() ?? '';
    const quote = bare[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      throw new Error(
        bare.indexOf(quote, 1) === -1
          ? `environment-content-syntax-error: ${sourceLabel} line ${lineOf(offset)} has an unterminated quoted value`
          : `environment-content-syntax-error: ${sourceLabel} line ${lineOf(offset)} has unexpected trailing characters`,
      );
    }
    offset = DOTENV_ASSIGNMENT.lastIndex + 1;
  }
}

/**
 * Validate raw private runtime environment bytes without ever echoing secret values,
 * raw lines, or raw input bytes into error messages.
 */
export function validatePrivateRuntimeEnvironmentContent(
  bytes: Uint8Array,
  sourceLabel: string,
): Record<string, string> {
  if (bytes.byteLength > PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES) {
    throw new Error(
      `environment-content-too-large: ${sourceLabel} exceeds ${PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES} bytes`,
    );
  }
  if (bytes.includes(0)) {
    throw new Error(
      `environment-content-invalid-encoding: ${sourceLabel} contains NUL byte`,
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(
      `environment-content-invalid-encoding: ${sourceLabel} is not valid UTF-8`,
      { cause },
    );
  }
  assertValidDotenvSyntax(text, sourceLabel);
  const parsed = ReleaseEnvironmentSchema.safeParse(parse(text));
  if (!parsed.success) {
    throw new Error(
      `environment-content-invalid: ${sourceLabel} could not be parsed as an environment record`,
    );
  }
  const reserved = ENGINE_RESERVED_ENVIRONMENT_NAMES.filter(
    (name) => name in parsed.data,
  );
  if (reserved.length > 0) {
    throw new Error(
      `environment-content-reserved-name: ${sourceLabel} sets a name the engine reserves: ${reserved.join(', ')}`,
    );
  }
  return parsed.data;
}

/**
 * Names the engine writes into a process's environment itself, per activation. A private file
 * that sets one would be overridden silently at one start and survive at another, so it is refused.
 */
export const ENGINE_RESERVED_ENVIRONMENT_NAMES: readonly string[] = [
  APPLICATION_ACTIVATION_CONTEXT_ENV,
];

/** Runtime configuration is a private regular file, including when commands have no `.env` link. */
export async function assertReleaseEnvironmentFile(
  environmentFile: string,
): Promise<void> {
  const environment = await stat(environmentFile);
  if (!environment.isFile()) {
    throw new Error(`Production environment is not a file: ${environmentFile}`);
  }
  if ((environment.mode & 0o777) !== 0o600) {
    throw new Error(`Production environment must have mode 0600: ${environmentFile}`);
  }
}

/**
 * The file's values without judging the file. Only the redaction of a release log reads it this
 * way: a log must hide whatever the file holds even when runtime work would refuse the file.
 */
export async function readEnvironmentFileValues(
  environmentFile: string,
): Promise<Record<string, string>> {
  return ReleaseEnvironmentSchema.parse(parse(await readFile(environmentFile)));
}

/**
 * The one reader of the private file for runtime work: a regular file with mode `0600` that sets
 * no engine-reserved name, read once per operation and frozen.
 */
export async function readPrivateRuntimeEnvironment(
  environmentFile: string,
): Promise<PrivateRuntimeEnvironment> {
  await assertReleaseEnvironmentFile(environmentFile);
  const values = await readEnvironmentFileValues(environmentFile);
  const reserved = ENGINE_RESERVED_ENVIRONMENT_NAMES.filter((name) => name in values);
  if (reserved.length > 0)
    throw new Error(
      `Production environment sets a name the engine reserves: ${reserved.join(', ')} (${environmentFile})`,
    );
  return Object.freeze(values);
}
