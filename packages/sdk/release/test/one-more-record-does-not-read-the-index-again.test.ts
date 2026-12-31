import { expect, spyOn, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { indexFile } from '../src/node/observation/release-identity.ts';
import { readState } from '../src/node/observation/release-state.ts';
import {
  makeLifecycleEvent,
  makeObservationIdentity,
  writeObservationCatalog,
} from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();

async function node() {
  const root = await tempRoot('one-more-record-');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'shop');
  const identity = makeObservationIdentity('shop');
  await mkdir(runtimeRoot, { recursive: true });
  await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);
  const release = (step: number) =>
    appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, step));
  await release(1);
  await release(2);
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  await exporter.reconcile();
  const releaseState = await loadOnDemand(
    () => import('../src/node/observation/release-state.ts'),
  );
  return {
    exporter,
    stateRoot,
    release,
    /** How often `pass` read the whole index. */
    readsOf: async (pass: () => Promise<unknown>) => {
      const spy = spyOn(releaseState, 'readState');
      try {
        await pass();
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    },
  };
}

test('one more record is added to the index the process has, and the file is what a whole pass writes', async () => {
  const { exporter, readsOf, release, stateRoot } = await node();
  const held = await exporter.readIndexState();
  for (const step of [3, 4, 5]) {
    await release(step);
    expect(await readsOf(() => exporter.reconcile())).toBe(0);
    const { state } = await readState(stateRoot);
    expect(state.records).toHaveLength(step);
    expect(await readFile(indexFile(stateRoot), 'utf8')).toBe(
      `${canonicalJson(state)}\n`,
    );
    expect((await exporter.readIndexState()).state).toEqual(state);
  }
  /* A reader that began before the passes goes on with what it was given. */
  expect(held.state.records).toHaveLength(2);
  expect(Object.values(held.state.checkpoints)[0]?.ownerCursor).toEndWith('2');
});

test('an index or an evidence somebody else changed is read again', async () => {
  const { exporter, readsOf, release, stateRoot } = await node();
  const { state } = await readState(stateRoot);
  await writeFile(
    indexFile(stateRoot),
    `${canonicalJson({ ...state, duplicates: 7 })}\n`,
  );
  await release(3);
  expect(await readsOf(() => exporter.reconcile())).toBeGreaterThan(0);
  expect((await readState(stateRoot)).state).toMatchObject({ duplicates: 7 });

  const evidence = path.join(stateRoot, 'source-evidence');
  const [lost = ''] = await readdir(evidence);
  await rm(path.join(evidence, lost));
  await release(4);
  expect(await readsOf(() => exporter.reconcile())).toBeGreaterThan(0);
  expect(await readdir(evidence)).toContain(lost);
  expect((await readState(stateRoot)).state.records).toHaveLength(4);
});

test('a pass that failed leaves nothing of itself behind', async () => {
  const { exporter, release, stateRoot } = await node();
  const before = await readFile(indexFile(stateRoot), 'utf8');
  const releaseState = await loadOnDemand(
    () => import('../src/node/observation/release-state.ts'),
  );
  await release(3);
  const write = spyOn(releaseState, 'writeState').mockRejectedValueOnce(
    new Error('no room'),
  );
  try {
    await expect(exporter.reconcile()).rejects.toThrow('no room');
  } finally {
    write.mockRestore();
  }
  expect(await readFile(indexFile(stateRoot), 'utf8')).toBe(before);
  expect((await exporter.readIndexState()).state.records).toHaveLength(2);
  await exporter.reconcile();
  expect((await readState(stateRoot)).state.records).toHaveLength(3);
});
