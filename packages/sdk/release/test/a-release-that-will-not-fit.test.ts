import { afterEach, describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { withReleaseDiskClaimLifecycle } from '../src/engine/release-disk-reservation.ts';
import {
  assertReleaseFits,
  describeReleaseFit,
  judgeReleaseFit,
} from '../src/engine/release-fit.ts';
import { releaseServingInventoryPath } from '../src/engine/release-inventory-evidence.ts';
import {
  measureReleaseCapacity,
  overrideReleaseCapacity,
} from '../src/release/capacity.ts';
import {
  type CapacityRetentionPolicy,
  CapacityRetentionPolicySchema,
} from '../src/release/capacity-retention-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** One more commit on the publisher's branch, pushed, and its sha. */
async function nextCommit(publisherRoot: string): Promise<string> {
  const target = `${publisherRoot}/constrained.txt`;
  const previous = await Bun.file(target)
    .text()
    .catch(() => '');
  await Bun.write(target, `${previous}constrained\n`);
  for (const args of [
    ['add', 'constrained.txt'],
    ['commit', '-m', 'constrained release'],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

afterEach(() => {
  overrideReleaseCapacity(null);
});

const unlimited = {
  highBytes: Number.MAX_SAFE_INTEGER,
  lowBytes: Number.MAX_SAFE_INTEGER,
};

function policy(overrides: Record<string, unknown> = {}): CapacityRetentionPolicy {
  return CapacityRetentionPolicySchema.parse({
    schemaVersion: 1,
    rollbackGenerations: 1,
    evidenceTtlDays: 30,
    minimumFreeBytes: 0,
    highUsedPercent: 99,
    lowUsedPercent: 98,
    classBudgets: {
      release: unlimited,
      worktree: unlimited,
      'origin-object': unlimited,
      'prepare-cache': unlimited,
      'build-cache': unlimited,
      'gate-cache': unlimited,
      evidence: unlimited,
    },
    ...overrides,
  });
}

/**
 * Measured on a shared production host: 150 GB, 100% used, zero bytes free.
 *
 * A release started anyway, laid down its checkout and build outputs, and the
 * end of the disk was found by the database rather than by the release —
 * Postgres could not write its end-of-recovery checkpoint, panicked,
 * reinitialised and looped for eight minutes. Every application on the machine
 * went down, not only the one being released. A refusal before the first byte
 * is cheaper than a rollback and incomparably cheaper than that.
 */
describe('a release that will not fit says so before laying anything down', () => {
  test('the refusal names the free space, the measured root and the declared floor', () => {
    const verdict = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 5_000_000_000 }),
      freeBytes: 4_000_000_000,
      servingBytes: 2_900_000_000,
    });

    expect(verdict.status).toBe('refused');
    const detail = verdict.status === 'refused' ? verdict.detail : '';
    expect(detail).toContain('4.00 GB free');
    /* The figure is exclusivity, so the sentence may not call it a size. */
    expect(detail).toContain('adds about 2.90 GB');
    expect(detail).toContain('less than 5.00 GB');
    expect(detail).toContain('Nothing was laid down');
  });

  test('space for the candidate and the floor together is not a refusal', () => {
    const verdict = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 5_000_000_000 }),
      freeBytes: 9_000_000_000,
      servingBytes: 2_900_000_000,
    });

    expect(verdict.status).toBe('fits');
  });

  /* The threshold is the boundary, and the boundary itself is allowed. */
  test('landing exactly on the floor still fits', () => {
    expect(
      judgeReleaseFit({
        policy: policy({ minimumStartFreeBytes: 5_000_000_000 }),
        freeBytes: 7_900_000_000,
        servingBytes: 2_900_000_000,
      }).status,
    ).toBe('fits');
  });

  /**
   * A project that declared the reclaim threshold never asked to be refused,
   * so `minimumFreeBytes` alone changes nothing. One declared number cannot
   * hold two jobs.
   */
  test('the reclaim threshold alone does not refuse anything', () => {
    expect(
      judgeReleaseFit({
        policy: policy({ minimumFreeBytes: 5_000_000_000 }),
        freeBytes: 0,
        servingBytes: 2_900_000_000,
      }).status,
    ).toBe('undeclared');
  });

  test('a project with no retention policy at all is never judged', () => {
    expect(
      judgeReleaseFit({ policy: undefined, freeBytes: 0, servingBytes: 1 }).status,
    ).toBe('undeclared');
  });

  /**
   * The first release on a node has nothing of its own kind to measure. That is
   * said, not replaced by a number: a refusal built on a guess stops releases
   * that would have fitted.
   */
  test('nothing to measure is stated and does not refuse', () => {
    const verdict = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 5_000_000_000 }),
      freeBytes: 1,
      servingBytes: null,
    });

    expect(verdict.status).toBe('unmeasurable');
    expect(describeReleaseFit(verdict)).toContain('no serving release to measure');
  });

  test('an undeclared floor says nothing at all', () => {
    expect(describeReleaseFit({ status: 'undeclared' })).toBeNull();
  });
});

