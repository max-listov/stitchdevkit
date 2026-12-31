import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { watchEventInputs } from '../src/node/events/input-watch.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import { runArrivalsFile } from '../src/run/queue-arrivals.ts';

const tempRoot = temporaryRoots();

test('inputs that change all the time are read once a second, and the last change is taken in', async () => {
  const stateRoot = await tempRoot('event-indexer-');
  const catalog = path.join(stateRoot, 'catalog.json');
  await writeFile(catalog, '0');
  const seen: string[] = [];
  const journal = createNodeEventJournal({ stateRoot });
  const indexer = createNodeEventIndexer({
    stateRoot,
    runSource: null,
    gateIndexDir: path.join(stateRoot, 'gate'),
    publicationRoot: path.join(stateRoot, 'publications'),
    journal: {
      ...journal,
      readWatermarks: async () => {
        seen.push(await readFile(catalog, 'utf8'));
        return await journal.readWatermarks();
      },
    },
  });
  indexer.start();
  try {
    const began = performance.now();
    for (let change = 1; change <= 100; change += 1) {
      await writeFile(catalog, String(change));
      // sleeps: the changes come one after another for more than a second, as from a line of waiting runs.
      await Bun.sleep(15);
    }
    await until(() => seen.at(-1) === '100', 9_000);
    const seconds = (performance.now() - began) / 1_000;
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.length).toBeLessThanOrEqual(Math.ceil(seconds) + 1);
  } finally {
    await indexer.close();
  }
});

test('the event reader wakes on source commits, never on the locks it takes itself', async () => {
  const root = await tempRoot('event-reader-');
  const stateRoot = path.join(root, 'apps');
  const releases = path.join(root, 'node-release-observation');
  const account = path.join(root, 'account');
  for (const dir of [stateRoot, releases, account]) await mkdir(dir);
  const changes = new Set<string>();
  const inputs = watchEventInputs({
    stateRoot,
    publicationRoot: path.join(root, 'publications'),
    gateDir: path.join(root, 'gate'),
    onChange: (file) => changes.add(file),
  });
  try {
    await inputs.follow({ queue: account, journals: [] });
    const commits = [
      path.join(stateRoot, 'catalog.json'),
      path.join(releases, 'index.json'),
      runAdmissionsFile(account),
      runArrivalsFile(account),
    ];
    // Each directory sees both the reader's own writes and a real source change.
    await writeFile(path.join(stateRoot, 'catalog.json.lock'), 'locked');
    await writeFile(path.join(releases, '.index.lock'), 'locked');
    await writeFile(path.join(account, 'run-admissions.lock'), 'locked');
    for (const file of commits) await writeFile(file, '{}');
    const names = commits.map((file) => path.basename(file));
    await until(() => names.every((name) => changes.has(name)));
    expect(changes).toEqual(new Set(names));
  } finally {
    inputs.close();
  }
});
