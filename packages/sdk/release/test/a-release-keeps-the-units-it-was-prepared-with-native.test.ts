import { beforeAll, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { snapshotResponseForReader } from '../src/node/resident/node-read-snapshot-version.ts';
import {
  OLDER_DEVKIT_VERSION,
  olderDevkitRunner,
} from './fixtures/older-devkit-release-run.ts';
import { unitProperty } from './fixtures/real-systemd-release.ts';
import { unitOf } from './fixtures/real-systemd-release-run.ts';
import {
  bundledRealSystemdReleaseRun,
  expectServing,
  health,
  publish,
  publisherTemplate,
  type ReleasePathHost,
  release,
  releasePathHost,
} from './fixtures/release-path-host.ts';

/*
 * A release's unit files are its own. A DevKit renders lines of a unit around what the release
 * declares (since 0.310.0 a restart backoff, `RestartSteps=`), so a release prepared by an older
 * DevKit carries units that this one would not write. A rollback to such a release, run by this
 * DevKit, installs the units the release recorded and runs them; the other order — a release this
 * DevKit prepared, rolled back by an older one — is refused by the older engine before anything
 * moves, and the deployment keeps serving.
 */

/** A node's v3 snapshot with one role in a crash loop, as it would answer a reader. */
function crashLoopingSnapshot() {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-12-08T10:00:00.000Z',
    outcome: 'ok',
    rows: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'fixture',
          deploymentId: 'primary',
          environment: 'production',
          targetId: 'api',
        },
        management: 'release',
        selector: 'fixture/primary/production/api',
        alias: 'api',
        process: 'api',
        state: 'crash-looping',
        incident: 'exit-code/restarting',
        releaseSha: 'a'.repeat(40),
        unit: 'fixture-api.service',
        pid: null,
        uptimeMs: null,
        restarts: 4,
        nextRestartDelayMs: 60_000,
        cpuUsageNSec: null,
        memoryCurrentBytes: null,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: null,
        tasksCurrent: null,
        contract: 'operator-v1',
      },
    ],
    errors: [],
  });
}

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('bun'),
  ),
);

const roots = temporaryRoots({ lifetime: 'file' });
let olderRoot = '';
let olderRunner = '';

beforeAll(async () => {
  olderRoot = await roots('older-devkit-');
  [olderRunner] = await Promise.all([
    olderDevkitRunner(olderRoot),
    bundledRealSystemdReleaseRun(),
    publisherTemplate(),
  ]);
}, 300_000);

/*
 * The older DevKit's releases run here as root: a unit without root could not reach its code in a
 * release tree that version made (the barrier and the modes came after it), and what is proved here
 * is the units, not the access, which `managed-release-access-native.test.ts` proves.
 */
const AS_ROOT = { user: 'root', group: 'root' };

/**
 * Whether the older DevKit refused its own activation because it read the process while systemd's
 * executor was still turning into it. That version reads `/proc/<pid>/exe` and `cmdline` once each
 * (the executable can already be Bun while the arguments are still the executor's), and refuses the
 * process as outside its binding; DevKit 0.310.0 reads the executable before and after the rest
 * (`systemd-host-observe.ts`). It is the same version that added `RestartSteps=`, so no DevKit that
 * prepares the units this file needs has the repair.
 */
const OLDER_READ_DURING_EXEC =
  /Process executable is outside its binding: \S+ resolved to \S*\/bun, expected a path inside/;

/**
 * A release the older DevKit makes as this file's starting state. Only the misreading above, which
 * the older engine answers by rolling its own activation back, is tried again, at most twice; any
 * other refusal ends the test, and nothing the current DevKit does is retried.
 */
async function releaseByOlderDevkit(
  host: ReleasePathHost,
  command: 'bootstrap' | 'update',
  sha: string,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await release(host, '022', command, sha, { ...AS_ROOT, runner: olderRunner });
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 3 || !OLDER_READ_DURING_EXEC.test(message)) throw error;
      console.warn(
        `older DevKit ${OLDER_DEVKIT_VERSION} read ${command} ${sha.slice(0, 12)} during exec; attempt ${attempt + 1}`,
      );
    }
  }
}

