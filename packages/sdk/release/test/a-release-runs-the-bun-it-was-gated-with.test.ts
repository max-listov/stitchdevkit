import { describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest, sha256Hex } from '../../src/canonical-json.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { defineApp } from '../src/app/define-app.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { withResolvedNodeRuntimeLauncher } from '../src/engine/node-runtime-launcher.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import type { ApplicationRole } from '../src/managed-application/application-role.ts';
import {
  createRuntimeGeneration,
  verifyRuntimeGenerationLauncher,
} from '../src/runtime/generation.ts';
import { RuntimeGenerationSchema } from '../src/runtime/generation-contract.ts';
import {
  readRuntimeGeneration,
  readRuntimeGenerationInventory,
} from '../src/runtime/generation-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  collectUnusedNodeRuntimes,
  inspectNodeRuntimes,
} from '../src/runtime/node-runtime-inventory.ts';
import {
  installNodeBunRuntime,
  nodeRuntimesDirectory,
} from '../src/runtime/node-runtime-store.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from '../src/supervisor/systemd-schedule-units.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

const roots = temporaryRoots();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

async function makeFakeBun(root: string, name: string, payload: string) {
  const file = path.join(root, name);
  const bytes = Buffer.from(`#!/bin/sh\n# ${payload}\nexit 0\n`, 'utf8');
  await writeFileExactMode(file, bytes, { mode: 0o755 });
  return { file, sha256: sha256Hex(bytes), bytes };
}

function makeManagedSystemdProject(input: {
  id: string;
  root: string;
  runtimeLauncher?: string;
  roleInterpreter?: string;
  includeSchedule?: boolean;
}) {
  const roles: ApplicationRole[] = [
    {
      id: 'web',
      entrypoint: 'dist/web/index.js',
      inputs: ['src/web'],
      outputs: ['dist/web'],
      portEnvironmentName: 'PORT',
      ...(input.roleInterpreter ? { interpreter: input.roleInterpreter } : {}),
      unit: `${input.id}-web.service`,
      readiness: { kind: 'http', path: '/health', timeoutMs: 5_000 },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    },
  ];
  if (input.includeSchedule) {
    roles.push({
      id: 'tick',
      entrypoint: 'dist/tick/index.js',
      inputs: ['src/tick'],
      outputs: ['dist/tick'],
      unit: `${input.id}-tick.service`,
      schedule: {
        schedule: { everyMs: 60_000 },
        timeoutMs: 10_000,
        verify: 'none',
      },
      resourceBudget: { memoryMb: 128, cpuPercent: 25 },
    });
  }
  return boundManagedApplicationRelease({
    application: {
      id: input.id,
      roles,
      scripts: { check: 'check', test: 'test', build: 'build' },
      runtime: {
        runtimeRoot: path.join(input.root, 'runtime', input.id),
        environmentFile: path.join(input.root, 'env', `${input.id}.env`),
        ...(input.runtimeLauncher !== undefined
          ? { launcher: input.runtimeLauncher }
          : {}),
        user: 'nobody',
        group: 'nogroup',
        probe: { kind: 'http', path: '/health', timeoutMs: 5_000 },
      },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    },
    project: {
      branch: 'main',
      sshHost: 'node.example.test',
      repositoryRoot: path.join(input.root, 'repo'),
      stateDirectories: ['data', 'logs', 'runtime'],
      retainedReleases: 2,
      runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    },
  }).project;
}

async function seedRetainedRelease(input: {
  runtimeRoot: string;
  sha: string;
  project: ReturnType<typeof makeManagedSystemdProject>;
}) {
  const releaseRoot = path.join(input.runtimeRoot, 'releases', input.sha);
  const stateRoot = path.join(input.runtimeRoot, 'state');
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  const generations = Object.fromEntries(
    input.project.processes.map((proc) => [
      proc.name,
      createRuntimeGeneration(
        {
          project: input.project,
          sha: input.sha,
          releaseRoot,
          stateRoot,
          currentLink: path.join(input.runtimeRoot, 'current'),
        },
        proc.name,
      ),
    ]),
  );
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({ sha: input.sha, runtimeGenerations: generations }, null, 2),
  );
  const manifest = createProductionRuntimeManifest({
    project: input.project,
    repositoryId: `owner/${input.project.id}`,
    placements: [],
    issuedPorts: { PORT: '3000' },
    releaseSha: input.sha,
    previousSha: null,
  });
  if (!manifest) throw new Error('expected manifest');
  await writeFile(
    path.join(releaseRoot, '.release', 'runtime-manifest.json'),
    JSON.stringify(manifest, null, 2),
  );
  await mkdir(path.join(stateRoot, 'runtime', 'manifests'), { recursive: true });
  await writeFile(
    path.join(stateRoot, 'runtime', 'manifests', 'active.json'),
    JSON.stringify(
      {
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: manifest.identity,
            releaseSha: manifest.releaseSha,
            manifestSha256: canonicalDigest(manifest),
            activatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
        transitions: [],
      },
      null,
      2,
    ),
  );
  return { releaseRoot, generations, manifest };
}