describe('the judgement runs against the real host before the candidate exists', () => {
  test('every case starts with declared fixture capacity after earlier cases reset it', async () => {
    expect(await measureReleaseCapacity(import.meta.dir)).toEqual({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });
  });

  test('a declared floor with nothing serving yet proceeds', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(ReleaseOptionsSchema.parse(fixture.options));
    overrideReleaseCapacity({ totalBytes: 1_000, freeBytes: 10 });

    const verdict = await fitFixture({
      policy: policy({ minimumStartFreeBytes: 500 }),
      layout,
    });

    expect(verdict.status).toBe('unmeasurable');
  });

  /**
   * The refusal has to happen where nothing has been written yet: after
   * interrupted candidates are reclaimed and before `worktree add`, which is
   * the moment the first byte of a new checkout would land. A run stopped there
   * leaves the host exactly as it found it — nothing to roll back, nothing to
   * clean up.
   */
  test('the run stops at prepare without creating the release root', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    const nextSha = await nextCommit(fixture.publisherRoot);
    const constrained = boundReleaseProject({
      ...fixture.project,
      retention: policy({ minimumStartFreeBytes: 1_000_000_000_000 }),
    });
    overrideReleaseCapacity({ totalBytes: 1_000_000_000_000, freeBytes: 1_000 });

    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...first,
          command: 'auto',
          sha: nextSha,
          project: constrained,
        }),
      ),
    ).rejects.toThrow('release-would-not-fit');

    expect(
      await pathExists(createReleaseLayout({ ...first, sha: nextSha }).releaseRoot),
    ).toBe(false);
  }, 60_000);

  /* The whole run stops at prepare, and the release root is never created. */
  test('a full host refuses the release instead of starting it', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    const constrained = boundReleaseProject({
      ...fixture.project,
      retention: policy({ minimumStartFreeBytes: 1_000_000_000_000 }),
    });
    overrideReleaseCapacity({ totalBytes: 1_000_000_000_000, freeBytes: 1_000 });

    await expect(
      fitFixture({
        policy: constrained.retention,
        layout: createReleaseLayout(first),
      }),
    ).rejects.toThrow('release-would-not-fit');
  }, 60_000);

  test('reuses the verified active inventory instead of walking the release again', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const nextSha = await nextCommit(fixture.publisherRoot);
    const current = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: nextSha,
    });
    await runRelease(current);
    await runPendingReleaseGc(current);
    const layout = createReleaseLayout(current);
    const lifecycle = await Bun.file(layout.lifecycleReceiptPath).json();
    expect(lifecycle.cleanup.releaseInventoryEvidence).toEqual([]);
    await rm(layout.gcIntentPath);
    await rm(layout.gcReceiptPath);
    overrideReleaseCapacity({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });

    const verdict = await fitFixture({
      policy: policy({ minimumStartFreeBytes: 1 }),
      layout,
    });

    expect(verdict.inventory?.source).toBe('durable-receipt');
    expect(verdict.inventory?.bytes).toBeGreaterThan(0);
  }, 60_000);

  test('rejects foreign stable inventory evidence and measures the exact active root', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const current = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: await nextCommit(fixture.publisherRoot),
    });
    await runRelease(current);
    await runPendingReleaseGc(current);
    const layout = createReleaseLayout(current);
    const inventoryPath = releaseServingInventoryPath(layout.runtimeRoot, current.sha);
    const receipt = await Bun.file(inventoryPath).json();
    await writeFile(
      inventoryPath,
      `${JSON.stringify({
        ...receipt,
        artifactId: 'f'.repeat(40),
      })}\n`,
    );
    await rm(layout.gcIntentPath);
    await rm(layout.gcReceiptPath);
    overrideReleaseCapacity({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });

    const verdict = await fitFixture({
      policy: policy({ minimumStartFreeBytes: 1 }),
      layout,
    });

    expect(verdict.inventory).toMatchObject({ source: 'measured' });
    expect(verdict.inventory?.bytes).toBeGreaterThan(0);
    expect(path.basename(inventoryPath)).toBe(`${current.sha}.json`);
  }, 60_000);

  test('refuses durable inventory after the active release identity boundary mutates', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const current = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: await nextCommit(fixture.publisherRoot),
    });
    await runRelease(current);
    await runPendingReleaseGc(current);
    const layout = createReleaseLayout(current);
    const metadata = await Bun.file(layout.metadataPath).json();
    await writeFile(
      layout.metadataPath,
      `${JSON.stringify({ ...metadata, sha: 'e'.repeat(40) })}\n`,
    );
    overrideReleaseCapacity({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });

    await expect(
      fitFixture({
        policy: policy({ minimumStartFreeBytes: 1 }),
        layout,
      }),
    ).rejects.toThrow('release-inventory-boundary-mismatch');
  }, 60_000);

  test('indexes every retained generation by its own release SHA', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const current = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: await nextCommit(fixture.publisherRoot),
    });
    await runRelease(current);
    await runPendingReleaseGc(current);
    const layout = createReleaseLayout(current);

    for (const sha of [first.sha, current.sha]) {
      const evidence = await Bun.file(
        releaseServingInventoryPath(layout.runtimeRoot, sha),
      ).json();
      expect(evidence).toMatchObject({
        schema: 'release-serving-inventory/v1',
        artifactId: sha,
        inventory: { artifactId: sha },
      });
    }
  }, 60_000);

  test('uses the active-SHA receipt while admitting a different target SHA', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const activeSha = await nextCommit(fixture.publisherRoot);
    const active = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: activeSha,
    });
    await runRelease(active);
    await runPendingReleaseGc(active);
    const targetSha = await nextCommit(fixture.publisherRoot);
    const candidate = ReleaseOptionsSchema.parse({ ...active, sha: targetSha });
    overrideReleaseCapacity({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });

    const verdict = await fitFixture({
      policy: policy({ minimumStartFreeBytes: 1 }),
      layout: createReleaseLayout(candidate),
    });

    expect(verdict.inventory).toMatchObject({ source: 'durable-receipt' });
  }, 60_000);
});

