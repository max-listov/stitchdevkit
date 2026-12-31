import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { runFiniteCommand } from '../../src/command.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';
import { unitReferencedPaths } from '../src/node/dev-stands/checkouts.ts';
import type { NodeDevStandDeclaration } from '../src/node/dev-stands/contract.ts';
import { observeRolesOfStands } from '../src/node/dev-stands/role-control.ts';
import { scanDevStandUnitRoles } from '../src/node/dev-stands/unit-roles.ts';
import { watchEventInputs } from '../src/node/events/input-watch.ts';
import { RELEASE_MEMORY_PAUSES } from '../src/node/memory/stand-pause.ts';
import type { ResidentNodeReadAuditRecord } from '../src/node/resident/node-read-contract.ts';
import { appendResidentReadAudit } from '../src/node/resident/node-read-ingress.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import {
  buildHostAppsConditionalResult,
  markValidatedHostAppsSnapshot,
  parseOkResidentReadResponse,
} from '../src/node/resident/validated-snapshots.ts';
import { readUnitBootStartsFromObservations } from '../src/node/snapshot/host-units.ts';
import { createScopedHostAppsDriver } from '../src/node/snapshot/scoped-systemd-observations.ts';
import { createDeclarationStore } from '../src/runtime/target/declaration-store.ts';
import { probeTrafficSwitchUnits } from '../src/traffic-switch/node-service-state.ts';

const tempRoot = temporaryRoots();
const NOW = '2026-12-19T06:00:00.000Z';

function makeObservation(
  unit: string,
  state: { activeState: string; unitFileState?: string; pid?: number; tasks?: number },
): HostAppsSystemdObservation {
  const fields = new Map<string, string[]>([
    ['Id', [unit]],
    ['LoadState', ['loaded']],
    ['ActiveState', [state.activeState]],
    ['SubState', [state.activeState === 'active' ? 'running' : 'dead']],
    ['Result', ['success']],
    ['MainPID', [String(state.pid ?? 0)]],
    ['TasksCurrent', [state.tasks === undefined ? '[not set]' : String(state.tasks)]],
  ]);
  if (state.unitFileState !== undefined) {
    fields.set('UnitFileState', [state.unitFileState]);
  }
  return systemdObservation(unit, fields);
}

function unusedDriverMethod(): never {
  throw new Error('unused driver method in read test');
}

