import { probeProcessOwner } from 'stitchkit/process';
import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import { permitsStopExit } from '../contract/stop-exit-policy.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from '../engine/command.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { snapshots } from './pm2-inspection.ts';
import { maintenanceInstance } from './pm2-manager-identity.ts';
import type {
  Pm2PredecessorMaintenanceReceipt,
  Pm2PredecessorMaintenanceRequest,
} from './pm2-predecessor-maintenance-contract.ts';
import {
  assertMaintenanceScope,
  maintenancePredecessors,
  maintenanceRows,
} from './pm2-predecessor-maintenance-preflight.ts';
import {
  persistMaintenanceReceipt,
  readMaintenanceReceipt,
} from './pm2-predecessor-maintenance-state.ts';
import {
  assertPm2PredecessorResourcesReleased,
  assertPm2PredecessorResourcesStillReleased,
  capturePm2PredecessorResources,
} from './pm2-predecessor-resources.ts';
import { Pm2StopRowSchema, stopInstanceDigest } from './pm2-stop-instance.ts';
import { capturePm2StopLog } from './pm2-stop-log.ts';

function assertCaptured(
  expected: Pm2PredecessorMaintenanceRequest['processes'][number],
  actual: Pm2PredecessorMaintenanceRequest['processes'][number] | undefined,
) {
  if (
    !actual ||
    expected.pid !== actual.pid ||
    expected.pmId !== actual.pmId ||
    expected.sha !== actual.sha ||
    expected.generationDigest !== actual.generationDigest ||
    expected.instanceDigest !== actual.instanceDigest ||
    canonicalJson(expected.instance) !== canonicalJson(actual.instance) ||
    expected.requiredTimeoutMs !== actual.requiredTimeoutMs
  )
    throw new Error(`pm2-maintenance-instance-changed: ${expected.name}`);
}

async function assertRestarted(
  options: ReleaseOptions,
  request: Pm2PredecessorMaintenanceRequest,
  expected: Pm2PredecessorMaintenanceRequest['processes'][number],
  record: Pm2PredecessorMaintenanceReceipt['processes'][number],
) {
  const apps = await maintenanceRows(options, request.scope);
  const row = Pm2StopRowSchema.parse(apps.find((one) => one.name === expected.name));
  if (
    !record.after ||
    record.status !== 'restarted' ||
    !record.exit ||
    row.pid !== record.after.pid ||
    row.pm_id !== expected.pmId ||
    row.pm2_env.status !== 'online' ||
    row.pm2_env.kill_timeout !== expected.requiredTimeoutMs ||
    stopInstanceDigest(row) !== record.after.instanceDigest
  )
    throw new Error(`pm2-maintenance-restarted-row-drift: ${expected.name}`);
  const owner = await probeProcessOwner(record.after.pid, record.after.instance);
  if (owner.identity !== 'matched' || owner.liveness !== 'alive')
    throw new Error(`pm2-maintenance-restarted-epoch-drift: ${expected.name}`, {
      cause: owner.cause,
    });
  if (!record.released) throw new Error('pm2-maintenance-resource-closure-unproven');
  await assertPm2PredecessorResourcesStillReleased(
    record.resources ?? expected.resources,
    record.released,
    canonicalDigest({ request: canonicalDigest(request), name: expected.name }),
  );
}

