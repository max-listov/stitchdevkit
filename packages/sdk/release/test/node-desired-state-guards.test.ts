import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { importDeploymentPlacement } from '../src/deployment/adoption.ts';
import {
  parseDeclaredPorts,
  registerServingDeployment,
} from '../src/deployment/register-cli.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import {
  impossibleRuntimeRoot,
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';
import { digestRuntimeManifestSource } from '../src/runtime/manifest-registry.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-worker',
  deploymentId: 'primary',
  environment: 'production',
};

const sha = 'b'.repeat(40);

function manifest(): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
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
        id: 'worker',
        kind: 'systemd',
        unit: 'example-worker.service',
        lifecycle: 'continuous',
        criticality: 'non-critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 25 },
        operator: {
          app: 'example',
          process: 'example-worker',
          log: { kind: 'journal' },
          boot: {
            unitFragmentSha256: 'f'.repeat(64),
            executable: 'dist/index.js',
            cwd: '.',
            environmentFile: 'runtime/systemd/example-worker.environment',
            probe: { kind: 'application-state', timeoutMs: 5_000 },
          },
        },
      },
    ],
    routes: [],
  });
}

/**
 * The catalog says what should be running after the next reboot, so every row
 * is a promise the node then tries to keep. A row in a temporary directory is a
 * promise nobody can keep, and one sat in a real registry for a day because
 * nothing ever said the obvious thing about it.
 */
describe('a durable catalog refuses a runtime root that cannot survive', () => {
  test('a temporary root under a durable catalog is refused by name', () => {
    expect(
      impossibleRuntimeRoot(path.join(os.tmpdir(), 'runtime'), '/var/lib/x.json'),
    ).toContain('deployment-runtime-root-temporary');
  });

  /* A fixture is temporary on both sides, and there the answer is correct. */
  test('a temporary root under a temporary catalog is ordinary', () => {
    expect(
      impossibleRuntimeRoot(
        path.join(os.tmpdir(), 'runtime'),
        path.join(os.tmpdir(), 'catalog.json'),
      ),
    ).toBeNull();
  });

  /*
   * On macOS the process's temporary directory is under /var/folders while /tmp is the shared
   * one, a link to /private/tmp; the guard asked only the first. Here TMPDIR names the run's
   * scratch, not /tmp, which is the same shape on Linux.
   */
  test('the machine’s /tmp is temporary whatever TMPDIR names', () => {
    expect(path.resolve(os.tmpdir())).not.toBe('/tmp');
    expect(impossibleRuntimeRoot('/tmp/example-runtime', '/var/lib/x.json')).toContain(
      'deployment-runtime-root-temporary: /tmp/example-runtime is inside /tmp ',
    );
  });

  test('a durable root is never questioned', () => {
    expect(impossibleRuntimeRoot('/srv/example-worker', '/var/lib/x.json')).toBeNull();
  });
});

/**
 * Registration lived inside manifest publication, which happens after a release
 * verifies — so an application whose first release failed after activation was
 * serving production and was in no catalog, and the catalog could only be
 * entered through a clean first release that never happened.
 */