test('scoped systemd driver shares one batch across snapshot consumers and refreshes on the next snapshot', async () => {
  let active = true;
  let observeManyCalls = 0;
  let observeCalls = 0;
  const baseDriver: HostAppsDriver = {
    async observe(unit) {
      observeCalls += 1;
      return makeObservation(unit, {
        activeState: active ? 'active' : 'inactive',
        unitFileState: unit === 'shop-web-dev.service' ? 'enabled' : 'disabled',
        pid: active ? 4101 : 0,
        tasks: active ? 2 : undefined,
      });
    },
    async observeMany(units) {
      observeManyCalls += 1;
      const out = new Map<string, HostAppsSystemdObservation>();
      for (const unit of units) {
        out.set(
          unit,
          makeObservation(unit, {
            activeState: active ? 'active' : 'inactive',
            unitFileState:
              unit === 'shop-web-dev.service'
                ? 'enabled'
                : unit === 'shop-cron-dev.service'
                  ? 'static'
                  : 'disabled',
            pid: active ? 4101 : 0,
            tasks: active ? 2 : undefined,
          }),
        );
      }
      return out;
    },
    restart: unusedDriverMethod,
    journal: unusedDriverMethod,
    proveBoot: unusedDriverMethod,
    start: unusedDriverMethod,
    probe: unusedDriverMethod,
  };

  const scoped = createScopedHostAppsDriver(baseDriver);
  const stands: NodeDevStandDeclaration[] = [
    {
      id: 'shop-dev',
      projectId: 'shop',
      projectRoot: '/srv/dev/shop',
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [
        {
          kind: 'systemd',
          id: 'web',
          unit: 'shop-web-dev.service',
          stopTimeoutMs: 1_000,
          startTimeoutMs: 1_000,
        },
        {
          kind: 'systemd',
          id: 'worker',
          unit: 'shop-worker-dev.service',
          stopTimeoutMs: 1_000,
          startTimeoutMs: 1_000,
        },
      ],
    },
  ];

  let bootCaptureCalls = 0;
  const capture: StageCapture = async (input) => {
    bootCaptureCalls += 1;
    expect(input.args).toContain('shop-cron-dev.service');
    return {
      command: input.command,
      args: [...input.args],
      exitCode: 0,
      stdout:
        'Id=shop-cron-dev.service\nUnitFileState=static\n\nId=shop-cron-dev.timer\nUnitFileState=enabled\n',
      stderr: '',
      durationMs: 1,
      timedOut: false,
    };
  };

  const first = await scoped.runScoped(async (observed) => {
    await scoped.driver.observeMany?.([
      'shop-web-dev.service',
      'shop-worker-dev.service',
    ]);
    await scoped.driver.observeMany?.([
      'shop-web-dev.service',
      'shop-worker-dev.service',
    ]);
    const roles = await observeRolesOfStands(stands, { observedUnits: observed });
    const boot = await readUnitBootStartsFromObservations(
      ['shop-web-dev.service', 'shop-worker-dev.service'],
      observed,
      capture,
    );
    return { roles, boot };
  });

  expect(observeManyCalls).toBe(1);
  expect(observeCalls).toBe(0);
  expect(bootCaptureCalls).toBe(0);
  expect(first.roles.get('shop-dev')?.map((role) => role.status)).toEqual([
    'running',
    'running',
  ]);
  expect(first.boot.get('shop-web-dev.service')).toBe(true);
  expect(first.boot.get('shop-worker-dev.service')).toBe(false);

  // Next snapshot scope observes live state again rather than keeping stale entries across reads.
  active = false;
  const second = await scoped.runScoped(async (observed) => {
    await scoped.driver.observeMany?.([
      'shop-web-dev.service',
      'shop-worker-dev.service',
      'shop-cron-dev.service',
    ]);
    const roles = await observeRolesOfStands(stands, { observedUnits: observed });
    // Negative control: static service whose timer was not observed falls back to systemctl show.
    const boot = await readUnitBootStartsFromObservations(
      ['shop-web-dev.service', 'shop-cron-dev.service'],
      observed,
      capture,
    );
    return { roles, boot };
  });

  expect(observeManyCalls).toBe(2);
  expect(bootCaptureCalls).toBe(1);
  expect(second.roles.get('shop-dev')?.map((role) => role.status)).toEqual([
    'stopped',
    'stopped',
  ]);
  expect(second.boot.get('shop-cron-dev.service')).toBe(true);
});

