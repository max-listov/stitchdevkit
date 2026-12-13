import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { collectSourceFiles, findSemanticFindings } from '../src/semantic-policy.ts';

const temporary = temporaryRoots();
async function findings(source: string, name = 'fixture.ts') {
  const root = await temporary('devkit-semantic-contract-');
  const file = join(root, name);
  await writeFile(file, source);
  /* The fixtures alias on purpose: an alias is the path Zod provenance has to follow. */
  return findSemanticFindings([file]).filter((finding) => finding.rule !== 'name-alias');
}

test('the supported classic Zod deprecations remain enforced after the carrier cutover', async () => {
  const source = `import { z } from 'zod';
    const schema = z.string();
    z.nativeEnum(values); z.string().email(); z.string().url(); z.string().uuid();
    z.object({}).passthrough(); z.object({}).merge(z.object({}));
    z.number().int().safe(); z.number().finite(); z.string().datetime();
    z.string().date(); z.string().ulid(); z.string().jwt(); z.string().cuid();
    z.string().uuidv7(); z.string().ipv4(); z.string().default('x').removeDefault();
    schema.isOptional(); schema.isNullable();
  `;
  expect(
    (await findings(source)).filter((item) => item.rule === 'no-legacy-zod-api'),
  ).toHaveLength(18);
  /* A CUID v1 stays v1: the method form moves to the top level, never to another id format. */
  expect(
    (await findings(`import { z } from 'zod'; z.string().cuid();`)).map(
      (item) => item.detail,
    ),
  ).toEqual(['Use z.cuid() with Zod v4.']);
  expect(
    await findings(`import {z} from 'zod';
    z.number().int(); z.iso.datetime(); z.ulid(); z.jwt(); z.uuidv7(); z.ipv4();
    z.string().default('x').unwrap(); z.string().superRefine(check);
    z.object({}).strip(); z.cuid(); z.cuid2(); z.string().safeParse(undefined).success;
  `),
  ).toEqual([]);
});

test('Zod provenance follows imports, immutable aliases and chains, while RPC merge stays ordinary', async () => {
  const result = await findings(`
    import { z as schema, object as makeObject } from 'zod';
    const first = schema.object({});
    const alias = first;
    alias.extend({}).merge(makeObject({}));
    makeObject({}).merge(first);
    schema.string().min(1).email();
    scope.clients.speakers.merge(p);
    const rpc = scope.clients.speakers;
    rpc.merge('speaker');
    schema.object({}).parse(input).merge(other);
    unknownFactory().merge(other);
  `);
  expect(result.map((item) => item.rule)).toEqual([
    'no-legacy-zod-api',
    'no-legacy-zod-api',
    'no-legacy-zod-api',
  ]);
  expect(result[0]?.detail).toContain('.extend(extension.shape)');
});

test('local parameters, declarations, var and catch bindings shadow Zod imports', async () => {
  const result = await findings(`
    import { z } from 'zod';
    function rpc(z) { z.string().email(); z.object({}).merge(other); }
    function local() { const z = service; z.string().email(); }
    function hoisted() { z.object({}).merge(other); var z = service; }
    function defaults(arg = z.object({}).merge(other)) { var z = service; return arg; }
    class Constructor { constructor(private z: Service) { z.object({}).merge(other); } }
    const C = class z { static run() { z.object({}).merge(other); } };
    switch (x) { case 1: const z = service; z.object({}).merge(other); }
    switch (z.object({}).merge(other)) { case 1: const z = service; z.object({}).merge(other); }
    try { invoke(); } catch (z) { z.object({}).merge(other); }
    { z.object({}).merge(other); const z = service; }
    z.object({}).merge(other);
  `);
  expect(result.filter((item) => item.rule === 'no-legacy-zod-api')).toHaveLength(3);
});

test('Zod metadata getters return ordinary data while setters retain schema provenance', async () => {
  const result = await findings(`import {z} from 'zod';
    const schema = z.object({}).meta({merge: () => 'metadata'});
    schema.meta().merge();
    schema.meta()?.merge();
    const metadata = schema.meta();
    metadata.merge();
    schema.meta({title: 'schema'}).merge(z.object({}));
  `);
  expect(result.filter((item) => item.rule === 'no-legacy-zod-api')).toHaveLength(1);
});

test('namespace and default Zod imports plus immutable factory destructuring are recognised', async () => {
  const result = await findings(`
    import Z from 'zod/v4';
    import * as schema from 'zod';
    const namespace = schema;
    const secondAlias = namespace;
    secondAlias.z.object({}).merge(other);
    const { object: makeObject } = Z;
    makeObject({}).merge(other);
    schema.z.number().safe();
    Z.nativeEnum(values);
    Z.object({}).passthrough();
    Z.string().optional().isOptional();
    import { z } from 'ordinary-rpc';
    z.object({}).merge(other);
  `);
  expect(result).toHaveLength(6);
});

test('ambient PrismaJson retains type-only declarations; value and runtime namespaces fail', async () => {
  const valid = await findings(`
    export {};
    declare global {
      namespace PrismaJson {
        type Settings = { enabled: boolean };
        interface Campaign { name: string }
        namespace Nested { export type Id = string }
      }
    }
    declare module 'external' { export interface Added { id: string } }
    declare namespace Types { type Id = string }
  `);
  expect(valid).toEqual([]);
  for (const source of [
    'namespace Runtime { export const x = 1; }',
    'namespace Types { export type Id = string; }',
    'declare global { namespace PrismaJson { const x: string; } }',
    'declare global { namespace PrismaJson { function run(): void; } }',
    'declare global { namespace PrismaJson { enum Value { One } } }',
  ]) {
    expect(
      (await findings(source)).some((item) => item.rule === 'no-runtime-namespace'),
    ).toBe(true);
  }
});

test('declaration and module TypeScript files are covered without enabling old checks there', async () => {
  for (const name of ['fixture.d.ts', 'fixture.mts', 'fixture.cts', 'fixture.d.mts']) {
    const root = await temporary('devkit-declaration-policy-');
    const file = join(root, name);
    await writeFile(file, 'declare namespace Runtime { const value: string; }');
    expect(await collectSourceFiles([root], { policySources: true })).toContain(file);
    expect(await collectSourceFiles([root])).not.toContain(file);
    expect(findSemanticFindings([file]).map((item) => item.rule)).toEqual([
      'no-runtime-namespace',
    ]);
  }
});
