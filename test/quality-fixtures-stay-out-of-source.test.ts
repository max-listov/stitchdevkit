import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './fixtures/run-process.ts';

const root = path.resolve(import.meta.dir, '..');
const ignored = async (relative: string) =>
  (await runProcess(['git', 'check-ignore', '-q', relative], root)).exitCode === 0;

/*
 * Quality's tests lint and analyse fixtures that must live inside the package to be judged with its
 * own configuration. They are ignored so a transient directory cannot enter a snapshot or a
 * release-blocking dirty tree, and the ignore has to name the directories the tests really create.
 */
test('the directories the Quality tests create are ignored, and the sources beside them are not', async () => {
  for (const fixture of [
    'packages/sdk/quality/.quality-fixture-x/a.ts',
    'packages/sdk/quality/.semantic-fixture-x/a.ts',
    'packages/sdk/.quality-fixture-x/a.ts',
    'packages/sdk/.portability-fixture-x/a.ts',
  ])
    expect(await ignored(fixture), fixture).toBe(true);
  for (const source of [
    'packages/sdk/quality/src/report.ts',
    'packages/sdk/quality/test/policy.test.ts',
    'packages/sdk/quality/configs/biome.json',
  ])
    expect(await ignored(source), source).toBe(false);
});

test('every fixture directory prefix a Quality test creates is covered by the ignore file', async () => {
  const prefixes = new Set<string>();
  for await (const relative of new Bun.Glob('packages/sdk/quality/test/**/*.ts').scan({
    cwd: root,
  }))
    for (const [, prefix] of (await readFile(path.join(root, relative), 'utf8')).matchAll(
      /\.((?:quality|semantic)-fixture-)/g,
    ))
      if (prefix) prefixes.add(prefix);
  expect(prefixes.size).toBeGreaterThan(0);
  for (const prefix of prefixes)
    expect(await ignored(`packages/sdk/quality/.${prefix}probe/a.ts`), prefix).toBe(true);
});
