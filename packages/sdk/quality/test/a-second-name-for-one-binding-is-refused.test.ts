import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

async function aliasFindings(source: string): Promise<Array<[number, string]>> {
  const root = await tempRoot('devkit-name-alias-');
  const file = path.join(root, 'probe.ts');
  await writeFile(file, source);
  return findSemanticFindings([file])
    .filter((finding) => finding.rule === 'name-alias')
    .map((finding) => [finding.line, finding.detail ?? '']);
}

describe('a second name for one binding is refused', () => {
  test('a const, a type, an import and an export of the repository under another name', async () => {
    const findings = await aliasFindings(
      [
        "import { selector as hostAppSelector } from './rows.ts';",
        'const ScriptSchema = AppScriptSchema;',
        'const AppScriptSchema = 1;',
        'export const PUBLIC_KEY = DEFAULT_KEY;',
        "import { DEFAULT_KEY } from './keys.ts';",
        'type Local = Canonical;',
        'interface Canonical { a: string }',
        'function read() {',
        '  const limit = AppScriptSchema;',
        '  return limit + hostAppSelector();',
        '}',
        'const name: string = PUBLIC_KEY;',
        'export { read as readAll };',
        'const label: Label = PUBLIC_KEY;',
        'const same: typeof AppScriptSchema = AppScriptSchema;',
      ].join('\n'),
    );
    expect(findings.map(([line]) => line)).toEqual([1, 2, 4, 6, 9, 12, 13, 14, 15]);
    expect(findings[1]?.[1]).toBe(
      'ScriptSchema is a second name for AppScriptSchema: use AppScriptSchema, or rename it where it is declared.',
    );
    expect(findings[0]?.[1]).toContain('selector is imported as hostAppSelector');
  });

  test('a snapshot, a collision, a package from elsewhere and a declared shape are not aliases', async () => {
    const findings = await aliasFindings(
      [
        "import { strict as assert } from 'node:assert';",
        "import { canonicalDigest } from './node.ts';",
        "import { canonicalDigest as webDigest } from './web.ts';",
        'let current = 0;',
        'export function snapshot(input: number) {',
        '  const seen = current;',
        '  const given = input;',
        '  try { return seen + given; } catch (error) { const cause = error; return cause; }',
        '}',
        'const Definition = contractObject();',
        'export const Contract: ContractShape<Writer, Reader> = Definition;',
        'type Page<T> = Rows<T>;',
        'type Rows<T> = T[];',
        'export { canonicalDigest, webDigest, assert };',
        'export { Definition as default };',
        "export { default as Avatar } from './avatar.tsx';",
        "import { default as Panel } from './panel.tsx';",
        'export { Panel };',
        'const handlers = { read: () => 1 };',
        'export const methods: { [Name in keyof Rpc]: Handler<Rpc[Name]> } = handlers;',
        'export const callbacks: Record<string, () => number> | null = handlers;',
        "import { version as productVersion } from '../package.json';",
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('the one name a module publishes for what it declares or takes from a package is not a second one', async () => {
    const findings = await aliasFindings(
      [
        "import { Root } from '@radix-ui/react-popover';",
        "import { DEFAULT_ORIGIN } from './origins.ts';",
        'async function forward(request: Request) { return fetch(request); }',
        'export const GET = forward;',
        'export const POST = forward;',
        'export const Popover = Root;',
        'export const ORIGIN = DEFAULT_ORIGIN;',
        'export function shared() { return 1; }',
        'export const sharedTwice = shared;',
        'const local = forward;',
        "import { Trigger } from '@radix-ui/react-popover';",
        'const PopoverTrigger = Trigger;',
        'export { PopoverTrigger };',
      ].join('\n'),
    );
    expect(findings.map(([line]) => line)).toEqual([7, 9, 10]);
  });

  test('a reason keeps a second name, and a reason that excuses nothing is refused', async () => {
    const findings = await aliasFindings(
      [
        "import { writeFileAtomic } from './files.ts';",
        '// alias: the import is a live binding, and mock.module below replaces it',
        'const original = writeFileAtomic;',
        '',
        '// alias: nothing here is a second name any more',
        'const written = original.name.length;',
      ].join('\n'),
    );
    expect(findings).toEqual([
      [5, 'This // alias: reason excuses no second name: remove it.'],
    ]);
  });
});
