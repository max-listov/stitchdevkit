import { readFile, stat } from 'node:fs/promises';
import { parse } from 'dotenv';
import { z } from 'zod';
import { engineReservedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { readEnvironmentFile, readEnvironmentText } from './environment-file-reading.ts';

const ReleaseEnvironmentSchema = z.record(z.string(), z.string());

/** Maximum size accepted for a private runtime environment payload (256 KiB). */
export const PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES = 256 * 1024;

/**
 * Validate raw private runtime environment bytes without ever echoing secret values,
 * raw lines, or raw input bytes into error messages. The grammar is the application's
 * (`readEnvironmentText`); what is checked here besides is what a process environment cannot
 * carry (a NUL byte) and the names the engine sets itself.
 */
export async function validatePrivateRuntimeEnvironmentContent(
  bytes: Uint8Array,
  sourceLabel: string,
): Promise<Record<string, string>> {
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
  const values = await readEnvironmentText(bytes, sourceLabel);
  const reserved = engineReservedEnvironmentNames(Object.keys(values));
  if (reserved.length > 0) {
    throw new Error(
      `environment-content-reserved-name: ${sourceLabel} sets a name the engine reserves: ${reserved.join(', ')}`,
    );
  }
  return values;
}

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
 * way: a log must hide whatever the file holds even when runtime work would refuse the file, so
 * it reads with `dotenv`, which takes more than the application's grammar accepts. It is never
 * the source of a value a process receives (`readPrivateRuntimeEnvironment` is).
 */
export async function readEnvironmentFileValues(
  environmentFile: string,
): Promise<Record<string, string>> {
  return ReleaseEnvironmentSchema.parse(parse(await readFile(environmentFile)));
}

/**
 * The one reader of the private file for runtime work: a regular file with mode `0600`, read by
 * the application's grammar (`readEnvironmentFile`), that sets no engine-reserved name, read once
 * per operation and frozen. A line the application would refuse at its start is refused here,
 * before the release switches, by the file and the line's number and never its text.
 */
export async function readPrivateRuntimeEnvironment(
  environmentFile: string,
): Promise<PrivateRuntimeEnvironment> {
  await assertReleaseEnvironmentFile(environmentFile);
  const values = readEnvironmentFile(environmentFile);
  const reserved = engineReservedEnvironmentNames(Object.keys(values));
  if (reserved.length > 0)
    throw new Error(
      `Production environment sets a name the engine reserves: ${reserved.join(', ')} (${environmentFile})`,
    );
  return Object.freeze(values);
}
