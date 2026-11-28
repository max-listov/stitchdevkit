import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isolatedTestEnvironment } from '../scripts/coverage-test-run.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

test('owned content cache preserves physical module roots and notices same-size source rewrites', async () => {
  const root = await temp('transpiler-cache-identity-');
  const environment = isolatedTestEnvironment({ ...Bun.env }, root);
  const body =
    'import {value} from \'./value\'; const label="old"; console.log(JSON.stringify({value,label,root:import.meta.dir}));\n' +
    `/*${'content-cache'.repeat(450)}*/\n`;
  for (const name of ['one', 'two']) {
    const directory = path.join(root, name);
    await mkdir(directory);
    await writeFile(path.join(directory, 'main.ts'), body);
    await writeFile(
      path.join(directory, 'value.ts'),
      `export const value=${JSON.stringify(name)};\n`,
    );
    expect(
      await requireProcess([process.execPath, 'main.ts'], directory, {
        environmentWith: environment,
      }),
    ).toBe(JSON.stringify({ value: name, label: 'old', root: directory }));
  }
  const directory = path.join(root, 'one');
  const before = await readFile(path.join(directory, 'main.ts'), 'utf8');
  const changed = before.replace('"old"', '"new"');
  expect(changed.length).toBe(before.length);
  await writeFile(path.join(directory, 'main.ts'), changed);
  await writeFile(path.join(directory, 'value.ts'), 'export const value="new";\n');
  expect(
    await requireProcess([process.execPath, 'main.ts'], directory, {
      environmentWith: environment,
    }),
  ).toBe(JSON.stringify({ value: 'new', label: 'new', root: directory }));
  expect(
    (await readdir(path.join(root, 'transpiler-cache'))).some((file) =>
      file.endsWith('.pile'),
    ),
  ).toBe(true);
  await rm(path.join(directory, 'main.ts'));
  expect(
    (
      await runProcess([process.execPath, 'main.ts'], directory, {
        environmentWith: environment,
      })
    ).exitCode,
  ).not.toBe(0);
});
