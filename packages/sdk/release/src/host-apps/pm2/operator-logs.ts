import { randomBytes } from 'node:crypto';
import { STAGE_OUTPUT_MAX_BYTES, STAGE_QUERY_TIMEOUT_MS } from '../../engine/command.ts';
import { type HostAppsLogSlice, HostAppsLogSliceSchema } from '../contract-events.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import { matchesHostAppsRestartBinding } from '../restart-observation.ts';
import { pm2CommandEnvironment } from './inventory.ts';
import type { createPm2FileLogReader } from './logs.ts';
import { pm2DeclaresFileLogs } from './logs.ts';
import {
  type Pm2OperatorContext,
  type ResolvedPm2Process,
  unresolvedTargetReason,
} from './operator-context.ts';
import { samePm2HostInstance } from './process.ts';
import { pm2ProcessScope } from './scope.ts';

const unavailable = (reason: string) =>
  HostAppsLogSliceSchema.parse({
    schema: 'host-apps-log-slice/v1',
    status: 'unavailable',
    reason,
  });

/** What `pm2 logs` printed, read back only if the process is still the one that was asked about. */
async function pm2CliLogSlice(input: {
  context: Pm2OperatorContext;
  target: string;
  selected: Extract<ResolvedPm2Process, { status: 'ok' }>;
  scope: NonNullable<ReturnType<typeof pm2ProcessScope>>;
  lines: number;
  options: HostAppsReadOptions;
}): Promise<HostAppsLogSlice> {
  const { context, selected, options } = input;
  const result = await context.capture({
    command: context.pm2,
    args: [
      'logs',
      String(selected.process.pm_id),
      '--nostream',
      '--raw',
      '--lines',
      String(input.lines),
    ],
    cwd: '/',
    ...pm2CommandEnvironment(context.pm2, input.scope),
    descendants: 'terminate-after-leader',
    ...options,
    timeoutMs: options.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  options.signal?.throwIfAborted();
  if (result.exitCode !== 0) return unavailable('source-unavailable');
  const after = await context.resolve(input.target, options);
  if (
    after.status !== 'ok' ||
    !samePm2HostInstance(selected.process, after.process) ||
    !matchesHostAppsRestartBinding(selected.row, after.row)
  )
    return HostAppsLogSliceSchema.parse({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'source-changed',
    });
  const bounded = Buffer.from(result.stdout).subarray(-1_048_576).toString('utf8');
  const values = bounded
    .split('\n')
    .filter((line) => line.length > 0 && !/^\/.*\.log last \d+ lines:$/.test(line))
    .slice(-input.lines);
  return HostAppsLogSliceSchema.parse({
    schema: 'host-apps-log-slice/v1',
    status: 'ok',
    identity: selected.row.identity,
    releaseSha: selected.row.releaseSha,
    catalogRevision: 0,
    lines: values,
    byteLength: Buffer.byteLength(values.join('\n')),
    cursor: `hal1_${randomBytes(32).toString('base64url')}`,
  });
}

/** One slice of a target's output: from its log files when it declares them, from `pm2 logs` otherwise. */
export async function pm2LogSlice(
  context: Pm2OperatorContext,
  readFileLogs: ReturnType<typeof createPm2FileLogReader>,
  target: string,
  lines: number,
  cursor: string | undefined,
  options: HostAppsReadOptions,
): Promise<HostAppsLogSlice> {
  options.signal?.throwIfAborted();
  const selected = await context.resolve(target, options);
  if (selected.status !== 'ok') return unavailable(unresolvedTargetReason(selected));
  const boundedLines = Math.min(Math.max(lines, 1), 1_000);
  const scope = pm2ProcessScope(selected.process);
  if (!scope) return unavailable('manager-scope-unproven');
  if (pm2DeclaresFileLogs(selected.process))
    return readFileLogs({
      process: selected.process,
      row: selected.row,
      lines: boundedLines,
      cursor,
      options,
      fence: async () => {
        const current = await context.resolve(target, options);
        return current.status === 'ok' ? current : null;
      },
    });
  if (cursor) return unavailable('cursor-unavailable');
  return pm2CliLogSlice({
    context,
    target,
    selected,
    scope,
    lines: boundedLines,
    options,
  });
}
