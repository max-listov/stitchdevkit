import { parseJsonOrNull } from '../json-text.ts';
import { zodIssueLine } from '../zod-issue-line.ts';
import {
  type BatchLandCheckSpec,
  BatchLandCheckSpecSchema,
  BatchLandCommandArgvSchema,
} from './checks.ts';
import {
  BatchLandError,
  type BatchLandObserver,
  type BatchLandReport,
} from './contract.ts';

export const BATCH_LAND_USAGE = [
  'Usage: devkit-land <prepare|apply> [options]',
  '',
  'Commands:',
  '  prepare  Build a batch-land-manifest/v1 JSON manifest from staged files',
  '    --checkout <dir>          Live checkout directory (required)',
  '    --staged <dir>            Prepared copy directory (required)',
  '    --path <rel>              Explicit staged relative path (repeatable)',
  '    --remove <rel>            Relative path to remove from checkout (repeatable)',
  '    --out <file>              Write manifest JSON to file',
  '    --json                    Print structured JSON output',
  '',
  '  apply    Validate, order, land, touch and verify a prepared batch',
  '    --checkout <dir>          Live checkout directory (required)',
  '    --staged <dir>            Prepared copy directory (required)',
  '    --manifest <file>         Manifest JSON file (required)',
  '    --check                   Verify preflight, format checks and order without locking or writing',
  '    --wait-ms <ms>            Wait up to <ms> for an active checkout lock (default 0)',
  '    --label <text>            Lock holder label shown to contending runs',
  '    --lock-dir <dir>          Override checkout lock state directory',
  '    --format-check <json>     Structured pre-write check JSON {name,argv,passPaths?,extensions?,...}',
  '    --before-write-check <j>  Structured pre-write check JSON (repeatable)',
  '    --post-land-check <json>  Structured post-land check JSON with rollback on failure (repeatable)',
  '    --warn-prefix <prefix>    Emit sensitive-path-prefix warning for extra paths outside stand declarations (repeatable)',
  '    --verify-url <url>        HTTP observer URL (repeatable)',
  '    --expected-status <code>  Exact HTTP status required by --verify-url (default 2xx)',
  '    --content-type <text>     Required substring in HTTP Content-Type header',
  '    --verify-command <json>   Command observer JSON argv array (repeatable)',
  '    --expect <text>           Required substring in observer response/output (repeatable)',
  '    --forbid <text>           Forbidden substring in observer response/output (repeatable)',
  '    --timeout-ms <ms>         Observer timeout in milliseconds',
  '    --retouch-delay-ms <ms>   Delay before each retouch pass in milliseconds',
  '    --max-retouch-attempts <n> Maximum retouch retries after an observer miss',
  '    --json                    Print BatchLandReport JSON to stdout',
].join('\n');

function requireFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined)
    throw new BatchLandError('usage', `Option ${flag} requires a value`);
  return value;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/u.test(raw))
    throw new BatchLandError('usage', `Option ${flag} requires a non-negative integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed))
    throw new BatchLandError('usage', `Option ${flag} is out of safe integer range`);
  return parsed;
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = parseNonNegativeInt(raw, flag);
  if (value <= 0)
    throw new BatchLandError('usage', `Option ${flag} requires a positive integer`);
  return value;
}

function parseCheckSpecFlag(raw: string, flag: string): BatchLandCheckSpec {
  const parsed = BatchLandCheckSpecSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    throw new BatchLandError(
      'usage',
      `Option ${flag} requires a valid BatchLandCheckSpec JSON object: ${zodIssueLine(parsed.error)}`,
    );
  }
  return parsed.data;
}

export interface PrepareCliArgs {
  readonly kind: 'args';
  readonly checkout: string;
  readonly staged: string;
  readonly paths: string[] | undefined;
  readonly remove: string[];
  readonly out: string | undefined;
  readonly json: boolean;
}

export type ParsePrepareArgsResult = { readonly kind: 'help' } | PrepareCliArgs;

export function parsePrepareArgs(args: readonly string[]): ParsePrepareArgsResult {
  let checkout: string | undefined;
  let staged: string | undefined;
  let paths: string[] | undefined;
  const remove: string[] = [];
  let out: string | undefined;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--checkout') {
      checkout = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--staged') {
      staged = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--path') {
      paths ??= [];
      paths.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--remove') {
      remove.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--out') {
      out = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new BatchLandError('usage', `Unknown prepare option: ${arg}`);
    }
  }

  if (checkout === undefined || staged === undefined)
    throw new BatchLandError(
      'usage',
      'prepare requires --checkout <dir> and --staged <dir>',
    );
  return { kind: 'args', checkout, staged, paths, remove, out, json };
}

export interface ApplyCliArgs {
  readonly kind: 'args';
  readonly checkout: string;
  readonly staged: string;
  readonly manifest: string;
  readonly check: boolean;
  readonly observers: BatchLandObserver[];
  readonly formatCheck: BatchLandCheckSpec | undefined;
  readonly beforeWriteChecks: BatchLandCheckSpec[];
  readonly postLandChecks: BatchLandCheckSpec[];
  readonly warnPathPrefixes: string[];
  readonly waitMs: number | undefined;
  readonly label: string | undefined;
  readonly lockDir: string | undefined;
  readonly retouchDelayMs: number | undefined;
  readonly maxRetouchAttempts: number | undefined;
  readonly json: boolean;
}

export type ParseApplyArgsResult = { readonly kind: 'help' } | ApplyCliArgs;

export function parseApplyArgs(args: readonly string[]): ParseApplyArgsResult {
  let checkout: string | undefined;
  let staged: string | undefined;
  let manifest: string | undefined;
  let check = false;
  let json = false;
  const verifyUrls: string[] = [];
  const verifyCommands: [string, ...string[]][] = [];
  let expectedStatus: number | undefined;
  let contentType: string | undefined;
  const expectNeedles: string[] = [];
  const forbidNeedles: string[] = [];
  let timeoutMs: number | undefined;
  let formatCheck: BatchLandCheckSpec | undefined;
  const beforeWriteChecks: BatchLandCheckSpec[] = [];
  const postLandChecks: BatchLandCheckSpec[] = [];
  const warnPathPrefixes: string[] = [];
  let waitMs: number | undefined;
  let label: string | undefined;
  let lockDir: string | undefined;
  let retouchDelayMs: number | undefined;
  let maxRetouchAttempts: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--checkout') {
      checkout = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--staged') {
      staged = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--manifest') {
      manifest = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--wait-ms') {
      waitMs = parseNonNegativeInt(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else if (arg === '--label') {
      label = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--lock-dir') {
      lockDir = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--format-check') {
      formatCheck = parseCheckSpecFlag(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else if (arg === '--before-write-check') {
      beforeWriteChecks.push(parseCheckSpecFlag(requireFlagValue(args, index, arg), arg));
      index += 1;
    } else if (arg === '--post-land-check') {
      postLandChecks.push(parseCheckSpecFlag(requireFlagValue(args, index, arg), arg));
      index += 1;
    } else if (arg === '--warn-prefix') {
      warnPathPrefixes.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--verify-url') {
      verifyUrls.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--expected-status') {
      expectedStatus = parsePositiveInt(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else if (arg === '--content-type') {
      contentType = requireFlagValue(args, index, arg);
      index += 1;
    } else if (arg === '--verify-command') {
      const raw = requireFlagValue(args, index, arg);
      const parsed = BatchLandCommandArgvSchema.safeParse(parseJsonOrNull(raw));
      if (!parsed.success)
        throw new BatchLandError(
          'usage',
          'Option --verify-command requires a JSON array of strings [executable, ...args]',
        );
      verifyCommands.push(parsed.data);
      index += 1;
    } else if (arg === '--expect') {
      expectNeedles.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--forbid') {
      forbidNeedles.push(requireFlagValue(args, index, arg));
      index += 1;
    } else if (arg === '--timeout-ms') {
      timeoutMs = parsePositiveInt(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else if (arg === '--retouch-delay-ms') {
      retouchDelayMs = parseNonNegativeInt(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else if (arg === '--max-retouch-attempts') {
      maxRetouchAttempts = parseNonNegativeInt(requireFlagValue(args, index, arg), arg);
      index += 1;
    } else {
      throw new BatchLandError('usage', `Unknown apply option: ${arg}`);
    }
  }

  if (checkout === undefined || staged === undefined || manifest === undefined)
    throw new BatchLandError(
      'usage',
      'apply requires --checkout <dir>, --staged <dir> and --manifest <file>',
    );
  if (
    (expectedStatus !== undefined || contentType !== undefined) &&
    verifyUrls.length === 0
  )
    throw new BatchLandError(
      'usage',
      '--expected-status and --content-type require --verify-url',
    );
  if (
    (expectNeedles.length > 0 || forbidNeedles.length > 0 || timeoutMs !== undefined) &&
    verifyUrls.length === 0 &&
    verifyCommands.length === 0
  )
    throw new BatchLandError(
      'usage',
      '--expect, --forbid and --timeout-ms require --verify-url or --verify-command',
    );

  const observers: BatchLandObserver[] = [];
  for (const url of verifyUrls) {
    observers.push({
      kind: 'http',
      url,
      ...(expectedStatus === undefined ? {} : { expectedStatus }),
      ...(contentType === undefined ? {} : { contentTypeIncludes: contentType }),
      ...(expectNeedles.length === 0 ? {} : { expect: [...expectNeedles] }),
      ...(forbidNeedles.length === 0 ? {} : { forbid: [...forbidNeedles] }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
  for (const argv of verifyCommands) {
    observers.push({
      kind: 'command',
      argv,
      ...(expectNeedles.length === 0 ? {} : { expect: [...expectNeedles] }),
      ...(forbidNeedles.length === 0 ? {} : { forbid: [...forbidNeedles] }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  return {
    kind: 'args',
    checkout,
    staged,
    manifest,
    check,
    observers,
    formatCheck,
    beforeWriteChecks,
    postLandChecks,
    warnPathPrefixes,
    waitMs,
    label,
    lockDir,
    retouchDelayMs,
    maxRetouchAttempts,
    json,
  };
}

/** Render a concise multi-line operator report for `devkit-land apply` without `--json`. */
export function formatHumanBatchLandReport(report: BatchLandReport): string {
  const lines: string[] = [
    `batch-land ${report.mode}: ${report.status} (observer: ${report.observerStatus})`,
    `  replaced: ${report.landed.replaced.length}, added: ${report.landed.added.length}, removed: ${report.landed.removed.length}, writeOrder: ${report.landed.writeOrder.length}`,
  ];
  if (report.lockHolder !== undefined && report.lockHolder !== null) {
    lines.push(
      `  lock-holder: "${report.lockHolder.label}" (pid ${report.lockHolder.pid} on ${report.lockHolder.host}, started ${report.lockHolder.startedAt})`,
    );
  }
  for (const refusal of report.refusals)
    lines.push(`  refusal [${refusal.code}] ${refusal.path}: ${refusal.detail}`);
  for (const check of report.checks ?? [])
    lines.push(`  check [${check.phase}:${check.status}] ${check.name}: ${check.detail}`);
  if (report.rollback !== undefined) {
    lines.push(
      `  rollback (${report.rollback.complete ? 'complete' : 'incomplete'}): restored=${report.rollback.restored.length}, removedAdded=${report.rollback.removedAdded.length}, skippedThirdParty=${report.rollback.skippedThirdParty.length}, failed=${report.rollback.failed.length}`,
    );
    for (const skipped of report.rollback.skippedThirdParty)
      lines.push(`  rollback-skipped ${skipped.path}: ${skipped.reason}`);
    for (const failed of report.rollback.failed)
      lines.push(`  rollback-failed ${failed.path}: ${failed.detail}`);
  }
  for (const observation of report.observations)
    lines.push(
      `  observer [${observation.kind}] ${observation.confirmed ? 'confirmed' : 'failed'} (${observation.attempts} attempt(s)${observation.retouchedAfterMiss ? ', retouched' : ''}): ${observation.target} — ${observation.detail}`,
    );
  for (const cycle of report.brokenCycles)
    lines.push(
      `  broken-cycle [${cycle.edgeKind}] ${cycle.from} -> ${cycle.to} (${cycle.specifier})`,
    );
  for (const warning of report.warnings)
    lines.push(`  warning [${warning.code}] ${warning.path}: ${warning.detail}`);
  return lines.join('\n');
}
