import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

/** `rule:line` of every finding of the two rules in one file of a project. */
async function found(source: string, file = 'src/index.ts'): Promise<string[]> {
  const root = await tempRoot('devkit-reasons-');
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, source);
  return findSemanticFindings([target], { root })
    .filter(({ rule }) => ['load-on-demand-reason', 'unchecked-json-type'].includes(rule))
    .map(({ rule, line }) => `${rule}:${line}`);
}

test('a late load is refused without a reason and passes with one beside it', async () => {
  expect(await found("const a = await loadOnDemand(() => import('./a.ts'));\n")).toEqual([
    'load-on-demand-reason:1',
  ]);
  expect(
    await found(
      "// load-on-demand: 40 ms, and one command of nine needs it.\nconst a = await loadOnDemand(() => import('./a.ts'));\n",
    ),
  ).toEqual([]);
  expect(
    await found(
      "// load-on-demand:\nconst a = await loadOnDemand(() => import('./a.ts'));\n",
    ),
  ).toEqual(['load-on-demand-reason:2']);
});

test('one reason above a function or a table explains the loads inside it and no other', async () => {
  expect(
    await found(
      [
        '// load-on-demand: one call runs one command.',
        'const COMMANDS = {',
        "  a: () => loadOnDemand(() => import('./a.ts')),",
        "  b: () => loadOnDemand(() => import('./b.ts')),",
        '};',
        '// load-on-demand: one call runs one command.',
        'export async function run() {',
        '  if (COMMANDS) {',
        "    await loadOnDemand(() => import('./c.ts'));",
        '  }',
        '}',
        "export const other = () => loadOnDemand(() => import('./d.ts'));",
      ].join('\n'),
    ),
  ).toEqual(['load-on-demand-reason:12']);
});

test('React loaders and a helper that imports nothing are not asked, and an idle reason is refused', async () => {
  expect(
    await found(
      "const Page = lazy(() => import('./page.tsx'));\nconst Chart = dynamic(() => import('./chart.tsx'));\nconst value = loadOnDemand(() => read());\n",
    ),
  ).toEqual([]);
  expect(
    await found("// load-on-demand: the load is gone.\nimport { a } from './a.ts';\n"),
  ).toEqual(['load-on-demand-reason:1']);
});

test('a declared type over unchecked JSON is refused in each of its forms', async () => {
  expect(
    await found(
      [
        "const a: { kind: 'read' } = JSON.parse(text);",
        'const b: Body = await response.json();',
        'const c: Scripts = JSON.parse(text).scripts ?? {};',
        'const d: Config = text ? JSON.parse(text) : fallback;',
        'const e: string = (await response.json()).version;',
        'class Reader { state: State = JSON.parse(text); }',
      ].join('\n'),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6].map((line) => `unchecked-json-type:${line}`));
});

test('a value left unknown, read through a schema or explained passes', async () => {
  expect(
    await found(
      [
        'const a: unknown = JSON.parse(text);',
        'const b: Config = ConfigSchema.parse(JSON.parse(text));',
        'const c: Body = await api.json(request);',
        'const d: Config = YAML.parse(text);',
        'const e: Promise<unknown> = response.json();',
        '// unchecked-json: written by this process a line above.',
        'const f: Config = JSON.parse(text);',
      ].join('\n'),
    ),
  ).toEqual([]);
  expect(await found('// unchecked-json: nothing to explain.\nconst a = 1;\n')).toEqual([
    'unchecked-json-type:1',
  ]);
});

test('tests are not asked, scripts are', async () => {
  const source =
    "const a = await loadOnDemand(() => import('./a.ts'));\nconst b: B = JSON.parse(text);\n";
  for (const file of ['src/a.test.ts', 'test/a.ts', 'src/fixtures/a.ts'])
    expect(await found(source, file)).toEqual([]);
  expect(await found(source, 'scripts/a.ts')).toHaveLength(2);
});
