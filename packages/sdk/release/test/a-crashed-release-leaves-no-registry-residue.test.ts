import { expect, test } from 'bun:test';
import { mkdir, readdir, utimes, watch, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isAtomicStagingName, writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  outstandingReservedBytes,
  RELEASE_DISK_RESERVATIONS,
  type ReapedReservations,
} from '../src/engine/release-disk-registry.ts';
import {
  admitReleaseDisk,
  withReleaseDiskClaimLifecycle,
} from '../src/engine/release-disk-reservation.ts';

const SHA = 'a'.repeat(40);
const REGISTRY_BUDGET = 4096;
const CLAIM_BYTES = 600;
/** Older than the registry's residue age (10 minutes). */
const STALE_STAGING_AGE_MS = 11 * 60_000;
/** An unrelated start time makes a recorded owner a reused PID: provably gone. */
const DEAD_OWNER_START_ID = '1';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('disk-registry-');
  return root;
}
function registry(root: string) {
  return path.join(root, RELEASE_DISK_RESERVATIONS);
}
function admit(
  root: string,
  projectId: string,
  journal?: (reaped: ReapedReservations) => void,
) {
  return admitReleaseDisk({
    stateRoot: root,
    writeRoot: root,
    projectId,
    sha: SHA,
    ...(journal ? { journal } : {}),
    decide: async () => ({ result: true, bytes: CLAIM_BYTES }),
  });
}
async function onlyClaim(root: string) {
  const claim = (await outstandingReservedBytes({ stateRoot: root })).live[0];
  if (!claim) throw new Error('fixture claim missing');
  return claim;
}
async function writeDeadClaims(root: string, template: object, count: number) {
  const owner = Reflect.get(template, 'process');
  for (let index = 0; index < count; index++) {
    const claimId = crypto.randomUUID();
    await writeFile(
      path.join(registry(root), `${claimId}.json`),
      JSON.stringify({
        ...template,
        claimId,
        process: { ...owner, startId: DEAD_OWNER_START_ID },
      }),
    );
  }
}

test('the staging name the registry ignores is the one writeFileAtomic really uses and StitchKit names public', async () => {
  const root = await fixture();
  const directory = path.join(root, 'scratch');
  await mkdir(directory);
  const claimId = crypto.randomUUID();
  const seen: string[] = [];
  const stop = new AbortController();
  const watcher = watch(directory, { signal: stop.signal });
  const collecting = (async () => {
    try {
      for await (const event of watcher)
        if (event.filename?.endsWith('.tmp')) seen.push(event.filename);
    } catch (cause) {
      if (!stop.signal.aborted) throw cause;
    }
  })();
  await writeFileAtomic(path.join(directory, `${claimId}.json`), '{}\n', {
    mode: 0o600,
    durability: 'directory',
  });
  // sleeps: gives the collector time to pass over the planted claim before it is aborted.
  await Bun.sleep(50);
  stop.abort();
  await collecting;
  const staging = seen[0];
  if (!staging) throw new Error('writeFileAtomic produced no observable staging file');
  expect(isAtomicStagingName(staging)).toBeTrue();
  await mkdir(registry(root));
  await writeFile(path.join(registry(root), staging), 'partial');
  expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(0);
});

test('an unfinished claim write does not refuse admission and is cleaned up with a journal entry', async () => {
  const root = await fixture();
  await mkdir(registry(root), { recursive: true });
  const residue = `.stitchkit-${'ab'.repeat(12)}.tmp`;
  const residueFile = path.join(registry(root), residue);
  await writeFile(residueFile, '{"partial"');
  const stale = new Date(Date.now() - STALE_STAGING_AGE_MS);
  await utimes(residueFile, stale, stale);
  expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(0);
  const journal: ReapedReservations[] = [];
  await withReleaseDiskClaimLifecycle(async () => {
    expect(await admit(root, 'first', (reaped) => journal.push(reaped))).toBeTrue();
    expect(await readdir(registry(root))).not.toContain(residue);
  });
  expect(journal).toEqual([{ claims: [], staging: [residue] }]);
});

test('a young staging file may belong to a writer on another filesystem and stays', async () => {
  const root = await fixture();
  await mkdir(registry(root), { recursive: true });
  const inFlight = `.stitchkit-${'cd'.repeat(12)}.tmp`;
  await writeFile(path.join(registry(root), inFlight), '{"partial"');
  const journal: ReapedReservations[] = [];
  await withReleaseDiskClaimLifecycle(async () => {
    expect(await admit(root, 'first', (reaped) => journal.push(reaped))).toBeTrue();
  });
  expect(await readdir(registry(root))).toContain(inFlight);
  expect(journal).toEqual([]);
});

test('a foreign file or a near-miss staging name still refuses the registry', async () => {
  for (const name of [
    `${'b'.repeat(40)}.json`,
    `.stitchkit-${'ab'.repeat(11)}.tmp`,
    `.stitchkit-${'ab'.repeat(12)}.tmp.keep`,
  ]) {
    const root = await fixture();
    await mkdir(registry(root), { recursive: true });
    await writeFile(path.join(registry(root), name), '{}');
    await expect(outstandingReservedBytes({ stateRoot: root })).rejects.toThrow(
      'release-disk-registry-cutover-required',
    );
    await withReleaseDiskClaimLifecycle(async () => {
      await expect(admit(root, 'first')).rejects.toThrow(
        'release-disk-registry-cutover-required',
      );
    });
    expect(await readdir(registry(root))).toContain(name);
  }
});

test('dead-owner claims past the registry budget are reclaimed and a live claim stays', async () => {
  const root = await fixture();
  const reaped: ReapedReservations[] = [];
  await withReleaseDiskClaimLifecycle(async () => {
    await admit(root, 'live');
    const live = await onlyClaim(root);
    await writeDeadClaims(root, live, REGISTRY_BUDGET + 1);
    expect((await readdir(registry(root))).length).toBeGreaterThan(REGISTRY_BUDGET);
    await expect(outstandingReservedBytes({ stateRoot: root })).rejects.toThrow(
      'release-disk-registry-budget-exceeded',
    );
    expect(await admit(root, 'next', (value) => reaped.push(value))).toBeTrue();
    expect(await readdir(registry(root))).toHaveLength(2);
    const after = await outstandingReservedBytes({ stateRoot: root });
    expect(after.live.map((claim) => claim.projectId).sort()).toEqual(['live', 'next']);
    expect(after.stale).toBe(0);
  });
  expect(reaped).toHaveLength(1);
  expect(reaped[0]?.claims).toHaveLength(REGISTRY_BUDGET + 1);
  expect(await readdir(registry(root))).toHaveLength(0);
}, 60_000);

test('an owner whose liveness cannot be proven keeps its claim', async () => {
  const root = await fixture();
  await withReleaseDiskClaimLifecycle(async () => {
    await admit(root, 'first');
    const original = await onlyClaim(root);
    const file = path.join(registry(root), `${original.claimId}.json`);
    await writeFile(
      file,
      JSON.stringify({
        ...original,
        process: { ...original.process, namespace: 'foreign' },
      }),
    );
    const reaped: ReapedReservations[] = [];
    await admit(root, 'second', (value) => reaped.push(value));
    expect(reaped).toEqual([]);
    expect(await readdir(registry(root))).toContain(`${original.claimId}.json`);
    await writeFile(file, JSON.stringify(original));
  });
});
