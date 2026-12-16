import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  attachFailedRoleLogs,
  collectFailedRoleLogTails,
  formatFailedRoleLogTails,
  readAttachedFailedRoleLogs,
} from '../../cli/failed-role-logs.ts';
import type { ReleaseProcessContext } from '../../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { getReleaseProcesses, type ReleaseProject } from '../../contract/project.ts';
import { compileRuntimeErrorPatterns } from '../../contract/runtime-error-signals.ts';
import { ReleaseLogOffsetsSchema } from '../evidence-schema.ts';
import type { ReleaseLayout } from '../layout.ts';
import type { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { releaseProcessContextFor } from '../release-process-context.ts';

async function fileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
}

export async function captureLogOffsets(
  project: ReleaseProject,
  stateRoot: string,
  context?: ReleaseProcessContext,
) {
  const offsets: Record<
    string,
    { error: number; combined: number; journalCursor?: string }
  > = {};
  for (const process of getReleaseProcesses(project)) {
    const managedBinding =
      project.processSupervisor.runtimeBindings?.kind === 'systemd'
        ? project.processSupervisor.runtimeBindings.processes[process.name]
        : undefined;
    let journalCursor: string | undefined;
    if (managedBinding?.boot?.logLifecycle) {
      if (!context || !project.processSupervisor.captureRuntimeLogCursor) {
        throw new Error('Managed log capture requires a supervisor cursor contract');
      }
      journalCursor = await project.processSupervisor.captureRuntimeLogCursor(
        context,
        process.name,
      );
    }
    offsets[process.name] = {
      error: await fileSize(path.join(stateRoot, process.logs.error)),
      combined: await fileSize(path.join(stateRoot, process.logs.combined)),
      ...(journalCursor ? { journalCursor } : {}),
    };
  }
  return ReleaseLogOffsetsSchema.parse(offsets);
}

async function readLogDelta(filePath: string, offset: number): Promise<string> {
  try {
    const content = await readFile(filePath);
    return content.subarray(content.length >= offset ? offset : 0).toString('utf8');
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
}

/**
 * The first line a pattern matches, so a refusal can quote what it found.
 *
 * `pattern.test(text)` over a whole delta answers *whether* and never *what*,
 * and the difference decided a release: `matched \bError\b` was true of an
 * ndjson field named `errorName` inside an entry the application had itself
 * classified as a handled warning, and the reader could not see that from the
 * refusal. Bounded, because a log line is written by the application and may be
 * long; single-lined, because the failure is one line of output.
 */
const QUOTED_LINE_BYTES = 300;

function matchedLine(
  text: string,
  pattern: RegExp,
  exclusions: readonly RegExp[],
): string | null {
  for (const line of text.split('\n')) {
    /* A global pattern carries lastIndex between calls; each line starts fresh. */
    pattern.lastIndex = 0;
    if (!pattern.test(line)) continue;
    if (exclusions.some((exclusion) => exclusion.test(line))) continue;
    const trimmed = line.trim();
    const bytes = Buffer.from(trimmed);
    return bytes.length <= QUOTED_LINE_BYTES
      ? trimmed
      : `${bytes.subarray(0, QUOTED_LINE_BYTES).toString()}…`;
  }
  return null;
}

export async function assertNoNewRuntimeErrors(
  project: ReleaseProject,
  stateRoot: string,
  offsets: z.infer<typeof ReleaseLogOffsetsSchema>,
  context?: ReleaseProcessContext,
): Promise<void> {
  const errorPatterns = compileRuntimeErrorPatterns(project.runtimeErrorSignals.errorLog);
  const combinedPatterns = compileRuntimeErrorPatterns(
    project.runtimeErrorSignals.combinedLog,
  );
  const errorExclusions = compileRuntimeErrorPatterns(
    project.runtimeErrorSignals.errorLogExclusions ?? [],
  );
  const combinedExclusions = compileRuntimeErrorPatterns(
    project.runtimeErrorSignals.combinedLogExclusions ?? [],
  );
  /** The first pattern, in declaration order, that a line of `text` matches past the exclusions. */
  const firstMatch = (
    text: string,
    patterns: readonly RegExp[],
    exclusions: readonly RegExp[],
  ) =>
    patterns
      .map((pattern) => ({ pattern, line: matchedLine(text, pattern, exclusions) }))
      .find((candidate) => candidate.line !== null);
  for (const process of getReleaseProcesses(project)) {
    const offset = offsets[process.name];
    if (!offset) throw new Error(`Missing log offsets for ${process.name}`);
    const errorLog = await readLogDelta(
      path.join(stateRoot, process.logs.error),
      offset.error,
    );
    /*
     * Each field is read against the file it names, and nothing is redirected.
     * `errorLog` patterns for a process whose unit merges the streams are
     * refused at declaration time, with `combinedLog` named as where they
     * belong — the alternative was widening them here, silently, to every line
     * the application writes.
     */
    let matched = firstMatch(errorLog, errorPatterns, errorExclusions);
    if (!matched && offset.journalCursor) {
      if (!context || !project.processSupervisor.scanRuntimeLogSince) {
        throw new Error(`Managed journal reader is unavailable: ${process.name}`);
      }
      /* The journal is read page by page, so an application that logs a great deal is read whole. */
      await project.processSupervisor.scanRuntimeLogSince(
        context,
        process.name,
        offset.journalCursor,
        (page) => {
          matched = firstMatch(page, combinedPatterns, combinedExclusions);
          return matched !== undefined;
        },
      );
    } else if (!matched) {
      matched = firstMatch(
        await readLogDelta(path.join(stateRoot, process.logs.combined), offset.combined),
        combinedPatterns,
        combinedExclusions,
      );
    }
    if (matched) {
      throw new Error(
        `New runtime error in ${process.name}: matched ${matched.pattern.source} in: ${matched.line}`,
      );
    }
  }
}

/**
 * Collect and attach bounded, secret-redacted role log tails when `activate` or `verify` fails,
 * skipping collection when tails were already captured earlier or when an explicit empty `roles`
 * list is supplied. Always rethrows `error`.
 */
export async function reportStageFailureLogs(
  error: unknown,
  options: ReleaseOptions,
  layout: ReleaseLayout,
  logOffsets: NonNullable<Awaited<ReturnType<typeof readReleaseMetadata>>['logOffsets']>,
  privateEnvironment: PrivateRuntimeEnvironment,
  roles?: readonly string[],
): Promise<never> {
  if (
    options.processMode !== 'filesystem' &&
    error instanceof Error &&
    (roles === undefined || roles.length > 0)
  ) {
    const existing = readAttachedFailedRoleLogs(error);
    if (existing.length > 0) {
      for (const line of formatFailedRoleLogTails(existing)) console.error(line);
    } else {
      const tails = await collectFailedRoleLogTails({
        project: options.project,
        stateRoot: layout.stateRoot,
        offsets: logOffsets,
        context: releaseProcessContextFor(options),
        privateEnvironment,
        extraSecrets: Object.values(options.nodeIssuedDatabase),
        ...(roles !== undefined ? { roles } : {}),
        // tolerates: failed log tail collection is diagnostic only and must never hide the stage error.
      }).catch(() => []);
      if (tails.length > 0) {
        attachFailedRoleLogs(error, tails);
        for (const line of formatFailedRoleLogTails(tails)) console.error(line);
      }
    }
  }
  throw error;
}
