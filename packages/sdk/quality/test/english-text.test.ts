import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';

const roots = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const WORD = '\u0422\u0435\u043A\u0441\u0442';

async function repository(
  policy: 'public-source' | 'own-private' | undefined,
  files: Readonly<Record<string, string | Uint8Array>>,
  rules: Readonly<Record<string, unknown>> = {},
): Promise<string> {
  const root = await roots('english-text-');
  const all = {
    '.passport.json': JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'acme/sample',
        project: 'sample',
        ...(policy === undefined ? {} : { policy }),
      },
      rules: {
        biomeProfile: 'core',
        scan: { roots: ['src'] },
        ...rules,
      },
    }),
    'package.json': JSON.stringify({ name: 'sample', type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { noEmit: true },
      include: ['src'],
    }),
    'src/index.ts': 'export const one = 1;\n',
    '.gitignore': 'private/\n',
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await requireProcess(['git', 'init', '--quiet'], root);
  return root;
}

async function run(root: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(args, {
    cwd: root,
    packageRoot: PACKAGE_ROOT,
    environment: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the text of a public repository', () => {
  test('is refused in a comment, a document, a test and a file name, each by file and line', async () => {
    const root = await repository('public-source', {
      'src/note.ts': `export const two = 2;\n// ${WORD}\n`,
      'docs/guide.md': `# Guide\n\n${WORD}\n`,
      'src/note.test.ts': `const sample = '${WORD}';\n`,
      [`docs/${WORD}.md`]: 'English inside\n',
    });
    const refused = await run(root, 'english-text');
    expect(refused.code).toBe(1);
    for (const said of [
      'src/note.ts:2: U+0422',
      'docs/guide.md:3: U+0422',
      'src/note.test.ts:1: U+0422',
      `docs/${WORD}.md: its name holds U+0422`,
    ])
      expect(refused.err).toContain(said);
    const checked = await run(root, 'check');
    expect(checked.code).toBe(1);
    expect(checked.out).toContain('→ english text');
    expect(checked.err).toContain('english text failed');
  });

  test('passes with the letter as an escape, a binary, and what Git ignores', async () => {
    const root = await repository('public-source', {
      'src/note.ts': "export const sample = '\\u0422\\u0435';\n",
      'docs/picture.bin': new Uint8Array([0, 0xd0, 0xa2, 0xd0, 0xb5]),
      'private/note.md': `${WORD}\n`,
    });
    expect(await run(root, 'english-text')).toMatchObject({ code: 0 });
    expect((await run(root, 'check')).err).not.toContain('english text');
  });

  test('is allowed where the passport names a place and says why, and an empty place is reported', async () => {
    const allow = (place: string) => ({
      englishText: { allow: [{ path: place, reason: 'the catalog of translations' }] },
    });
    const files = { 'locales/ru.json': `{"title":"${WORD}"}\n` };
    const named = await repository('public-source', files, allow('locales'));
    expect(await run(named, 'english-text')).toMatchObject({ code: 0 });
    expect(await run(named, 'english-text', './locales/ru.json')).toMatchObject({
      code: 0,
    });
    expect((await run(named, 'check')).err).not.toContain('english text');
    /* `locales-old` is another place than `locales`. */
    await mkdir(path.join(named, 'locales-old'));
    await writeFile(path.join(named, 'locales-old/ru.json'), WORD);
    expect((await run(named, 'english-text')).err).toContain('locales-old/ru.json:1');
    const idle = await repository(
      'public-source',
      { 'docs/guide.md': 'English\n' },
      allow('docs'),
    );
    const refused = await run(idle, 'english-text');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('rules.englishText.allow names docs');
  });

  test('is asked of what is staged when a commit hook asks', async () => {
    const root = await repository('public-source', { 'docs/guide.md': `${WORD}\n` });
    /* Nothing is staged, so there is nothing to refuse; the staged bytes count, not the file's. */
    expect(await run(root, 'english-text', '--staged')).toMatchObject({ code: 0 });
    await requireProcess(['git', 'add', 'docs/guide.md'], root);
    await writeFile(path.join(root, 'docs/guide.md'), 'English now\n');
    const staged = await run(root, 'english-text', '--staged', '--json');
    expect(staged.code).toBe(1);
    expect(JSON.parse(staged.out).findings).toEqual([
      { file: 'docs/guide.md', line: 1, letter: 'U+0422' },
    ]);
    expect(await run(root, 'english-text')).toMatchObject({ code: 0 });
  });
});

test('a repository that is private, or defers the rule with a reason, is not asked', async () => {
  const files = { 'docs/guide.md': `${WORD}\n` };
  for (const root of [
    await repository('own-private', files),
    await repository(undefined, files),
    await repository('public-source', files, {
      deferred: { 'english-text': 'the site is written for readers of another language' },
    }),
  ])
    expect((await run(root, 'check')).out).not.toContain('→ english text');
});
