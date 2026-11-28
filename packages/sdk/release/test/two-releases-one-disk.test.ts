import { expect, test } from 'bun:test';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  outstandingReservedBytes,
  RELEASE_DISK_RESERVATIONS,
} from '../src/engine/release-disk-registry.ts';
import {
  admitReleaseDisk,
  withReleaseDiskClaimLifecycle,
} from '../src/engine/release-disk-reservation.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('disk-claims-');
  return root;
}
function admit(stateRoot: string, writeRoot: string, projectId: string) {
  return admitReleaseDisk({
    stateRoot,
    writeRoot,
    projectId,
    sha: 'a'.repeat(40),
    decide: async (_free, reserved) => ({
      result: 1000 - reserved - 600 >= 300,
      bytes: 1000 - reserved - 600 >= 300 ? 600 : null,
    }),
  });
}
test('same filesystem neighbours with identical SHA serialize admission and settle resident caller claims', async () => {
  const root = await fixture();
  await withReleaseDiskClaimLifecycle(async () => {
    const results = await Promise.all([admit(root, root, 'a'), admit(root, root, 'b')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(600);
    const winner = results[0] ? 'a' : 'b';
    expect(await admit(root, root, winner)).toBe(true);
    expect((await outstandingReservedBytes({ stateRoot: root })).live).toHaveLength(1);
  });
  expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(0);
});
test('unknown namespace stays held, PID reuse releases, malformed registry refuses', async () => {
  const root = await fixture();
  await withReleaseDiskClaimLifecycle(async () => {
    await admit(root, root, 'a');
    const names = await readdir(path.join(root, RELEASE_DISK_RESERVATIONS));
    const name = names[0];
    if (!name) throw new Error('claim missing');
    const file = path.join(root, RELEASE_DISK_RESERVATIONS, name);
    const original = JSON.parse(await Bun.file(file).text());
    await writeFile(
      file,
      JSON.stringify({
        ...original,
        process: { ...original.process, namespace: 'foreign' },
      }),
    );
    expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(600);
    await writeFile(
      file,
      JSON.stringify({ ...original, process: { ...original.process, startId: '1' } }),
    );
    expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(0);
    await writeFile(file, '{broken');
    await expect(outstandingReservedBytes({ stateRoot: root })).rejects.toThrow();
    await writeFile(file, JSON.stringify(original));
  });
});
test('legacy project claim cannot become absent capacity on cutover', async () => {
  const root = await fixture();
  await withReleaseDiskClaimLifecycle(async () => {
    await admit(root, root, 'a');
    await writeFile(
      path.join(root, RELEASE_DISK_RESERVATIONS, `${'b'.repeat(40)}.json`),
      '{}',
    );
    await expect(admit(root, root, 'b')).rejects.toThrow(
      'release-disk-registry-cutover-required',
    );
  });
});

test('independent invocation attempts on one filesystem contend, separate filesystem budgets do not', async () => {
  const root = await fixture();
  let done = 0;
  let finish = () => {};
  const both = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const results = await Promise.all(
    ['first', 'second'].map((projectId) =>
      withReleaseDiskClaimLifecycle(async () => {
        const admitted = await admit(root, root, projectId);
        done++;
        if (done === 2) finish();
        await both;
        return admitted;
      }),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(0);
  const otherRoot = await tempRoot.under('/dev/shm', 'devkit-disk-budget-');
  expect((await stat(root)).dev).not.toBe((await stat(otherRoot)).dev);
  await withReleaseDiskClaimLifecycle(async () => {
    expect(await admit(root, root, 'first')).toBeTrue();
    expect(await admit(root, otherRoot, 'second')).toBeTrue();
    expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(1200);
  });
});

test('malformed claim and unavailable registry refuse before deciding admission', async () => {
  const root = await fixture();
  await withReleaseDiskClaimLifecycle(async () => {
    await admit(root, root, 'first');
    const original = (await outstandingReservedBytes({ stateRoot: root })).live[0];
    if (!original) throw new Error('fixture claim missing');
    const file = path.join(root, RELEASE_DISK_RESERVATIONS, `${original.claimId}.json`);
    for (const content of [
      JSON.stringify({ ...original, bytes: -1 }),
      JSON.stringify({ ...original, consumedBytes: 0 }),
      '{broken',
      'x'.repeat(16385),
    ]) {
      await writeFile(file, content);
      let decisions = 0;
      await expect(
        admitReleaseDisk({
          stateRoot: root,
          writeRoot: root,
          projectId: 'second',
          sha: 'a'.repeat(40),
          decide: async () => {
            decisions++;
            return { result: true, bytes: 600 };
          },
        }),
      ).rejects.toThrow();
      expect(decisions).toBe(0);
    }
    await writeFile(file, JSON.stringify(original));
  });
  const unavailable = await fixture();
  await writeFile(path.join(unavailable, RELEASE_DISK_RESERVATIONS), 'not-a-directory');
  await expect(outstandingReservedBytes({ stateRoot: unavailable })).rejects.toThrow(
    'release-disk-registry-unavailable',
  );
});

test('superseded attempt cannot settle a resident process claim; primary failure remains visible', async () => {
  const root = await fixture();
  const successor = crypto.randomUUID();
  const primary = new Error('capacity-operation-primary-failure');
  let observed: unknown;
  try {
    await withReleaseDiskClaimLifecycle(async () => {
      await admit(root, root, 'first');
      const original = (await outstandingReservedBytes({ stateRoot: root })).live[0];
      if (!original) throw new Error('fixture claim missing');
      await writeFile(
        path.join(root, RELEASE_DISK_RESERVATIONS, `${original.claimId}.json`),
        JSON.stringify({ ...original, attemptId: successor }),
      );
      throw primary;
    });
  } catch (error) {
    observed = error;
  }
  expect(observed).toBeInstanceOf(AggregateError);
  if (!(observed instanceof AggregateError)) throw new Error('expected aggregate cause');
  expect(observed.errors).toContain(primary);
  expect(observed.errors.map((error) => error.message)).toContain(
    'release-disk-claim-superseded',
  );
  expect((await outstandingReservedBytes({ stateRoot: root })).live[0]?.attemptId).toBe(
    successor,
  );
});

test('native crash leaves a reservation until public owner death proof releases capacity', async () => {
  const root = await fixture();
  const script = path.join(root, 'claim-child.ts');
  const marker = path.join(root, 'claimed');
  const ownerModule = Bun.resolveSync(
    '../src/engine/release-disk-reservation',
    import.meta.dir,
  );
  await writeFile(
    script,
    `import {admitReleaseDisk,withReleaseDiskClaimLifecycle} from ${JSON.stringify(ownerModule)};
await withReleaseDiskClaimLifecycle(async()=>{
await admitReleaseDisk({stateRoot:${JSON.stringify(root)},writeRoot:${JSON.stringify(root)},projectId:'child',sha:'a'.repeat(40),decide:async()=>({result:true,bytes:600})});
await Bun.write(${JSON.stringify(marker)},'claimed'); await Bun.sleep(30000);
});`,
  );
  const child = spawnUnderTest([process.execPath, script], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  try {
    await until(() => Bun.file(marker).exists(), 5_000);
    expect(await Bun.file(marker).exists()).toBeTrue();
    expect((await outstandingReservedBytes({ stateRoot: root })).bytes).toBe(600);
    child.kill('SIGKILL');
    await child.exited;
    const held = await outstandingReservedBytes({ stateRoot: root });
    expect(held.bytes).toBe(0);
    expect(held.stale).toBe(1);
    await withReleaseDiskClaimLifecycle(async () =>
      expect(await admit(root, root, 'after-crash')).toBeTrue(),
    );
  } finally {
    await stopProcessGroup(child);
    await child.exited;
  }
}, 10000);
