import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { canonicalDigest } from '../../src/index.ts';
import { ReleaseProcessSchema } from '../src/contract/release-process.ts';
import { readState } from '../src/node/observation/release-state.ts';
import { startNodeReleaseWakeup } from '../src/node/release/wakeup.ts';
import { readReleaseWakeupAck } from '../src/node/release/wakeup-state.ts';
import { createActivationSetIdentity } from '../src/process/process-binding.ts';
import { RuntimeGenerationSchema } from '../src/runtime/generation-contract.ts';
import {
  collectUnusedNodeRuntimes,
  inspectNodeRuntimes,
  nodeRuntimesHealthy,
} from '../src/runtime/node-runtime-inventory.ts';
import {
  nodeRuntimeExecutablePath,
  nodeRuntimesDirectory,
} from '../src/runtime/node-runtime-store.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const tempRoot = temporaryRoots();
const SHA_LEGACY = 'a'.repeat(40);
const STAMP = '2026-12-01T10:00:00.000Z';

function buildRuntimeGeneration(input: {
  releaseRoot: string;
  stateRoot: string;
  interpreter?: string;
}) {
  const processSpec = {
    name: 'example-api',
    cwd: '.',
    executable: 'dist/index.js',
    ...(input.interpreter ? { interpreter: input.interpreter } : {}),
    outputs: ['dist'],
    runtimeStatePaths: [],
    stateRootEnv: ['RUNTIME_DATA_ROOT'],
    statePathsEnv: {},
    portEnv: ['PORT'],
    stopTimeoutMs: 10_000,
    logs: {
      out: 'logs/out.log',
      error: 'logs/error.log',
      combined: 'logs/combined.log',
    },
  };
  const content = {
    schema: 'runtime-generation/v1',
    sha: SHA_LEGACY,
    declarationDigest: 'c'.repeat(64),
    releaseRoot: input.releaseRoot,
    stateRoot: input.stateRoot,
    process: processSpec,
    databaseNames: [],
    managedIdentity: true,
    boot: {
      executable: path.join(input.releaseRoot, 'dist/index.js'),
      ...(input.interpreter ? { interpreter: input.interpreter } : {}),
      interpreterArgs: ['--bun'],
      args: [],
      cwd: input.releaseRoot,
    },
  };
  return {
    ...content,
    digest: canonicalDigest(content),
  };
}

function buildRuntimeManifest(input: {
  releaseSha: string;
  targetOverride?: Record<string, unknown>;
  manifestOverride?: Record<string, unknown>;
}) {
  const identity = {
    schemaVersion: 1,
    projectId: 'example-app',
    deploymentId: 'primary',
    environment: 'production',
  };
  return {
    schema: 'runtime-manifest/v1',
    identity,
    releaseSha: input.releaseSha,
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
      input.targetOverride ?? {
        id: 'api',
        kind: 'systemd',
        unit: 'example-api.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        operator: { app: 'example-app', process: 'api' },
      },
    ],
    routes: [],
    ...input.manifestOverride,
  };
}

async function installStandInNodeRuntime(
  stateRoot: string,
  version: string,
  body: string,
): Promise<{ id: string; executable: string; sha256: string }> {
  const sha256 = sha256Hex(body);
  const id = `bun-${version}-${sha256.slice(0, 12)}`;
  const executable = nodeRuntimeExecutablePath(nodeRuntimesDirectory(stateRoot), id);
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, body, 'utf8');
  await chmod(executable, 0o755);
  return { id, executable, sha256 };
}

