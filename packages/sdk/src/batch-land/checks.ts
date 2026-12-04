import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../command.ts';
import { overranCommandBound } from '../command-error.ts';

const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_CHECK_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_OUTPUT_CHARS = 8_192;

export const BatchLandCheckPassPathsSchema = z.enum([
  'none',
  'staged',
  'landed',
  'all-changed',
]);
export type BatchLandCheckPassPaths = z.infer<typeof BatchLandCheckPassPathsSchema>;

export const BatchLandCommandArgvSchema = z.tuple([z.string().min(1)]).rest(z.string());

export const BatchLandCheckSpecSchema = z.strictObject({
  name: z.string().min(1),
  argv: BatchLandCommandArgvSchema,
  passPaths: BatchLandCheckPassPathsSchema.optional(),
  extensions: z.array(z.string().min(1)).optional(),
  skipWhenNoMatchingPaths: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type BatchLandCheckSpec = z.infer<typeof BatchLandCheckSpecSchema>;

export const BatchLandCheckResultSchema = z.strictObject({
  name: z.string().min(1),
  phase: z.enum(['before-write', 'post-land']),
  status: z.enum(['passed', 'failed', 'skipped-no-matching-paths']),
  argv: z.array(z.string()),
  matchedPaths: z.array(z.string()),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  detail: z.string().min(1),
  output: z.string(),
});
export type BatchLandCheckResult = z.infer<typeof BatchLandCheckResultSchema>;

export interface BatchLandCheckCandidates {
  readonly realCheckout: string;
  readonly realStaged: string;
  readonly writePaths: readonly string[];
  readonly removePaths: readonly string[];
}

function normalizeExtension(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function matchesExtensions(
  relativePath: string,
  extensions: readonly string[] | undefined,
): boolean {
  if (extensions === undefined || extensions.length === 0) return true;
  const lower = relativePath.toLowerCase();
  return extensions.some((ext) => lower.endsWith(normalizeExtension(ext)));
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_REPORT_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_REPORT_OUTPUT_CHARS)}\n...[truncated]`;
}

/**
 * Resolve the path arguments appended to a check command based on `passPaths` and `extensions`.
 *
 * `staged` resolves write paths inside `realStaged`; `landed` yields checkout-relative write
 * paths (`replace` + `add`, never deleted `remove` paths); `all-changed` yields checkout-relative
 * write and remove paths.
 */
export function selectCheckPaths(
  spec: BatchLandCheckSpec,
  phase: 'before-write' | 'post-land',
  candidates: BatchLandCheckCandidates,
): {
  readonly passPaths: BatchLandCheckPassPaths;
  readonly skipWhenNoMatchingPaths: boolean;
  readonly matchedRelativePaths: string[];
  readonly passedArgs: string[];
} {
  const passPaths: BatchLandCheckPassPaths =
    spec.passPaths ?? (phase === 'before-write' ? 'staged' : 'landed');
  const skipWhenNoMatchingPaths = spec.skipWhenNoMatchingPaths ?? passPaths !== 'none';
  if (passPaths === 'none') {
    return {
      passPaths,
      skipWhenNoMatchingPaths,
      matchedRelativePaths: [],
      passedArgs: [],
    };
  }
  const pool =
    passPaths === 'all-changed'
      ? [...candidates.writePaths, ...candidates.removePaths]
      : [...candidates.writePaths];
  const matchedRelativePaths = pool.filter((rel) =>
    matchesExtensions(rel, spec.extensions),
  );
  const passedArgs =
    passPaths === 'staged'
      ? matchedRelativePaths.map((rel) =>
          path.join(candidates.realStaged, ...rel.split('/')),
        )
      : matchedRelativePaths.map((rel) => (rel.startsWith('-') ? `./${rel}` : rel));
  return {
    passPaths,
    skipWhenNoMatchingPaths,
    matchedRelativePaths,
    passedArgs,
  };
}

/**
 * Execute one structured check specification against the checkout without invoking a shell.
 *
 * Strips inherited Bun inspector variables, bounds output and execution time, terminates any
 * stray descendants after the leader exits, and turns spawn failures or timeouts into a
 * structured `failed` result rather than throwing past rollback logic.
 */
export async function runBatchLandCheck(input: {
  readonly spec: BatchLandCheckSpec;
  readonly phase: 'before-write' | 'post-land';
  readonly candidates: BatchLandCheckCandidates;
  readonly signal?: AbortSignal;
}): Promise<BatchLandCheckResult> {
  input.signal?.throwIfAborted();
  const selection = selectCheckPaths(input.spec, input.phase, input.candidates);
  if (selection.passPaths !== 'none' && selection.matchedRelativePaths.length === 0) {
    if (selection.skipWhenNoMatchingPaths) {
      return {
        name: input.spec.name,
        phase: input.phase,
        status: 'skipped-no-matching-paths',
        argv: [...input.spec.argv],
        matchedPaths: [],
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        detail: `skipped check "${input.spec.name}": no matching paths for passPaths="${selection.passPaths}"`,
        output: '',
      };
    }
  }

  const argv: [string, ...string[]] = [...input.spec.argv, ...selection.passedArgs];
  const startedAt = Date.now();
  try {
    const outcome = await runFiniteCommand({
      argv,
      cwd: input.candidates.realCheckout,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: MAX_CHECK_OUTPUT_BYTES } },
      timeoutMs: input.spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    const stdoutText = commandText(outcome, 'stdout', {
      trim: false,
      invalid: 'replace',
    });
    const stderrText = commandText(outcome, 'stderr', {
      trim: false,
      invalid: 'replace',
    });
    const combined = truncateOutput(
      [stdoutText.trimEnd(), stderrText.trimEnd()].filter((s) => s.length > 0).join('\n'),
    );
    if (outcome.exitCode !== 0) {
      const how =
        outcome.exitCode === null
          ? `signal ${outcome.signal ?? 'unknown'}`
          : `exit ${outcome.exitCode}`;
      return {
        name: input.spec.name,
        phase: input.phase,
        status: 'failed',
        argv,
        matchedPaths: selection.matchedRelativePaths,
        exitCode: outcome.exitCode,
        timedOut: false,
        durationMs,
        detail: `check "${input.spec.name}" failed (${how})`,
        output: combined,
      };
    }
    return {
      name: input.spec.name,
      phase: input.phase,
      status: 'passed',
      argv,
      matchedPaths: selection.matchedRelativePaths,
      exitCode: 0,
      timedOut: false,
      durationMs,
      detail: `check "${input.spec.name}" passed`,
      output: combined,
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (overranCommandBound(error, 'timeout')) {
      return {
        name: input.spec.name,
        phase: input.phase,
        status: 'failed',
        argv,
        matchedPaths: selection.matchedRelativePaths,
        exitCode: null,
        timedOut: true,
        durationMs,
        detail: `check "${input.spec.name}" timed out after ${input.spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS} ms`,
        output: '',
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      name: input.spec.name,
      phase: input.phase,
      status: 'failed',
      argv,
      matchedPaths: selection.matchedRelativePaths,
      exitCode: null,
      timedOut: false,
      durationMs,
      detail: `check "${input.spec.name}" failed to execute: ${detail}`,
      output: detail,
    };
  }
}

/** Run a sequence of structured checks, stopping at the first failure. */
export async function runBatchLandChecks(input: {
  readonly specs: readonly BatchLandCheckSpec[];
  readonly phase: 'before-write' | 'post-land';
  readonly candidates: BatchLandCheckCandidates;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly passed: boolean;
  readonly results: BatchLandCheckResult[];
  readonly failedResult: BatchLandCheckResult | null;
}> {
  const results: BatchLandCheckResult[] = [];
  for (const spec of input.specs) {
    const result = await runBatchLandCheck({
      spec,
      phase: input.phase,
      candidates: input.candidates,
      signal: input.signal,
    });
    results.push(result);
    if (result.status === 'failed') {
      return { passed: false, results, failedResult: result };
    }
  }
  return { passed: true, results, failedResult: null };
}