describe('node runtime store', () => {
  test('installs atomically with mode 0755, traverse bit on stateRoot, idempotency, and refuses tampering', async () => {
    const root = await roots('node-runtime-store-');
    const stateRoot = path.join(root, 'node-state');
    await mkdir(stateRoot, { mode: 0o700 });
    const fake = await makeFakeBun(root, 'bun-src', 'bun-v1');

    const first = await installNodeBunRuntime({
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
      expectedSha256: fake.sha256,
    });
    expect(first.installed).toBe(true);
    expect(first.id).toBe(`bun-1.4.5-${fake.sha256.slice(0, 12)}`);
    expect(first.executable).toBe(
      path.join(nodeRuntimesDirectory(stateRoot), first.id, 'bun'),
    );
    expect((await stat(stateRoot)).mode & 0o001).toBe(0o001);
    expect((await stat(path.dirname(first.executable))).mode & 0o777).toBe(0o755);
    expect((await lstat(first.executable)).mode & 0o777).toBe(0o755);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const binaryStat = await lstat(first.executable);
      expect(binaryStat.uid).toBe(0);
      expect(binaryStat.gid).toBe(0);
    }
    const firstIno = (await lstat(first.executable)).ino;

    /* Re-installing the exact same digest is idempotent and does not rewrite the inode. */
    const second = await installNodeBunRuntime({
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
      expectedSha256: fake.sha256,
    });
    expect(second.installed).toBe(false);
    expect(second.executable).toBe(first.executable);
    expect((await lstat(second.executable)).ino).toBe(firstIno);

    /* Wrong expectedSha256 is refused before creating a slot. */
    await expect(
      installNodeBunRuntime({
        nodeStateRoot: stateRoot,
        sourceExecutable: fake.file,
        version: '1.4.5',
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow('node-runtime-source-digest-mismatch');

    /* Tampering an installed binary in place is refused on re-install. */
    const originalBytes = await readFile(first.executable);
    const tampered = Buffer.from(originalBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    await writeFileAtomic(first.executable, tampered, { mode: 0o755 });
    await expect(
      installNodeBunRuntime({
        nodeStateRoot: stateRoot,
        sourceExecutable: fake.file,
        version: '1.4.5',
      }),
    ).rejects.toThrow('node-runtime-store-corrupt');
  });
});

describe('launcher resolution priority and generation strict verification', () => {
  test('omitted runtime.launcher resolves to node store for roles & schedules while explicit launcher keeps priority', async () => {
    const root = await roots('node-runtime-priority-');
    const stateRoot = path.join(root, 'node-state');
    const fake = await makeFakeBun(root, 'bun-gate', 'gate-bun');

    /* defineApp also accepts systemd runtime without an explicit launcher. */
    const shortApp = defineApp({
      id: 'short-demo',
      roles: { api: { preset: 'bunApi' } },
      runtime: {
        unit: 'short-demo-api.service',
        user: 'nobody',
        group: 'nogroup',
      },
      budget: { memoryMb: 256, cpuPercent: 50 },
      errors: ['FATAL'],
    });
    expect(shortApp.runtime?.launcher).toBeUndefined();

    const baseProject = makeManagedSystemdProject({
      id: 'app-default',
      root,
      includeSchedule: true,
    });

    /* Rendering before node runtime resolution fails closed by name. */
    expect(() =>
      createRevisionBoundSystemdUnits({
        project: baseProject,
        releaseSha: SHA_A,
        issuedPorts: { PORT: '3000' },
      }),
    ).toThrow('node-runtime-launcher-unresolved');

    const resolved = await withResolvedNodeRuntimeLauncher({
      project: baseProject,
      sha: SHA_A,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
    });
    expect(resolved.nodeRuntimeLauncher).toMatchObject({
      sha256: fake.sha256,
      version: '1.4.5',
    });
    const units = createRevisionBoundSystemdUnits({
      project: resolved,
      releaseSha: SHA_A,
      issuedPorts: { PORT: '3000' },
    });
    expect(units[0]?.launcher).toBe(resolved.nodeRuntimeLauncher?.executable);
    expect(units[0]?.launcherSha256).toBe(fake.sha256);
    expect(units[0]?.named?.target).toBe(resolved.nodeRuntimeLauncher?.executable);
    expect(units[0]?.contents).toContain(
      `ExecStart=@"${units[0]?.named?.link}" "${resolved.nodeRuntimeLauncher?.executable}"`,
    );

    const schedules = createScheduledSystemdUnitsOf({
      project: resolved,
      releaseSha: SHA_A,
    });
    expect(schedules[0]?.launcher).toBe(resolved.nodeRuntimeLauncher?.executable);
    expect(schedules[0]?.launcherSha256).toBe(fake.sha256);
    expect(schedules[0]?.service.contents).toContain(
      `ExecStart=@"${schedules[0]?.service.named?.link}" "${resolved.nodeRuntimeLauncher?.executable}"`,
    );

    const manifest = createProductionRuntimeManifest({
      project: resolved,
      repositoryId: 'owner/app-default',
      placements: [],
      issuedPorts: { PORT: '3000' },
      releaseSha: SHA_A,
      previousSha: null,
    });
    const webTarget = manifest?.targets.find((target) => target.id === 'web');
    const tickTarget = manifest?.targets.find((target) => target.id === 'tick');
    expect(
      webTarget?.kind === 'systemd' ? webTarget.operator?.boot?.launcher : null,
    ).toBe(resolved.nodeRuntimeLauncher?.executable);
    expect(
      webTarget?.kind === 'systemd' ? webTarget.operator?.boot?.launcherSha256 : null,
    ).toBe(fake.sha256);
    expect(
      tickTarget?.kind === 'systemd' ? tickTarget.operator?.schedule?.launcher : null,
    ).toBe(resolved.nodeRuntimeLauncher?.executable);
    expect(
      tickTarget?.kind === 'systemd'
        ? tickTarget.operator?.schedule?.launcherSha256
        : null,
    ).toBe(fake.sha256);

    /* Explicit runtime.launcher and per-role interpreter both keep priority over node store. */
    const explicitRuntime = makeManagedSystemdProject({
      id: 'app-explicit',
      root,
      runtimeLauncher: '/opt/custom/bin/bun',
    });
    const unchanged = await withResolvedNodeRuntimeLauncher({
      project: explicitRuntime,
      sha: SHA_A,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
    });
    expect(unchanged.nodeRuntimeLauncher).toBeUndefined();
    const explicitUnits = createRevisionBoundSystemdUnits({
      project: unchanged,
      releaseSha: SHA_A,
      issuedPorts: { PORT: '3000' },
    });
    expect(explicitUnits[0]?.launcher).toBe('/opt/custom/bin/bun');
    expect(explicitUnits[0]?.launcherSha256).toBeNull();

    const explicitRole = makeManagedSystemdProject({
      id: 'app-role-override',
      root,
      roleInterpreter: '/opt/custom/bin/node',
      includeSchedule: true,
    });
    const mixedResolved = await withResolvedNodeRuntimeLauncher({
      project: explicitRole,
      sha: SHA_A,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
    });
    const mixedUnits = createRevisionBoundSystemdUnits({
      project: mixedResolved,
      releaseSha: SHA_A,
      issuedPorts: { PORT: '3000' },
    });
    expect(mixedUnits[0]?.launcher).toBe('/opt/custom/bin/node');
    expect(mixedUnits[0]?.launcherSha256).toBeNull();
    const mixedSchedules = createScheduledSystemdUnitsOf({
      project: mixedResolved,
      releaseSha: SHA_A,
    });
    expect(mixedSchedules[0]?.launcher).toBe(
      mixedResolved.nodeRuntimeLauncher?.executable,
    );
  });

  test('generation descriptor pins launcherSha256 and strict verification refuses tampering, deletion, or symlink replacement', async () => {
    const root = await roots('node-runtime-gen-');
    const stateRoot = path.join(root, 'node-state');
    const fake = await makeFakeBun(root, 'bun-gen', 'gen-v1');
    const project = await withResolvedNodeRuntimeLauncher({
      project: makeManagedSystemdProject({ id: 'gen-app', root }),
      sha: SHA_A,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: fake.file,
      version: '1.4.5',
    });
    const runtimeRoot = project.runtimeRoot ?? '';
    const { releaseRoot, generations } = await seedRetainedRelease({
      runtimeRoot,
      sha: SHA_A,
      project,
    });
    const processName = project.processes[0]?.name ?? 'gen-app-web';
    const generation = generations[processName];
    expect(generation).toBeDefined();
    if (!generation) throw new Error('missing generation');
    expect(generation.boot.interpreter).toBe(project.nodeRuntimeLauncher?.executable);
    expect(generation.boot.launcherSha256).toBe(fake.sha256);

    /* Schema rejects launcherSha256 when interpreter is absent. */
    const withoutInterpreter = RuntimeGenerationSchema.safeParse({
      ...generation,
      boot: { ...generation.boot, interpreter: undefined },
    });
    expect(withoutInterpreter.success).toBe(false);

    const context = {
      project,
      sha: SHA_A,
      releaseRoot,
      stateRoot: path.join(runtimeRoot, 'state'),
      currentLink: path.join(runtimeRoot, 'current'),
    };
    const binding = { sha: SHA_A, releaseRoot };
    await expect(verifyRuntimeGenerationLauncher(generation)).resolves.toBeUndefined();
    await expect(readRuntimeGeneration(context, processName, binding)).resolves.toEqual(
      generation,
    );
    await expect(readRuntimeGenerationInventory(context, binding)).resolves.toEqual(
      generations,
    );

    const installed = project.nodeRuntimeLauncher?.executable ?? '';
    const originalBytes = await readFile(installed);

    /* Negative control 1: single-byte tampering fails strict verification by name. */
    const corrupted = Buffer.from(originalBytes);
    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
    await writeFileAtomic(installed, corrupted, { mode: 0o755 });
    await expect(readRuntimeGeneration(context, processName, binding)).rejects.toThrow(
      'runtime-generation-launcher-digest-mismatch',
    );
    await expect(readRuntimeGenerationInventory(context, binding)).rejects.toThrow(
      'runtime-generation-launcher-digest-mismatch',
    );

    /* Negative control 2: symlink replacement is refused as invalid. */
    await rm(installed);
    await symlink(fake.file, installed);
    await expect(readRuntimeGeneration(context, processName, binding)).rejects.toThrow(
      'runtime-generation-launcher-invalid',
    );

    /* Negative control 3: missing binary is refused as missing. */
    await rm(installed);
    await expect(readRuntimeGeneration(context, processName, binding)).rejects.toThrow(
      'runtime-generation-launcher-missing',
    );

    /* Restore intact binary: verification passes again. */
    await writeFileAtomic(installed, originalBytes, { mode: 0o755 });
    await expect(readRuntimeGeneration(context, processName, binding)).resolves.toEqual(
      generation,
    );
  });
});

describe('node runtime garbage collection and doctor visibility', () => {
  test('GC retains runtimes held by any deployment and removes unreferenced runtimes; doctor reports holders and tampering', async () => {
    const root = await roots('node-runtime-gc-doctor-');
    const stateRoot = path.join(root, 'node-state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const bun1 = await makeFakeBun(root, 'bun-1', 'bun-v1');
    const bun2 = await makeFakeBun(root, 'bun-2', 'bun-v2');
    const bunUnused = await makeFakeBun(root, 'bun-3', 'bun-v3-unused');

    const unusedInstall = await installNodeBunRuntime({
      nodeStateRoot: stateRoot,
      sourceExecutable: bunUnused.file,
      version: '1.4.4',
    });

    /* Deployment A runs with bun2; Deployment B still retains a release with bun1. */
    const projectA = await withResolvedNodeRuntimeLauncher({
      project: makeManagedSystemdProject({ id: 'app-a', root }),
      sha: SHA_B,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: bun2.file,
      version: '1.4.5',
    });
    const projectB = await withResolvedNodeRuntimeLauncher({
      project: makeManagedSystemdProject({ id: 'app-b', root }),
      sha: SHA_A,
      command: 'bootstrap',
      nodeStateRoot: stateRoot,
      sourceExecutable: bun1.file,
      version: '1.4.5',
    });

    const runtimeRootA = projectA.runtimeRoot ?? '';
    const runtimeRootB = projectB.runtimeRoot ?? '';
    const seededA = await seedRetainedRelease({
      runtimeRoot: runtimeRootA,
      sha: SHA_B,
      project: projectA,
    });
    const seededB = await seedRetainedRelease({
      runtimeRoot: runtimeRootB,
      sha: SHA_A,
      project: projectB,
    });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: runtimeRootA,
      manifest: seededA.manifest,
    });
    /* Register Deployment B ONLY in deployment-roots.json to prove GC scans both registries. */
    await assignDeploymentRoot({
      stateRoot,
      identity: seededB.manifest.identity,
      declaredRoot: runtimeRootB,
    });

    /* Doctor reports all 3 installed runtimes with exact holding releases and stays ok. */
    const operator = createHostAppsOperator({
      catalogFile,
      driver: {
        observe: async (unit) => ({
          unit,
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          result: 'success',
          pid: 1234,
          restarts: 0,
          activeEnterTimestampMonotonic: 1000,
          cpuUsageNSec: 100n,
          memoryCurrentBytes: 1024,
          memoryPeakBytes: 2048,
          memoryHighBytes: 256 * 1_048_576,
          memoryLimitBytes: 256 * 1_048_576,
          memorySwapLimitBytes: 0,
          cpuQuotaPercent: 50,
          tasksCurrent: 1,
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'mixed',
          restart: 'on-failure',
          restartDelayMs: 5_000,
          startLimitIntervalMs: 10_000,
          startLimitBurst: 5,
          workingDirectory: path.join(runtimeRootA, 'releases', SHA_B),
        }),
        restart: async () => undefined,
        journal: async () => ({ status: 'unavailable' }),
        proveBoot: async () => true,
        start: async () => undefined,
        probe: async () => true,
      },
    });
    const doctorOptions: NonNullable<Parameters<typeof hostAppsDoctor>[1]> = {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-09T00:00:00.000Z',
      }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      readUnitSecurity: async () => null,
    };

    const healthyDoctor = await hostAppsDoctor(operator, doctorOptions);
    expect(healthyDoctor.status).toBe('ok');
    expect(healthyDoctor.nodeRuntimes.status).toBe('ok');
    if (healthyDoctor.nodeRuntimes.status === 'ok') {
      const byExec = new Map(
        healthyDoctor.nodeRuntimes.runtimes.map((entry) => [entry.executable, entry]),
      );
      expect(byExec.get(projectA.nodeRuntimeLauncher?.executable ?? '')?.heldBy).toEqual([
        {
          deployment: 'app-a/primary/production',
          runtimeRoot: runtimeRootA,
          releaseSha: SHA_B,
          processes: ['app-a-web'],
        },
      ]);
      expect(byExec.get(projectB.nodeRuntimeLauncher?.executable ?? '')?.heldBy).toEqual([
        {
          deployment: 'app-b/primary/production',
          runtimeRoot: runtimeRootB,
          releaseSha: SHA_A,
          processes: ['app-b-web'],
        },
      ]);
      expect(byExec.get(unusedInstall.executable)?.heldBy).toEqual([]);
    }

    /* Fail-closed guard: an unsettled candidate directory prevents removing any runtime. */
    const pendingDir = path.join(runtimeRootA, 'releases', 'c'.repeat(40));
    await mkdir(pendingDir, { recursive: true });
    const skippedGc = await collectUnusedNodeRuntimes({ nodeStateRoot: stateRoot });
    expect(skippedGc.removed).toEqual([]);
    expect(skippedGc.skippedReason).toContain('unsettled release candidate');
    await rm(pendingDir, { recursive: true, force: true });

    /* GC removes bunUnused while keeping bun1 (held by app-b) and bun2 (held by app-a). */
    const firstGc = await collectUnusedNodeRuntimes({ nodeStateRoot: stateRoot });
    expect(firstGc.skippedReason).toBeNull();
    expect(firstGc.removed).toEqual([unusedInstall.id]);
    expect(firstGc.retained.sort()).toEqual(
      [
        path.basename(path.dirname(projectA.nodeRuntimeLauncher?.executable ?? '')),
        path.basename(path.dirname(projectB.nodeRuntimeLauncher?.executable ?? '')),
      ].sort(),
    );

    /* Negative control: tampering bun2 degrades doctor immediately. */
    const bun2Path = projectA.nodeRuntimeLauncher?.executable ?? '';
    const originalBun2 = await readFile(bun2Path);
    const badBun2 = Buffer.from(originalBun2);
    badBun2[0] = (badBun2[0] ?? 0) ^ 0xff;
    await writeFileAtomic(bun2Path, badBun2, { mode: 0o755 });
    const tamperedDoctor = await hostAppsDoctor(operator, doctorOptions);
    expect(tamperedDoctor.status).toBe('degraded');
    expect(tamperedDoctor.nodeRuntimes.status).toBe('ok');
    if (tamperedDoctor.nodeRuntimes.status === 'ok') {
      const entry = tamperedDoctor.nodeRuntimes.runtimes.find(
        (candidate) => candidate.executable === bun2Path,
      );
      expect(entry?.integrity).toBe('digest-mismatch');
    }
    await writeFileAtomic(bun2Path, originalBun2, { mode: 0o755 });
    await chmod(bun2Path, 0o755);

    /* Removing app-b's retained release makes bun1 unreferenced; next GC removes bun1 only. */
    await rm(path.join(runtimeRootB, 'releases', SHA_A), {
      recursive: true,
      force: true,
    });
    const secondGc = await collectUnusedNodeRuntimes({ nodeStateRoot: stateRoot });
    expect(secondGc.skippedReason).toBeNull();
    const bun1Id = path.basename(
      path.dirname(projectB.nodeRuntimeLauncher?.executable ?? ''),
    );
    const bun2Id = path.basename(path.dirname(bun2Path));
    expect(secondGc.removed).toEqual([bun1Id]);
    expect(secondGc.retained).toEqual([bun2Id]);

    const afterGc = await inspectNodeRuntimes(stateRoot);
    expect(afterGc.status).toBe('ok');
    if (afterGc.status === 'ok') {
      expect(afterGc.runtimes.map((entry) => entry.id)).toEqual([bun2Id]);
      expect(afterGc.missingRuntimes).toEqual([]);
    }

    /* Negative control: missing runtime directory referenced by retained release degrades doctor. */
    const bun2Dir = path.dirname(bun2Path);
    await rm(bun2Dir, { recursive: true, force: true });
    const missingDoctor = await hostAppsDoctor(operator, doctorOptions);
    expect(missingDoctor.status).toBe('degraded');
    expect(missingDoctor.nodeRuntimes.status).toBe('ok');
    if (missingDoctor.nodeRuntimes.status === 'ok') {
      expect(missingDoctor.nodeRuntimes.missingRuntimes.map((entry) => entry.id)).toEqual(
        [bun2Id],
      );
    }

    /* Reconcile proveBoot refuses a tampered runtime binary via launcherSha256. */
    await mkdir(bun2Dir, { recursive: true });
    await writeFileAtomic(bun2Path, originalBun2, { mode: 0o755 });
    const unitFile = path.join(root, 'app-a-web.service');
    await writeFile(unitFile, '[Service]\nExecStart=/bin/true\n', 'utf8');
    const unitSha = sha256Hex(await readFile(unitFile));
    const driverWithStub = createDefaultHostAppsDriver({
      capture: async () => ({
        exitCode: 0,
        stdout: [
          `FragmentPath=${unitFile}`,
          `ExecStart={ path=${bun2Path} ; argv[]=${bun2Path} ${path.join(runtimeRootA, 'releases', SHA_B, 'dist/web/index.js')} ; ignore_errors=no }`,
          `WorkingDirectory=${path.join(runtimeRootA, 'releases', SHA_B)}`,
          `EnvironmentFiles=${path.join(runtimeRootA, 'state/runtime/systemd/app-a-web.environment')}`,
          `MemoryMax=${256 * 1_048_576}`,
          'CPUQuotaPerSecUSec=500ms',
          'TimeoutStopUSec=30s',
        ].join('\n'),
        stderr: '',
        durationMs: 1,
      }),
    });
    const bootInput = {
      unit: 'app-a-web.service',
      unitFragmentSha256: unitSha,
      executable: bun2Path,
      launcherSha256: bun2.sha256,
      cwd: path.join(runtimeRootA, 'releases', SHA_B),
      environmentFile: path.join(
        runtimeRootA,
        'state/runtime/systemd/app-a-web.environment',
      ),
      memoryLimitBytes: 256 * 1_048_576,
      cpuPercent: 50,
      stopTimeoutMs: 30_000,
    };
    expect(await driverWithStub.proveBoot(bootInput)).toBe(true);
    await writeFileAtomic(bun2Path, badBun2, { mode: 0o755 });
    expect(await driverWithStub.proveBoot(bootInput)).toBe(false);
  });
});
