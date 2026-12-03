import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';

const tempRoot = temporaryRoots();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function put(root: string, file: string, text: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), text);
}

const baseline = 'unchanged baseline';
const stage = {
  task: '2026-11-01-schema.md',
  allowed: ['packages/db/', 'package.json', '.gitignore'],
  forbidden: ['.env', 'ecosystem*.cjs'],
  local: ['.env.local', 'node_modules/'],
  required: ['packages/db/prisma/sales.prisma'],
  removed: ['board.ts'],
  moved: [{ from: 'lock.toml', to: 'packages/db/lock.toml', sameBytes: true }],
};

async function fixture(overrides: Partial<typeof stage> = {}, status = 'planned') {
  const root = await tempRoot('stage-scope-');
  const source = path.join(root, 'source');
  await put(
    root,
    `docs/backlog/${status}/2026-11-01-schema.md`,
    `---\ntitle: Schema\nstatus: ${status}\n---\n`,
  );
  await put(
    root,
    'manifest.json',
    JSON.stringify({
      files: [
        'src/protected.ts',
        'package.json',
        'board.ts',
        'lock.toml',
        'packages/db/old.ts',
      ].map((file) => ({ path: file, sha256: sha(baseline) })),
    }),
  );
  await put(
    root,
    'stage.json',
    JSON.stringify({
      schema: 'stage-scope/v1',
      source: 'source',
      manifest: 'manifest.json',
      stage: { ...stage, ...overrides },
    }),
  );
  await put(source, 'src/protected.ts', baseline);
  await put(source, 'package.json', 'authorized edit');
  await put(source, 'packages/db/lock.toml', baseline);
  await put(source, 'packages/db/prisma/sales.prisma', 'model A {}');
  await put(source, '.gitignore', '.env.local\n');
  await put(source, '.env.local', 'ignored=1');
  const git = await runProcess(['git', 'init', '-q'], source);
  expect(git.exitCode).toBe(0);
  return { root, source };
}

async function cli(root: string) {
  const lines: string[] = [];
  const code = await runSemanticCli(
    ['stage-scope', root, '--declaration', 'stage.json'],
    {
      cwd: root,
      packageRoot: root,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    },
  );
  return { code, text: lines.join('\n') };
}

describe('a tree inside its stage', () => {
  test('passes, with the removed starter file gone and an ignored .env.local present', async () => {
    const { root } = await fixture();
    const { code, text } = await cli(root);
    expect(text).toContain('inside the stage of 2026-11-01-schema.md');
    expect(code).toBe(0);
  });

  test('a new file under an allowed directory passes', async () => {
    const { root, source } = await fixture();
    await put(source, 'packages/db/added.ts', 'x');
    expect((await cli(root)).code).toBe(0);
  });
});

