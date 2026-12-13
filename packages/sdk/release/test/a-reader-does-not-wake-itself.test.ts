import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { watchEventInputs } from '../src/node/events/input-watch.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import { runArrivalsFile } from '../src/run/queue-arrivals.ts';

const tempRoot = temporaryRoots();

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
    inputs.followQueue(account);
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
