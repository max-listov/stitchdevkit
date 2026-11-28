import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ManagedApplicationRuntimeDeclarationSchema } from '../../src/contract/managed-application-runtime.ts';
import { ReleaseObservationIdentitySchema } from '../../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../../src/contract/runtime-manifest.ts';
import { createManagedApplicationRuntimePassport } from '../../src/managed-application/managed-application-runtime-preset.ts';

export async function writeApplicationManifest(
  releaseRoot: string,
  sha: string,
  processName: string,
) {
  const identity = ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: 'example',
    deploymentId: 'primary',
    environment: 'production',
  });
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse({
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: 'example',
    componentId: 'api',
    processName,
    packageRoot: '.',
    entrypoint: 'worker.js',
    artifactPaths: ['worker.js'],
    inputs: ['src/**'],
    runtime: { mode: 'pm2', targetId: processName, processName },
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    readinessProbeId: 'ready',
    shutdown: { gracePeriodMs: 1000, forceTimeoutMs: 2000 },
  });
  const passport = createManagedApplicationRuntimePassport({
    identity,
    releaseSha: sha,
    declaration,
  });
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity,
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
    managedApplicationRuntime: passport,
  });
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await Bun.write(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  return manifest;
}