describe('a tree outside its stage', () => {
  test.each([
    [
      'a protected edit',
      'src/protected.ts',
      'edit',
      'src/protected.ts: changed outside the stage',
    ],
    [
      'a new file outside',
      'packages/ui/new.ts',
      'x',
      'packages/ui/new.ts: outside the stage',
    ],
    ['a .env', '.env', 'SECRET=1', '.env: forbidden path in the tree'],
    [
      'a nested .env',
      'packages/db/.env',
      'SECRET=1',
      'packages/db/.env: forbidden path in the tree',
    ],
    [
      'a glob',
      'ecosystem.prod.cjs',
      'x',
      'ecosystem.prod.cjs: forbidden path in the tree',
    ],
    [
      'a removed file',
      'board.ts',
      'x',
      'board.ts: removed by the stage and still present',
    ],
    ['a moved file back', 'lock.toml', 'x', 'lock.toml: moved and still present'],
    [
      'changed bytes of a move',
      'packages/db/lock.toml',
      'x',
      'packages/db/lock.toml: moved with its bytes changed',
    ],
  ])('%s is named by its path', async (_, file, text, finding) => {
    const { root, source } = await fixture();
    await put(source, file, text);
    const result = await cli(root);
    expect(result.text).toContain(finding);
    expect(result.code).toBe(1);
  });

  test('a protected file deleted and a required one missing are named', async () => {
    const { root, source } = await fixture();
    await rm(path.join(source, 'src/protected.ts'));
    await rm(path.join(source, 'packages/db/prisma/sales.prisma'));
    const { text } = await cli(root);
    expect(text).toContain('src/protected.ts: a protected file is missing');
    expect(text).toContain('packages/db/prisma/sales.prisma: required by the stage');
  });

  test('forbidden wins over allowed for a changed baseline file', async () => {
    const { root } = await fixture({ forbidden: ['package.json'] });
    expect((await cli(root)).text).toContain('package.json: forbidden path changed');
  });

  test('a stage whose task is closed or unknown is refused', async () => {
    expect((await cli((await fixture({}, 'done')).root)).text).toContain(
      "the stage's task is done",
    );
    expect((await cli((await fixture({ task: 'other.md' })).root)).text).toContain(
      'other.md: the stage names no task of this backlog',
    );
  });
  test('brackets are a directory name, not a character class', async () => {
    const { root, source } = await fixture({
      allowed: ['packages/db/', 'package.json', '.gitignore', 'app/[locale]/**'],
      forbidden: ['app/[locale]/admin/**'],
    });
    await put(source, 'app/[locale]/page.tsx', 'x');
    expect((await cli(root)).code).toBe(0);
    await put(source, 'app/e/page.tsx', 'x');
    await put(source, 'app/[locale]/admin/secret.tsx', 'x');
    const { text } = await cli(root);
    expect(text).toContain('app/e/page.tsx: outside the stage');
    expect(text).toContain('app/[locale]/admin/secret.tsx: forbidden path');
  });

  test('a nested repository outside the stage is named', async () => {
    const { root, source } = await fixture();
    await put(source, 'vendor/evil.ts', 'x');
    await runProcess(['git', 'init', '-q'], path.join(source, 'vendor'));
    expect((await cli(root)).text).toContain('vendor/: outside the stage');
  });

  test('editing .gitignore hides nothing, what the stage calls local stays local', async () => {
    const { root, source } = await fixture();
    await put(source, 'b/out.ts', 'x');
    await put(source, '.env', 'SECRET=1');
    await put(source, 'node_modules/x.js', 'x');
    await put(source, 'packages/ui/node_modules/y.js', 'x');
    await put(source, '.gitignore', 'b/\n.env\n.env.local\nnode_modules/\n');
    const { text } = await cli(root);
    expect(text).toContain('b/: outside the stage');
    expect(text).toContain('.env: forbidden path in the tree');
    expect(text).not.toContain('node_modules');
    expect(text).not.toContain('.env.local');
  });

  test('forbidden wins for a removed file too', async () => {
    const { root, source } = await fixture({
      forbidden: ['packages/db/lock.toml', 'package.json'],
    });
    await rm(path.join(source, 'package.json'));
    expect((await cli(root)).text).toContain('package.json: forbidden path removed');
  });

  test('a promise about a file the manifest does not hold is refused', async () => {
    const { root } = await fixture({
      removed: ['boardd.ts'],
      moved: [{ from: 'nope.toml', to: 'packages/db/lock.toml', sameBytes: false }],
    });
    const { text } = await cli(root);
    expect(text).toContain('boardd.ts: removed by the stage, not in the manifest');
    expect(text).toContain('nope.toml: moved by the stage, not in the manifest');
  });

  test('a move onto a forbidden path is named', async () => {
    const { root, source } = await fixture({
      moved: [{ from: 'lock.toml', to: '.env', sameBytes: false }],
    });
    await put(source, '.env', 'x');
    const result = await cli(root);
    expect(result.code).toBe(1);
    expect(result.text).toContain('.env: forbidden path in the tree');
    expect(result.text).toContain('.env: forbidden path cannot be a move target');
  });

  test('an untouched forbidden baseline file passes alongside an allowed move', async () => {
    const { root } = await fixture({
      forbidden: ['src/protected.ts', '.env', 'ecosystem*.cjs'],
    });
    const result = await cli(root);
    expect(result.code).toBe(0);
    expect(result.text).toContain('inside the stage of 2026-11-01-schema.md');
  });

  test('declaring a forbidden file in removed is rejected whether absent or still present', async () => {
    const { root, source } = await fixture({
      forbidden: ['board.ts'],
      removed: ['board.ts'],
    });
    const removedResult = await cli(root);
    expect(removedResult.code).toBe(1);
    expect(removedResult.text).toContain(
      'board.ts: forbidden path cannot be removed by the stage',
    );
    await put(source, 'board.ts', baseline);
    const presentResult = await cli(root);
    expect(presentResult.code).toBe(1);
    expect(presentResult.text).toContain(
      'board.ts: forbidden path cannot be removed by the stage',
    );
    expect(presentResult.text).toContain(
      'board.ts: removed by the stage and still present',
    );
  });

  test('declaring a forbidden move source is rejected whether moved away or still present', async () => {
    const { root, source } = await fixture({
      forbidden: ['lock.toml'],
    });
    const movedResult = await cli(root);
    expect(movedResult.code).toBe(1);
    expect(movedResult.text).toContain(
      'lock.toml: forbidden path cannot be moved by the stage',
    );
    await put(source, 'lock.toml', baseline);
    const presentResult = await cli(root);
    expect(presentResult.code).toBe(1);
    expect(presentResult.text).toContain(
      'lock.toml: forbidden path cannot be moved by the stage',
    );
    expect(presentResult.text).toContain('lock.toml: moved and still present');
  });

  test('declaring a forbidden move target is rejected even when missing or matching baseline', async () => {
    const missingTarget = await fixture({
      moved: [{ from: 'lock.toml', to: '.env', sameBytes: false }],
    });
    const missingResult = await cli(missingTarget.root);
    expect(missingResult.code).toBe(1);
    expect(missingResult.text).toContain('.env: forbidden path cannot be a move target');
    expect(missingResult.text).toContain('.env: moved here and missing');

    const baselineTarget = await fixture({
      forbidden: ['src/protected.ts'],
      moved: [{ from: 'lock.toml', to: 'src/protected.ts', sameBytes: true }],
    });
    const baselineResult = await cli(baselineTarget.root);
    expect(baselineResult.code).toBe(1);
    expect(baselineResult.text).toContain(
      'src/protected.ts: forbidden path cannot be a move target',
    );
  });

  test('a link in place of a protected file is a change, and a loop does not stop the check', async () => {
    const { root, source } = await fixture();
    await rm(path.join(source, 'src/protected.ts'));
    await put(source, 'packages/db/copy.ts', baseline);
    await symlink('../packages/db/copy.ts', path.join(source, 'src/protected.ts'));
    await symlink('loop', path.join(source, 'packages/db/loop'));
    const result = await cli(root);
    expect(result.text).toContain('src/protected.ts: changed outside the stage');
    expect(result.code).toBe(1);
  });

  test('an empty tree proves nothing', async () => {
    const { root, source } = await fixture({
      required: [],
      allowed: ['**'],
      removed: [],
    });
    for (const entry of await readdir(source))
      if (entry !== '.git') await rm(path.join(source, entry), { recursive: true });
    expect((await cli(root)).text).toContain('source: the tree holds no files');
  });

  test('a source that is not a work tree says so', async () => {
    const { root, source } = await fixture();
    await rm(path.join(source, '.git'), { recursive: true });
    const { code, text } = await cli(root);
    expect(text).toContain('source: not a git work tree');
    expect(code).toBe(1);
  });
});
