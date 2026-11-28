import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { CleanupReportSchema } from '../src/engine/cleanup-schema.ts';
import { ReleaseGcIntentSchema } from '../src/engine/gc-status.ts';
import {
  pruneReleaseServingInventories,
  publishReleaseServingInventories,
  readReleaseServingInventory,
  releaseServingInventoryPath,
} from '../src/engine/release-inventory-evidence.ts';
import { readNodeMaintenanceReceipt } from '../src/node/read/maintenance-receipt-read.ts';
import {
  attachMaintenanceEvidenceReference,
  publishMaintenanceEvidenceReference,
} from '../src/node/release/maintenance-evidence.ts';

const tempRoot = temporaryRoots();
const sha = 'a'.repeat(40);
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'reference-project',
  deploymentId: 'primary',
  environment: 'production',
};

function report() {
  return attachMaintenanceEvidenceReference(
    CleanupReportSchema.parse({
      mode: 'completed',
      intentId: null,
      evidenceReference: null,
      inspectedReleases: 1,
      retainedReleases: 1,
      removedReleases: 0,
      interruptedCandidatesRemoved: 0,
      temporaryLinkRemoved: false,
      operations: [
        { id: 'inventory', durationMs: 2 },
        { id: 'release-removal', durationMs: 0 },
        { id: 'interrupted-candidates', durationMs: 0 },
        { id: 'temporary-link', durationMs: 0 },
        { id: 'prepare-cache', durationMs: 0 },
        { id: 'runtime-state', durationMs: 0 },
      ],
    }),
  );
}

async function fixture() {
  const root = await tempRoot('maintenance-evidence-');
  const runtimeRoot = path.join(root, 'runtime');
  const catalogFile = path.join(root, 'catalog.json');
  await writeFile(
    catalogFile,
    `${JSON.stringify({
      schema: 'host-apps-catalog/v1',
      revision: 1,
      deployments: [
        {
          identity,
          runtimeRoot,
          targets: [],
          routes: [],
          releases: [{ releaseSha: sha, targets: [] }],
          ownedSystemdTargets: [],
          registeredAt: new Date().toISOString(),
        },
      ],
    })}\n`,
  );
  return { runtimeRoot, catalogFile };
}

