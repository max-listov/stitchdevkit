import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import type { ReleaseProcessContext } from '../../contract/adapters.ts';
import { getReleaseProcesses, type ReleaseProject } from '../../contract/project.ts';
import { compileRuntimeErrorPatterns } from '../../contract/runtime-error-signals.ts';
import { ReleaseLogOffsetsSchema } from '../evidence-schema.ts';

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
  for (const process of getReleaseProcesses(project)) {
    const offset = offsets[process.name];
    if (!offset) throw new Error(`Missing log offsets for ${process.name}`);
    const errorLog = await readLogDelta(
      path.join(stateRoot, process.logs.error),
      offset.error,
    );
    let combinedLog: string;
    if (offset.journalCursor) {
      if (!context || !project.processSupervisor.readRuntimeLogSince) {
        throw new Error(`Managed journal reader is unavailable: ${process.name}`);
      }
      combinedLog = await project.processSupervisor.readRuntimeLogSince(
        context,
        process.name,
        offset.journalCursor,
      );
    } else {
      combinedLog = await readLogDelta(
        path.join(stateRoot, process.logs.combined),
        offset.combined,
      );
    }
    /*
     * Each field is read against the file it names, and nothing is redirected.
     * `errorLog` patterns for a process whose unit merges the streams are
     * refused at declaration time, with `combinedLog` named as where they
     * belong — the alternative was widening them here, silently, to every line
     * the application writes.
     */
    const matched =
      errorPatterns
        .map((pattern) => ({
          pattern,
          line: matchedLine(errorLog, pattern, errorExclusions),
        }))
        .find((candidate) => candidate.line !== null) ??
      combinedPatterns
        .map((pattern) => ({
          pattern,
          line: matchedLine(combinedLog, pattern, combinedExclusions),
        }))
        .find((candidate) => candidate.line !== null);
    if (matched) {
      throw new Error(
        `New runtime error in ${process.name}: matched ${matched.pattern.source} in: ${matched.line}`,
      );
    }
  }
}
