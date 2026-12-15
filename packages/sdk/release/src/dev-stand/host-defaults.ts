import path from 'node:path';
import { DevStandRunnerRefusal, formatDevStandZodIssues } from './contract.ts';
import {
  DEV_STAND_HOST_DEFAULTS_FILE,
  type DevStandHostDefaults,
  DevStandHostDefaultsReaderSchema,
} from './host-defaults-contract.ts';
import { readBoundedRegularFileNoFollow } from './ownership.ts';

const FUTURE_HOST_DEFAULTS_SCHEMA_PATTERN =
  /^dev-stand-host-defaults\/v(?:[2-9]\d*|1\d+)$/;

function detectUnsupportedHostDefaultsSchema(parsedJson: unknown): string | null {
  if (
    typeof parsedJson !== 'object' ||
    parsedJson === null ||
    Array.isArray(parsedJson)
  ) {
    return null;
  }
  const schema = Reflect.get(parsedJson, 'schema');
  if (typeof schema === 'string' && FUTURE_HOST_DEFAULTS_SCHEMA_PATTERN.test(schema)) {
    return schema;
  }
  return null;
}

interface DevStandCliOptionOverrides {
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
}

export interface EffectiveDevStandOptions {
  user?: string;
  group?: string;
  allowRoot: boolean;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
  hasExplicitIdentity: boolean;
}

/**
 * Read `/etc/stitchdevkit/dev-stand-defaults.json` (under `policyDir`) fail-closed with
 * `O_RDONLY | O_NOFOLLOW` and strict UTF-8 decoding. Absent file returns `null`; symlinks,
 * non-regular files, invalid JSON, or schema violations throw `dev-stand-policy-refused`.
 */
export async function readDevStandHostDefaults(
  policyDir: string,
): Promise<DevStandHostDefaults | null> {
  const filePath = path.join(policyDir, DEV_STAND_HOST_DEFAULTS_FILE);
  const read = await readBoundedRegularFileNoFollow(filePath);
  if (read.status === 'absent') return null;
  if (read.status === 'refused') {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `${filePath} cannot be read safely: ${read.detail}`,
    );
  }
  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch (error) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `${filePath} is not valid UTF-8`,
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const unsupportedSchema = detectUnsupportedHostDefaultsSchema(parsedJson);
  if (unsupportedSchema !== null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `${filePath} uses unsupported schema "${unsupportedSchema}"; this DevKit supports "dev-stand-host-defaults/v1" — upgrade stitchdevkit`,
    );
  }
  const parsed = DevStandHostDefaultsReaderSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `${filePath} is not a valid dev-stand-host-defaults/v1 document: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

/**
 * Merge CLI overrides over optional host defaults with deterministic identity precedence.
 * Passing `--user` or `--allow-root` suppresses host default `user`/`group` so an explicit CLI
 * user never inherits a stale host default group intended for another account.
 */
export function resolveEffectiveDevStandOptions(input: {
  cli: DevStandCliOptionOverrides;
  hostDefaults: DevStandHostDefaults | null;
}): EffectiveDevStandOptions {
  const { cli, hostDefaults } = input;
  const cliSetsIdentity = cli.user !== undefined || cli.allowRoot === true;
  const user = cli.user ?? (cliSetsIdentity ? undefined : hostDefaults?.user);
  const group = cli.group ?? (cliSetsIdentity ? undefined : hostDefaults?.group);
  const allowRoot =
    cli.user !== undefined ? false : (cli.allowRoot ?? hostDefaults?.allowRoot ?? false);
  const bunPath = cli.bunPath ?? hostDefaults?.bunPath;
  const preferredBinDirs = hostDefaults?.preferredBinDirs;
  const hasExplicitIdentity =
    cli.user !== undefined ||
    cli.group !== undefined ||
    cli.allowRoot === true ||
    hostDefaults?.user !== undefined ||
    hostDefaults?.group !== undefined ||
    hostDefaults?.allowRoot === true;
  return {
    ...(user !== undefined ? { user } : {}),
    ...(group !== undefined ? { group } : {}),
    allowRoot,
    ...(bunPath !== undefined ? { bunPath } : {}),
    ...(preferredBinDirs !== undefined ? { preferredBinDirs } : {}),
    hasExplicitIdentity,
  };
}
