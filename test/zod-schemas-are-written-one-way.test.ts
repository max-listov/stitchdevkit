import { describe, expect, test } from 'bun:test';
import {
  isCallExpression,
  isPropertyAccessExpression,
  isRegularExpressionLiteral,
  type Node,
  type SourceFile,
} from 'typescript/ast';
import {
  type Detector,
  type Finding,
  scanFixture,
  scanRepository,
} from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * A Zod contract is written one way, because a second way is a place where the next reader has to
 * ask whether the difference means something.
 *
 * An object that refuses unknown keys is `z.strictObject({...})`: the strictness is the first
 * token. `z.object({...}).strict()` says the same at the far end of the expression, and
 * `z.strictObject({...}).strict()` says it twice. Both are findings. `.strict()` on anything that
 * is not a `z.object(...)` call is not: `Base.extend({...}).strict()` makes a strict variant of a
 * base that is not strict, and an extension of a strict base keeps its strictness, so which of the
 * two it is depends on a declaration the guard does not follow.
 *
 * A digest, a git object name and an instant are not spelled inline in a contract either. The
 * regular expression or `z.iso.datetime` call that defines each lives once in
 * `packages/sdk/src/wire-primitives.ts`, with the copies that
 * `test/wire-primitives-are-one-contract.test.ts` keeps equal; a contract names the shared schema,
 * so a change to what a digest is changes it everywhere. This half reads the source of the
 * packages and the scripts. Tests may spell either form, because some of them exist to compare a
 * shared schema with the spelling it replaced.
 *
 * The guard reads the syntax tree, so a line break between the pieces does not hide a finding, and
 * it proves its detector on a known-bad and a known-good input before it is trusted on the tree.
 */

/** The files that define the shared primitives: the only place their spelling is written. */
const PRIMITIVE_DEFINITIONS = new Set(['packages/sdk/src/wire-primitives.ts']);

const isTypeScript = (relative: string) =>
  relative.endsWith('.ts') && !relative.includes('/node_modules/');

