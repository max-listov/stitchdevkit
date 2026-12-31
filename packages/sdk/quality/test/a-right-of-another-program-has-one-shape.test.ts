import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { collectSourceFiles } from '../src/semantic-policy.ts';
import { findWorkspaceModuleFindings } from '../src/semantic-workspace-findings.ts';

const tempRoot = temporaryRoots();

const STORE = [
  "import { createLocalClientStore } from 'stitchkit/local-service';",
  "import { policy } from './policy.ts';",
  'export const clients = createLocalClientStore({ db, policySchema: policy, defaults });',
].join('\n');
const DECLARED = [
  "import { defineAccess } from 'stitchkit/local-service/contract';",
  'export const access = defineAccess({ where, abilities });',
].join('\n');
const PLAIN =
  "import { z } from 'zod';\nexport const policy = z.object({ machine: z.string() });";

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-client-rights-');
  const written = { 'package.json': '{ "name": "home", "private": true }', ...files };
  for (const [name, content] of Object.entries(written)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), `${content}\n`);
  }
  await git(root, 'init', '-q');
  return root;
}

async function found(files: Record<string, string>) {
  const root = await repository(files);
  const scanned = await collectSourceFiles([root], { policySources: true });
  return (await findWorkspaceModuleFindings({ root, files: scanned }))
    .filter(({ rule }) => rule === 'client-rights-by-hand')
    .map(({ file, line, detail }) => ({
      at: `${path.relative(root, file)}:${line}`,
      detail: detail ?? '',
    }));
}
const places = async (files: Record<string, string>) =>
  (await found(files)).map(({ at }) => at);

describe('a service that lets other programs in', () => {
  test('is refused without defineAccess, with its line and where the example is', async () => {
    const [only, ...others] = await found({
      'src/clients.ts': STORE,
      'src/policy.ts': PLAIN,
    });
    expect(others).toEqual([]);
    expect(only?.at).toBe('src/clients.ts:3');
    expect(only?.detail).toContain('defineAccess of stitchkit/local-service/contract');
    expect(only?.detail).toContain('"Rights" in llms/local-service.txt of stitchkit');
  });

  test('passes with defineAccess anywhere in its product code, however it is imported', async () => {
    const service = { 'src/clients.ts': STORE, 'src/policy.ts': PLAIN };
    expect(await places({ ...service, 'src/access.ts': DECLARED })).toEqual([]);
    expect(
      await places({
        ...service,
        'src/access.ts': [
          "import * as service from 'stitchkit/local-service/contract';",
          'export const access = service.defineAccess({ where, abilities });',
        ].join('\n'),
      }),
    ).toEqual([]);
  });

  test('is not excused by a test, by the import alone or by a function of the same name', async () => {
    const service = { 'src/clients.ts': STORE, 'src/policy.ts': PLAIN };
    for (const [name, content] of [
      ['test/access.test.ts', DECLARED],
      [
        'src/access.ts',
        "export { defineAccess } from 'stitchkit/local-service/contract';",
      ],
      ['src/access.ts', "import { defineAccess } from './own.ts';\ndefineAccess({});"],
    ] as const)
      expect(await places({ ...service, [name]: content })).toEqual(['src/clients.ts:3']);
  });
});

describe('a policy of a client that lists words', () => {
  const listed = (policy: readonly string[]) =>
    places({
      'src/clients.ts': STORE,
      'src/access.ts': DECLARED,
      'src/policy.ts': ["import { z } from 'zod';", ...policy].join('\n'),
    });

  test('is refused at the list, in every way to write one', async () => {
    for (const list of [
      "z.array(z.enum(['camera', 'control']))",
      "z.array(z.enum(['camera', 'control']).describe('A right')).max(9).default([])",
      "z.enum(['camera', 'control']).array()",
      "z.set(z.literal(['camera', 'control']))",
      "z.array(z.union([z.literal('camera'), z.literal('control')]))",
      "z.record(z.enum(['camera', 'control']), z.boolean())",
    ])
      expect(
        await listed(['export const policy = z.object({', `  rights: ${list},`, '});']),
      ).toEqual(['src/policy.ts:3']);
  });

  test('is found through constants, other modules, extend and a spread shape', async () => {
    expect(
      await places({
        'src/clients.ts': STORE,
        'src/access.ts': DECLARED,
        'src/policy.ts': [
          "import { base } from './shared/index.ts';",
          'const kept = base.extend({ through: z.string() });',
          'export const policy = z.object({ ...kept.shape }) satisfies Schema;',
        ].join('\n'),
        'src/shared/index.ts': "export * from './access.ts';",
        'src/shared/access.ts': [
          "import { z } from 'zod';",
          "import { right } from './right.ts';",
          'export const base = z.object({ rights: z.array(right) });',
        ].join('\n'),
        'src/shared/right.ts': "export const right = z.enum(['camera', 'control']);",
      }),
    ).toEqual(['src/shared/access.ts:3']);
  });

  test('is not a list of names, one word, or a list that only a check mentions', async () => {
    expect(
      await listed([
        "const kinds = z.enum(['lamp', 'camera']);",
        'export const policy = z.object({',
        '  devices: z.array(z.string()),',
        "  kind: z.enum(['machine', 'program']),",
        '}).refine(({ devices }) => z.array(kinds).safeParse(devices).success);',
      ]),
    ).toEqual([]);
  });
});

test('a repository without clients of other programs is not asked', async () => {
  expect(
    await places({
      'src/policy.ts':
        "export const policy = z.object({ rights: z.array(z.enum(['a', 'b'])) });",
      'src/receipts.ts':
        "import { createCommandReceipts } from 'stitchkit/local-service';\ncreateCommandReceipts({ db });",
      'src/own.ts':
        "import { createLocalClientStore } from './store.ts';\ncreateLocalClientStore({});",
      'test/clients.test.ts': STORE.replace('./policy.ts', '../src/policy.ts'),
    }),
  ).toEqual([]);
});