async function recordedUnit(host: ReleasePathHost, sha: string): Promise<string> {
  const unit = unitOf(host.config.probe);
  return await readFile(
    path.join(host.config.runtimeRoot, 'releases', sha, '.release/systemd', unit),
    'utf8',
  );
}

async function installedUnit(host: ReleasePathHost): Promise<string> {
  return await readFile(
    await unitProperty(unitOf(host.config.probe), 'FragmentPath'),
    'utf8',
  );
}

async function proveOlderReleaseRolledBackByCurrent(): Promise<void> {
  const host = await releasePathHost();
  const unit = unitOf(host.config.probe);
  await adoptProbeUnits([unit]);
  try {
    const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
    await releaseByOlderDevkit(host, 'bootstrap', first);
    expect((await health(host)).greeting).toBe('first');
    const second = await publish(host, 'second');
    await releaseByOlderDevkit(host, 'update', second);
    expect((await health(host)).greeting).toBe('second');
    /* The older renderer wrote no backoff: these are units this DevKit would not write. */
    const prepared = await recordedUnit(host, first);
    expect(prepared).not.toContain('RestartSteps=');

    await release(host, '022', 'rollback', first, {
      ...AS_ROOT,
      expectedCurrent: second,
    });
    expect(await health(host)).toMatchObject({ greeting: 'first', release: first });
    expect(await installedUnit(host)).toBe(prepared);
    expect(await unitProperty(unit, 'RestartSteps')).toBe('0');

    /* The next release this DevKit prepares runs with what it renders. */
    const third = await publish(host, 'third');
    await release(host, '022', 'update', third, AS_ROOT);
    expect(await health(host)).toMatchObject({ greeting: 'third', release: third });
    expect(await installedUnit(host)).toContain('RestartSteps=5');
  } finally {
    await removeProbeUnits([unit]);
  }
}

async function proveCurrentReleaseRefusedByOlder(): Promise<void> {
  const host = await releasePathHost();
  const unit = unitOf(host.config.probe);
  await adoptProbeUnits([unit]);
  try {
    const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
    await release(host, '022', 'bootstrap', first);
    const second = await publish(host, 'second');
    await release(host, '022', 'update', second);
    await expectServing(host, second, 'second');
    const serving = await unitProperty(unit, 'InvocationID');

    const refusal = await release(host, '022', 'rollback', first, {
      expectedCurrent: second,
      runner: olderRunner,
    }).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(refusal).toContain(
      'Production runtime manifest differs from the exact release declaration',
    );
    await expectServing(host, second, 'second');
    expect(await unitProperty(unit, 'InvocationID')).toBe(serving);
  } finally {
    await removeProbeUnits([unit]);
  }
}

nativeTest(
  `a release prepared by DevKit ${OLDER_DEVKIT_VERSION} rolls back with its recorded units, and a release this DevKit prepared is refused by DevKit ${OLDER_DEVKIT_VERSION} before anything moves`,
  async () => {
    await Promise.all([
      proveOlderReleaseRolledBackByCurrent(),
      proveCurrentReleaseRefusedByOlder(),
    ]);
  },
  900_000,
);

nativeTest(
  `DevKit ${OLDER_DEVKIT_VERSION} reads the v2 snapshot this node answers it, and not the v3 one`,
  async () => {
    const answered = snapshotResponseForReader(
      {
        schema: 'resident-node-read-response/v1',
        requestId: crypto.randomUUID(),
        status: 'ok',
        operation: 'host-apps-snapshot',
        result: crashLoopingSnapshot(),
      },
      {},
    );
    /* The older package's own strict schema, run by itself: what its `apps` parses. */
    const read = async (value: unknown) =>
      (
        await runProcess(
          [
            'bun',
            '-e',
            `import { HostAppsSnapshotSchema } from ${JSON.stringify(path.join(olderRoot, 'node_modules/stitchdevkit/release/src/host-apps/contract.js'))};
const parsed = HostAppsSnapshotSchema.safeParse(JSON.parse(await Bun.stdin.text()));
console.log(parsed.success ? 'parsed ' + parsed.data.rows[0].state : 'refused');`,
          ],
          olderRoot,
          { stdin: new TextEncoder().encode(JSON.stringify(value)) },
        )
      ).stdout;
    expect(await read(answered.result)).toBe('parsed failed');
    expect(await read(crashLoopingSnapshot())).toBe('refused');
  },
  900_000,
);