describe('maintenance evidence', () => {
  test('resolves the emitted opaque reference through the fixed catalog root', async () => {
    const setup = await fixture();
    const cleanup = report();
    const intentId = crypto.randomUUID();
    const completedAt = new Date().toISOString();
    const receipt = ReleaseGcIntentSchema.parse({
      schemaVersion: 1,
      intentId,
      sha,
      status: 'completed',
      requestedAt: completedAt,
      startedAt: completedAt,
      finishedAt: completedAt,
      failure: null,
      plan: null,
      transitions: [],
      report: cleanup,
    });
    const receiptRoot = path.join(
      setup.runtimeRoot,
      'state/runtime/maintenance/receipts',
    );
    await mkdir(receiptRoot, { recursive: true });
    await writeFile(path.join(receiptRoot, `${sha}.json`), JSON.stringify(receipt));
    await publishMaintenanceEvidenceReference({
      runtimeRoot: setup.runtimeRoot,
      sha,
      intentId,
      report: cleanup,
      publishedAt: completedAt,
    });

    const result = await readNodeMaintenanceReceipt({
      reference: cleanup.evidenceReference ?? '',
      catalogFile: setup.catalogFile,
    });
    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') throw new Error('maintenance receipt unresolved');
    expect(result.identity).toEqual(identity);
    expect(result.report).toEqual(cleanup);
    expect(result.evidenceDigest).toHaveLength(64);
  });

  test('fails closed for unknown, expired, oversized, and tampered references', async () => {
    const setup = await fixture();
    const cleanup = report();
    const intentId = crypto.randomUUID();
    const completedAt = new Date().toISOString();
    const receiptPath = path.join(
      setup.runtimeRoot,
      'state/runtime/maintenance/receipts',
      `${sha}.json`,
    );
    const receipt = ReleaseGcIntentSchema.parse({
      schemaVersion: 1,
      intentId,
      sha,
      status: 'completed',
      requestedAt: completedAt,
      startedAt: completedAt,
      finishedAt: completedAt,
      failure: null,
      plan: null,
      transitions: [],
      report: cleanup,
    });
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeFile(receiptPath, JSON.stringify(receipt));
    await publishMaintenanceEvidenceReference({
      runtimeRoot: setup.runtimeRoot,
      sha,
      intentId,
      report: cleanup,
      publishedAt: completedAt,
    });

    expect(
      await readNodeMaintenanceReceipt({
        reference: `nmr1_${'A'.repeat(43)}`,
        catalogFile: setup.catalogFile,
      }),
    ).toEqual({
      schema: 'node-maintenance-receipt-read/v1',
      status: 'unknown-reference',
    });

    await writeFile(
      receiptPath,
      JSON.stringify({ ...receipt, padding: 'x'.repeat(2_000) }),
    );
    expect(
      (
        await readNodeMaintenanceReceipt({
          reference: cleanup.evidenceReference ?? '',
          maxBytes: 1_024,
          catalogFile: setup.catalogFile,
        })
      ).status,
    ).toBe('oversized');

    await writeFile(
      receiptPath,
      JSON.stringify({
        ...receipt,
        report: { ...cleanup, inspectedReleases: cleanup.inspectedReleases + 1 },
      }),
    );
    expect(
      (
        await readNodeMaintenanceReceipt({
          reference: cleanup.evidenceReference ?? '',
          catalogFile: setup.catalogFile,
        })
      ).status,
    ).toBe('corrupt-record');

    const legacyReport: Record<string, unknown> = { ...cleanup };
    delete legacyReport.evidenceReference;
    await writeFile(receiptPath, JSON.stringify({ ...receipt, report: legacyReport }));
    expect(
      (
        await readNodeMaintenanceReceipt({
          reference: cleanup.evidenceReference ?? '',
          catalogFile: setup.catalogFile,
        })
      ).status,
    ).toBe('corrupt-record');

    await rm(receiptPath);
    expect(
      (
        await readNodeMaintenanceReceipt({
          reference: cleanup.evidenceReference ?? '',
          catalogFile: setup.catalogFile,
        })
      ).status,
    ).toBe('expired-reference');
  });

  test('keeps indexes only while their exact release root exists', async () => {
    const setup = await fixture();
    const releasesRoot = path.join(setup.runtimeRoot, 'releases');
    const releaseRoot = path.join(releasesRoot, sha);
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, '.release.json'), JSON.stringify({ sha }));
    await publishReleaseServingInventories({
      runtimeRoot: setup.runtimeRoot,
      releasesRoot,
      sourceIntentSha: sha,
      observedAt: new Date().toISOString(),
      inventories: [
        {
          artifactId: sha,
          status: 'measured',
          bytes: 1,
          digest: 'b'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
          source: 'measured',
        },
      ],
    });
    expect(
      await Bun.file(releaseServingInventoryPath(setup.runtimeRoot, sha)).exists(),
    ).toBe(true);
    await rm(releaseRoot, { recursive: true });
    expect(
      await pruneReleaseServingInventories({
        runtimeRoot: setup.runtimeRoot,
        releasesRoot,
      }),
    ).toBe(1);
    expect(
      await Bun.file(releaseServingInventoryPath(setup.runtimeRoot, sha)).exists(),
    ).toBe(false);

    await mkdir(releaseRoot, { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({ sha: 'b'.repeat(40) }),
    );
    await publishReleaseServingInventories({
      runtimeRoot: setup.runtimeRoot,
      releasesRoot,
      sourceIntentSha: sha,
      observedAt: new Date().toISOString(),
      inventories: [
        {
          artifactId: sha,
          status: 'measured',
          bytes: 1,
          digest: 'b'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
          source: 'measured',
        },
      ],
    });
    expect(
      await Bun.file(releaseServingInventoryPath(setup.runtimeRoot, sha)).exists(),
    ).toBe(false);

    await writeFile(path.join(releaseRoot, '.release.json'), JSON.stringify({ sha }));
    await publishReleaseServingInventories({
      runtimeRoot: setup.runtimeRoot,
      releasesRoot,
      sourceIntentSha: sha,
      observedAt: new Date().toISOString(),
      inventories: [
        {
          artifactId: sha,
          status: 'measured',
          bytes: 1,
          digest: 'b'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
          source: 'measured',
        },
      ],
    });
    const indexRoot = path.dirname(releaseServingInventoryPath(setup.runtimeRoot, sha));
    await writeFile(path.join(indexRoot, 'operator-note'), 'not an inventory');
    await mkdir(path.join(indexRoot, `${'c'.repeat(40)}.json`));
    expect(
      await pruneReleaseServingInventories({
        runtimeRoot: setup.runtimeRoot,
        releasesRoot,
      }),
    ).toBe(0);
    expect(
      await Bun.file(releaseServingInventoryPath(setup.runtimeRoot, sha)).exists(),
    ).toBe(true);

    const external = path.join(setup.runtimeRoot, 'external-release');
    await mkdir(external);
    await writeFile(path.join(external, '.release.json'), JSON.stringify({ sha }));
    await rm(releaseRoot, { recursive: true });
    await symlink(external, releaseRoot);
    await publishReleaseServingInventories({
      runtimeRoot: setup.runtimeRoot,
      releasesRoot,
      sourceIntentSha: sha,
      observedAt: new Date().toISOString(),
      inventories: [
        {
          artifactId: sha,
          status: 'measured',
          bytes: 1,
          digest: 'b'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
          source: 'measured',
        },
      ],
    });
    expect(
      await Bun.file(releaseServingInventoryPath(setup.runtimeRoot, sha)).exists(),
    ).toBe(false);
  });

  test('inventory reads distinguish absence, foreign bytes and filesystem refusal', async () => {
    const setup = await fixture();
    const target = releaseServingInventoryPath(setup.runtimeRoot, sha);
    expect(await readReleaseServingInventory(setup.runtimeRoot, sha)).toBeNull();

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ schema: 'foreign' }));
    expect(await readReleaseServingInventory(setup.runtimeRoot, sha)).toBeNull();

    await writeFile(target, '{');
    await expect(readReleaseServingInventory(setup.runtimeRoot, sha)).rejects.toThrow();

    await rm(target);
    await mkdir(target);
    await expect(readReleaseServingInventory(setup.runtimeRoot, sha)).rejects.toThrow();
  });
});