/*
 * The number is exclusivity; the sentence used to call it size.
 *
 * `servingBytes` is the serving root's exclusive bytes — what removing it alone
 * would return — and on a host with a package cache the tree is several times
 * larger. For several released versions both the refusal and the success line
 * said a release root "measures" that figure, so an operator who checked with
 * `du` found a different number and had nothing to reconcile it against. The
 * defect was a word, and it shipped.
 */
describe('what the fit verdict claims to have counted', () => {
  const evidence = {
    policy: policy({ minimumStartFreeBytes: 5_000_000_000 }),
    freeBytes: 4_000_000_000,
  };

  test('a refusal names unshared blocks rather than a measurement of size', () => {
    const verdict = judgeReleaseFit({ ...evidence, servingBytes: 610_000_000 });
    if (verdict.status !== 'refused') throw new Error('expected a refusal');
    expect(verdict.detail).toContain('adds');
    expect(verdict.detail).toContain('nothing else already holds');
    expect(verdict.detail).not.toContain('root measures');
    /* The reader is told the tree is bigger, so `du` disagreeing is explained. */
    expect(verdict.detail).toContain('larger');
  });

  test('the success line makes the same claim as the refusal', () => {
    const said = describeReleaseFit(
      judgeReleaseFit({
        ...evidence,
        freeBytes: 40_000_000_000,
        servingBytes: 610_000_000,
      }),
    );
    expect(said).toContain('unshared blocks');
    expect(said).not.toContain('measures');
  });
});

