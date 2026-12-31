import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { ProductionRuntimeManifestSchema } from '../../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../../src/host-apps/catalog.ts';

function manifestOf(releaseSha: string) {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'alpha',
      deploymentId: 'api',
      environment: 'production',
    },
    releaseSha,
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
        id: 'web',
        kind: 'systemd',
        unit: 'alpha.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['health'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        operator: {
          app: 'alpha',
          process: 'web',
          log: { kind: 'file', relativePath: 'logs/web.log' },
          boot: {
            unitFragmentSha256: 'f'.repeat(64),
            executable: 'dist/server.js',
            cwd: 'apps/api',
            environmentFile: 'runtime/systemd/web.environment',
            policy: {
              memoryHigh: 'memory-max',
              memorySwap: 'disabled',
              tasksMax: 128,
              oomPolicy: 'stop',
              killMode: 'control-group',
              restart: { condition: 'on-failure', delayMs: 5_000 },
              startLimit: { intervalMs: 10_000, burst: 5 },
            },
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:3000/health',
              timeoutMs: 1_000,
            },
          },
        },
      },
    ],
  });
}

/** One released application that writes a file, below `root`, and the node catalog that names it. */
export async function releasedApplication(root: string) {
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'alpha');
  const release = async (releaseSha: string) => {
    const manifest = manifestOf(releaseSha);
    const artifact = path.join(
      runtimeRoot,
      'releases',
      releaseSha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(manifest));
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: manifest.identity,
            releaseSha,
            manifestSha256: sha256Hex(canonicalJson(manifest)),
            activatedAt: '2026-08-23T00:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest,
      registeredAt: '2026-08-23T00:00:00.000Z',
    });
  };
  await release('a'.repeat(40));
  const logFile = path.join(runtimeRoot, 'state/logs/web.log');
  await mkdir(path.dirname(logFile), { recursive: true });
  await writeFile(logFile, 'one\ntwo\n');
  return { catalogFile, runtimeRoot, logFile, release };
}
