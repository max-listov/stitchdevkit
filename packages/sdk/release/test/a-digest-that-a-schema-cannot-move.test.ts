import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { createActiveRuntimeManifestInventoryReader } from '../src/read-only/active-runtime-manifest-inventory.ts';
import { digestRuntimeManifestSource } from '../src/runtime/manifest-registry.ts';

/**
 * A recorded digest that a later schema cannot move.
 *
 * The registry's `manifestSha256` used to be computed over the *parsed*
 * manifest, on both the writing and the reading side. That made it a function
 * of the schema rather than of the bytes, so every additive `.default()` in the
 * manifest schema retroactively changed the digest of every manifest written
 * before it.
 *
 * Measured on a live node: one added default (`policy.startLimit`) turned three
 * registered deployments into `digest-mismatch`, which the node refuses
 * fail-closed and the operator surface renders as `observer-unknown`. The
 * deployments went dark, and the only thing that had changed was a field nobody
 * wrote. The artifact was never touched — its canonical form still hashed to
 * exactly what the registry had recorded.
 */
const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);

/**
 * A manifest as an older engine wrote it: complete for its own schema, and
 * missing exactly the field a later schema learned to default.
 */
function manifestSource(): string {
  return `${JSON.stringify(
    {
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'example',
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
          id: 'web',
          kind: 'systemd',
          unit: 'example-web.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'example',
            process: 'web',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/systemd/web.environment',
              projectEnvironmentFile: '/etc/example/env',
              stopTimeoutMs: 30_000,
              probe: {
                kind: 'http',
                url: ['http:', '', '127.0.0.1:3000', 'health'].join('/'),
                timeoutMs: 1_000,
              },
              policy: {
                memoryHigh: 'memory-max',
                memorySwap: 'disabled',
                tasksMax: 128,
                oomPolicy: 'stop',
                killMode: 'control-group',
                restart: { condition: 'always', delayMs: 2_000 },
                /* Deliberately absent: this is the field the schema learned. */
              },
            },
          },
        },
      ],
    },
    null,
    2,
  )}\n`;
}

async function deployment(): Promise<{ runtimeRoot: string; source: string }> {
  const root = await tempRoot('devkit-manifest-digest-');
  const runtimeRoot = path.join(root, 'runtime');
  const artifact = path.join(
    runtimeRoot,
    'releases',
    SHA,
    RUNTIME_MANIFEST_RELATIVE_PATH,
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  const source = manifestSource();
  await writeFile(artifact, source);
  return { runtimeRoot, source };
}

async function register(input: {
  runtimeRoot: string;
  manifestSha256: string;
}): Promise<void> {
  const target = path.join(input.runtimeRoot, 'state/runtime/manifests/active.json');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    `${JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'example',
            deploymentId: 'primary',
            environment: 'production',
          },
          releaseSha: SHA,
          manifestSha256: input.manifestSha256,
          activatedAt: '2026-08-26T00:00:00.000Z',
        },
      ],
      transitions: [],
    })}\n`,
  );
}

describe('a digest that a schema cannot move', () => {
  test('the added default really does change the parsed form', () => {
    const source = manifestSource();
    const parsed = ProductionRuntimeManifestSchema.parse(JSON.parse(source));
    const overParse = createHash('sha256').update(canonicalJson(parsed)).digest('hex');
    const overSource = digestRuntimeManifestSource(source);
    /*
     * Without this the rest of the file would pass on an input that never
     * exercised the defect. The schema does inject a value this manifest never
     * carried, and the two derivations do disagree about it.
     */
    expect(overParse).not.toBe(overSource);
    expect(
      JSON.parse(canonicalJson(parsed)).targets[0].operator.boot.policy,
    ).toHaveProperty('startLimit');
    expect(JSON.parse(source).targets[0].operator.boot.policy).not.toHaveProperty(
      'startLimit',
    );
  });

  test('a manifest written before the default still reads as registered', async () => {
    const { runtimeRoot, source } = await deployment();
    /* What an engine of that day recorded: the canonical form of what it wrote. */
    await register({ runtimeRoot, manifestSha256: digestRuntimeManifestSource(source) });
    const inventory = await createActiveRuntimeManifestInventoryReader({ runtimeRoot })();
    expect(inventory.status).toBe('ok');
    if (inventory.status !== 'ok') throw new Error('Inventory is unavailable');
    expect(inventory.deployments).toHaveLength(1);
    /* The parse still happens, and still supplies the value a reader wants. */
    expect(inventory.deployments[0]?.manifest.releaseSha).toBe(SHA);
    expect(
      inventory.deployments[0]?.manifest.targets[0]?.kind === 'systemd'
        ? inventory.deployments[0]?.manifest.targets[0]?.operator?.boot?.policy
            ?.startLimit
        : undefined,
    ).toEqual({ intervalMs: 10_000, burst: 5 });
  });

  test('a manifest whose bytes actually changed is still refused', async () => {
    const { runtimeRoot, source } = await deployment();
    await register({ runtimeRoot, manifestSha256: digestRuntimeManifestSource(source) });
    const artifact = path.join(
      runtimeRoot,
      'releases',
      SHA,
      RUNTIME_MANIFEST_RELATIVE_PATH,
    );
    const tampered = JSON.parse(await readFile(artifact, 'utf8'));
    tampered.targets[0].resourceBudget.memoryMb = 4_096;
    await writeFile(artifact, `${JSON.stringify(tampered, null, 2)}\n`);
    const inventory = await createActiveRuntimeManifestInventoryReader({ runtimeRoot })();
    /* The check exists to catch this, and still does. */
    expect(inventory.status).toBe('digest-mismatch');
  });

  test('formatting is not identity, so re-indenting the artifact is not tampering', async () => {
    const { runtimeRoot, source } = await deployment();
    await register({ runtimeRoot, manifestSha256: digestRuntimeManifestSource(source) });
    const artifact = path.join(
      runtimeRoot,
      'releases',
      SHA,
      RUNTIME_MANIFEST_RELATIVE_PATH,
    );
    await writeFile(artifact, JSON.stringify(JSON.parse(source)));
    const inventory = await createActiveRuntimeManifestInventoryReader({ runtimeRoot })();
    expect(inventory.status).toBe('ok');
  });

  test('the digest is stable across the values a schema can add', () => {
    const source = manifestSource();
    const first = digestRuntimeManifestSource(source);
    /* Key order in the source is not identity either; canonicalisation is. */
    const reordered = JSON.stringify({
      ...JSON.parse(source),
      schema: 'runtime-manifest/v1',
    });
    expect(digestRuntimeManifestSource(reordered)).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });
});
