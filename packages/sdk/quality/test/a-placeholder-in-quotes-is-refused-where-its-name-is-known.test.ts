import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

/** The lines of one product file where the rule sees forgotten backticks. */
async function found(lines: readonly string[], file = 'src/index.ts'): Promise<number[]> {
  const root = await tempRoot('devkit-backticks-');
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${lines.join('\n')}\n`);
  return findSemanticFindings([target], { root })
    .filter(({ rule }) => rule === 'forgotten-backticks')
    .map(({ line }) => line);
}

test('a placeholder of a name the line can read is refused, whatever brought the name', async () => {
  expect(
    await found([
      "import { host } from './host.ts';",
      "const name = 'a';",
      "export const text = '${name}';",
      'export const url = "https://${host.name}/";',
      "export const greet = ({ user }: Input) => 'Hello, ${user ?? name}!';",
      'export function list(items: string[]) {',
      "  for (const item of items) console.log('${ item }', '${items.length + 1}');",
      '  try {',
      '    run();',
      '  } catch (error) {',
      "    throw new Error('failed: ${String(error)} ${error}');",
      '  }',
      '}',
    ]),
  ).toEqual([3, 4, 5, 7, 7, 11]);
  expect(
    await found(
      ["export const Price = ({ sum }: Props) => <p title='${sum}'>{sum}</p>;"],
      'src/price.tsx',
    ),
  ).toEqual([1]);
});

test("a shell command and a piece of another program's source pass", async () => {
  expect(
    await found([
      "const SHELL = 'bash';",
      "export const shell = '${SHELL:-/bin/bash} -l';",
      'export const all = \'run "${files[@]}" ${HOME}\';',
      "export const chunk = '${rowIndex + 1}';",
      "export const child = 'console.log(`echo:${input.trim()}`)';",
      'export function other(rowIndex: number) {',
      '  return `${rowIndex} ${SHELL}`;',
      '}',
    ]),
  ).toEqual([]);
});

test('a placeholder that is looked for, or a key of a table of them, is text', async () => {
  expect(
    await found([
      "const port = '80';",
      "export const filled = template.replaceAll('${port}', port);",
      "export const table = { '${port}': port };",
      "export const same = template === '${port}';",
    ]),
  ).toEqual([]);
  expect(await found(["const port = '80';", "export const a = log('${port}');"])).toEqual(
    [2],
  );
});

test('a reason lets a placeholder stay, and an idle one is refused', async () => {
  expect(
    await found([
      "const port = '80';",
      '// not-a-template: the unit file expands it.',
      "export const unit = 'listen ${port}';",
      '// not-a-template: nothing is here any more.',
      'export const other = port;',
    ]),
  ).toEqual([4]);
});
