import { z } from 'zod';
import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import {
  type HostAppsRestartResult,
  HostAppsRestartResultSchema,
} from '../host-apps/contract-events.ts';
import { HostAppManagementSchema } from '../host-apps/management-contract.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import type { AppsCommandContext } from './command-context.ts';
import { createDefaultAppsUnitController } from './console-unit-controller.ts';
import { appsApplicationLabel } from './presenters.ts';

/** Per-row result entry for `devkit apps start | stop | restart <project|deployment|target>`. */
export const HostAppsControlRowOutcomeSchema = z.strictObject({
  selector: z.string().min(1),
  unit: z.string().min(1).nullable(),
  management: HostAppManagementSchema,
  status: z.enum([
    'ok',
    'started',
    'stopped',
    'restarted',
    'not-ready',
    'unsupported',
    'failed',
    'cancelled',
  ]),
  detail: z.string().optional(),
});

/** Structured outcome for unified `devkit apps start | stop | restart` actions. */
export const HostAppsControlBatchResultSchema = z.strictObject({
  schema: z.literal('host-apps-control/v1'),
  action: z.enum(['start', 'stop', 'restart']),
  target: z.string().min(1),
  status: z.enum(['ok', 'not-found', 'failed', 'unsupported', 'cancelled']),
  results: z.array(HostAppsControlRowOutcomeSchema),
});
export type HostAppsControlBatchResult = z.infer<typeof HostAppsControlBatchResultSchema>;

/** Union output of `devkit apps restart`: preserves single-release `HostAppsRestartResult`. */
export const HostAppsRestartOrControlResultSchema = z.union([
  HostAppsRestartResultSchema,
  HostAppsControlBatchResultSchema,
]);

/** Structured output for multi-row `devkit apps logs <project|deployment>`. */
export const HostAppsMultiLogsResultSchema = z.strictObject({
  schema: z.literal('host-apps-multi-logs/v1'),
  status: z.enum(['ok', 'unavailable']),
  target: z.string().min(1),
  targets: z.array(z.string().min(1)),
  lines: z.array(z.string()),
  entries: z.array(
    z.strictObject({
      target: z.string().min(1),
      label: z.string().min(1),
      ts: z.string().nullable(),
      line: z.string(),
    }),
  ),
  errors: z.array(
    z.strictObject({
      target: z.string().min(1),
      status: z.string().min(1),
      reason: z.string().optional(),
    }),
  ),
});
export type HostAppsMultiLogsResult = z.infer<typeof HostAppsMultiLogsResultSchema>;

/**
 * Resolve `<project | deployment | target>` against live snapshot rows in specificity order:
 * 1. Exact selector, unit, or `alias/process`;
 * 2. Exact deployment alias or `project/deployment/environment`;
 * 3. Project ID (`identity.projectId`).
 */
export function resolveAppsTargetRows(
  snapshot: Pick<HostAppsSnapshot, 'rows'>,
  target: string,
): HostAppRow[] {
  const exact = snapshot.rows.filter(
    (row) =>
      row.selector === target ||
      row.unit === target ||
      `${row.alias}/${row.process}` === target,
  );
  if (exact.length > 0) return exact;
  const deployment = snapshot.rows.filter(
    (row) =>
      row.alias === target ||
      `${row.identity.projectId}/${row.identity.deploymentId}/${row.identity.environment}` ===
        target,
  );
  if (deployment.length > 0) return deployment;
  return snapshot.rows.filter((row) => row.identity.projectId === target);
}

function controllerFor(context: AppsCommandContext, persist: boolean) {
  return (
    context.controlUnits ??
    createDefaultAppsUnitController(process.platform, {
      surface: 'apps-console',
      ...(persist ? { persist: true } : {}),
    })
  );
}

