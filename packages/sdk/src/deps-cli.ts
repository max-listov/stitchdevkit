#!/usr/bin/env -S bun --no-env-file
import path from 'node:path';
import {
  DEPS_USAGE,
  DepsCliUsageError,
  formatUpgradeReport,
  parseDepsCliArgs,
} from './deps/cli-args.ts';
import { upgradeDependencies } from './deps/upgrade.ts';

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseDepsCliArgs>;
  try {
    parsed = parseDepsCliArgs(Bun.argv.slice(2));
  } catch (error) {
    if (error instanceof DepsCliUsageError) {
      console.error(`${error.message}\n${DEPS_USAGE}`);
      process.exit(2);
    }
    throw error;
  }

  if (parsed.kind === 'help') {
    console.log(DEPS_USAGE);
    process.exit(0);
  }

  try {
    const result = await upgradeDependencies({
      cwd: path.resolve(parsed.cwd),
      dryRun: parsed.dryRun,
    });
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatUpgradeReport(result));
    }
    process.exit(result.status === 'ok' ? 0 : 1);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(detail);
    process.exit(1);
  }
}

await main();