describe('sealed RuntimeGeneration verification in node-release-observation and wakeup CPU spin guard', () => {
  test('verifies sealed RuntimeGeneration in index.json while refusing retired 0.309.x process fields and tampered digests', async () => {
    const f = await wakeupFixture(tempRoot);
    await f.register();
    await f.append(1);
    await f.exporter.reconcile();

    const releaseRoot = path.join(f.runtimeRoot, 'releases', SHA_LEGACY);
    const generation = buildRuntimeGeneration({
      releaseRoot,
      stateRoot: path.join(f.runtimeRoot, 'state'),
      interpreter: '/usr/local/bin/bun',
    });

    /* Negative control 1: retired 0.309.x process fields are rejected by both ReleaseProcessSchema and RuntimeGenerationSchema. */
    const withRetiredProcess = {
      ...generation.process,
      stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] },
      interpreterArgs: ['--bun'],
      restart: { maxRestarts: 10 },
    };
    expect(ReleaseProcessSchema.safeParse(withRetiredProcess).success).toBe(false);
    const retiredContent = { ...generation, process: withRetiredProcess };
    const { digest: _unusedDigest, ...retiredBody } = retiredContent;
    expect(
      RuntimeGenerationSchema.safeParse({
        ...retiredBody,
        digest: canonicalDigest(retiredBody),
      }).success,
    ).toBe(false);

    /* Negative control 2: tampering a field fails RuntimeGenerationSchema digest verification. */
    const tampered = structuredClone(generation);
    tampered.process.stopTimeoutMs = 99_000;
    expect(RuntimeGenerationSchema.safeParse(tampered).success).toBe(false);

    /* Embed the sealed generation inside index.json. */
    const parsedGeneration = RuntimeGenerationSchema.parse(generation);
    const indexPath = path.join(f.stateRoot, 'index.json');
    const rawIndex = JSON.parse(await readFile(indexPath, 'utf8'));
    const binding = {
      sha: SHA_LEGACY,
      releaseRoot,
      runtimeGeneration: parsedGeneration,
      outputs: { dist: 'e'.repeat(64) },
    };
    const activationSet = createActivationSetIdentity({
      logicalReleaseSha: SHA_LEGACY,
      bindings: { 'example-api': binding },
    });
    rawIndex.records[0].event.event.payload.processActivation = {
      schemaVersion: 2,
      planDigest: 'd'.repeat(64),
      activationSet,
      selectedProcesses: ['example-api'],
      actions: { 'example-api': 'reconcile' },
      bindings: { 'example-api': binding },
      before: {},
      after: {
        'example-api': {
          pid: 1234,
          restartCount: 0,
          startedAt: 1_700_000_000_000,
          status: 'online',
          cwd: releaseRoot,
          executable: path.join(releaseRoot, 'dist/index.js'),
          releaseSha: SHA_LEGACY,
          releaseRoot,
          runtimeGeneration: generation,
          definitionCanonical: true,
        },
      },
      operations: [],
      observation: 'complete',
      handoff: null,
      timeline: null,
      servingGeneration: 'target',
      interruptionMs: 0,
      activatedAt: STAMP,
    };
    await writeFile(indexPath, `${JSON.stringify(rawIndex)}\n`);

    const loaded = await readState(f.stateRoot);
    expect(loaded.state.records).toHaveLength(1);

    const output: string[] = [];
    const logger = spyOn(console, 'error').mockImplementation((line) =>
      output.push(String(line)),
    );
    let published = 0;
    const worker = await startNodeReleaseWakeup({
      profile: f.profile,
      retryMs: 5,
      maxRetryMs: 10,
      notify: async () => {
        published += 1;
      },
    });
    cleanups.push(worker.close);
    try {
      await until(async () => (await readReleaseWakeupAck(f.stateRoot)) !== null);
      expect(published).toBe(1);
      expect(output).toEqual([]);
    } finally {
      logger.mockRestore();
    }
  });

  test('parks repeated deterministic schema failures on an unchanged file instead of spinning CPU forever, and wakes immediately when repaired', async () => {
    const f = await wakeupFixture(tempRoot);
    await f.register();
    await f.append(1);
    await f.exporter.reconcile();
    const indexPath = path.join(f.stateRoot, 'index.json');
    const validBody = await readFile(indexPath, 'utf8');
    await writeFile(
      indexPath,
      JSON.stringify({ ...JSON.parse(validBody), sequence: 'corrupt-non-number' }),
    );

    const output: string[] = [];
    const logger = spyOn(console, 'error').mockImplementation((line) =>
      output.push(String(line)),
    );
    let published = 0;
    const worker = await startNodeReleaseWakeup({
      profile: f.profile,
      retryMs: 5,
      maxRetryMs: 10,
      notify: async () => {
        published += 1;
      },
    });
    cleanups.push(worker.close);
    try {
      await until(() => output.length >= 2);
      // sleeps: quiet window verifying a parked schema failure does not keep retrying every 10 ms.
      await Bun.sleep(150);
      expect(output).toHaveLength(2);
      const events = output.map((line) => JSON.parse(line));
      expect(events.map((entry) => entry.event)).toEqual([
        'node-release-wakeup-pending',
        'node-release-wakeup-pending',
      ]);
      expect(events[1]?.attempts).toBe(2);
      expect(events[1]?.settled).toBe(true);
      expect(published).toBe(0);

      /* Repairing the file on disk immediately wakes the watcher and recovers. */
      await writeFile(indexPath, validBody);
      await until(
        async () =>
          (await readReleaseWakeupAck(f.stateRoot)) !== null &&
          output.some(
            (line) => JSON.parse(line).event === 'node-release-wakeup-recovered',
          ),
      );
      expect(published).toBe(1);
      expect(
        output
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.event === 'node-release-wakeup-recovered'),
      ).toHaveLength(1);
    } finally {
      logger.mockRestore();
    }
  });

  test('parks repeated deterministic schema failures during reconcile on an unchanged receipt file and wakes immediately when repaired', async () => {
    const f = await wakeupFixture(tempRoot);
    await f.register();
    await f.append(1);
    const receiptsDir = path.join(f.profile.stateRoot, 'identity-cutovers', 'receipts');
    await mkdir(receiptsDir, { recursive: true });
    const badReceipt = path.join(receiptsDir, 'corrupt.json');
    await writeFile(badReceipt, '{broken-cutover-receipt');

    const output: string[] = [];
    const logger = spyOn(console, 'error').mockImplementation((line) =>
      output.push(String(line)),
    );
    let published = 0;
    const worker = await startNodeReleaseWakeup({
      profile: f.profile,
      retryMs: 5,
      maxRetryMs: 10,
      notify: async () => {
        published += 1;
      },
    });
    cleanups.push(worker.close);
    try {
      await until(() => output.length >= 2);
      // sleeps: quiet window verifying a parked reconcile failure does not keep retrying every 10 ms.
      await Bun.sleep(150);
      expect(output).toHaveLength(2);
      const events = output.map((line) => JSON.parse(line));
      expect(events.map((entry) => entry.event)).toEqual([
        'node-release-wakeup-pending',
        'node-release-wakeup-pending',
      ]);
      expect(events[1]?.attempts).toBe(2);
      expect(events[1]?.settled).toBe(true);
      expect(published).toBe(0);

      /* Removing the corrupt receipt immediately wakes the watcher and completes reconciliation. */
      await unlink(badReceipt);
      await until(
        async () =>
          (await readReleaseWakeupAck(f.stateRoot)) !== null &&
          output.some(
            (line) => JSON.parse(line).event === 'node-release-wakeup-recovered',
          ),
      );
      expect(published).toBe(1);
      expect(
        output
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.event === 'node-release-wakeup-recovered'),
      ).toHaveLength(1);
    } finally {
      logger.mockRestore();
    }
  });
});