describe('a deployment already serving can enter the catalog', () => {
  test('the serving release registers itself from its own manifest', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify(manifest()),
    );
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));
    const catalogFile = path.join(root, 'catalog.json');

    const result = await registerServingDeployment({ runtimeRoot, catalogFile });

    expect(result.releaseSha).toBe(sha);
    const catalog = await readHostAppsCatalog(catalogFile);
    expect(catalog.deployments).toHaveLength(1);
    expect(catalog.deployments[0]?.identity.projectId).toBe('example-worker');
  });

  /* Nothing serving, nothing to write down: registering a hope is refused. */
  test('a runtime root with no current release is refused', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    await mkdir(runtimeRoot, { recursive: true });

    await expect(
      registerServingDeployment({
        runtimeRoot,
        catalogFile: path.join(root, 'catalog.json'),
      }),
    ).rejects.toThrow('deployment-not-serving');
  });

  test('a serving release without a manifest is refused', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    await mkdir(path.join(runtimeRoot, 'releases', sha), { recursive: true });
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));

    await expect(
      registerServingDeployment({
        runtimeRoot,
        catalogFile: path.join(root, 'catalog.json'),
      }),
    ).rejects.toThrow('deployment-manifest-absent');
  });

  /**
   * The half that had no entry point at all.
   *
   * The placement importer was implemented, covered and exported, and
   * called from nowhere — one reference in the tree, the re-export. So on a
   * machine with a history every placement was, as far as the ownership
   * registry knew, unowned, and the registry is the sole authority on which
   * deployment holds which port: the allocator was free to hand a running
   * deployment's port to a new one. Measured from outside, four readers
   * answered `revision: 0` on a node running five placements, which reads as
   * "this node cannot answer".
   */
  test('registering also writes down what the node already owns', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify(manifest()),
    );
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));
    const stateRoot = path.join(root, 'state');
    await mkdir(stateRoot, { recursive: true });

    const result = await registerServingDeployment({
      runtimeRoot,
      catalogFile: path.join(root, 'catalog.json'),
      stateRoot,
      ports: [{ variable: 'API_PORT', port: 8080 }],
    });

    expect(result.ownership).toHaveLength(1);
    expect(result.ownership[0]).toMatchObject({ status: 'imported', port: 8080 });
    const registry = await readDeploymentRootRegistry(stateRoot);
    expect(registry.deployments[0]?.runtimeRoot).toBe(runtimeRoot);
    const reservations = await readDeploymentReservations(stateRoot);
    expect(reservations.reservations[0]).toMatchObject({
      variable: 'API_PORT',
      port: 8080,
    });
    /* Twice is once: the machine is told a fact, not given an instruction. */
    const again = await registerServingDeployment({
      runtimeRoot,
      catalogFile: path.join(root, 'catalog.json'),
      stateRoot,
      ports: [{ variable: 'API_PORT', port: 8080 }],
    });
    expect(again.ownership[0]).toMatchObject({ changed: [] });
  });

  /**
   * A refused ownership statement must not leave a catalog row beside it: two
   * answers to one question is the state the registry exists to prevent.
   */
  test('a port the registry already gave away refuses the whole registration', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify(manifest()),
    );
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));
    const stateRoot = path.join(root, 'state');
    await mkdir(stateRoot, { recursive: true });
    await importDeploymentPlacement({
      stateRoot,
      placement: {
        identity: {
          schemaVersion: 1,
          projectId: 'other-project',
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeRoot: path.join(root, 'other'),
        port: { variable: 'API_PORT', port: 8080 },
      },
    });
    const catalogFile = path.join(root, 'catalog.json');

    await expect(
      registerServingDeployment({
        runtimeRoot,
        catalogFile,
        stateRoot,
        ports: [{ variable: 'API_PORT', port: 8080 }],
      }),
    ).rejects.toThrow('deployment-import-refused');
    expect(await Bun.file(catalogFile).exists()).toBe(false);
  });

  test('a declared port list is parsed or refused, never guessed at', () => {
    expect(parseDeclaredPorts('API_PORT=8080,METRICS_PORT=9090')).toEqual([
      { variable: 'API_PORT', port: 8080 },
      { variable: 'METRICS_PORT', port: 9090 },
    ]);
    expect(() => parseDeclaredPorts('api_port=8080')).toThrow();
    expect(() => parseDeclaredPorts('API_PORT=nope')).toThrow();
    expect(() => parseDeclaredPorts('API_PORT=70000')).toThrow();
  });

  /* Registering twice is registering once: the same row, not a second one. */
  test('registering the same serving release again changes nothing', async () => {
    const root = await tempRoot('devkit-register-');
    const runtimeRoot = path.join(root, 'runtime');
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify(manifest()),
    );
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));
    const catalogFile = path.join(root, 'catalog.json');
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest: manifest(),
    });

    await registerServingDeployment({ runtimeRoot, catalogFile });

    expect((await readHostAppsCatalog(catalogFile)).deployments).toHaveLength(1);
  });
});

/*
 * `current` is a link; the accepted registry is what the engine wrote when a release was
 * accepted. Registering the link while the registry names another release would make an
 * unaccepted release desired state — the node would then try to keep it running.
 */
describe('registering what serves agrees with what the registry accepted', () => {
  async function serving(accepted: { releaseSha: string; sameBytes: boolean } | null) {
    const root = await tempRoot('devkit-register-accepted-');
    const runtimeRoot = path.join(root, 'runtime');
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    const source = JSON.stringify(manifest());
    await writeFile(path.join(releaseRoot, '.release/runtime-manifest.json'), source);
    await symlink(path.join('releases', sha), path.join(runtimeRoot, 'current'));
    if (accepted) {
      const set = path.join(runtimeRoot, 'state/runtime/manifests/active.json');
      await mkdir(path.dirname(set), { recursive: true });
      await writeFile(
        set,
        JSON.stringify({
          schema: 'active-runtime-manifest-set/v1',
          manifests: [
            {
              identity,
              releaseSha: accepted.releaseSha,
              manifestSha256: accepted.sameBytes
                ? digestRuntimeManifestSource(source)
                : 'e'.repeat(64),
              activatedAt: '2026-10-13T00:00:00.000Z',
            },
          ],
          transitions: [],
        }),
      );
    }
    return registerServingDeployment({
      runtimeRoot,
      catalogFile: path.join(root, 'catalog.json'),
    });
  }

  test('the release the registry accepted, with its bytes, is registered', async () => {
    expect((await serving({ releaseSha: sha, sameBytes: true })).releaseSha).toBe(sha);
  });

  test('a current that names another release than the accepted one is refused with both', async () => {
    const other = 'c'.repeat(40);
    const refusal = serving({ releaseSha: other, sameBytes: true });
    await expect(refusal).rejects.toThrow('deployment-current-not-accepted');
    await expect(refusal).rejects.toThrow(sha);
    await expect(refusal).rejects.toThrow(other);
  });

  test('the accepted release with other manifest bytes is refused', async () => {
    await expect(serving({ releaseSha: sha, sameBytes: false })).rejects.toThrow(
      'deployment-current-not-accepted',
    );
  });

  /* The case the command exists for: a first release that failed after activation was never accepted. */
  test('nothing accepted for the identity leaves current as the only statement', async () => {
    expect((await serving(null)).releaseSha).toBe(sha);
  });
});
