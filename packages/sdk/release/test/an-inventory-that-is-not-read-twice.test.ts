import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { createActiveRuntimeManifestInventoryReader } from '../src/read-only/active-runtime-manifest-inventory.ts';

const tempRoot = temporaryRoots();

const FIXED_TIME = new Date('2026-09-21T12:00:00.000Z');

function manifest(
  releaseSha: string,
  memoryMb = 256,
  targets = 1,
): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'inventory-app',
      deploymentId: 'primary',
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
    targets: Array.from({ length: targets }, (_unused, index) => ({
      id: `worker-${index}`,
      kind: 'systemd',
      unit: `inventory-app-${index}.service`,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['ready'],
      resourceBudget: { memoryMb, cpuPercent: 50 },
    })),
  });
}

function digest(value: ProductionRuntimeManifest): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function artifactFile(runtimeRoot: string, releaseSha: string): string {
  return path.join(runtimeRoot, 'releases', releaseSha, '.release/runtime-manifest.json');
}

async function publish(input: {
  runtimeRoot: string;
  values: ProductionRuntimeManifest[];
}): Promise<void> {
  for (const value of input.values) {
    const artifact = artifactFile(input.runtimeRoot, value.releaseSha);
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(value));
    /*
     * The recorded identity carries the modification time, and `utimes` writes
     * it at millisecond precision while a fresh write carries nanoseconds. A
     * fixture that wants to change bytes without changing identity therefore
     * starts from a time both can express.
     */
    await utimes(artifact, FIXED_TIME, FIXED_TIME);
  }
  const registry = path.join(input.runtimeRoot, 'state/runtime/manifests/active.json');
  await mkdir(path.dirname(registry), { recursive: true });
  await writeFile(
    registry,
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: input.values.map((value) => ({
        identity: value.identity,
        releaseSha: value.releaseSha,
        manifestSha256: digest(value),
        activatedAt: '2026-09-21T12:00:00.000Z',
      })),
      transitions: [],
    }),
  );
}

async function fixture(targets = 1): Promise<{
  read: ReturnType<typeof createActiveRuntimeManifestInventoryReader>;
  runtimeRoot: string;
  active: ProductionRuntimeManifest;
}> {
  const root = await tempRoot('devkit-inventory-memo-');
  const runtimeRoot = path.join(root, 'runtime');
  const active = manifest('c'.repeat(40), 256, targets);
  await publish({ runtimeRoot, values: [active] });
  return {
    read: createActiveRuntimeManifestInventoryReader({ runtimeRoot }),
    runtimeRoot,
    active,
  };
}

/** Change the bytes while the file system still calls it the same file. */
async function rewriteInvisibly(target: string, bytes: string): Promise<void> {
  const before = await stat(target);
  await writeFile(target, bytes);
  const after = await stat(target);
  expect(after.size).toBe(before.size);
  await utimes(target, before.atime, before.mtime);
}

describe('an inventory a node does not read twice', () => {
  test('an unchanged inventory answers from what the reader already proved', async () => {
    const { read, runtimeRoot, active } = await fixture();
    const first = await read({});
    if (first.status !== 'ok') throw new Error('expected a readable inventory');
    expect(first.deployments).toHaveLength(1);

    /*
     * Identity, not content: a rewrite that keeps size, inode and timestamp is
     * the same file as far as the file system is concerned, so a reader serving
     * the remembered answer is exactly what this proves. Every writer here
     * publishes by atomic rename, so real change cannot hide this way.
     */
    const swapped = manifest('c'.repeat(40), 999);
    await rewriteInvisibly(
      artifactFile(runtimeRoot, active.releaseSha),
      JSON.stringify(swapped),
    );
    const second = await read({});
    expect(second).toEqual(first);
  });

  test('a changed artifact is read again rather than remembered', async () => {
    const { read, runtimeRoot, active } = await fixture();
    const first = await read({});
    if (first.status !== 'ok') throw new Error('expected a readable inventory');

    await writeFile(
      artifactFile(runtimeRoot, active.releaseSha),
      JSON.stringify(manifest('c'.repeat(40), 512)),
    );
    const second = await read({});
    expect(second.status).toBe('digest-mismatch');
  });

  test('a new activation is read again rather than remembered', async () => {
    const { read, runtimeRoot } = await fixture();
    const first = await read({});
    if (first.status !== 'ok') throw new Error('expected a readable inventory');
    expect(first.deployments).toHaveLength(1);

    const next = manifest('d'.repeat(40));
    await publish({ runtimeRoot, values: [next] });
    const second = await read({});
    if (second.status !== 'ok') throw new Error('expected the new activation');
    expect(second.deployments.map((entry) => entry.manifest.releaseSha)).toEqual([
      'd'.repeat(40),
    ]);
    expect(second.revisionSha256).not.toBe(first.revisionSha256);
  });

  test('a disappeared artifact is refused rather than remembered', async () => {
    const { read, runtimeRoot, active } = await fixture();
    if ((await read({})).status !== 'ok')
      throw new Error('expected a readable inventory');

    await rm(artifactFile(runtimeRoot, active.releaseSha));
    expect((await read({})).status).toBe('missing-artifact');
  });

  test('a different byte budget is answered on its own terms', async () => {
    const { read } = await fixture(6);
    const generous = await read({});
    if (generous.status !== 'ok') throw new Error('expected a readable inventory');
    expect(await read({ maxBytes: 1_024 })).toEqual({
      status: 'oversized',
      maxBytes: 1_024,
      observedBytes: generous.sourceBytes,
    });
    expect(await read({})).toEqual(generous);
  });
});
