import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { engineReservedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import {
  assertReleaseEnvironmentFile,
  validatePrivateRuntimeEnvironmentContent,
} from '../engine/env.ts';
import { readEnvironmentFile } from '../engine/environment-file-reading.ts';

const EnvKeyNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);

/** Validate a single environment key name without ever echoing secret values. */
export function parseEnvKeyName(raw: string): string {
  const parsed = EnvKeyNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `env-key-invalid: "${raw}" is not a valid environment variable name (expected [A-Za-z_][A-Za-z0-9_]*)`,
    );
  }
  if (engineReservedEnvironmentNames([parsed.data]).length > 0) {
    throw new Error(
      `env-key-reserved: ${parsed.data} is reserved by the DevKit runtime engine`,
    );
  }
  return parsed.data;
}

/** Parse one `KEY=VALUE` assignment; never mentions the value in error messages. */
export function parseEnvAssignment(raw: string): readonly [string, string] {
  const separator = raw.indexOf('=');
  if (separator <= 0) {
    throw new Error(
      'env-assignment-invalid: expected KEY=VALUE (or pass KEY with --stdin)',
    );
  }
  const key = parseEnvKeyName(raw.slice(0, separator));
  const value = raw.slice(separator + 1);
  return [key, value];
}

/** Parse an environment document by the application's grammar, without echoing any secret value on error. */
export function parseDotenvDocument(
  raw: Uint8Array | string,
  sourceLabel: string,
): Promise<Record<string, string>> {
  const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
  return validatePrivateRuntimeEnvironmentContent(bytes, sourceLabel);
}

/** An environment file on disk, by the application's grammar, setting no engine-reserved name. */
function readEnvironmentEntries(file: string): Record<string, string> {
  const values = readEnvironmentFile(file);
  const reserved = engineReservedEnvironmentNames(Object.keys(values));
  if (reserved.length > 0)
    throw new Error(
      `environment-content-reserved-name: ${file} sets a name the engine reserves: ${reserved.join(', ')}`,
    );
  return values;
}

/** Whitespace a value may hold: anything else reads differently in one reader or another. */
const UNREADABLE_WHITESPACE = /[^\S \t\n]/u;
const BARE_VALUE = /^[A-Za-z0-9_./:@+-]+$/u;

/**
 * One value as a line both of its readers take as written: the application's grammar
 * (`stitchkit/env/file`) and systemd's `EnvironmentFile=`, which read a backslash, a comment and
 * an escape in double quotes differently from each other. A plain value is written bare; any
 * other in single quotes, which both read verbatim and across lines; one holding a single quote in
 * double quotes, which both read verbatim when the value holds no backslash and no double quote.
 * A value no form carries alike is refused by its name, never written in a form one of them
 * would misread.
 */
function formatDotenvValue(key: string, value: string): string {
  if (value === '') return '';
  if (UNREADABLE_WHITESPACE.test(value))
    throw new Error(
      `env-value-unrepresentable: ${key} holds whitespace other than a space, a tab or a line break, which environment file readers read differently`,
    );
  if (BARE_VALUE.test(value)) return value;
  if (!value.includes("'") && !value.endsWith('\\')) return `'${value}'`;
  if (!value.includes('"') && !value.includes('\\')) return `"${value}"`;
  throw new Error(
    `env-value-unrepresentable: ${key} ${
      value.includes("'")
        ? 'holds a single quote together with a double quote or a backslash'
        : 'ends in a backslash'
    }, which no environment file form reads the same way in the application and in systemd`,
  );
}

/** Serialize key/value pairs deterministically in the form every reader of the file agrees on. */
function serializeDotenvEntries(entries: Readonly<Record<string, string>>): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) return '';
  const lines = keys.map((key) => {
    parseEnvKeyName(key);
    return `${key}=${formatDotenvValue(key, entries[key] ?? '')}`;
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Read ONLY the sorted environment key names from an env file.
 * Secret values never leave this function.
 */
export async function readEnvFileKeys(
  filePath: string,
): Promise<{ present: boolean; keys: string[] }> {
  const resolved = path.resolve(filePath);
  const statEntry = await lstatOrNull(resolved);
  if (statEntry === null) {
    return { present: false, keys: [] };
  }
  if (statEntry.isSymbolicLink() || !statEntry.isFile()) {
    throw new Error(`env-file-invalid: ${resolved} must be a regular non-symlink file`);
  }
  return { present: true, keys: Object.keys(readEnvironmentEntries(resolved)).sort() };
}

/** Read existing entries for atomic update, refusing symlinks and unsafe permissions. */
export async function readExistingEnvEntries(
  filePath: string,
): Promise<Record<string, string>> {
  const resolved = path.resolve(filePath);
  const statEntry = await lstatOrNull(resolved);
  if (statEntry === null) return {};
  if (statEntry.isSymbolicLink()) {
    throw new Error(`env-file-symlink-refused: ${resolved} must not be a symlink`);
  }
  await assertReleaseEnvironmentFile(resolved);
  return readEnvironmentEntries(resolved);
}

/** An environment file the caller names, by the application's grammar (`--from-file`, `--env-file`). */
export function readEnvironmentDocument(filePath: string): Record<string, string> {
  return readEnvironmentEntries(path.resolve(filePath));
}

/**
 * Atomically write a private environment file with exact mode `0600` from creation.
 * The serialized output is read back by the application's grammar before it is written, and must
 * read as exactly the entries given; symlink targets are refused.
 */
export async function writeEnvFileAtomic(
  filePath: string,
  entries: Readonly<Record<string, string>>,
): Promise<void> {
  const resolved = path.resolve(filePath);
  const existing = await lstatOrNull(resolved);
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(
      `env-file-invalid: refusing to overwrite non-regular or symlink path ${resolved}`,
    );
  }
  const content = serializeDotenvEntries(entries);
  const readBack = await parseDotenvDocument(content, resolved);
  const differing = [
    ...new Set([...Object.keys(entries), ...Object.keys(readBack)]),
  ].filter((key) => readBack[key] !== entries[key]);
  if (differing.length > 0)
    throw new Error(
      `env-file-serialization-diverged: ${differing.sort().join(', ')} would not read back as written`,
    );
  try {
    await mkdirExactMode(path.dirname(resolved), { mode: 0o750, recursive: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await writeFileAtomic(resolved, content, { mode: 0o600, durability: 'directory' });
}

export const InstalledEnvironmentSchema = z.strictObject({
  schema: z.literal('environment-installed/v1'),
  file: z.string().min(1),
  keys: z.array(z.string().min(1)),
});

/**
 * Bring the private file of a deployment to what its first release needs: the entries of `from` over
 * those it holds, or an empty file where there is none and nothing is given. Answers with names alone.
 */
export async function installEnvironmentFile(
  environmentFile: string,
  from: string | null,
): Promise<z.infer<typeof InstalledEnvironmentSchema>> {
  const incoming = from === null ? {} : readEnvironmentDocument(from);
  const held = await readEnvFileKeys(environmentFile);
  if (from !== null || !held.present)
    await writeEnvFileAtomic(environmentFile, {
      ...(await readExistingEnvEntries(environmentFile)),
      ...incoming,
    });
  return {
    schema: 'environment-installed/v1',
    file: environmentFile,
    keys: (await readEnvFileKeys(environmentFile)).keys,
  };
}
