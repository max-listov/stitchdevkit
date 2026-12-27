import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  CompatibleDevStandNextCachePlanSchema,
  CompatibleDevStandNextCacheReceiptSchema,
} from 'stitchdevkit/release/contracts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import { applyDevStandNextCacheRetention } from '../src/node/dev-stands/next-cache-apply.ts';
import {
  evaluateNextCacheLiveness,
  type ProcessLivenessSample,
  readProcfsLivenessPaths,
} from '../src/node/dev-stands/next-cache-discovery.ts';
import { planDevStandNextCacheRetention } from '../src/node/dev-stands/next-cache-retention.ts';
import {
  DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS,
  DEV_STAND_NEXT_CACHE_REMOVING_PREFIX,
  DevStandNextCachePlanRefused,
} from '../src/node/dev-stands/next-cache-schema.ts';
import { withDevStandLock } from '../src/node/dev-stands/policy-store.ts';
import type { RoleControlOptions } from '../src/node/dev-stands/role-control.ts';

const tempRoot = temporaryRoots();
const IDLE_PROCESSES = async (): Promise<ProcessLivenessSample[]> => [];
const NO_PAUSED_UNITS = async (): Promise<ReadonlySet<string>> => new Set();

function makeUnitFile(input: {
  standId: string;
  roleId: string;
  root: string;
  workingDirectory: string;
}): string {
  return ownedByStand(
    [
      '[Unit]',
      `Description=${input.standId} ${input.roleId}`,
      '[Service]',
      `WorkingDirectory=${input.workingDirectory}`,
      'ExecStart=/usr/local/bin/bun run dev',
    ],
    input.standId,
    input.roleId,
    input.root,
  ).contents;
}

function fakeSystemctl(
  states: Record<string, { activeState: string; mainPid?: number }>,
): RoleControlOptions {
  const observedUnits = new Map<string, HostAppsSystemdObservation>();
  for (const [unit, entry] of Object.entries(states)) {
    observedUnits.set(unit, {
      unit,
      loadState: 'loaded',
      activeState: entry.activeState,
      subState: entry.activeState === 'active' ? 'running' : 'dead',
      result: 'success',
      pid: entry.mainPid ?? null,
      restarts: 0,
      activeEnterTimestampMonotonic: null,
      cpuUsageNSec: null,
      memoryCurrentBytes: null,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      cpuQuotaPercent: null,
      tasksCurrent: entry.activeState === 'active' ? 1 : 0,
    });
  }
  return { observedUnits };
}

async function ageTree(root: string, ageMs: number, nowMs: number): Promise<void> {
  const targetTime = new Date(nowMs - ageMs);
  const stack = [root];
  const dirs: string[] = [];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    dirs.push(current);
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) await utimes(child, targetTime, targetTime);
    }
  }
  for (const dir of dirs.reverse()) await utimes(dir, targetTime, targetTime);
}

async function makeFixtureNode(prefix: string) {
  const base = await tempRoot(prefix);
  const stateRoot = path.join(base, 'state');
  const policyDir = path.join(base, 'etc');
  const unitDir = path.join(base, 'units');
  const profileFile = path.join(policyDir, 'profile.json');
  await Promise.all([
    mkdir(stateRoot, { recursive: true }),
    mkdir(policyDir, { recursive: true }),
    mkdir(unitDir, { recursive: true }),
  ]);
  await writeFile(
    profileFile,
    JSON.stringify({
      schemaVersion: 1,
      nodeId: 'test-dev',
      environment: 'development',
      stateRoot,
      applications: [],
    }),
  );
  return { base, stateRoot, policyDir, unitDir, profileFile };
}

