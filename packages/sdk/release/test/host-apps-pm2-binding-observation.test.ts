import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { appsSnapshotSummary } from '../src/apps/presenters.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type { HostAppsSnapshot } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import type { HostAppsPm2Observer } from '../src/host-apps/pm2/contract.ts';
import type { Pm2ObservationFailure } from '../src/host-apps/pm2/observation-failure.ts';
import { createBoundedPm2Observer } from '../src/host-apps/pm2/observer.ts';
import { Pm2ReadError } from '../src/host-apps/pm2/pm2-rpc-read.ts';

const roots = temporaryRoots();
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const OUTPUT_DIGEST = 'c'.repeat(64);
const PRIVATE_DETAIL = 'PRIVATE_OBSERVATION_DETAIL_MUST_NOT_ESCAPE';
const PROCESS = 'binding-test-backend';

async function fixture() {
  const root = await roots('host-apps-pm2-binding-');
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'binding-test');
  const releaseRoot = path.join(runtimeRoot, 'releases', SHA);
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'binding-test',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: SHA,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        kind: 'pm2',
        id: 'backend',
        processName: PROCESS,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
      {
        kind: 'systemd',
        id: 'worker',
        unit: 'binding-test-worker.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        operator: {
          app: 'binding-test',
          process: 'binding-test-worker',
          log: { kind: 'journal' },
          boot: {
            unitFragmentSha256: 'f'.repeat(64),
            executable: 'dist/server.js',
            cwd: '.',
            environmentFile: 'runtime/systemd/worker.environment',
            probe: { kind: 'http', url: 'http://127.0.0.1:1/health', timeoutMs: 1_000 },
          },
        },
      },
    ],
  });
  const artifact = path.join(releaseRoot, '.release/runtime-manifest.json');
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(manifest));
  const active = path.join(runtimeRoot, 'state/runtime/manifests/active.json');
  await mkdir(path.dirname(active), { recursive: true });
  await writeFile(
    active,
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      transitions: [],
      manifests: [
        {
          identity: manifest.identity,
          releaseSha: SHA,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(manifest))
            .digest('hex'),
          activatedAt: '2026-10-14T00:00:00.000Z',
        },
      ],
    }),
  );
  const binding = { sha: SHA, releaseRoot, outputs: { 'dist/server.js': OUTPUT_DIGEST } };
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      processActivation: {
        bindings: { [PROCESS]: binding, 'binding-test-worker': binding },
      },
    }),
  );
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest,
    registeredAt: '2026-10-14T00:00:00.000Z',
  });
  let workingDirectory = releaseRoot;
  const driver: HostAppsDriver = {
    async observe(unit) {
      expect(unit).toBe('binding-test-worker.service');
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        result: 'success',
        pid: 420,
        restarts: 0,
        activeEnterTimestampMonotonic: 5_000_000,
        cpuUsageNSec: 0n,
        memoryCurrentBytes: 1_024,
        memoryPeakBytes: 2_048,
        memoryHighBytes: 128 * 1_048_576,
        memoryLimitBytes: 128 * 1_048_576,
        cpuQuotaPercent: 50,
        tasksCurrent: 1,
        workingDirectory,
      };
    },
    async restart() {
      throw new Error('Snapshot attempted a systemd restart');
    },
    async start() {
      throw new Error('Snapshot attempted a systemd start');
    },
    async proveBoot() {
      throw new Error('Snapshot attempted boot mutation');
    },
    async probe() {
      throw new Error('Snapshot attempted an undeclared probe');
    },
    async journal() {
      return { status: 'unavailable' };
    },
  };
  return {
    root,
    catalogFile,
    releaseRoot,
    artifact,
    manifest,
    setSystemdCwd(value: string) {
      workingDirectory = value;
    },
    snapshot(pm2Observer: HostAppsPm2Observer) {
      return createHostAppsOperator({
        catalogFile,
        driver,
        pm2Observer,
        readUptimeSeconds: async () => 1,
      }).snapshot();
    },
  };
}

function processRow(releaseRoot: string) {
  return {
    name: PROCESS,
    pm_id: 7,
    pid: 410,
    monit: { memory: 1_024, cpu: 1 },
    pm2_env: {
      status: 'online',
      restart_time: 2,
      pm_uptime: 1_000,
      DEVKIT_RELEASE_SHA: SHA,
      DEVKIT_RELEASE_ROOT: releaseRoot,
    },
  };
}

function bounded(read: () => unknown) {
  return createBoundedPm2Observer({
    capture: async (input) => {
      expect(input.args).toEqual(['jlist']);
      return { exitCode: 0, stdout: JSON.stringify(read()), stderr: '' };
    },
  });
}

