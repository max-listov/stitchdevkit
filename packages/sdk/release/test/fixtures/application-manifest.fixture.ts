import { mkdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Write a raw legacy PM2-era `runtime-manifest.json` fixture on disk so tests can
 * exercise one-way migration handoff and legacy rollback refusal against retained
 * manifests that predate PM2 removal.
 */
export async function writeLegacyPm2ApplicationManifest(
  releaseRoot: string,
  sha: string,
  processName: string,
) {
  const manifest = {
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'example',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: sha,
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
        id: processName,
        processName,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
  };
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await Bun.write(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  return manifest;
}

/** Write a systemd-only `runtime-manifest.json` fixture on disk. */
export async function writeSystemdApplicationManifest(
  releaseRoot: string,
  sha: string,
  unit: string,
) {
  const manifest = {
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'example',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: sha,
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
        kind: 'systemd',
        id: 'api',
        unit,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
  };
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await Bun.write(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  return manifest;
}
