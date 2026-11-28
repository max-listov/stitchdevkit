import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createPm2Supervisor } from '../src/adapters/pm2.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  type ProductionRuntimeManifest,
  type ProductionRuntimeManifestDeclaration,
  ProductionRuntimeManifestSchema,
  type ProductionRuntimeTarget,
  ProductionRuntimeTargetSchema,
} from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

function pm2Target(overrides: Record<string, unknown> = {}): ProductionRuntimeTarget {
  return ProductionRuntimeTargetSchema.parse({
    kind: 'pm2',
    id: 'backend',
    processName: 'fixture-api',
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 512, cpuPercent: 50 },
    ...overrides,
  });
}

/** The derived half, or a failure that says which target was not the pm2 one. */
function derivedOperator(manifest: ProductionRuntimeManifest | null) {
  const target = manifest?.targets[0];
  if (target?.kind !== 'pm2')
    throw new Error(`expected a pm2 target, got ${target?.kind}`);
  return target.operator;
}

async function pm2Project(target: ProductionRuntimeTarget) {
  const fixture = await createReleaseFixture();
  return defineReleaseProject({
    ...fixture.project,
    processSupervisor: createPm2Supervisor({}),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    hostApps: { enabled: true },
    runtimeManifest: { policy: productionPolicy, targets: [target] },
  });
}

/**
 * The declaration a consumer writes for a deployment this node hosts under PM2,
 * turned into the manifest the operator surface reads.
 */
async function materialize(target: ProductionRuntimeTarget) {
  return createProductionRuntimeManifest({
    placements: [],
    project: await pm2Project(target),
    repositoryId: 'owner/consumer',
    releaseSha: 'a'.repeat(40),
    previousSha: null,
  });
}

/**
 * The row appeared, its state and restarts were readable, and its logs were not.
 *
 * `apps logs` answered `unsupported-contract`, which named the contract for
 * something that was only a missing declaration: PM2 writes files, and this
 * engine binds `pm_log_path` to the declared process's `logs.combined` and then
 * asserts that binding on every activation as a condition of the app being
 * canonical. The source was known all along. Nobody had written it into the
 * manifest, so the slice had nothing to read and said the capability did not
 * exist.
 */
describe('a PM2 target carries the source of its own output', () => {
  test('the log source is the combined file the process declares', async () => {
    const manifest = await materialize(pm2Target());

    expect(derivedOperator(manifest)?.log).toEqual({
      kind: 'file',
      relativePath: 'logs/combined.log',
    });
  });

  /* The alias the operator types, taken from the identity the deployment has. */
  test('the app name is the project, not a second thing to declare', async () => {
    const manifest = await materialize(pm2Target());

    expect(derivedOperator(manifest)?.app).toBe('fixture');
  });

  /**
   * Derived, for the reason `boot` is derived: one fact stated twice is free to
   * disagree with itself, and this contract has already paid for that once.
   */
  test('a caller that states the source itself is refused by name', async () => {
    const declared = pm2Target({
      /* Exactly the value the engine would derive; still refused. */
      operator: {
        app: 'fixture',
        log: { kind: 'file', relativePath: 'logs/combined.log' },
      },
    });

    await expect(materialize(declared)).rejects.toThrow('pm2-operator-derived');
  });

  test('a target naming a process the release does not declare is refused', async () => {
    const project = await pm2Project(pm2Target());

    expect(() =>
      createProductionRuntimeManifest({
        placements: [],
        project: {
          ...project,
          runtimeManifest: {
            ...project.runtimeManifest,
            policy: productionPolicy,
            routes: [],
            targets: [pm2Target({ processName: 'absent-worker' })],
          },
        },
        repositoryId: 'owner/consumer',
        releaseSha: 'a'.repeat(40),
        previousSha: null,
      }),
    ).toThrow('pm2-operator-process-undeclared');
  });
});

function storedManifest(target: ProductionRuntimeTarget): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'alpha',
      deploymentId: 'api',
      environment: 'production',
    },
    releaseSha: 'a'.repeat(40),
    rollbackIdentity: null,
    policy: productionPolicy,
    targets: [target],
    routes: [],
  });
}

async function installed(manifest: ProductionRuntimeManifest) {
  const root = await tempRoot('devkit-pm2-logs-');
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'runtime');
  const artifact = path.join(
    runtimeRoot,
    'releases',
    manifest.releaseSha,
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
          releaseSha: manifest.releaseSha,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(manifest))
            .digest('hex'),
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
  return { catalogFile, runtimeRoot };
}

const pm2Row = pm2Target({
  operator: { app: 'alpha', log: { kind: 'file', relativePath: 'logs/combined.log' } },
});

describe('the operator surface reads a PM2 row the same way it reads a unit', () => {
  test('the slice returns what the application wrote', async () => {
    const { catalogFile, runtimeRoot } = await installed(storedManifest(pm2Row));
    const logFile = path.join(runtimeRoot, 'state/logs/combined.log');
    await mkdir(path.dirname(logFile), { recursive: true });
    await writeFile(logFile, 'listening on the declared port\nserved a request\n');

    const slice = await createHostAppsOperator({ catalogFile }).logSlice('alpha/backend');

    expect(slice.status).toBe('ok');
    expect(slice.status === 'ok' ? slice.lines : []).toEqual([
      'listening on the declared port',
      'served a request',
    ]);
  });

  /* The target is reachable by its canonical selector too, not only the alias. */
  test('the row answers to the identity every other command uses', async () => {
    const { catalogFile, runtimeRoot } = await installed(storedManifest(pm2Row));
    const logFile = path.join(runtimeRoot, 'state/logs/combined.log');
    await mkdir(path.dirname(logFile), { recursive: true });
    await writeFile(logFile, 'one line\n');

    const slice = await createHostAppsOperator({ catalogFile }).logSlice(
      'alpha/api/production/backend',
    );

    expect(slice.status).toBe('ok');
  });

  /**
   * A stored manifest that pairs PM2 with the journal is not a source this node
   * can read, and it says so rather than reaching for a unit that is not there.
   * The engine cannot produce that pair; a file on disk can hold anything.
   */
  test('a PM2 row declaring the journal is refused rather than guessed at', async () => {
    const { catalogFile } = await installed(
      storedManifest(pm2Target({ operator: { app: 'alpha', log: { kind: 'journal' } } })),
    );

    const slice = await createHostAppsOperator({ catalogFile }).logSlice('alpha/backend');

    expect(slice).toMatchObject({
      status: 'unavailable',
      reason: 'unsupported-contract',
    });
  });

  /* A kind the slice has no source for is not reachable through it at all. */
  test('a container target is not a log target', async () => {
    const { catalogFile } = await installed(
      storedManifest(
        ProductionRuntimeTargetSchema.parse({
          kind: 'docker',
          id: 'sidecar',
          containerName: 'alpha-sidecar',
          lifecycle: 'continuous',
          criticality: 'non-critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 10 },
        }),
      ),
    );

    const slice = await createHostAppsOperator({ catalogFile }).logSlice(
      'alpha/api/production/sidecar',
    );

    expect(slice).toMatchObject({
      status: 'unavailable',
      reason: 'target-unavailable',
    });
  });
});