describe('dev-stand Next.js cache retention', () => {
  test('plans and removes expired .next/dev and .next/diagnostics on stopped stands while preserving .next/cache and running roles', async () => {
    const node = await makeFixtureNode('next-cache-basic-');
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    const now = () => nowMs;

    const stoppedRepo = path.join(node.base, 'shop-a');
    const stoppedWeb = path.join(stoppedRepo, 'packages/frontend');
    await mkdir(path.join(stoppedWeb, '.next/dev/cache'), { recursive: true });
    await mkdir(path.join(stoppedWeb, '.next/diagnostics'), { recursive: true });
    await mkdir(path.join(stoppedWeb, '.next/cache'), { recursive: true });
    await writeFile(path.join(stoppedWeb, '.next/dev/cache/chunk.bin'), 'x'.repeat(8192));
    await writeFile(path.join(stoppedWeb, '.next/diagnostics/trace.json'), '{"ok":true}');
    await writeFile(path.join(stoppedWeb, '.next/cache/keep.bin'), 'keep');
    await writeFile(path.join(stoppedWeb, '.next/BUILD_ID'), 'build-1');
    await ageTree(
      path.join(stoppedWeb, '.next/dev'),
      DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS + 60_000,
      nowMs,
    );
    await ageTree(
      path.join(stoppedWeb, '.next/diagnostics'),
      DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS + 60_000,
      nowMs,
    );

    const runningRepo = path.join(node.base, 'shop-b');
    const runningWeb = path.join(runningRepo, 'packages/frontend');
    await mkdir(path.join(runningWeb, '.next/dev'), { recursive: true });
    await writeFile(path.join(runningWeb, '.next/dev/live.bin'), 'y'.repeat(4096));
    await ageTree(
      path.join(runningWeb, '.next/dev'),
      DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS + 60_000,
      nowMs,
    );

    await writeFile(
      path.join(node.unitDir, 'shop-a-frontend-dev.service'),
      makeUnitFile({
        standId: 'shop-a',
        roleId: 'frontend',
        root: stoppedRepo,
        workingDirectory: stoppedWeb,
      }),
    );
    await writeFile(
      path.join(node.unitDir, 'shop-b-frontend-dev.service'),
      makeUnitFile({
        standId: 'shop-b',
        roleId: 'frontend',
        root: runningRepo,
        workingDirectory: runningWeb,
      }),
    );

    const roleOptions = fakeSystemctl({
      'shop-a-frontend-dev.service': { activeState: 'inactive' },
      'shop-b-frontend-dev.service': { activeState: 'active', mainPid: 4242 },
    });

    const plan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });

    expect(CompatibleDevStandNextCachePlanSchema.safeParse(plan).success).toBe(true);
    const byKey = new Map(
      plan.entries.map((entry) => [`${entry.standId}:${entry.relativePath}`, entry]),
    );
    expect(byKey.get('shop-a:packages/frontend/.next/dev')?.verdict).toBe('expired');
    expect(byKey.get('shop-a:packages/frontend/.next/diagnostics')?.verdict).toBe(
      'expired',
    );
    expect(byKey.get('shop-b:packages/frontend/.next/dev')?.verdict).toBe('refused');
    expect(byKey.get('shop-b:packages/frontend/.next/dev')?.reason).toBe('stand-running');

    const receipt = await applyDevStandNextCacheRetention(plan, {
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });

    expect(CompatibleDevStandNextCacheReceiptSchema.safeParse(receipt).success).toBe(
      true,
    );
    expect(receipt.removedBytes).toBeGreaterThan(0);
    const receiptByKey = new Map(
      receipt.entries.map((entry) => [`${entry.standId}:${entry.relativePath}`, entry]),
    );
    expect(receiptByKey.get('shop-a:packages/frontend/.next/dev')?.outcome).toBe(
      'removed',
    );
    expect(receiptByKey.get('shop-a:packages/frontend/.next/diagnostics')?.outcome).toBe(
      'removed',
    );
    expect(receiptByKey.get('shop-b:packages/frontend/.next/dev')?.outcome).toBe('kept');
    expect(
      await Bun.file(path.join(stoppedWeb, '.next/dev/cache/chunk.bin')).exists(),
    ).toBe(false);
    expect(
      await Bun.file(path.join(stoppedWeb, '.next/diagnostics/trace.json')).exists(),
    ).toBe(false);
    expect(await Bun.file(path.join(stoppedWeb, '.next/cache/keep.bin')).exists()).toBe(
      true,
    );
    expect(await Bun.file(path.join(stoppedWeb, '.next/BUILD_ID')).exists()).toBe(true);
    expect(await Bun.file(path.join(runningWeb, '.next/dev/live.bin')).exists()).toBe(
      true,
    );
  });

  test('matches owning roles by WorkingDirectory so a running backend does not block a stopped frontend, while starting frontend before apply refuses', async () => {
    const node = await makeFixtureNode('next-cache-mixed-roles-');
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    const now = () => nowMs;

    const repo = path.join(node.base, 'mono');
    const backendDir = path.join(repo, 'packages/backend');
    const webDir = path.join(repo, 'packages/client-web');
    const tmaDir = path.join(repo, 'packages/client-tma');
    await mkdir(backendDir, { recursive: true });
    await mkdir(path.join(webDir, '.next/dev'), { recursive: true });
    await mkdir(path.join(tmaDir, '.next/dev'), { recursive: true });
    await writeFile(path.join(webDir, '.next/dev/a.bin'), 'a'.repeat(4096));
    await writeFile(path.join(tmaDir, '.next/dev/b.bin'), 'b'.repeat(4096));
    await ageTree(path.join(webDir, '.next/dev'), 48 * 3_600_000, nowMs);
    await ageTree(path.join(tmaDir, '.next/dev'), 48 * 3_600_000, nowMs);

    await writeFile(
      path.join(node.unitDir, 'mono-backend-dev.service'),
      makeUnitFile({
        standId: 'mono',
        roleId: 'backend',
        root: repo,
        workingDirectory: backendDir,
      }),
    );
    await writeFile(
      path.join(node.unitDir, 'mono-web-dev.service'),
      makeUnitFile({
        standId: 'mono',
        roleId: 'web',
        root: repo,
        workingDirectory: webDir,
      }),
    );
    await writeFile(
      path.join(node.unitDir, 'mono-tma-dev.service'),
      makeUnitFile({
        standId: 'mono',
        roleId: 'tma',
        root: repo,
        workingDirectory: tmaDir,
      }),
    );

    const plan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: fakeSystemctl({
        'mono-backend-dev.service': { activeState: 'active', mainPid: 1111 },
        'mono-web-dev.service': { activeState: 'inactive' },
        'mono-tma-dev.service': { activeState: 'active', mainPid: 2222 },
      }),
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });

    const byRel = new Map(plan.entries.map((entry) => [entry.relativePath, entry]));
    expect(byRel.get('packages/client-web/.next/dev')?.verdict).toBe('expired');
    expect(byRel.get('packages/client-tma/.next/dev')?.verdict).toBe('refused');
    expect(byRel.get('packages/client-tma/.next/dev')?.reason).toBe('stand-running');

    /* If the web role starts between plan and apply, apply refuses fail-closed. */
    const refusedApply = await applyDevStandNextCacheRetention(plan, {
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: fakeSystemctl({
        'mono-backend-dev.service': { activeState: 'active', mainPid: 1111 },
        'mono-web-dev.service': { activeState: 'active', mainPid: 3333 },
        'mono-tma-dev.service': { activeState: 'active', mainPid: 2222 },
      }),
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      refusedApply.entries.find(
        (entry) => entry.relativePath === 'packages/client-web/.next/dev',
      ),
    ).toMatchObject({ outcome: 'refused', reason: 'stand-running', bytes: 0 });
    expect(await Bun.file(path.join(webDir, '.next/dev/a.bin')).exists()).toBe(true);
  });

  test('guards memory-paused stands, procfs liveness, stand locks, tampered plans, symlinks, TOCTOU changes, and interrupted removals', async () => {
    const node = await makeFixtureNode('next-cache-guards-');
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    const now = () => nowMs;

    const repo = path.join(node.base, 'guarded');
    const webDir = path.join(repo, 'packages/web');
    const nextDev = path.join(webDir, '.next/dev');
    const nextDiag = path.join(webDir, '.next/diagnostics');
    const leftover = path.join(
      webDir,
      '.next',
      `${DEV_STAND_NEXT_CACHE_REMOVING_PREFIX}old`,
    );
    await mkdir(nextDev, { recursive: true });
    await mkdir(leftover, { recursive: true });
    await writeFile(path.join(nextDev, 'chunk.bin'), 'z'.repeat(4096));
    await writeFile(path.join(leftover, 'part.bin'), 'p'.repeat(4096));
    await symlink('/tmp', nextDiag);
    await ageTree(nextDev, 48 * 3_600_000, nowMs);

    await writeFile(
      path.join(node.unitDir, 'guarded-web-dev.service'),
      makeUnitFile({
        standId: 'guarded',
        roleId: 'web',
        root: repo,
        workingDirectory: webDir,
      }),
    );
    const stoppedRoles = fakeSystemctl({
      'guarded-web-dev.service': { activeState: 'inactive' },
    });

    /* Memory-paused unit is refused even when stopped and old. */
    const pausedPlan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: async () => new Set(['guarded-web-dev.service']),
    });
    expect(
      pausedPlan.entries.find((entry) => entry.relativePath === 'packages/web/.next/dev'),
    ).toMatchObject({ verdict: 'refused', reason: 'memory-paused' });
    expect(
      pausedPlan.entries.find(
        (entry) => entry.relativePath === 'packages/web/.next/diagnostics',
      ),
    ).toMatchObject({ verdict: 'refused', reason: 'symlink' });

    /* Process holding an open fd inside .next/dev or unreadable /proc refuses fail-closed. */
    const livePlan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: async () => [
        { cwd: '/tmp', exe: '/usr/bin/bun', fds: [path.join(nextDev, 'chunk.bin')] },
      ],
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      livePlan.entries.find((entry) => entry.relativePath === 'packages/web/.next/dev'),
    ).toMatchObject({ verdict: 'refused', reason: 'live' });

    const unmeasurablePlan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: async () => null,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      unmeasurablePlan.entries.find(
        (entry) => entry.relativePath === 'packages/web/.next/dev',
      ),
    ).toMatchObject({ verdict: 'refused', reason: 'liveness-unmeasurable' });

    /* Clean plan for subsequent apply guard checks. */
    const cleanPlan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      cleanPlan.entries.find((entry) => entry.relativePath === 'packages/web/.next/dev')
        ?.verdict,
    ).toBe('expired');
    expect(
      cleanPlan.entries.find((entry) => entry.kind === 'interrupted-removal')?.verdict,
    ).toBe('expired');

    /* Tampered planId is refused before touching disk. */
    await expect(
      applyDevStandNextCacheRetention(
        { ...cleanPlan, maxAgeMs: 0 },
        {
          profileFile: node.profileFile,
          stateRoot: node.stateRoot,
          systemdUnitDir: node.unitDir,
          roleOptions: stoppedRoles,
          now,
          processPaths: IDLE_PROCESSES,
          pausedUnits: NO_PAUSED_UNITS,
        },
      ),
    ).rejects.toBeInstanceOf(DevStandNextCachePlanRefused);

    /* Holding the stand lock causes apply to refuse occupied without blocking. */
    await withDevStandLock(node.stateRoot, 'guarded', async () => {
      const busyReceipt = await applyDevStandNextCacheRetention(cleanPlan, {
        profileFile: node.profileFile,
        stateRoot: node.stateRoot,
        systemdUnitDir: node.unitDir,
        roleOptions: stoppedRoles,
        now,
        processPaths: IDLE_PROCESSES,
        pausedUnits: NO_PAUSED_UNITS,
      });
      expect(
        busyReceipt.entries.find(
          (entry) => entry.relativePath === 'packages/web/.next/dev',
        ),
      ).toMatchObject({ outcome: 'refused', reason: 'occupied', bytes: 0 });
    });

    /* Mutating a file after planning causes changed-after-plan refusal on next-dev while cleaning leftover. */
    await writeFile(path.join(nextDev, 'new.bin'), 'fresh');
    const changedReceipt = await applyDevStandNextCacheRetention(cleanPlan, {
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      changedReceipt.entries.find(
        (entry) => entry.relativePath === 'packages/web/.next/dev',
      ),
    ).toMatchObject({ outcome: 'refused', reason: 'changed-after-plan', bytes: 0 });
    expect(
      changedReceipt.entries.find((entry) => entry.kind === 'interrupted-removal'),
    ).toMatchObject({ outcome: 'removed' });
    expect(await Bun.file(path.join(leftover, 'part.bin')).exists()).toBe(false);

    /* Replacing the directory with a new inode triggers identity-changed. */
    const oldIno = (await lstat(nextDev)).ino;
    const replacement = path.join(webDir, '.next/dev-replacement');
    await mkdir(replacement, { recursive: true });
    await writeFile(path.join(replacement, 'chunk.bin'), 'reborn');
    await rm(nextDev, { recursive: true, force: true });
    await rename(replacement, nextDev);
    expect((await lstat(nextDev)).ino).not.toBe(oldIno);
    await ageTree(nextDev, 48 * 3_600_000, nowMs);
    const idChangedReceipt = await applyDevStandNextCacheRetention(cleanPlan, {
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions: stoppedRoles,
      now,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(
      idChangedReceipt.entries.find(
        (entry) => entry.relativePath === 'packages/web/.next/dev',
      ),
    ).toMatchObject({ outcome: 'refused', reason: 'identity-changed', bytes: 0 });
  });

  test('fresh cache below maxAgeMs stays fresh and kept on apply', async () => {
    const node = await makeFixtureNode('next-cache-fresh-');
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    const repo = path.join(node.base, 'fresh-app');
    const nextDev = path.join(repo, '.next/dev');
    await mkdir(nextDev, { recursive: true });
    const file = path.join(nextDev, 'recent.bin');
    await writeFile(file, 'recent');
    await ageTree(nextDev, 2 * 3_600_000, nowMs);

    await writeFile(
      path.join(node.unitDir, 'fresh-app-web-dev.service'),
      makeUnitFile({
        standId: 'fresh-app',
        roleId: 'web',
        root: repo,
        workingDirectory: repo,
      }),
    );
    const roleOptions = fakeSystemctl({
      'fresh-app-web-dev.service': { activeState: 'inactive' },
    });

    const plan = await planDevStandNextCacheRetention({
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions,
      now: () => nowMs,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]?.verdict).toBe('fresh');

    const receipt = await applyDevStandNextCacheRetention(plan, {
      profileFile: node.profileFile,
      stateRoot: node.stateRoot,
      systemdUnitDir: node.unitDir,
      roleOptions,
      now: () => nowMs,
      processPaths: IDLE_PROCESSES,
      pausedUnits: NO_PAUSED_UNITS,
    });
    expect(receipt.entries[0]).toMatchObject({ outcome: 'kept', bytes: 0 });
    expect(await Bun.file(file).exists()).toBe(true);
    const handle = await open(file, 'r');
    await handle.close();
  });

  test('readProcfsLivenessPaths detects cwd, exe, and open fd references while skipping own pid and failing closed on missing procRoot', async () => {
    const fakeProc = await tempRoot('next-cache-proc-');
    const appDir = path.join(fakeProc, 'repo/packages/web');
    const nextDir = path.join(appDir, '.next');
    const targetDir = path.join(nextDir, 'dev');
    await mkdir(targetDir, { recursive: true });

    /* Own PID inside fakeProc is ignored so an operator running inside the tree is not self-blocked. */
    const ownDir = path.join(fakeProc, String(process.pid));
    await mkdir(path.join(ownDir, 'fd'), { recursive: true });
    await writeFile(path.join(ownDir, 'status'), 'PPid:\t1\n');
    await symlink(targetDir, path.join(ownDir, 'cwd'));
    await symlink('/usr/local/bin/bun', path.join(ownDir, 'exe'));

    const idleSamples = await readProcfsLivenessPaths(fakeProc);
    expect(idleSamples).toEqual([]);
    expect(
      evaluateNextCacheLiveness({
        targetPath: targetDir,
        nextDirPath: nextDir,
        appDirPath: appDir,
        samples: idleSamples,
      }),
    ).toBe('idle');

    /* Another PID holding an open fd inside .next/dev marks the target live. */
    const otherPid = process.pid + 100_000;
    const otherDir = path.join(fakeProc, String(otherPid));
    await mkdir(path.join(otherDir, 'fd'), { recursive: true });
    await writeFile(path.join(otherDir, 'status'), 'PPid:\t1\n');
    await symlink('/tmp', path.join(otherDir, 'cwd'));
    await symlink('/usr/local/bin/bun', path.join(otherDir, 'exe'));
    await symlink(path.join(targetDir, 'trace.log'), path.join(otherDir, 'fd/7'));

    const liveSamples = await readProcfsLivenessPaths(fakeProc);
    expect(liveSamples).toHaveLength(1);
    expect(
      evaluateNextCacheLiveness({
        targetPath: targetDir,
        nextDirPath: nextDir,
        appDirPath: appDir,
        samples: liveSamples,
      }),
    ).toBe('live');

    /* Unreadable/missing procRoot returns null -> liveness-unmeasurable fail-closed. */
    const missingSamples = await readProcfsLivenessPaths(
      path.join(fakeProc, 'no-such-proc'),
    );
    expect(missingSamples).toBeNull();
    expect(
      evaluateNextCacheLiveness({
        targetPath: targetDir,
        nextDirPath: nextDir,
        appDirPath: appDir,
        samples: missingSamples,
      }),
    ).toBe('liveness-unmeasurable');
  });
});