/** Source the primitive rule applies to: packages' `src` and the scripts, never a test, never the definitions. */
const readsPrimitives = (relative: string) =>
  (/^packages\/[^/]+\/(?:(?:release|quality)\/)?src\//u.test(relative) ||
    /^scripts\//u.test(relative)) &&
  !PRIMITIVE_DEFINITIONS.has(relative);

/** A regular expression literal that is exactly a lower-case hexadecimal digest or git object name. */
const PURE_HEX = /^\/\^\[(?:0-9a-f|a-f0-9)\]\{(?:64|40)\}\$\/u?$/u;

const squash = (text: string) => text.replace(/\s+/gu, '');

function inspectZodWriting(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const report = (node: Node, reason: string) =>
    findings.push({
      file,
      line: sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length,
      reason,
    });
  /** `receiver` is a call of `namespace.member(...)`, written however the lines break. */
  const isCallOf = (receiver: Node, namespace: string, member: string) =>
    isCallExpression(receiver) &&
    isPropertyAccessExpression(receiver.expression) &&
    receiver.expression.name.text === member &&
    squash(receiver.expression.expression.getText(sourceFile)) === namespace;
  const visit = (node: Node): undefined => {
    if (
      isCallExpression(node) &&
      isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'strict' &&
      node.arguments.length === 0
    ) {
      const receiver = node.expression.expression;
      if (isCallOf(receiver, 'z', 'object'))
        report(node, '`z.object(...).strict()`: write `z.strictObject(...)`');
      else if (isCallOf(receiver, 'z', 'strictObject'))
        report(node, '`.strict()` after `z.strictObject(...)` says it twice');
    }
    if (readsPrimitives(file)) {
      if (
        isCallExpression(node) &&
        isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'regex' &&
        node.arguments.length === 1 &&
        isCallOf(node.expression.expression, 'z', 'string')
      ) {
        const [pattern] = node.arguments;
        if (
          pattern &&
          isRegularExpressionLiteral(pattern) &&
          PURE_HEX.test(pattern.getText(sourceFile))
        )
          report(
            node,
            `inline ${pattern.getText(sourceFile)}: use Sha256HexSchema or GitShaSchema`,
          );
      }
      if (isCallOf(node, 'z.iso', 'datetime'))
        report(
          node,
          'inline `z.iso.datetime(...)`: use UtcInstantSchema or OffsetInstantSchema',
        );
    }
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const ZOD_WRITING: Detector = {
  mentions: /\b(?:strict|regex|datetime)\b/u,
  inspect: inspectZodWriting,
};

const scanFixtureSource = async (source: string, file = 'packages/sdk/src/probe.ts') =>
  scanFixture(await temp('zod-writing-guard-'), source, ZOD_WRITING, file);

describe('Zod contracts are written one way', () => {
  test('no source writes `.strict()` after a z.object call, and none spells a digest or an instant inline', async () => {
    const { findings, scanned } = await scanRepository(isTypeScript, ZOD_WRITING);
    /* A guard that scanned nothing passes everything: all four projects must have been read. */
    expect(scanned.size).toBeGreaterThan(900);
    for (const prefix of [
      'packages/sdk/src/',
      'packages/sdk/release/src/',
      'packages/sdk/quality/src/',
      'packages/sdk/release/test/',
      'scripts/',
      'test/',
    ])
      expect([...scanned].some((file) => file.startsWith(prefix))).toBe(true);
    for (const definition of PRIMITIVE_DEFINITIONS)
      expect(scanned.has(definition)).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('positive control: every forbidden spelling is found, with its line', async () => {
    const findings = await scanFixtureSource(
      [
        "import { z } from 'zod';",
        'export const a = z.object({ id: z.string() }).strict();',
        'export const b = z',
        '  .object({ id: z.string() })',
        '  .strict();',
        'export const c = z.strictObject({ id: z.string() }).strict();',
        'export const d = z.string().regex(/^[0-9a-f]{64}$/);',
        'export const e = z.string().regex(/^[a-f0-9]{40}$/u);',
        'export const f = z.iso.datetime();',
        'export const g = z.iso.datetime({ offset: true });',
        'export const h = z',
        '  .string()',
        '  .regex(/^[0-9a-f]{64}$/);',
        'export const i = z',
        '  .iso',
        '  .datetime();',
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([2, 3, 6, 7, 8, 9, 10, 11, 14]);
  });

  test('negative control: strict objects, extended bases and other patterns are not findings', async () => {
    const findings = await scanFixtureSource(
      [
        "import { z } from 'zod';",
        'export const base = z.strictObject({ id: z.string() });',
        'export const extended = base.extend({ name: z.string() }).strict();',
        'export const loose = z.object({ id: z.string() }).passthrough();',
        'export const plain = z.object({ id: z.string() });',
        'export const slug = z.string().regex(/^[a-z0-9-]+$/);',
        'export const prefixed = z.string().regex(/^release-verified-[0-9a-f]{64}$/);',
        "export const worded = z.string().regex(/^[0-9a-f]{64}$/, 'a digest');",
        "export const named = /^[0-9a-f]{64}$/.test('x');",
        'export const spreadStrict = z.strictObject({ ...base.shape });',
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('the primitive rule reads the source of the packages and the scripts, not their tests or the definitions', async () => {
    const source = "import { z } from 'zod';\nexport const instant = z.iso.datetime();";
    expect(
      await scanFixtureSource(source, 'packages/sdk/src/wire-primitives.ts'),
    ).toEqual([]);
    expect(await scanFixtureSource(source, 'packages/sdk/src/other.ts')).toHaveLength(1);
    expect(await scanFixtureSource(source, 'scripts/probe.ts')).toHaveLength(1);
    expect(await scanFixtureSource(source, 'packages/sdk/test/probe.ts')).toEqual([]);
    expect(await scanFixtureSource(source, 'test/probe.ts')).toEqual([]);
    /* The strict rule has no such exemption: a test writes `z.strictObject` too. */
    expect(
      await scanFixtureSource(
        "import { z } from 'zod';\nexport const a = z.object({}).strict();",
        'packages/sdk/test/probe.ts',
      ),
    ).toHaveLength(1);
  });
});
