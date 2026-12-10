#!/usr/bin/env -S bun --no-env-file
import path from 'node:path';
import { failureDescriptions } from '../release/src/terminal/failure-text.ts';
import {
  DEPS_USAGE,
  DepsCliUsageError,
  formatUpgradeReport,
  parseDepsCliArgs,
} from './deps/cli-args.ts';
import { upgradeDependencies } from './deps/upgrade.ts';

/** The failure and every cause under it, one per line, down to the one that started it. */
function describeFailure(error: unknown): string {
  return [...failureDescriptions(error, Number.POSITIVE_INFINITY)].join(
    '\n  caused by: ',
  );
}

/** Run `devkit deps` and return the process exit code. */
export async function runDepsCli(
  args: readonly string[],
  output: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  const stderr = output.stderr ?? ((line: string) => console.error(line));
  let parsed: ReturnType<typeof parseDepsCliArgs>;
  try {
    parsed = parseDepsCliArgs(args);
  } catch (error) {
    if (error instanceof DepsCliUsageError) {
      stderr(`${error.message}\n${DEPS_USAGE}`);
      return 2;
    }
    throw error;
  }

  if (parsed.kind === 'help') {
    stdout(DEPS_USAGE);
    return 0;
  }

  try {
    const result = await upgradeDependencies({
      cwd: path.resolve(parsed.cwd),
      dryRun: parsed.dryRun,
      ...(parsed.githubApiBaseUrl !== undefined
        ? { githubApiBaseUrl: parsed.githubApiBaseUrl }
        : {}),
    });
    if (parsed.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stdout(formatUpgradeReport(result));
    }
    return result.status === 'ok' ? 0 : 1;
  } catch (error) {
    stderr(describeFailure(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await runDepsCli(Bun.argv.slice(2)));
}
