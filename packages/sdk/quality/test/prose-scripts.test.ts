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
  const root = await roots('prose-scripts-');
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

const LATIN = { proseScripts: ['Latin'] };

describe('a repository that declares the script of its prose', () => {
  test('is refused in a comment and in a document, each by file and line', async () => {
    const root = await repository(
      'public-source',
      {
        'src/note.ts': `export const two = 2;\n// ${WORD}\n`,
        'src/block.ts': `/**\n * ${WORD} ${WORD}\n */\nexport const three = 3; // ${WORD}\n`,
        'deploy/run.sh': `set -eu\n# ${WORD}\n`,
        'docs/guide.md': `# Guide\n\n${WORD}\n`,
      },
      LATIN,
    );
    const refused = await run(root, 'prose-scripts');
    expect(refused.code).toBe(1);
    expect(refused.err.split('\n').slice(0, -1)).toEqual([
      'deploy/run.sh:2',
      'docs/guide.md:3',
      'src/block.ts:2',
      'src/block.ts:4',
      'src/note.ts:2',
    ]);
    const checked = await run(root, 'check');
    expect(checked.code).toBe(1);
    expect(checked.out).toContain('→ prose scripts');
    expect(checked.err).toContain('prose scripts failed');
  });

  test('is not judged in data, and nobody declares it: a string, a sample, a dictionary, a name', async () => {
    const root = await repository(
      'public-source',
      {
        'src/labels.ts': `export const quit = '${WORD}';\nexport const url = 'https://a.b/${WORD}';\n`,
        'src/note.test.ts': `const page = \`\n# ${WORD}\n\`;\n`,
        'src/locales/ru.json': `{"title":"${WORD}"}\n`,
        'test/fixtures/journal.md': `# ${WORD}\n`,
        [`docs/${WORD}.md`]: 'English inside\n',
        /* A word that is the subject of an English sentence, and an example in a document. */
        'src/word.ts': `// The heading "${WORD}" closes the plan\nexport const four = 4;\n`,
        'docs/words.md': `Write \`${WORD}\`.\n\n\`\`\`\n${WORD}\n\`\`\`\n`,
        'docs/picture.bin': new Uint8Array([0, 0xd0, 0xa2, 0xd0, 0xb5]),
        'private/note.md': `${WORD}\n`,
      },
      LATIN,
    );
    expect(await run(root, 'prose-scripts')).toMatchObject({ code: 0, err: '' });
    expect((await run(root, 'check')).err).not.toContain('prose scripts');
  });

  test('names any script, several of them, and is refused one that does not exist', async () => {
    const files = {
      'src/note.ts': '// \u7f3a\u5c11 \u5b8c\u6210\nexport const two = 2;\n',
      'docs/guide.md': '# Guide in English\n',
    };
    const both = await repository('public-source', files, {
      proseScripts: ['Han', 'Latin'],
    });
    expect(await run(both, 'prose-scripts')).toMatchObject({ code: 0 });
    await writeFile(path.join(both, 'docs/guide.md'), `${WORD}\n`);
    expect((await run(both, 'prose-scripts')).err).toContain('docs/guide.md:1');
    const wrong = await repository('public-source', files, { proseScripts: ['Chinese'] });
    const refused = await run(wrong, 'prose-scripts');
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('Unicode name of a script');
  });

  test('is told to delete the retired list of exceptions', async () => {
    const root = await repository(
      'public-source',
      {},
      {
        englishText: { allow: [{ path: 'src', reason: 'words of another language' }] },
      },
    );
    const refused = await run(root, 'check');
    expect(refused.code).not.toBe(0);
    expect(`${refused.out}\n${refused.err}`).toContain('is retired: delete the key');
  });

  test('is asked of what is staged when a commit hook asks', async () => {
    const root = await repository(
      'public-source',
      { 'docs/guide.md': `${WORD}\n` },
      LATIN,
    );
    /* Nothing is staged, so there is nothing to refuse; the staged bytes count, not the file's. */
    expect(await run(root, 'prose-scripts', '--staged')).toMatchObject({ code: 0 });
    await requireProcess(['git', 'add', 'docs/guide.md'], root);
    await writeFile(path.join(root, 'docs/guide.md'), 'English now\n');
    const staged = await run(root, 'prose-scripts', '--staged', '--json');
    expect(staged.code).toBe(1);
    expect(JSON.parse(staged.out).findings).toEqual([{ file: 'docs/guide.md', line: 1 }]);
    expect(await run(root, 'prose-scripts')).toMatchObject({ code: 0 });
  });
});

test('a repository that declares nothing is never asked, whatever language it speaks', async () => {
  const files = {
    'docs/guide.md': `# ${WORD}\n\n${WORD} ${WORD}\n`,
    'src/note.ts': '// \u7f3a\u5c11 \u5b8c\u6210\nexport const two = 2;\n',
  };
  for (const root of [
    await repository('public-source', files),
    await repository('own-private', files),
    await repository(undefined, files),
  ]) {
    expect((await run(root, 'check')).out).not.toContain('→ prose scripts');
    expect(await run(root, 'prose-scripts')).toMatchObject({
      code: 0,
      out: expect.stringContaining('nothing is checked'),
    });
  }
});
