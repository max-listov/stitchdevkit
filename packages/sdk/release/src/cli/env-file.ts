import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing, lstatOrNull, mkdirExactMode } from '../../../src/index.ts';
import {
  assertReleaseEnvironmentFile,
  ENGINE_RESERVED_ENVIRONMENT_NAMES,
  validatePrivateRuntimeEnvironmentContent,
} from '../engine/env.ts';

export const EnvKeyNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);

/** Validate a single environment key name without ever echoing secret values. */
export function parseEnvKeyName(raw: string): string {
  const parsed = EnvKeyNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `env-key-invalid: "${raw}" is not a valid environment variable name (expected [A-Za-z_][A-Za-z0-9_]*)`,
    );
  }
  if (ENGINE_RESERVED_ENVIRONMENT_NAMES.includes(parsed.data)) {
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

/** Parse a dotenv document securely without echoing any secret values on error. */
export function parseDotenvDocument(
  raw: Uint8Array | string,
  sourceLabel: string,
): Record<string, string> {
  const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
  return validatePrivateRuntimeEnvironmentContent(bytes, sourceLabel);
}

function formatDotenvValue(value: string): string {
  if (
    value.length > 0 &&
    /^[A-Za-z0-9_./:@+-]+$/u.test(value) &&
    !value.startsWith('#')
  ) {
    return value;
  }
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r');
  return `"${escaped}"`;
}

/** Serialize key/value pairs deterministically as valid dotenv syntax. */
export function serializeDotenvEntries(
  entries: Readonly<Record<string, string>>,
): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) return '';
  const lines = keys.map((key) => {
    parseEnvKeyName(key);
    return `${key}=${formatDotenvValue(entries[key] ?? '')}`;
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
  const bytes = await readFile(resolved);
  const parsed = parseDotenvDocument(bytes, resolved);
  return { present: true, keys: Object.keys(parsed).sort() };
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
  const bytes = await readFile(resolved);
  return parseDotenvDocument(bytes, resolved);
}

/**
 * Atomically write a private environment file with exact mode `0600` from creation.
 * Validates the serialized output before writing and rejects symlink targets.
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
  parseDotenvDocument(content, resolved);
  try {
    await mkdirExactMode(path.dirname(resolved), { mode: 0o750, recursive: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await writeFileAtomic(resolved, content, { mode: 0o600, durability: 'directory' });
}
