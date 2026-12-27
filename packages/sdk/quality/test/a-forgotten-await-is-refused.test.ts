import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';
import type { SemanticRuleId } from '../src/semantic-rule-registry.ts';

const tempRoot = temporaryRoots();
const NEVER = 'new Promise(() => {})';
/** The wait in two parts: the rule reads the texts of this file too. */
const FOREVER = `await ${NEVER}`;

async function lines(rule: SemanticRuleId, source: readonly string[]): Promise<number[]> {
  const root = await tempRoot('devkit-awaits-');
  const target = path.join(root, 'test/one.test.ts');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${source.join('\n')}\n`);
  return findSemanticFindings([target], { root })
    .filter((finding) => finding.rule === rule)
    .map(({ line }) => line);
}
const assertions = (source: readonly string[]) =>
  lines('forgotten-assertion-await', source);
const waits = (source: readonly string[]) => lines('endless-top-level-await', source);

test('an asynchronous assertion that is a statement of its own needs await', async () => {
  expect(
    await assertions([
      'expect(load()).rejects.toThrow();',
      "test('a', async () => {",
      '  expect(load()).resolves.toBe(1);',
      "  expect(load(), 'why').resolves.not.toBe(1);",
      '  void expect(load()).rejects.toThrow();',
      '  if (strict) expect(load()).rejects.toThrow();',
      '  strict && expect(load()).rejects.toThrow();',
      '  strict ? expect(load()).rejects.toThrow() : expect(load()).resolves.toBe(1);',
      '  expect(',
      '    load(),',
      '  ).rejects.toThrow();',
      "  expect(async () => load()).toThrow('late');",
      '  expect(async () => load()).not.toThrow();',
      '});',
    ]),
  ).toEqual([1, 3, 4, 5, 6, 7, 8, 8, 9, 12, 13]);
});

test('an assertion somebody waits for passes, and so does one that waits for nothing', async () => {
  expect(
    await assertions([
      "test('a', () => expect(load()).rejects.toThrow());",
      "test('b', async () => {",
      '  await expect(load()).rejects.toThrow();',
      '  const kept = expect(load()).resolves.toBe(1);',
      '  await Promise.all([kept, expect(load()).rejects.toThrow()]);',
      '  expect(load()).rejects.toThrow().catch(report);',
      '  expect(() => load()).toThrow();',
      '  expect(load).toThrow();',
      '  expect(value.resolves).toBe(1);',
      '  other(load()).rejects.toThrow();',
      '  return expect(load()).resolves.toBe(1);',
      '});',
    ]),
  ).toEqual([]);
});

test('a program that waits without an end is refused where nothing keeps it alive', async () => {
  expect(
    await waits([
      `${FOREVER};`,
      `if (early) ${FOREVER};`,
      `await ${NEVER.replace('{}', 'undefined')};`,
      "process.on('SIGTERM', stop);",
      `try { ${FOREVER}; } finally { close(); }`,
    ]),
  ).toEqual([1, 2, 3, 5]);
  /* A signal handler and what opens after the wait hold nothing. */
  expect(await waits([FOREVER, 'Bun.serve(options);'])).toEqual([1]);
});

test('a program written as a text is read as a whole', async () => {
  expect(
    await waits([
      `const one = ['bun', '-e', '${FOREVER}'];`,
      'const two = `import { a } from ${JSON.stringify(file)};',
      'await a();',
      `${FOREVER};\`;`,
      'const three = [',
      '  `const a = ${JSON.stringify(1)};`,',
      `  dies ? '${FOREVER};' : 'await Bun.sleep(300);',`,
      "].join('\\n');",
      `const four = 'start();' +`,
      `  '${FOREVER}';`,
    ]),
  ).toEqual([1, 4, 7, 10]);
  /* The same line inside a function of that program, in a held one, and in a text that is no program. */
  expect(
    await waits([
      "const one = ['async function wait() {',",
      `  '  ${FOREVER};',`,
      "  '}'].join('\\n');",
      `const two = 'Bun.serve({ fetch }); ${FOREVER};';`,
      `const three = ['setInterval(() => {}, 1000);', '${FOREVER}'].join('\\n');`,
      `const four = 'The line ${FOREVER} hangs';`,
    ]),
  ).toEqual([]);
});

test('a wait inside a function, one that is held, and one with its reason pass', async () => {
  expect(
    await waits([
      `test('a', async () => { ${FOREVER}; });`,
      `const never = () => ${NEVER};`,
      'await new Promise((resolve) => setTimeout(resolve, 5));',
      '// held-open: the imported module listens on a socket',
      `${FOREVER};`,
    ]),
  ).toEqual([]);
  expect(await waits(['const server = Bun.serve(options);', `${FOREVER};`])).toEqual([]);
  expect(
    await waits([
      'for await (const line of read(process.stdin)) {',
      `  ${FOREVER};`,
      '}',
    ]),
  ).toEqual([]);
  expect(
    await waits([
      "test('a', async () => {",
      '  // held-open: the module of the program listens',
      `  await run('${FOREVER}');`,
      '});',
    ]),
  ).toEqual([]);
  /* An unref lets go of nothing while the wait stands. */
  expect(
    await waits(['const child = Bun.spawn(idle);', 'child.unref();', FOREVER]),
  ).toEqual([]);
  /* A timer that only a finished wait used keeps nothing, and a reason without its wait is refused. */
  expect(
    await waits([
      'await new Promise((resolve) => setTimeout(resolve, 5));',
      `${FOREVER};`,
      '// held-open: nothing here any more',
      'done();',
    ]),
  ).toEqual([2, 3]);
});
