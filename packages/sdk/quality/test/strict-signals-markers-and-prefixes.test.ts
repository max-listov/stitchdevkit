import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { evaluateQuality } from '../src/verdict.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

async function repo(
  strictSignals: object,
  files: Record<string, string>,
  roots: string[] = ['src'],
): Promise<string> {
  const root = await tempRoot('devkit-strict-markers-');
  for (const [relative, content] of Object.entries({
    '.passport.json': `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/collector' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots }, strictSignals },
    })}\n`,
    ...files,
  })) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  requireProcessSync(['git', 'init', '-b', 'main'], root);
  return root;
}

async function collectorLines(root: string): Promise<string[]> {
  return (await evaluateQuality({ root })).blockingFindings
    .filter((finding) => finding.rule === 'unexplained-collector-fallback')
    .map((finding) => `${finding.file}:${finding.line}`);
}

describe('a collector fallback is excused only by saying what it tolerates', () => {
  test('a JSDoc, a linter directive, a trailing TODO and an empty marker do not excuse; // tolerates: <reason> does', async () => {
    const root = await repo(
      { collectors: ['src/collect'] },
      {
        'src/collect/hosts.ts': [
          '/** Reads the list of hosts. */',
          'export function read(x?: string[]) { return x ?? []; }',
          '// biome-ignore lint/style/noNonNullAssertion: unrelated',
          'export const a = (globalThis as { list?: string[] }).list ?? [];',
          'export const b = (globalThis as { list?: string[] }).list ?? []; // TODO',
          '// tolerates:',
          'export const c = (globalThis as { list?: string[] }).list ?? [];',
          '// tolerates: an upstream without hosts sends no list, which means none',
          'export const good = (globalThis as { list?: string[] }).list ?? [];',
          'export const goodTrailing = (globalThis as { list?: string[] }).list ?? []; // tolerates: no list means no hosts',
          'export async function f(read: () => Promise<string[]>) {',
          '  try {',
          '    return await read();',
          '  } catch {',
          '    // the upstream is flaky',
          '    return [];',
          '  }',
          '}',
          'export async function g(read: () => Promise<string[]>) {',
          '  try {',
          '    return await read();',
          '  } catch {',
          '    // tolerates: an absent upstream is reported by the health probe',
          '    return [];',
          '  }',
          '}',
          '',
        ].join('\n'),
      },
    );
    expect(await collectorLines(root)).toEqual([
      'src/collect/hosts.ts:2',
      'src/collect/hosts.ts:4',
      'src/collect/hosts.ts:5',
      'src/collect/hosts.ts:7',
      'src/collect/hosts.ts:14',
    ]);
  });

  test('|| [], ?? {} and || {} are fallbacks like ?? [], and a fallback with content is not', async () => {
    const root = await repo(
      { collectors: ['src/collect'] },
      {
        'src/collect/rows.ts': [
          'type Bag = { list?: string[]; map?: Record<string, string>; n?: number };',
          'export const read = (bag: Bag) => [',
          '  bag.list || [],',
          '  bag.map ?? {},',
          '  bag.map || {},',
          "  bag.list ?? ['sentinel'],",
          '  bag.n || 0,',
          '];',
          '',
        ].join('\n'),
      },
    );
    expect(await collectorLines(root)).toEqual([
      'src/collect/rows.ts:3',
      'src/collect/rows.ts:4',
      'src/collect/rows.ts:5',
    ]);
  });

  test('a JavaScript collector is judged, a declaration file and a JavaScript test are not', async () => {
    const root = await repo(
      { collectors: ['src/collect'] },
      {
        'src/collect/a.js': 'export const a = (x) => x ?? [];\n',
        'src/collect/b.mjs': 'export const b = (x) => x || {};\n',
        'src/collect/c.d.ts': 'export declare const c: string[];\n',
        'src/collect/d.test.js': 'export const d = (x) => x ?? [];\n',
      },
    );
    expect(await collectorLines(root)).toEqual([
      'src/collect/a.js:1',
      'src/collect/b.mjs:1',
    ]);
  });
});

describe('a strict-signals prefix that judges nothing refuses the declaration', () => {
  test('a typo, a path outside the scan roots and a directory of tests only are refused by name; a real prefix passes', async () => {
    const files = {
      'src/collector/a.ts': 'export const a = (x?: string[]) => x ?? [];\n',
      'src/only-tests/a.test.ts': 'export const t = 1;\n',
      'lib/collector/b.ts': 'export const b = 1;\n',
    };
    const refused = await repo(
      {
        collectors: ['src/colector', 'src/collector'],
        externalReaders: ['lib/collector', 'src/only-tests'],
      },
      files,
    );
    const message = await evaluateQuality({ root: refused }).then(
      () => 'accepted',
      (error: Error) => error.message,
    );
    expect(message).toContain(
      'externalReaders[0] "lib/collector", externalReaders[1] "src/only-tests", collectors[0] "src/colector".',
    );
    expect(message).not.toContain('collectors[1]');

    const out: string[] = [];
    const err: string[] = [];
    const code = await runSemanticCli(['check'], {
      cwd: refused,
      packageRoot: PACKAGE_ROOT,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('rules.strictSignals names prefixes that judge no');

    const accepted = await repo({ collectors: ['src/collector'] }, files);
    expect(await collectorLines(accepted)).toEqual(['src/collector/a.ts:1']);
  });
});
