import { expect, test } from 'bun:test';
import { applyAlignment, findAlignment } from '../src/consumer-update/alignment.ts';

/*
 * The SDK pins the libraries it installs for itself, and a project that is ahead of a pin on one of them
 * is where a project is meant to be: aligning it would lower a dependency, against the rule that
 * dependencies are the latest. A project behind a pin, or on another version of a range the SDK
 * asks of the project's own copy, is a finding.
 */
const manifest = (dependencies: Record<string, string>) => ({
  'package.json': JSON.stringify({ dependencies }),
});
const align = (dependencies: Record<string, string>) =>
  findAlignment({
    manifests: manifest(dependencies),
    boundaries: new Set(['package.json']),
    consumerRoot: '/project',
    previews: new Map(),
    pins: { dotenv: '18.0.7', zod: '^4.6.7' },
  }).map((finding) => `${finding.name} ${finding.current} -> ${finding.required}`);

test('a project ahead of an exact pin is no finding, and one behind is', () => {
  expect(align({ dotenv: '18.0.8' })).toEqual([]);
  expect(align({ dotenv: '18.0.7' })).toEqual([]);
  expect(align({ dotenv: '18.0.6' })).toEqual(['dotenv 18.0.6 -> 18.0.7']);
});

test('a project whose Zod shares a version with the range is no finding, and one that does not is', () => {
  expect(align({ zod: '^4' })).toEqual([]);
  expect(align({ zod: '4.6.7' })).toEqual([]);
  expect(align({ zod: '4.5.4' })).toEqual(['zod 4.5.4 -> ^4.6.7']);
});

/*
 * `catalog:` is not a version, it is a place to read one. A member that points at the workspace
 * root's catalog is judged by the entry it points at; the entry, not the reference, is what a
 * disagreement is about and what `--align` rewrites.
 */
const rootWith = (fields: Record<string, unknown>) => ({
  file: 'package.json',
  text: JSON.stringify({ name: 'root', workspaces: { packages: ['app'] }, ...fields }),
});
const memberAlign = (spec: string, root: ReturnType<typeof rootWith> | undefined) =>
  findAlignment({
    manifests: { 'app/package.json': JSON.stringify({ dependencies: { dotenv: spec } }) },
    boundaries: new Set(['app/package.json']),
    consumerRoot: '/project',
    previews: new Map(),
    pins: { dotenv: '18.0.7' },
    ...(root ? { root } : {}),
  });
const describeFindings = (found: ReturnType<typeof memberAlign>) =>
  found.map((f) => `${f.file} ${f.at}: ${f.current} -> ${f.required}`);

test('a catalog reference whose entry agrees is no finding, in every place Bun reads a catalog', () => {
  const agreeing: Array<[string, Record<string, unknown>]> = [
    ['catalog:', { workspaces: { packages: ['app'], catalog: { dotenv: '18.0.7' } } }],
    [
      'catalog:default',
      { workspaces: { packages: ['app'], catalog: { dotenv: '18.0.8' } } },
    ],
    ['catalog:', { catalog: { dotenv: '18.0.7' } }],
    ['catalog:tools', { catalogs: { tools: { dotenv: '18.0.7' } } }],
    [
      'catalog:tools',
      { workspaces: { packages: ['app'], catalogs: { tools: { dotenv: '18.0.7' } } } },
    ],
  ];
  for (const [spec, fields] of agreeing)
    expect(describeFindings(memberAlign(spec, rootWith(fields)))).toEqual([]);
});

test('a catalog reference whose entry disagrees is a finding on the entry, named once, and the reference is left alone', () => {
  const root = rootWith({
    workspaces: { packages: ['app'], catalog: { dotenv: '18.0.6' } },
  });
  expect(describeFindings(memberAlign('catalog:', root))).toEqual([
    'package.json workspaces.catalog.dotenv: 18.0.6 -> 18.0.7',
  ]);
  const named = rootWith({ catalogs: { tools: { dotenv: '17.0.0' } } });
  expect(describeFindings(memberAlign('catalog:tools', named))).toEqual([
    'package.json catalogs.tools.dotenv: 17.0.0 -> 18.0.7',
  ]);
  /* Two members of the same catalog are one finding. */
  const twice = findAlignment({
    manifests: {
      'a/package.json': JSON.stringify({ dependencies: { dotenv: 'catalog:' } }),
      'b/package.json': JSON.stringify({ devDependencies: { dotenv: 'catalog:' } }),
    },
    boundaries: new Set(['a/package.json', 'b/package.json']),
    consumerRoot: '/project',
    previews: new Map(),
    pins: { dotenv: '18.0.7' },
    root,
  });
  expect(twice).toHaveLength(1);
});

test('a catalog reference with no entry to read is not judged, and a literal beside it still is', () => {
  expect(memberAlign('catalog:', rootWith({}))).toEqual([]);
  expect(memberAlign('catalog:', undefined)).toEqual([]);
  expect(
    memberAlign('catalog:missing', rootWith({ catalog: { dotenv: '1.0.0' } })),
  ).toEqual([]);
  expect(describeFindings(memberAlign('18.0.6', rootWith({})))).toEqual([
    'app/package.json dependencies.dotenv: 18.0.6 -> 18.0.7',
  ]);
});

test('aligning a disagreeing catalog rewrites its entry and leaves the member on the reference', () => {
  const root = rootWith({
    workspaces: { packages: ['app'], catalog: { dotenv: '18.0.6', zod: '^4' } },
  });
  const found = memberAlign('catalog:', root);
  const next = JSON.parse(applyAlignment(root.text, found));
  expect(next.workspaces.catalog).toEqual({ dotenv: '18.0.7', zod: '^4' });
});
