#!/usr/bin/env -S bun --no-env-file
import { RELOAD_SETTINGS_ENVIRONMENT, ReloadSettingsSchema } from './reload-contract.ts';
import { keepAnswering, type ReloadInput } from './reload-supervisor.ts';

/**
 * What the supervisor of a role is started with: its settings from the environment of the unit, and the program
 * with an environment that does not have them.
 */
export function reloadStart(
  ambient: Readonly<Record<string, string | undefined>>,
  args: readonly string[],
): Pick<ReloadInput, 'settings' | 'argv' | 'environment'> {
  const { [RELOAD_SETTINGS_ENVIRONMENT]: written, ...environment } = ambient;
  if (written === undefined || args.length === 0)
    throw new Error(
      'dev-stand-reload-started-by-hand: a role with `reload` starts this program; use `devkit dev up`',
    );
  return {
    settings: ReloadSettingsSchema.parse(JSON.parse(written)),
    argv: [process.execPath, ...args],
    environment,
  };
}

if (import.meta.main) {
  const start = reloadStart(Bun.env, Bun.argv.slice(2));
  const stopping = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(name, () => stopping.abort());
  process.exit(
    await keepAnswering({
      ...start,
      servedLongEnoughMs: 10_000,
      signal: stopping.signal,
      say: (line) => console.log(`[devkit reload] ${line}`),
    }),
  );
}