/** Execute `start`, `stop`, or `restart` across all matched rows (`release`, `declared`, `ad-hoc`). */
export async function executeAppsControlAction(input: {
  readonly context: AppsCommandContext;
  readonly action: 'start' | 'stop' | 'restart';
  readonly target: string;
  readonly persist?: boolean;
  readonly signal?: AbortSignal;
}): Promise<HostAppsControlBatchResult> {
  const operator = await input.context.operator();
  const snapshot = await operator.snapshot();
  const rows = resolveAppsTargetRows(snapshot, input.target);
  if (rows.length === 0) {
    return HostAppsControlBatchResultSchema.parse({
      schema: 'host-apps-control/v1',
      action: input.action,
      target: input.target,
      status: 'not-found',
      results: [],
    });
  }

  const results: Array<z.infer<typeof HostAppsControlRowOutcomeSchema>> = [];
  const control = controllerFor(input.context, Boolean(input.persist));

  const releaseRows = rows.filter((row) => row.management === 'release');
  const declaredRows = rows.filter((row) => row.management === 'declared');
  const adHocRows = rows.filter((row) => row.management === 'ad-hoc');

  for (const row of releaseRows) {
    const readOpts = {
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: 300_000,
    };
    if (input.action === 'restart') {
      const outcome = await operator.restart(row.selector, undefined, readOpts);
      results.push({
        selector: row.selector,
        unit: row.unit,
        management: 'release',
        status:
          outcome.status === 'restarted'
            ? 'restarted'
            : outcome.status === 'cancelled'
              ? 'cancelled'
              : outcome.status === 'not-ready'
                ? 'not-ready'
                : outcome.status === 'unsupported-contract'
                  ? 'unsupported'
                  : 'failed',
        ...('reason' in outcome ? { detail: outcome.reason } : {}),
      });
    } else if (input.action === 'stop') {
      const outcome = await operator.stopTarget(row.selector, readOpts);
      results.push({
        selector: row.selector,
        unit: row.unit,
        management: 'release',
        status:
          outcome.status === 'stopped'
            ? 'stopped'
            : outcome.status === 'unsupported-contract'
              ? 'unsupported'
              : 'failed',
        ...('detail' in outcome && outcome.detail ? { detail: outcome.detail } : {}),
      });
    } else {
      const outcome = await operator.startTarget(row.selector, readOpts);
      results.push({
        selector: row.selector,
        unit: row.unit,
        management: 'release',
        status:
          outcome.status === 'started'
            ? 'started'
            : outcome.status === 'not-ready'
              ? 'not-ready'
              : outcome.status === 'unsupported-contract'
                ? 'unsupported'
                : 'failed',
        ...('detail' in outcome && outcome.detail ? { detail: outcome.detail } : {}),
      });
    }
  }

  if (declaredRows.length > 0) {
    const validDeclared = declaredRows.filter(
      (row): row is HostAppRow & { unit: string } => row.unit !== null,
    );
    for (const row of declaredRows) {
      if (row.unit === null) {
        results.push({
          selector: row.selector,
          unit: null,
          management: 'declared',
          status: 'unsupported',
          detail: 'row has no supervisor unit',
        });
      }
    }
    if (validDeclared.length > 0) {
      const units = validDeclared.map((row) => row.unit);
      const outcome = await control({
        action: input.action,
        units,
        target: {
          kind: 'dev-stand',
          id: input.target,
          roles: validDeclared.map((row) => row.process),
          units,
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
      for (const row of validDeclared) {
        results.push({
          selector: row.selector,
          unit: row.unit,
          management: 'declared',
          status: outcome.status,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
        });
      }
    }
  }

  for (const row of adHocRows) {
    if (row.unit === null) {
      results.push({
        selector: row.selector,
        unit: null,
        management: 'ad-hoc',
        status: 'unsupported',
        detail: 'row has no supervisor unit',
      });
      continue;
    }
    const outcome = await control({
      action: input.action,
      units: [row.unit],
      target: {
        kind: 'ad-hoc',
        id: row.alias,
        roles: [row.process],
        units: [row.unit],
      },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    results.push({
      selector: row.selector,
      unit: row.unit,
      management: 'ad-hoc',
      status: outcome.status,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    });
  }

  const okSet = new Set(['ok', 'started', 'stopped', 'restarted']);
  const allOk = results.length > 0 && results.every((entry) => okSet.has(entry.status));
  const anyCancelled = results.some((entry) => entry.status === 'cancelled');
  const allUnsupported =
    results.length > 0 && results.every((entry) => entry.status === 'unsupported');
  const status = allOk
    ? 'ok'
    : anyCancelled
      ? 'cancelled'
      : allUnsupported
        ? 'unsupported'
        : 'failed';
  return HostAppsControlBatchResultSchema.parse({
    schema: 'host-apps-control/v1',
    action: input.action,
    target: input.target,
    status,
    results,
  });
}

/**
 * Execute `devkit apps restart <target>`: preserves the exact `HostAppsRestartResultSchema`
 * contract for single catalog release targets and not-found selectors, while seamlessly supporting
 * declared stands, ad-hoc processes, and multi-row projects/deployments.
 */
export async function executeAppsRestart(input: {
  readonly context: AppsCommandContext;
  readonly target: string;
  readonly signal?: AbortSignal;
}): Promise<HostAppsRestartResult | HostAppsControlBatchResult> {
  const operator = await input.context.operator();
  const snapshot = await operator.snapshot();
  const rows = resolveAppsTargetRows(snapshot, input.target);
  if (rows.length === 0 || (rows.length === 1 && rows[0]?.management === 'release')) {
    const selectorTarget = rows.length === 1 && rows[0] ? rows[0].selector : input.target;
    return await operator.restart(selectorTarget, undefined, {
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: 300_000,
    });
  }
  return await executeAppsControlAction({
    context: input.context,
    action: 'restart',
    target: input.target,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

/** Render human-readable summary for a unified control batch result. */
export function renderAppsControlBatchResult(result: HostAppsControlBatchResult): string {
  if (result.status === 'not-found') {
    return `apps ${result.action}: not-found (${sanitizeTerminalText(result.target)})\n`;
  }
  const lines = [
    `apps ${result.action} ${sanitizeTerminalText(result.target)}: ${result.status}`,
  ];
  for (const entry of result.results) {
    const detail = entry.detail ? ` · ${sanitizeTerminalText(entry.detail)}` : '';
    lines.push(
      `  ${sanitizeTerminalText(entry.selector)} [${entry.management}] ${entry.status}${detail}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Read and merge bounded logs across multiple matched rows of a project or deployment. */
export async function readMultiTargetAppsLogs(input: {
  readonly context: AppsCommandContext;
  readonly target: string;
  readonly rows: readonly HostAppRow[];
  readonly lines: number;
  readonly since?: string;
  readonly match?: string;
}): Promise<HostAppsMultiLogsResult> {
  const operator = await input.context.operator();
  const entries: Array<{
    target: string;
    label: string;
    ts: string | null;
    line: string;
    order: number;
  }> = [];
  const errors: Array<{ target: string; status: string; reason?: string }> = [];
  let order = 0;

  const slices = await Promise.all(
    input.rows.map(async (row) => ({
      row,
      slice: await operator.logSlice(row.selector, input.lines, undefined, {
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.match !== undefined ? { match: input.match } : {}),
      }),
    })),
  );

  for (const { row, slice } of slices) {
    const label = appsApplicationLabel(row);
    if (slice.status !== 'ok') {
      errors.push({
        target: row.selector,
        status: slice.status,
        ...('reason' in slice ? { reason: slice.reason } : {}),
      });
      continue;
    }
    if (slice.entries && slice.entries.length > 0) {
      for (const entry of slice.entries) {
        entries.push({
          target: row.selector,
          label,
          ts: entry.ts,
          line: entry.line,
          order: order++,
        });
      }
    } else {
      for (const line of slice.lines) {
        entries.push({
          target: row.selector,
          label,
          ts: null,
          line,
          order: order++,
        });
      }
    }
  }

  entries.sort((left, right) => {
    if (left.ts && right.ts && left.ts !== right.ts) {
      return left.ts.localeCompare(right.ts);
    }
    return left.order - right.order;
  });
  const bounded = entries.slice(-input.lines);
  return HostAppsMultiLogsResultSchema.parse({
    schema: 'host-apps-multi-logs/v1',
    status: errors.length === input.rows.length ? 'unavailable' : 'ok',
    target: input.target,
    targets: input.rows.map((row) => row.selector),
    lines: bounded.map((entry) => `[${entry.label}] ${entry.line}`),
    entries: bounded.map(({ target, label, ts, line }) => ({ target, label, ts, line })),
    errors,
  });
}

/** Stream merged live logs across multiple matched rows of a project or deployment until signal abort. */
export async function followMultiTargetAppsLogs(input: {
  readonly context: AppsCommandContext;
  readonly target: string;
  readonly rows: readonly HostAppRow[];
  readonly lines: number;
  readonly since?: string;
  readonly match?: string;
  readonly json: boolean;
}): Promise<number> {
  const operator = await input.context.operator();
  const cursors = new Map<string, string>();
  const labels = new Map(
    input.rows.map((row) => [row.selector, appsApplicationLabel(row)]),
  );
  const abort = new AbortController();
  const stop = () => abort.abort();
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) process.on(sig, stop);
  try {
    let firstPass = true;
    while (!abort.signal.aborted) {
      for (const row of input.rows) {
        if (abort.signal.aborted) break;
        const cursor = cursors.get(row.selector);
        const slice = await operator.logSlice(
          row.selector,
          firstPass ? input.lines : 200,
          cursor,
          {
            ...(input.since !== undefined && cursor === undefined
              ? { since: input.since }
              : {}),
            ...(input.match !== undefined ? { match: input.match } : {}),
          },
        );
        if (slice.status === 'ok') {
          cursors.set(row.selector, slice.cursor);
          const label = labels.get(row.selector) ?? row.process;
          for (const line of slice.lines) {
            if (input.json) {
              input.context.write(
                `${JSON.stringify({ target: row.selector, label, line })}\n`,
              );
            } else {
              input.context.write(
                `[${sanitizeTerminalText(label)}] ${sanitizeTerminalText(line)}\n`,
              );
            }
          }
        }
      }
      firstPass = false;
      if (abort.signal.aborted) break;
      await Bun.sleep(500);
    }
    return 0;
  } finally {
    for (const sig of signals) process.off(sig, stop);
  }
}
