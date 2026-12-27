import { NodeSettingsRefusal, readNodeSettings } from '../node/settings/node-settings.ts';
import { DevStandRunnerRefusal } from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';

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

/** What the node gives a stand that names no account and no Bun, or `null` when it sets nothing. */
export function readDevStandHostDefaults(
  settingsDirectory: string,
): DevStandHostDefaults | null {
  try {
    return (
      readNodeSettings(settingsDirectory, (settings) => settings['stand-defaults']) ??
      null
    );
  } catch (error) {
    if (!(error instanceof NodeSettingsRefusal)) throw error;
    throw new DevStandRunnerRefusal('dev-stand-policy-refused', error.message, {
      cause: error,
    });
  }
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
