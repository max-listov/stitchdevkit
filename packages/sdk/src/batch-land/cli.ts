#!/usr/bin/env -S bun --no-env-file
import path from 'node:path';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { writeFileExactMode } from '../exact-mode-file.ts';
import { readTextOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import {
  BATCH_LAND_USAGE,
  formatHumanBatchLandReport,
  parseApplyArgs,
  parsePrepareArgs,
} from './cli-args.ts';
import {
  BatchLandError,
  BatchLandManifestSchema,
  type BatchLandReport,
  formatBatchLandZodIssues,
} from './contract.ts';
import { landPreparedBatch } from './land.ts';
import { prepareBatchLandManifest } from './prepare.ts';

async function runPrepare(args: readonly string[]): Promise<number> {
  const parsed = parsePrepareArgs(args);
  if (parsed.kind === 'help') {
    console.log(BATCH_LAND_USAGE);
    return 0;
  }
  const result = await prepareBatchLandManifest({
    checkoutRoot: path.resolve(parsed.checkout),
    stagedRoot: path.resolve(parsed.staged),
    paths: parsed.paths,
    remove: parsed.remove,
  });
  let writtenOut: string | undefined;
  if (parsed.out !== undefined) {
    writtenOut = path.resolve(parsed.out);
    await mkdirExactMode(path.dirname(writtenOut), { recursive: true, mode: 0o755 });
    await writeFileExactMode(
      writtenOut,
      `${JSON.stringify(result.manifest, null, 2)}\n`,
      { mode: 0o644 },
    );
  }
  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          ...(writtenOut === undefined ? {} : { out: writtenOut }),
          manifest: result.manifest,
          unchanged: result.unchanged,
        },
        null,
        2,
      ),
    );
  } else if (writtenOut !== undefined) {
    console.log(
      `Prepared manifest (${result.manifest.replace.length} replace, ${result.manifest.add.length} add, ${result.manifest.remove.length} remove, ${result.unchanged.length} unchanged): ${writtenOut}`,
    );
  } else {
    console.log(JSON.stringify(result.manifest, null, 2));
  }
  return 0;
}

async function runApply(args: readonly string[]): Promise<number> {
  const parsed = parseApplyArgs(args);
  if (parsed.kind === 'help') {
    console.log(BATCH_LAND_USAGE);
    return 0;
  }
  const manifestPath = path.resolve(parsed.manifest);
  const rawManifestText = await readTextOrNull(manifestPath);
  const emitReport = (report: BatchLandReport): number => {
    if (parsed.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatHumanBatchLandReport(report));
    return report.status === 'ok' || report.status === 'checked' ? 0 : 1;
  };
  if (rawManifestText === null) {
    return emitReport({
      schema: 'batch-land-report/v1',
      status: 'refused',
      mode: parsed.check ? 'check' : 'apply',
      observerStatus: 'not-configured',
      retouchedAfterMiss: false,
      landed: { replaced: [], added: [], removed: [], writeOrder: [] },
      brokenCycles: [],
      warnings: [],
      refusals: [
        {
          code: 'invalid-manifest',
          path: manifestPath,
          detail: `manifest file does not exist: ${manifestPath}`,
        },
      ],
      touched: [],
      observations: [],
    });
  }
  const parsedManifest = BatchLandManifestSchema.safeParse(
    parseJsonOrNull(rawManifestText),
  );
  if (!parsedManifest.success) {
    return emitReport({
      schema: 'batch-land-report/v1',
      status: 'refused',
      mode: parsed.check ? 'check' : 'apply',
      observerStatus: 'not-configured',
      retouchedAfterMiss: false,
      landed: { replaced: [], added: [], removed: [], writeOrder: [] },
      brokenCycles: [],
      warnings: [],
      refusals: [
        {
          code: 'invalid-manifest',
          path: manifestPath,
          detail: formatBatchLandZodIssues(parsedManifest.error),
        },
      ],
      touched: [],
      observations: [],
    });
  }
  const hasLockConfig =
    parsed.waitMs !== undefined ||
    parsed.label !== undefined ||
    parsed.lockDir !== undefined;
  const report = await landPreparedBatch({
    checkoutRoot: path.resolve(parsed.checkout),
    stagedRoot: path.resolve(parsed.staged),
    manifest: parsedManifest.data,
    check: parsed.check,
    observers: parsed.observers.length > 0 ? parsed.observers : undefined,
    ...(parsed.formatCheck === undefined ? {} : { formatCheck: parsed.formatCheck }),
    ...(parsed.beforeWriteChecks.length === 0
      ? {}
      : { beforeWriteChecks: parsed.beforeWriteChecks }),
    ...(parsed.postLandChecks.length === 0
      ? {}
      : { postLandChecks: parsed.postLandChecks }),
    ...(parsed.warnPathPrefixes.length === 0
      ? {}
      : { warnPathPrefixes: parsed.warnPathPrefixes }),
    ...(hasLockConfig
      ? {
          lock: {
            ...(parsed.waitMs === undefined ? {} : { waitMs: parsed.waitMs }),
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(parsed.lockDir === undefined
              ? {}
              : { lockDir: path.resolve(parsed.lockDir) }),
          },
        }
      : {}),
    retouchDelayMs: parsed.retouchDelayMs,
    maxRetouchAttempts: parsed.maxRetouchAttempts,
  });
  return emitReport(report);
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const [command, ...rest] = args;
  if (
    command === undefined ||
    command === '--help' ||
    command === '-h' ||
    command === 'help'
  ) {
    console.log(BATCH_LAND_USAGE);
    process.exit(0);
  }
  try {
    if (command === 'prepare') {
      process.exit(await runPrepare(rest));
    }
    if (command === 'apply') {
      process.exit(await runApply(rest));
    }
    throw new BatchLandError('usage', `Unknown subcommand: ${command}`);
  } catch (error) {
    if (error instanceof BatchLandError && error.code === 'usage') {
      console.error(`${error.message}\n\n${BATCH_LAND_USAGE}`);
      process.exit(2);
    }
    const detail = error instanceof Error ? error.message : String(error);
    console.error(detail);
    process.exit(1);
  }
}

await main();