test('probeTrafficSwitchUnits batches socket and service queries into one systemctl show and fails closed on errors', async () => {
  const calls: string[][] = [];
  const okRunner: typeof runFiniteCommand = async (input) => {
    calls.push([...input.argv]);
    return {
      exitCode: 0,
      signal: null,
      stdout: new TextEncoder().encode(
        [
          'Id=switch.socket\nActiveState=active',
          'Id=switch-control.socket\nActiveState=inactive',
          'Id=switch.service\nActiveState=active\nMainPID=777\nNRestarts=2',
        ].join('\n\n'),
      ),
      stderr: new Uint8Array(),
      durationMs: 1,
      timedOut: false,
      aborted: false,
      descendantsStopped: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  };

  const ok = await probeTrafficSwitchUnits(
    { sockets: ['switch.socket', 'switch-control.socket'], service: 'switch.service' },
    okRunner,
  );
  expect(calls).toHaveLength(1);
  expect(ok.socketStates).toEqual(['active', 'inactive']);
  expect(ok.service).toEqual({ activeState: 'active', mainPid: 777, restarts: 2 });

  // Negative control: non-zero exit never fabricates active states or zero restarts.
  const failed = await probeTrafficSwitchUnits(
    { sockets: ['switch.socket'], service: 'switch.service' },
    async () => ({
      exitCode: 1,
      signal: null,
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode('dbus down'),
      durationMs: 1,
      timedOut: false,
      aborted: false,
      descendantsStopped: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    }),
  );
  expect(failed.socketStates).toEqual([null]);
  expect(failed.service).toBeNull();
});

test('validated snapshot fast path accepts producer-validated snapshots and rejects unmarked malformed payloads', async () => {
  const snapshot = markValidatedHostAppsSnapshot(
    HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v4',
      node: { nodeId: 'node-alpha', assignedAt: NOW },
      catalogRevision: 1,
      revisionSha256: 'a'.repeat(64),
      capturedAt: NOW,
      outcome: 'ok',
      rows: [],
      errors: [],
    }),
  );
  const fullConditional = buildHostAppsConditionalResult({
    rawResult: snapshot,
    knownRevision: undefined,
    revisionOf: () => 'b'.repeat(64),
    observedAt: NOW,
  });
  expect(fullConditional.status).toBe('full');

  const okResponse = parseOkResidentReadResponse({
    request: {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'host-apps-snapshot',
    },
    result: fullConditional,
    ignoredFields: [],
  });
  expect(okResponse.status).toBe('ok');

  // Negative control: an unmarked corrupted payload still fails closed through the full schema.
  const processor = createResidentNodeReadProcessor({
    handlers: {
      snapshot: async () =>
        // Deliberately unmarked and missing required fields.
        JSON.parse('{"schema":"host-apps-snapshot/v3","outcome":"broken"}'),
      failures: unusedDriverMethod,
      targets: unusedDriverMethod,
      observations: unusedDriverMethod,
      plane: unusedDriverMethod,
      ports: unusedDriverMethod,
      routes: unusedDriverMethod,
      databases: unusedDriverMethod,
      receipt: unusedDriverMethod,
      log: unusedDriverMethod,
    },
  });
  const refused = await processor(null, {
    schema: 'resident-node-read-request/v1',
    requestId: randomUUID(),
    operation: 'host-apps-snapshot',
  });
  expect(refused.status).toBe('unavailable');
});

test('unit-role, checkout-path, declaration-store and profile memos observe edits and refuse corrupt files', async () => {
  const root = await tempRoot('devkit-hot-memos-');
  const unitDir = path.join(root, 'units');
  const stateRoot = path.join(root, 'state');
  await mkdir(unitDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });

  const unitFile = path.join(unitDir, 'shop-web-dev.service');
  const makeUnit = (exec: string) =>
    ownedByStand(
      [
        '[Unit]',
        'Description=Shop dev web',
        '[Service]',
        'WorkingDirectory=/srv/dev/shop',
        `ExecStart=${exec}`,
      ],
      'shop-dev',
      'web',
      '/srv/dev/shop',
    ).contents;

  await writeFile(unitFile, makeUnit('/usr/local/bin/bun run dev'));
  expect((await scanDevStandUnitRoles(unitDir)).map((r) => r.standId)).toEqual([
    'shop-dev',
  ]);
  expect(await unitReferencedPaths(unitDir)).toContain('/srv/dev/shop');

  // Rewriting the unit file invalidates both caches immediately.
  await writeFile(unitFile, makeUnit('/opt/runtime/bun run dev'));
  expect(await unitReferencedPaths(unitDir)).toContain('/opt/runtime/bun');

  // Corrupting a unit file refuses rather than serving the previous valid entry.
  await writeFile(unitFile, '[X-StitchDevKit-DevStand]\nStandId=\n');
  await expect(scanDevStandUnitRoles(unitDir)).rejects.toThrow(/invalid dev stand/i);

  // Declaration store caches valid declarations and refreshes after overwrite.
  const store = createDeclarationStore({
    directory: 'items',
    schema: z.strictObject({ id: z.string().min(1), note: z.string() }),
    keyOf: (item) => item.id,
  });
  const writtenPath = await store.write(stateRoot, { id: 'one', note: 'v1' });
  expect((await store.read(stateRoot)).declarations).toEqual([{ id: 'one', note: 'v1' }]);
  await store.write(stateRoot, { id: 'one', note: 'v2' });
  expect((await store.read(stateRoot)).declarations).toEqual([{ id: 'one', note: 'v2' }]);
  await writeFile(writtenPath, '{corrupt');
  expect((await store.read(stateRoot)).refused).toHaveLength(1);

  // Profile memo reads edits immediately.
  const profileFile = path.join(root, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-one',
      environment: 'development',
      stateRoot,
    }),
  );
  expect((await readHostAppsProfile({ profileFile })).nodeId).toBe('node-one');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-two',
      environment: 'development',
      stateRoot,
    }),
  );
  expect((await readHostAppsProfile({ profileFile })).nodeId).toBe('node-two');
});