/** All rows are admitted together; a failed maintenance restart never starts or verifies the candidate. */
export async function executePm2PredecessorMaintenance(
  options: ReleaseOptions,
  request: Pm2PredecessorMaintenanceRequest,
): Promise<Pm2PredecessorMaintenanceReceipt> {
  const names = request.processes.map((row) => row.name);
  const saved = await readMaintenanceReceipt(options, request);
  if (saved?.processes.some((row) => row.status === 'issued'))
    throw new Error(
      'pm2-maintenance-manual-recovery-required: an issued restart has no confirmed readback',
    );
  const preflight = await maintenancePredecessors(options, request.scope, names);
  for (const expected of request.processes) {
    const prior = saved?.processes.find((one) => one.name === expected.name);
    if (prior?.status === 'restarted')
      await assertRestarted(options, request, expected, prior);
    else
      assertCaptured(
        expected,
        preflight.rows.find((one) => one.name === expected.name),
      );
  }
  if (saved?.status === 'completed') return saved;
  const receipt: Pm2PredecessorMaintenanceReceipt = saved ?? {
    schema: 'pm2-predecessor-maintenance-receipt/v2',
    request,
    requestDigest: canonicalDigest(request),
    status: 'running',
    updatedAt: new Date().toISOString(),
    processes: names.map((name) => ({ name, status: 'queued' })),
  };
  receipt.status = 'running';
  delete receipt.failure;
  await persistMaintenanceReceipt(options, receipt);
  try {
    for (const name of preflight.waves.flat()) {
      const expected = request.processes.find((one) => one.name === name);
      const record = receipt.processes.find((one) => one.name === name);
      if (!expected || !record) throw new Error('pm2-maintenance-selection-mismatch');
      if (record.status === 'restarted') continue;
      // Recheck every completed epoch and every untouched row immediately before the next mutation.
      const fresh = await maintenancePredecessors(options, request.scope, names);
      for (const selected of request.processes) {
        const current = receipt.processes.find((one) => one.name === selected.name);
        if (current?.status === 'restarted')
          await assertRestarted(options, request, selected, current);
        else
          assertCaptured(
            selected,
            fresh.rows.find((one) => one.name === selected.name),
          );
      }
      const original = Pm2StopRowSchema.parse(
        fresh.apps.find((one) => one.name === name),
      );
      const predecessor = (await snapshots(fresh.context, fresh.apps))[name]
        ?.runtimeGeneration;
      if (!predecessor)
        throw new Error(`pm2-maintenance-generation-unavailable: ${name}`);
      const journal = await capturePm2StopLog(request.scope.logFile);
      try {
        await assertMaintenanceScope(request.scope);
        record.resources = await capturePm2PredecessorResources(original.pid);
        record.status = 'issued';
        record.startedAt = new Date().toISOString();
        await persistMaintenanceReceipt(options, receipt);
        await assertMaintenanceScope(request.scope);
        const lastRows = await maintenanceRows(options, request.scope);
        const last = Pm2StopRowSchema.parse(lastRows.find((one) => one.name === name));
        const owner = await probeProcessOwner(expected.pid, expected.instance);
        if (
          last.pid !== expected.pid ||
          last.pm_id !== expected.pmId ||
          last.pm2_env.status !== 'online' ||
          stopInstanceDigest(last) !== expected.instanceDigest ||
          owner.identity !== 'matched' ||
          owner.liveness !== 'alive'
        )
          throw new Error(`pm2-maintenance-pre-command-instance-changed: ${name}`, {
            cause: owner.cause,
          });
        // Stock PM2 merges this option before stopping, and restarts the same retained boot.
        // No --update-env: the operator's shell cannot replace the predecessor environment.
        await runStageCommand({
          command: request.scope.executable,
          args: [
            'restart',
            String(expected.pmId),
            '--kill-timeout',
            String(expected.requiredTimeoutMs),
          ],
          cwd: '/',
          env: { PATH: Bun.env.PATH, PM2_HOME: request.scope.managerScope },
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: 2 * expected.requiredTimeoutMs + STAGE_QUERY_TIMEOUT_MS,
        });
        const exit = await journal.readExit(name, expected.pmId);
        record.exit = exit;
        const current = await maintenancePredecessors(options, request.scope, names);
        const after = Pm2StopRowSchema.parse(
          current.apps.find((one) => one.name === name),
        );
        if (
          !permitsStopExit({
            policy: predecessor.process.stopExitPolicy,
            journalCode: exit.code,
            journalSignal: exit.signal,
            readbackCode: after.pm2_env.exit_code ?? null,
          })
        )
          throw new Error(
            `pm2-maintenance-unclean-stop: ${name}; code=${exit.code}; signal=${exit.signal}`,
          );
        if (
          after.pm_id !== original.pm_id ||
          after.pid === original.pid ||
          after.pid <= 0 ||
          after.pm2_env.status !== 'online' ||
          after.pm2_env.restart_time !== original.pm2_env.restart_time + 1 ||
          after.pm2_env.kill_timeout !== expected.requiredTimeoutMs
        )
          throw new Error(`pm2-maintenance-restart-readback-failed: ${name}`);
        record.after = {
          pid: after.pid,
          instanceDigest: stopInstanceDigest(after),
          instance: await maintenanceInstance(after.pid),
        };
        if (record.after.instance.platform !== 'linux')
          throw new Error('pm2-maintenance-platform-unsupported');
        record.released = await assertPm2PredecessorResourcesReleased(
          record.resources ?? expected.resources,
          {},
          canonicalDigest({ request: canonicalDigest(request), name }),
          {
            pid: record.after.pid,
            instance: { ...record.after.instance, platform: 'linux' },
          },
        );
        record.status = 'restarted';
        record.completedAt = new Date().toISOString();
        await persistMaintenanceReceipt(options, receipt);
      } finally {
        await journal.close();
      }
    }
    for (const expected of request.processes) {
      const record = receipt.processes.find((one) => one.name === expected.name);
      if (!record) throw new Error('pm2-maintenance-completion-missing');
      await assertRestarted(options, request, expected, record);
    }
    receipt.status = 'completed';
    await persistMaintenanceReceipt(options, receipt);
    return receipt;
  } catch (cause) {
    receipt.status = 'manual-required';
    receipt.failure = String(cause).slice(0, 2048);
    await persistMaintenanceReceipt(options, receipt);
    throw new Error(
      'pm2-maintenance-failed: candidate was not started; inspect the durable maintenance receipt',
      { cause },
    );
  }
}