/*
 * A floor ten parties declare separately is not a floor.
 *
 * The start floor is a project declaration against a shared disk, so every
 * project on a host measures free space as though it were the only writer and
 * the last to start is the one that finds the end of the disk. That machine
 * found it once: the database went into recovery and every application on it
 * fell over. The node's own floor applies to whoever releases there.
 */
describe('a floor the node declares for everyone', () => {
  const free = 8_000_000_000;
  const serving = 610_000_000;

  test('the stricter of the two floors decides, and says which', () => {
    const projectStricter = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 9_000_000_000 }),
      freeBytes: free,
      servingBytes: serving,
      nodeFloorBytes: 2_000_000_000,
    });
    expect(projectStricter.status).toBe('refused');
    if (projectStricter.status === 'refused') {
      expect(projectStricter.evidence.floorDeclaredBy).toBe('project');
      expect(projectStricter.detail).toContain('declared by the project');
    }

    const nodeStricter = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 1_000_000_000 }),
      freeBytes: free,
      servingBytes: serving,
      nodeFloorBytes: 9_000_000_000,
    });
    expect(nodeStricter.status).toBe('refused');
    if (nodeStricter.status === 'refused') {
      expect(nodeStricter.evidence.floorBytes).toBe(9_000_000_000);
      expect(nodeStricter.detail).toContain('declared by the node');
    }
  });

  test('a node floor binds a project that declared none', () => {
    const verdict = judgeReleaseFit({
      policy: policy({}),
      freeBytes: free,
      servingBytes: serving,
      nodeFloorBytes: 9_000_000_000,
    });
    expect(verdict.status).toBe('refused');
  });

  /* Declaring nothing anywhere still measures nothing — the previous behaviour. */
  test('neither declared is still undeclared', () => {
    expect(
      judgeReleaseFit({ policy: policy({}), freeBytes: free, servingBytes: serving })
        .status,
    ).toBe('undeclared');
  });

  /* A node floor may not license a project to reserve less than it asked for. */
  test('a smaller node floor never relaxes a larger project floor', () => {
    const verdict = judgeReleaseFit({
      policy: policy({ minimumStartFreeBytes: 9_000_000_000 }),
      freeBytes: free,
      servingBytes: serving,
      nodeFloorBytes: 1,
    });
    expect(verdict.status).toBe('refused');
    if (verdict.status === 'refused')
      expect(verdict.evidence.floorBytes).toBe(9_000_000_000);
  });
});

/*
 * The node's floor is an input of the check, not something the check finds in scope: a delivery that
 * runs no build has no build-resource scope, and must be judged by the same floor all the same.
 */
describe('the floor the node declares reaches the judgement of a serving release', () => {
  test('a project that declares no floor is refused by the node', async () => {
    const fixture = await createReleaseFixture();
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const active = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: await nextCommit(fixture.publisherRoot),
    });
    await runRelease(active);
    await runPendingReleaseGc(active);
    const candidate = ReleaseOptionsSchema.parse({
      ...active,
      sha: await nextCommit(fixture.publisherRoot),
    });
    overrideReleaseCapacity({
      totalBytes: 1_000_000_000_000,
      freeBytes: 900_000_000_000,
    });
    const layout = createReleaseLayout(candidate);

    await expect(
      fitFixture({ policy: policy(), layout, nodeFloorBytes: 950_000_000_000 }),
    ).rejects.toThrow(
      'would leave less than 950.00 GB free, declared by the node. Nothing was laid down',
    );

    /* Control: the same release under a floor the disk can meet is judged, and fits. */
    const fits = await fitFixture({ policy: policy(), layout, nodeFloorBytes: 1 });
    expect(fits.status).toBe('fits');

    /* And a node that declares none, with a project that declares none, judges nothing. */
    const unjudged = await fitFixture({ policy: policy(), layout });
    expect(unjudged.status).toBe('undeclared');
  }, 120_000);
});

async function fitFixture(input: Parameters<typeof assertReleaseFits>[0]) {
  return withReleaseDiskClaimLifecycle(() =>
    assertReleaseFits({ ...input, nodeStateRoot: input.layout.stateRoot }),
  );
}