function target(snapshot: HostAppsSnapshot, id = 'backend') {
  const row = snapshot.rows.find((one) => one.identity.targetId === id);
  if (!row) throw new Error(`Declared catalog target is absent: ${id}`);
  return row;
}

function unknown(snapshot: HostAppsSnapshot, reason: Pm2ObservationFailure['reason']) {
  const row = target(snapshot);
  expect(row.state).toBe('observer-unknown');
  expect(row.binding?.status).toBe('unknown');
  expect(row.incident).not.toBe('process-binding-drift');
  expect(row.observation?.failure?.reason).toBe(reason);
  expect(JSON.stringify(snapshot)).not.toContain(PRIVATE_DETAIL);
  return row;
}

describe('catalog PM2 binding observation', () => {
  test('the same declared bytes verify matching metadata and refuse independently measured SHA/root drift', async () => {
    const f = await fixture();
    const original = processRow(f.releaseRoot);
    let current = original;
    const observer = bounded(() => [current]);
    const artifact = await readFile(f.artifact, 'utf8');
    const matching = await f.snapshot(observer);
    expect(matching.errors).toEqual([]);
    expect(target(matching)).toMatchObject({
      state: 'running',
      pid: 410,
      contract: 'pm2',
      binding: { status: 'verified', releaseSha: SHA, releaseRoot: f.releaseRoot },
    });
    expect(target(matching).incident).not.toBe('process-binding-drift');
    for (const metadata of [
      { ...original.pm2_env, DEVKIT_RELEASE_SHA: OTHER_SHA },
      { ...original.pm2_env, DEVKIT_RELEASE_ROOT: path.join(f.root, 'foreign') },
    ]) {
      current = { ...original, pm2_env: metadata };
      const drift = await f.snapshot(observer);
      expect(drift.errors).toEqual([]);
      expect(target(drift)).toMatchObject({
        state: 'degraded',
        incident: 'process-binding-drift',
        pid: 410,
        binding: { status: 'drift' },
      });
      expect(await readFile(f.artifact, 'utf8')).toBe(artifact);
    }
  });

  test('a read empty inventory and a stopped target remain faulty despite matching declared digests', async () => {
    const f = await fixture();
    const missing = target(await f.snapshot(bounded(() => [])));
    expect(missing).toMatchObject({
      state: 'missing',
      pid: null,
      binding: { status: 'missing' },
      observation: { status: 'missing' },
    });
    expect(missing.incident).not.toBe('process-binding-drift');
    const record = processRow(f.releaseRoot);
    const stopped = target(
      await f.snapshot(
        bounded(() => [
          { ...record, pid: 0, pm2_env: { ...record.pm2_env, status: 'stopped' } },
        ]),
      ),
    );
    expect(stopped).toMatchObject({
      state: 'failed',
      binding: { status: 'unknown' },
      observation: { status: 'stopped' },
    });
    expect(stopped.pid === null || stopped.pid === 0).toBe(true);
    expect(stopped.incident).not.toBe('process-binding-drift');
  });

  test('unavailable observation retains typed safe RPC diagnostics instead of manufacturing drift', async () => {
    const f = await fixture();
    const failure: Pm2ObservationFailure = {
      reason: 'rpc-failed',
      causes: [{ code: 'pm2-read-timeout' }],
    };
    const observer: HostAppsPm2Observer = {
      async observe() {
        return {
          status: 'unavailable',
          pid: null,
          restarts: null,
          releaseSha: null,
          releaseRoot: null,
          failure,
        };
      },
    };
    const snapshot = await f.snapshot(observer);
    expect(unknown(snapshot, 'rpc-failed')).toMatchObject({
      pid: null,
      incident: 'adapter-unavailable',
      observation: { status: 'unavailable', failure },
    });
  });

  test('single and batch observer exceptions preserve nested typed codes and suppress raw details', async () => {
    const f = await fixture();
    const fail = () =>
      new Error(PRIVATE_DETAIL, {
        cause: new Pm2ReadError('pm2-read-timeout', { cause: new Error(PRIVATE_DETAIL) }),
      });
    const single: HostAppsPm2Observer = {
      async observe() {
        throw fail();
      },
    };
    const batch: HostAppsPm2Observer = {
      ...single,
      async observeMany() {
        throw fail();
      },
    };
    for (const observer of [single, batch]) {
      const row = unknown(await f.snapshot(observer), 'observer-failed');
      expect(row.observation?.failure?.causes).toContainEqual({
        code: 'pm2-read-timeout',
      });
    }
  });

  test('capture and parser failures retain their own diagnostic layer through the catalog', async () => {
    const f = await fixture();
    const captureFailure = createBoundedPm2Observer({
      async capture() {
        throw new Pm2ReadError('pm2-read-timeout', {
          cause: new Error(PRIVATE_DETAIL),
        });
      },
    });
    const failed = unknown(await f.snapshot(captureFailure), 'capture-failed');
    expect(failed.observation?.failure?.causes).toContainEqual({
      code: 'pm2-read-timeout',
    });
    const parserFailure = createBoundedPm2Observer({
      async capture() {
        return { exitCode: 0, stdout: `{ "${PRIVATE_DETAIL}":`, stderr: '' };
      },
    });
    const invalid = unknown(await f.snapshot(parserFailure), 'unparseable');
    expect(invalid.observation?.failure?.causes).toContainEqual({
      code: 'unknown-cause',
    });
  });

  test('ambiguous inventory, invalid target rows and invalid callback values remain unknown', async () => {
    const f = await fixture();
    const record = processRow(f.releaseRoot);
    unknown(
      await f.snapshot(bounded(() => [record, { ...record, pm_id: 8, pid: 411 }])),
      'ambiguous',
    );
    unknown(
      await f.snapshot(bounded(() => [{ ...record, pid: undefined }])),
      'invalid-row',
    );
    const invalid: HostAppsPm2Observer = {
      async observe() {
        return {
          status: 'running',
          pid: -1,
          restarts: 0,
          releaseSha: SHA,
          releaseRoot: f.releaseRoot,
        };
      },
    };
    unknown(await f.snapshot(invalid), 'invalid-row');
  });

  test('partial matching and absent metadata remain unknown while a measured contradiction still proves drift', async () => {
    const f = await fixture();
    for (const metadata of [
      { releaseSha: SHA, releaseRoot: null },
      { releaseSha: null, releaseRoot: f.releaseRoot },
      { releaseSha: null, releaseRoot: null },
    ]) {
      const observer: HostAppsPm2Observer = {
        async observe() {
          return { status: 'running', pid: 410, restarts: 2, ...metadata };
        },
      };
      const row = unknown(await f.snapshot(observer), 'metadata-missing');
      expect(row.pid).toBe(410);
    }
    for (const metadata of [
      { releaseSha: OTHER_SHA, releaseRoot: null },
      { releaseSha: null, releaseRoot: path.join(f.root, 'foreign') },
    ]) {
      const observer: HostAppsPm2Observer = {
        async observe() {
          return { status: 'running', pid: 410, restarts: 2, ...metadata };
        },
      };
      expect(target(await f.snapshot(observer))).toMatchObject({
        state: 'degraded',
        incident: 'process-binding-drift',
        binding: { status: 'drift' },
      });
    }
  });

  test('artifact digest mismatch still refuses the catalog even when PM2 metadata matches', async () => {
    const f = await fixture();
    await writeFile(
      f.artifact,
      JSON.stringify({
        ...f.manifest,
        targets: f.manifest.targets.map((entry) =>
          entry.kind === 'static'
            ? entry
            : { ...entry, resourceBudget: { ...entry.resourceBudget, memoryMb: 129 } },
        ),
      }),
    );
    const snapshot = await f.snapshot(bounded(() => [processRow(f.releaseRoot)]));
    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.errors).toContainEqual({
      deployment: 'binding-test/primary/production',
      outcome: 'digest-mismatch',
    });
    expect(target(snapshot).incident).toBe('digest-mismatch');
    expect(target(snapshot).binding?.status).not.toBe('verified');
  });

  test('a deployment row carries the PM2 monit figures as measured and keeps cgroup-only metrics unsupported', async () => {
    const f = await fixture();
    const snapshot = await f.snapshot(bounded(() => [processRow(f.releaseRoot)]));
    const row = target(snapshot);
    expect(row).toMatchObject({
      contract: 'pm2',
      cpuPercent: 1,
      memoryCurrentBytes: 1_024,
      cpuUsageNSec: null,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      tasksCurrent: null,
    });
    expect(row.metricEvidence).toMatchObject({
      cpuPercent: { status: 'measured', source: 'pm2-process' },
      memoryCurrentBytes: { status: 'measured', source: 'pm2-process' },
      cpuUsageNSec: { status: 'unsupported', source: 'pm2-process' },
      memoryPeakBytes: { status: 'unsupported', source: 'pm2-process' },
      memoryHighBytes: { status: 'unsupported', source: 'pm2-process' },
      memoryLimitBytes: { status: 'unsupported', source: 'pm2-process' },
      tasksCurrent: { status: 'unsupported', source: 'pm2-process' },
    });
    const summary = appsSnapshotSummary({ ...snapshot, rows: [row] });
    expect(summary).toContain('CPU 1.0% · 1/1 measured  MEM 1.0 KiB · 1/1 measured');
  });

  test('a measured zero stays a measured zero beside a figure PM2 did not report', async () => {
    const f = await fixture();
    const record = processRow(f.releaseRoot);
    const zero = target(
      await f.snapshot(bounded(() => [{ ...record, monit: { memory: 0, cpu: 0 } }])),
    );
    expect(zero).toMatchObject({ cpuPercent: 0, memoryCurrentBytes: 0 });
    expect(zero.metricEvidence.cpuPercent.status).toBe('measured');
    expect(zero.metricEvidence.memoryCurrentBytes.status).toBe('measured');
    const partial = target(
      await f.snapshot(bounded(() => [{ ...record, monit: { memory: 2_048 } }])),
    );
    expect(partial).toMatchObject({ cpuPercent: null, memoryCurrentBytes: 2_048 });
    expect(partial.metricEvidence.cpuPercent).toMatchObject({
      status: 'unavailable',
      source: 'pm2-process',
    });
    expect(partial.metricEvidence.memoryCurrentBytes.status).toBe('measured');
  });

  test('negative control: PM2 answering without monit is unavailable, never zero, and the summary does not count it', async () => {
    const f = await fixture();
    const snapshot = await f.snapshot(
      bounded(() => [{ ...processRow(f.releaseRoot), monit: {} }]),
    );
    const row = target(snapshot);
    expect(row.state).toBe('running');
    expect(row.cpuPercent).toBeNull();
    expect(row.memoryCurrentBytes).toBeNull();
    expect(row.metricEvidence.cpuPercent).toMatchObject({
      status: 'unavailable',
      source: 'pm2-process',
    });
    expect(row.metricEvidence.memoryCurrentBytes).toMatchObject({
      status: 'unavailable',
      source: 'pm2-process',
    });
    expect(appsSnapshotSummary({ ...snapshot, rows: [row] })).toContain(
      'CPU unknown · 0 measured  MEM unknown · 0 measured',
    );
  });

  test('an injected observation without monit figures and an unobserved process stay unavailable', async () => {
    const f = await fixture();
    const observer: HostAppsPm2Observer = {
      async observe() {
        return {
          status: 'running',
          pid: 410,
          restarts: 2,
          releaseSha: null,
          releaseRoot: null,
        };
      },
    };
    const row = target(await f.snapshot(observer));
    expect(row.cpuPercent).toBeNull();
    expect(row.metricEvidence.cpuPercent.status).toBe('unavailable');
    const missing = target(await f.snapshot(bounded(() => [])));
    expect(missing.memoryCurrentBytes).toBeNull();
    expect(missing.metricEvidence.memoryCurrentBytes.status).toBe('unavailable');
  });

  test('an injected observation that states its figures reaches the row', async () => {
    const f = await fixture();
    const observer: HostAppsPm2Observer = {
      async observe() {
        return {
          status: 'running',
          pid: 410,
          restarts: 2,
          releaseSha: SHA,
          releaseRoot: f.releaseRoot,
          cpuPercent: 3.5,
          memoryCurrentBytes: 4_096,
        };
      },
    };
    const row = target(await f.snapshot(observer));
    expect(row).toMatchObject({ cpuPercent: 3.5, memoryCurrentBytes: 4_096 });
    expect(row.metricEvidence.cpuPercent.status).toBe('measured');
  });

  test('the operator-v1 target keeps exact binding checks beside a failed PM2 observer', async () => {
    const f = await fixture();
    const observer: HostAppsPm2Observer = {
      async observe() {
        throw new Error(PRIVATE_DETAIL);
      },
    };
    const matched = target(await f.snapshot(observer), 'worker');
    expect(matched).toMatchObject({
      state: 'running',
      contract: 'operator-v1',
      binding: { status: 'verified', releaseRoot: f.releaseRoot },
    });
    expect(matched.observation).toBeUndefined();
    f.setSystemdCwd(path.join(f.root, 'foreign'));
    expect(target(await f.snapshot(observer), 'worker')).toMatchObject({
      state: 'degraded',
      incident: 'process-binding-drift',
      contract: 'operator-v1',
      binding: { status: 'drift' },
    });
  });
});
