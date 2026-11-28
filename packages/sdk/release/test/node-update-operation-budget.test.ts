import { expect, test } from 'bun:test';
import {
  NODE_UPDATE_COMPILE_TIMEOUT_MS,
  NODE_UPDATE_INSTALL_TIMEOUT_MS,
} from '../src/node/update/apply.ts';
import {
  NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS,
  NODE_UPDATE_TRANSFER_TIMEOUT_MS,
} from '../src/node/update/contract.ts';
import {
  NODE_UPDATE_ABORT_GRACE_MS,
  NODE_UPDATE_TAIL_STEP_MS,
  NodeUpdateTailStepSchema,
} from '../src/node/update/operation-budget.ts';
import { resolveNodeUpdateDeadlineMs } from '../src/node/update/operation-deadline.ts';
import { previousWritersBudgetMs } from '../src/node/update/previous-writers.ts';
import { renderNodeSurfaceUpdateUnits } from '../src/node/update/surface-update-unit.ts';
import {
  NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
  RESIDENT_PROOF_WINDOW_MS,
} from '../src/node/update/verification.ts';

/** The value of one `Key=` line of a rendered unit, as a number of seconds. */
function unitSeconds(unit: string, key: string): number {
  const line = unit.split('\n').find((entry) => entry.startsWith(`${key}=`));
  if (line === undefined) throw new Error(`the unit declares no ${key}`);
  return Number(line.slice(key.length + 1));
}

test('an apply deadline covers delivery, compile, install and both self-verifications', () => {
  const steps =
    NODE_UPDATE_TRANSFER_TIMEOUT_MS +
    previousWritersBudgetMs() +
    NODE_UPDATE_COMPILE_TIMEOUT_MS +
    NODE_UPDATE_INSTALL_TIMEOUT_MS +
    2 * NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS;
  expect(resolveNodeUpdateDeadlineMs({ mode: 'apply' })).toBeGreaterThanOrEqual(steps);
  /* A declared slow source moves the deadline by its own transfer bound. */
  expect(
    resolveNodeUpdateDeadlineMs({
      mode: 'apply',
      sourceTimeoutMs: NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS,
    }),
  ).toBeGreaterThanOrEqual(
    steps - NODE_UPDATE_TRANSFER_TIMEOUT_MS + NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS,
  );
});

test('a check deadline covers delivery and a self-verification that keeps every step bound', () => {
  /* The self-verification sum holds at least the two windows a slow node spends on it. */
  expect(NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS).toBeGreaterThanOrEqual(
    30_000 + RESIDENT_PROOF_WINDOW_MS,
  );
  expect(resolveNodeUpdateDeadlineMs({ mode: 'check' })).toBeGreaterThanOrEqual(
    NODE_UPDATE_TRANSFER_TIMEOUT_MS + NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
  );
  expect(
    resolveNodeUpdateDeadlineMs({
      mode: 'check',
      sourceTimeoutMs: NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS,
    }),
  ).toBeGreaterThanOrEqual(
    NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS + NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
  );
});

test('the Linux unit outlasts the longest apply and lets a started installer finish when stopped', () => {
  const { service } = renderNodeSurfaceUpdateUnits({ binRoot: '/usr/local/bin' });
  /* What an operation asked to stop may still run: its installer, what follows it, wind-down, tail. */
  const afterStop =
    NODE_UPDATE_INSTALL_TIMEOUT_MS +
    NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS +
    NODE_UPDATE_ABORT_GRACE_MS +
    NodeUpdateTailStepSchema.options.length * NODE_UPDATE_TAIL_STEP_MS;
  /* The deadline with the largest declared transfer, reached as an installer starts. */
  const worstApply =
    resolveNodeUpdateDeadlineMs({
      mode: 'apply',
      sourceTimeoutMs: NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS,
    }) + afterStop;
  const execStartPostAllowance = 5 * 60_000;
  expect(unitSeconds(service, 'TimeoutStartSec') * 1000).toBeGreaterThanOrEqual(
    worstApply + execStartPostAllowance,
  );
  /* A stop signals the updater alone; the installer it started finishes within its bound. */
  expect(service).toContain('KillMode=mixed');
  expect(service).not.toContain('KillMode=control-group');
  expect(unitSeconds(service, 'TimeoutStopSec') * 1000).toBeGreaterThanOrEqual(afterStop);
});
