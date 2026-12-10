import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import type { ReleaseLogOffsetsSchema } from '../engine/evidence-schema.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';

export const FailedRoleLogTailSchema = z.strictObject({
  role: z.string().min(1),
  source: z.enum(['error-log', 'combined-log', 'journal']),
  lines: z.array(z.string()),
  truncated: z.boolean(),
});
export type FailedRoleLogTail = z.infer<typeof FailedRoleLogTailSchema>;

const DEFAULT_MAX_LINES = 40;
const DEFAULT_MAX_BYTES = 8_192;
const MIN_SECRET_LENGTH = 4;

const FAILED_ROLE_LOGS_SYMBOL = Symbol.for('stitchdevkit.failedRoleLogs');

/** Attach bounded failed role log tails to an error without altering its message or type. */
export function attachFailedRoleLogs<T extends Error>(
  error: T,
  tails: readonly FailedRoleLogTail[],
): T {
  if (tails.length === 0) return error;
  Object.defineProperty(error, FAILED_ROLE_LOGS_SYMBOL, {
    value: tails,
    enumerable: false,
    configurable: true,
  });
  return error;
}

/** Read failed role log tails attached to an error or its cause chain. */
export function readAttachedFailedRoleLogs(error: unknown): FailedRoleLogTail[] {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'object') {
      try {
        const attached = Reflect.get(current, FAILED_ROLE_LOGS_SYMBOL);
        if (Array.isArray(attached) && attached.length > 0) {
          return attached.map((entry) => FailedRoleLogTailSchema.parse(entry));
        }
        if ('cause' in current) {
          current = Reflect.get(current, 'cause');
          continue;
        }
      } catch {
        // tolerates: unreadable or throwing property getters on untrusted error causes.
        break;
      }
    }
    break;
  }
  return [];
}

/** Redact private runtime environment secret values before displaying role logs. */
export function redactSecretValues(
  text: string,
  privateEnvironment?: PrivateRuntimeEnvironment,
): string {
  if (!privateEnvironment) return text;
  const secrets = Object.values(privateEnvironment)
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length);
  let redacted = text;
  for (const secret of secrets) {
    if (redacted.includes(secret)) {
      redacted = redacted.replaceAll(secret, '[REDACTED]');
    }
  }
  return redacted;
}

function boundTailLines(
  rawText: string,
  maxLines: number,
  maxBytes: number,
  privateEnvironment?: PrivateRuntimeEnvironment,
): { lines: string[]; truncated: boolean } {
  const sanitized = redactSecretValues(rawText, privateEnvironment)
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => sanitizeTerminalText(line).trimEnd())
    .filter((line) => line.length > 0);
  if (sanitized.length === 0) return { lines: [], truncated: false };
  let truncated = sanitized.length > maxLines;
  const slice = sanitized.slice(-maxLines);
  const kept: string[] = [];
  let bytes = 0;
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const line = slice[index] ?? '';
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  kept.reverse();
  return { lines: kept, truncated };
}

async function readDeltaOrTail(filePath: string, offset: number): Promise<string> {
  try {
    const content = await readFile(filePath);
    if (content.length === 0) return '';
    const start = offset > 0 && content.length > offset ? offset : 0;
    return content.subarray(start).toString('utf8');
  } catch (error) {
    if (isMissing(error)) return '';
    return '';
  }
}

/**
 * Collect bounded, secret-redacted log tails for the project's roles when activation
 * or verification fails. Fail-open: unreadable log files never mask the root error.
 */
export async function collectFailedRoleLogTails(input: {
  readonly project: Pick<ReleaseProject, 'processes'> & {
    readonly processSupervisor?: Pick<
      ReleaseProject['processSupervisor'],
      'readRuntimeLogSince'
    >;
  };
  readonly stateRoot: string;
  readonly offsets?: z.infer<typeof ReleaseLogOffsetsSchema>;
  readonly context?: ReleaseProcessContext;
  readonly privateEnvironment?: PrivateRuntimeEnvironment;
  readonly roles?: readonly string[];
  readonly maxLines?: number;
  readonly maxBytes?: number;
}): Promise<FailedRoleLogTail[]> {
  const maxLines = input.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const roleFilter = input.roles && input.roles.length > 0 ? new Set(input.roles) : null;
  const tails: FailedRoleLogTail[] = [];

  for (const proc of input.project.processes) {
    if (roleFilter !== null && !roleFilter.has(proc.name)) continue;
    const offset = input.offsets?.[proc.name];
    const errorRaw = await readDeltaOrTail(
      path.join(input.stateRoot, proc.logs.error),
      offset?.error ?? 0,
    );
    const errorTail = boundTailLines(
      errorRaw,
      maxLines,
      maxBytes,
      input.privateEnvironment,
    );
    if (errorTail.lines.length > 0) {
      tails.push(
        FailedRoleLogTailSchema.parse({
          role: proc.name,
          source: 'error-log',
          lines: errorTail.lines,
          truncated: errorTail.truncated,
        }),
      );
      continue;
    }

    let combinedRaw = '';
    let source: 'combined-log' | 'journal' = 'combined-log';
    if (
      offset?.journalCursor &&
      input.context &&
      input.project.processSupervisor?.readRuntimeLogSince
    ) {
      source = 'journal';
      combinedRaw = await input.project.processSupervisor
        .readRuntimeLogSince(input.context, proc.name, offset.journalCursor)
        // tolerates: supervisor journal read errors must not obscure the original failure.
        .catch(() => '');
    } else {
      combinedRaw = await readDeltaOrTail(
        path.join(input.stateRoot, proc.logs.combined),
        offset?.combined ?? 0,
      );
    }
    const combinedTail = boundTailLines(
      combinedRaw,
      maxLines,
      maxBytes,
      input.privateEnvironment,
    );
    if (combinedTail.lines.length > 0) {
      tails.push(
        FailedRoleLogTailSchema.parse({
          role: proc.name,
          source,
          lines: combinedTail.lines,
          truncated: combinedTail.truncated,
        }),
      );
    }
  }
  return tails;
}

/** Format failed role log tails for immediate human or agent inspection (0 ANSI escapes). */
export function formatFailedRoleLogTails(tails: readonly FailedRoleLogTail[]): string[] {
  const lines: string[] = [];
  for (const tail of tails) {
    if (tail.lines.length === 0) continue;
    const suffix = tail.truncated
      ? `${tail.source}, last ${tail.lines.length} lines, truncated`
      : `${tail.source}, last ${tail.lines.length} lines`;
    lines.push(`  role log    ${tail.role} (${suffix}):`);
    for (const entry of tail.lines) {
      lines.push(`    | ${sanitizeTerminalText(entry)}`);
    }
  }
  return lines;
}
