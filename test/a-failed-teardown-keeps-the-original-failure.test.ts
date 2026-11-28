import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * A case that fails and then fails its teardown must still say why it failed first: the reader
 * looks for the cause, and a cleanup error printed in its place sends them to the wrong place.
 * The case runs in a test process of its own, so its failures are this test's output.
 */

const tempRoot = temporaryRoots();
const TEMP_ROOT = path.resolve(import.meta.dir, 'fixtures/temp-root.ts');

test('a case whose teardown also fails reports the original failure and the teardown failure', async () => {
  const root = await tempRoot('failed-teardown-');
  const file = path.join(root, 'a-failing-case.test.ts');
  await writeFile(
    file,
    [
      "import { test } from 'bun:test';",
      `import { temporaryRoots } from ${JSON.stringify(TEMP_ROOT)};`,
      'const roots = temporaryRoots({',
      /* Markers built at run time, so the printed source excerpt cannot contain them. */
      "  beforeRemoval: async () => { throw new Error(['teardown', 'failure', 'marker'].join('-')); },",
      '});',
      "test('a failing case', async () => {",
      "  await roots('failing-case-');",
      "  throw new Error(['original', 'failure', 'marker'].join('-'));",
      '});',
      '',
    ].join('\n'),
  );

  const run = await runProcess([process.execPath, 'test', file], root);

  expect(run.exitCode).not.toBe(0);
  const output = `${run.stdout}\n${run.stderr}`;
  expect(output).toContain('original-failure-marker');
  expect(output).toContain('teardown-failure-marker');
  /* The cause comes first, where the reader looks. */
  expect(output.indexOf('original-failure-marker')).toBeLessThan(
    output.indexOf('teardown-failure-marker'),
  );
});