test('synchronous resident audit recreates a removed parent directory and keeps exact permissions', async () => {
  const root = await tempRoot('devkit-sync-audit-');
  const auditDir = path.join(root, 'audit');
  const auditFile = path.join(auditDir, 'audit.jsonl');
  const entry: ResidentNodeReadAuditRecord = {
    schema: 'resident-node-read-audit/v1',
    requestId: randomUUID(),
    operation: 'host-app-failure-read',
    status: 'ok',
    caller: null,
    durationMs: 1,
    recordedAt: NOW,
  };
  await appendResidentReadAudit(auditFile, entry);
  expect((await stat(auditDir)).mode & 0o777).toBe(0o750);
  expect((await stat(auditFile)).mode & 0o777).toBe(0o640);

  // Removing the directory between calls triggers automatic recreate without dropping the write.
  await rm(auditDir, { recursive: true, force: true });
  await appendResidentReadAudit(auditFile, entry);
  const lines = (await readFile(auditFile, 'utf8')).trim().split('\n');
  expect(lines).toHaveLength(1);
});

test('event input watcher wakes on release-memory-pauses commits and ignores pause lock files', async () => {
  const root = await tempRoot('devkit-pause-watch-');
  const stateRoot = path.join(root, 'apps');
  const queueRoot = path.join(root, 'queue');
  const pausesDir = path.join(queueRoot, RELEASE_MEMORY_PAUSES);
  await mkdir(stateRoot, { recursive: true });
  await mkdir(pausesDir, { recursive: true });
  const changes = new Set<string>();
  const watcher = watchEventInputs({
    stateRoot,
    gateDir: path.join(root, 'gate'),
    publicationRoot: path.join(root, 'pub'),
    onChange: (file) => changes.add(file),
  });
  try {
    await watcher.follow({ queue: queueRoot, journals: [] });
    await writeFile(path.join(pausesDir, '.pause.lock'), 'lock');
    await writeFile(path.join(pausesDir, 'pause-1.json'), '{}');
    await writeFile(path.join(pausesDir, 'history.jsonl'), '{}\n');
    await until(() => changes.has('pause-1.json') && changes.has('history.jsonl'));
    expect(changes.has('.pause.lock')).toBe(false);
  } finally {
    watcher.close();
  }
});

test('observeRolesOfStands ignores observedUnits when an explicit systemctlCommand is provided', async () => {
  const root = await tempRoot('devkit-custom-systemctl-');
  const fakeSystemctl = path.join(root, 'systemctl');
  await writeFile(
    fakeSystemctl,
    '#!/usr/bin/env bun\nconsole.log("Id=shop-web.service\\nLoadState=loaded\\nActiveState=inactive\\nMainPID=0\\nTasksCurrent=[not set]");\n',
  );
  await chmod(fakeSystemctl, 0o755);
  const stands: NodeDevStandDeclaration[] = [
    {
      id: 'shop',
      projectId: 'shop',
      projectRoot: '/srv/shop',
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [
        {
          kind: 'systemd',
          id: 'web',
          unit: 'shop-web.service',
          stopTimeoutMs: 1_000,
          startTimeoutMs: 1_000,
        },
      ],
    },
  ];
  const observedUnits = new Map([
    [
      'shop-web.service',
      makeObservation('shop-web.service', { activeState: 'active', pid: 9999 }),
    ],
  ]);
  const roles = await observeRolesOfStands(stands, {
    systemctlCommand: fakeSystemctl,
    observedUnits,
  });
  expect(roles.get('shop')?.[0]?.status).toBe('stopped');
});