describe('node-runtime-holders and runtime GC fail-closed guards', () => {
  test('positive controls: retained manifests with legacy journal namespaces and retired process-named targets stay scannable and protect held runtimes', async () => {
    const root = await tempRoot.shortRoot('rn-hist-');
    const stateRoot = path.join(root, 'state');
    const systemdAppRoot = path.join(root, 'srv', 'legacy-ns-app');
    const processNamedAppRoot = path.join(root, 'srv', 'legacy-proc-app');
    const systemdReleaseDir = path.join(systemdAppRoot, 'releases', SHA_LEGACY);
    const processNamedReleaseDir = path.join(processNamedAppRoot, 'releases', SHA_LEGACY);
    await mkdir(path.join(systemdReleaseDir, '.release'), { recursive: true });
    await mkdir(path.join(processNamedReleaseDir, '.release'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const heldSystemdRuntime = await installStandInNodeRuntime(
      stateRoot,
      '1.4.4',
      '#!/bin/sh\necho held-systemd\n',
    );
    const heldProcessRuntime = await installStandInNodeRuntime(
      stateRoot,
      '1.4.5',
      '#!/bin/sh\necho held-process\n',
    );
    const unusedRuntime = await installStandInNodeRuntime(
      stateRoot,
      '1.4.3',
      '#!/bin/sh\necho unused\n',
    );

    const legacyNs = 'legacy-367cc9ce0887abfc55883e3a';
    await writeFile(
      path.join(systemdReleaseDir, '.release', 'runtime-manifest.json'),
      JSON.stringify(
        buildRuntimeManifest({
          releaseSha: SHA_LEGACY,
          targetOverride: {
            id: 'api',
            kind: 'systemd',
            unit: 'example-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['readiness'],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: {
              app: 'example-app',
              process: 'example-api',
              log: { kind: 'journal', namespace: legacyNs },
              boot: {
                unitFragmentSha256: 'd'.repeat(64),
                executable: 'dist/index.js',
                cwd: '.',
                environmentFile: 'runtime/systemd/example-api.environment',
                launcher: heldSystemdRuntime.executable,
                launcherSha256: heldSystemdRuntime.sha256,
                logLifecycle: {
                  schema: 'managed-log-lifecycle-evidence/v1',
                  status: 'ready',
                  authority: 'systemd-journal-namespace',
                  namespace: legacyNs,
                  policySha256: 'e'.repeat(64),
                },
                probe: { kind: 'application-state', timeoutMs: 30_000 },
              },
            },
          },
        }),
      ),
    );

    await writeFile(
      path.join(processNamedReleaseDir, '.release', 'runtime-manifest.json'),
      JSON.stringify(
        buildRuntimeManifest({
          releaseSha: SHA_LEGACY,
          targetOverride: {
            id: 'worker',
            kind: 'legacy-supervisor',
            processName: 'example-worker',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['worker-readiness'],
            resourceBudget: { memoryMb: 512, cpuPercent: 100 },
            operator: {
              app: 'example-app',
              log: { kind: 'file', relativePath: 'logs/worker.log' },
              boot: {
                launcher: heldProcessRuntime.executable,
                launcherSha256: heldProcessRuntime.sha256,
              },
            },
          },
          manifestOverride: {
            managedApplicationRuntime: {
              schema: 'managed-application-runtime-passport/v2',
              declaration: {
                runtime: { mode: 'legacy-supervisor', processName: 'example-worker' },
              },
            },
          },
        }),
      ),
    );

    const report = await inspectNodeRuntimes(stateRoot, {
      extraRuntimeRoots: [systemdAppRoot, processNamedAppRoot],
    });
    expect(report.status).toBe('ok');
    expect(nodeRuntimesHealthy(report)).toBe(true);
    if (report.status !== 'ok') throw new Error('expected ok report');
    expect(report.unreadableHolders).toEqual([]);
    expect(report.runtimes.find((r) => r.id === heldSystemdRuntime.id)?.heldBy).toEqual([
      {
        deployment: 'legacy-ns-app',
        runtimeRoot: systemdAppRoot,
        releaseSha: SHA_LEGACY,
        processes: ['example-api'],
      },
    ]);
    expect(report.runtimes.find((r) => r.id === heldProcessRuntime.id)?.heldBy).toEqual([
      {
        deployment: 'legacy-proc-app',
        runtimeRoot: processNamedAppRoot,
        releaseSha: SHA_LEGACY,
        processes: ['example-worker'],
      },
    ]);

    const gc = await collectUnusedNodeRuntimes({
      nodeStateRoot: stateRoot,
      extraRuntimeRoots: [systemdAppRoot, processNamedAppRoot],
    });
    expect(gc.skippedReason).toBeNull();
    expect(gc.removed).toEqual([unusedRuntime.id]);
    expect(gc.retained.sort()).toEqual(
      [heldSystemdRuntime.id, heldProcessRuntime.id].sort(),
    );
  });

  test('negative controls: corrupt JSON, unknown target kind, invalid manifest, and corrupt metadata stay unreadableHolders and block GC', async () => {
    const cases: Array<{ label: string; write: (releaseDir: string) => Promise<void> }> =
      [
        {
          label: 'corrupt JSON manifest',
          write: async (releaseDir) => {
            await writeFile(
              path.join(releaseDir, '.release', 'runtime-manifest.json'),
              '{broken-manifest',
            );
          },
        },
        {
          label: 'unknown target kind',
          write: async (releaseDir) => {
            await writeFile(
              path.join(releaseDir, '.release', 'runtime-manifest.json'),
              JSON.stringify(
                buildRuntimeManifest({
                  releaseSha: SHA_LEGACY,
                  targetOverride: {
                    id: 'api',
                    kind: 'bogus',
                    lifecycle: 'continuous',
                    criticality: 'critical',
                    probes: [],
                    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                  },
                }),
              ),
            );
          },
        },
        {
          label: 'invalid manifest with extra top-level corruption',
          write: async (releaseDir) => {
            await writeFile(
              path.join(releaseDir, '.release', 'runtime-manifest.json'),
              JSON.stringify(
                buildRuntimeManifest({
                  releaseSha: SHA_LEGACY,
                  manifestOverride: { corruptTopLevel: true },
                }),
              ),
            );
          },
        },
        {
          label: 'retired process-named target with unexpected extra key',
          write: async (releaseDir) => {
            await writeFile(
              path.join(releaseDir, '.release', 'runtime-manifest.json'),
              JSON.stringify(
                buildRuntimeManifest({
                  releaseSha: SHA_LEGACY,
                  targetOverride: {
                    id: 'api',
                    kind: 'legacy-supervisor',
                    processName: 'example-api',
                    lifecycle: 'continuous',
                    criticality: 'critical',
                    probes: [],
                    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                    extraBad: true,
                  },
                }),
              ),
            );
          },
        },
        {
          label: 'historical systemd target with malformed relative launcher path',
          write: async (releaseDir) => {
            await writeFile(
              path.join(releaseDir, '.release', 'runtime-manifest.json'),
              JSON.stringify(
                buildRuntimeManifest({
                  releaseSha: SHA_LEGACY,
                  targetOverride: {
                    id: 'api',
                    kind: 'systemd',
                    unit: 'example-api.service',
                    lifecycle: 'continuous',
                    criticality: 'critical',
                    probes: [],
                    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                    operator: {
                      app: 'example-app',
                      log: {
                        kind: 'journal',
                        namespace: 'legacy-367cc9ce0887abfc55883e3a',
                      },
                      boot: { launcher: 'relative/bin/bun' },
                    },
                  },
                }),
              ),
            );
          },
        },
        {
          label: 'corrupt .release.json metadata',
          write: async (releaseDir) => {
            await writeFile(path.join(releaseDir, '.release.json'), '{broken-metadata');
          },
        },
      ];

    for (const entry of cases) {
      const root = await tempRoot.shortRoot('rn-');
      const stateRoot = path.join(root, 'state');
      const runtimeRoot = path.join(root, 'srv', 'example-app');
      const releaseDir = path.join(runtimeRoot, 'releases', SHA_LEGACY);
      await mkdir(path.join(releaseDir, '.release'), { recursive: true });
      await mkdir(stateRoot, { recursive: true });
      const unusedRuntime = await installStandInNodeRuntime(
        stateRoot,
        '1.4.3',
        '#!/bin/sh\necho unused\n',
      );
      await entry.write(releaseDir);

      const report = await inspectNodeRuntimes(stateRoot, {
        extraRuntimeRoots: [runtimeRoot],
      });
      expect(report.status).toBe('ok');
      expect(nodeRuntimesHealthy(report)).toBe(false);
      if (report.status !== 'ok') throw new Error('expected ok report');
      expect(report.unreadableHolders.length).toBeGreaterThan(0);

      const gc = await collectUnusedNodeRuntimes({
        nodeStateRoot: stateRoot,
        extraRuntimeRoots: [runtimeRoot],
      });
      expect(gc.removed).toEqual([]);
      expect(gc.retained).toEqual([unusedRuntime.id]);
      expect(gc.skippedReason).toContain('unreadable release holder');
    }
  });
});
