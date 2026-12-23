import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import type { PolicyDeclaration } from '../src/policy-declaration.ts';
import { materialisePolicy } from '../src/policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../src/policy-restricted-imports.ts';
import { evaluateQuality } from '../src/verdict.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

const CLEAN = 'async function safe() { return true; }\n';
const BLOCKING = 'async function run() { try { await work(); } catch {} }\n';

const DECLARATION: PolicyDeclaration = {
  biomeProfile: 'strict',
  deferred: {},
  boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
};

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

function passportText(rules: object): string {
  return `${JSON.stringify(
    { schemaVersion: 1, identity: { repositoryId: 'owner/fixture' }, rules },
    null,
    2,
  )}\n`;
}

async function fixture(
  rules: object = { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
): Promise<string> {
  const root = await tempRoot('devkit-quality-verdict-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), CLEAN);
  await writeFile(path.join(root, '.passport.json'), passportText(rules));
  await typecheckedBy(root, ['src/**/*.ts']);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'quality-test@example.invalid');
  git(root, 'config', 'user.name', 'Quality Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'fixture');
  return root;
}

/** Exactly what `devkit-quality plugins` writes for a declaration with a policy. */
async function materialise(root: string): Promise<string> {
  const directory = path.join(root, '.devkit', 'plugins');
  for (const [name, content] of materialisePolicy({
    declaration: DECLARATION,
    packageRoot: PACKAGE_ROOT,
  })) {
    await Bun.write(path.join(directory, name), content);
  }
  await Bun.write(
    path.join(directory, RESTRICTED_IMPORTS_FILE),
    renderRestrictedImports(DECLARATION),
  );
  await writeFile(
    path.join(root, 'biome.json'),
    `${JSON.stringify({ extends: [`./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`], plugins: ['./.devkit/plugins/no-raw-ui-primitives.grit'] }, null, 2)}\n`,
  );
  return directory;
}

async function cli(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the quality verdict is computed on the spot', () => {
  test('a clean tree passes and writes nothing', async () => {
    const root = await fixture();
    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toHaveLength(0);
    expect(verdict.scannedFiles).toBe(1);
    expect(await Bun.file(path.join(root, '.devkit/quality.json')).exists()).toBeFalse();
  });

  test('an edit needs no regeneration, and a blocking finding is named with its file and line', async () => {
    const root = await fixture();
    await evaluateQuality({ root });
    await writeFile(path.join(root, 'src/index.ts'), `${CLEAN}${BLOCKING}`);

    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toHaveLength(1);
    expect(verdict.blockingFindings[0]).toMatchObject({ file: 'src/index.ts', line: 2 });

    const run = await cli(['check'], root);
    expect(run.code).toBe(1);
    expect(run.err).toContain('src/index.ts:2');

    await writeFile(path.join(root, 'src/index.ts'), CLEAN);
    expect((await cli(['check'], root)).code).toBe(0);
  });

  test('review-only findings are printed and do not block', async () => {
    const root = await fixture();
    await writeFile(
      path.join(root, 'src/index.ts'),
      "function rows(counts: Record<'a' | 'b', number> = {}) { return counts; }\nrows();\n",
    );
    const run = await cli(['check'], root);
    expect(run.code).toBe(0);
    expect(run.err).toContain('findings for review');
    expect(run.out).toContain('no blocking findings');
  });

  test('a repository that does not declare what to scan is told the line to write', async () => {
    const root = await fixture({});
    await expect(evaluateQuality({ root })).rejects.toThrow(
      'rules": { "scan": { "roots": ["src"] } }',
    );
    const run = await cli(['check'], root);
    expect(run.code).toBe(1);
    expect(run.err).toContain('does not declare what to scan');
  });

  test('the retired report arguments are refused with the way out', async () => {
    const root = await fixture();
    for (const argv of [
      ['check', '--report', '.devkit/quality.json'],
      ['check', '--receipt', '.devkit/dependencies.json'],
    ]) {
      const run = await cli(argv, root);
      expect(run.code).toBe(2);
      expect(run.err).toContain('retired');
    }
    expect((await cli(['update', 'src'], root)).code).toBe(2);
  });
});

/**
 * The rules a project parametrises by its boundaries are a copy on disk, written by a separate
 * command, so a suite upgrade moves one and leaves the other. The verdict looks at the copy.
 */
describe('a verdict is about the policy the linter runs', () => {
  const policy = { biomeProfile: 'strict', scan: { roots: ['src'] } };

  test('refuses to grade a policy that was never materialised, naming the command', async () => {
    const root = await fixture(policy);
    await expect(evaluateQuality({ root })).rejects.toThrow(
      'Run: devkit-quality plugins .devkit/plugins',
    );
  });

  test('refuses a copy from another suite, and passes once it is regenerated', async () => {
    const root = await fixture(policy);
    const directory = await materialise(root);
    expect((await evaluateQuality({ root })).blockingFindings).toHaveLength(0);

    await Bun.write(
      path.join(directory, 'no-raw-ui-primitives.grit'),
      'language js\n`previous suite` => `.`\n',
    );
    const refused = evaluateQuality({ root });
    await expect(refused).rejects.toThrow('no-raw-ui-primitives.grit');
    await expect(refused).rejects.toThrow('Run: devkit-quality plugins');

    await materialise(root);
    await evaluateQuality({ root });
  });

  test('a copy of a rule the package provides is a leftover and is refused', async () => {
    const root = await fixture(policy);
    const directory = await materialise(root);
    await Bun.write(
      path.join(directory, 'no-sparkles.grit'),
      'language js\n`x` => `y`\n',
    );
    await expect(evaluateQuality({ root })).rejects.toThrow('no-sparkles.grit');
  });

  test('a repository declaring only its scan has no policy to grade', async () => {
    const root = await fixture();
    expect((await evaluateQuality({ root })).deferredRules).toEqual([]);
  });

  test('deferrals are part of the verdict, so a green one says what it excluded', async () => {
    const root = await fixture({
      ...policy,
      deferred: { 'no-sparkles.grit': 'icon audit is a separate task' },
    });
    const directory = await materialise(root);
    expect(directory).toContain('.devkit/plugins');
    const verdict = await evaluateQuality({ root });
    expect(verdict.deferredRules).toEqual(['no-sparkles.grit']);
  });

  test('a repository still carrying a superseded name is refused, not filed as empty', async () => {
    const root = await fixture();
    await Bun.write(path.join(root, 'quality.config.json'), '{}\n');
    await expect(evaluateQuality({ root })).rejects.toThrow(/states itself twice/);
  });

  test('a version this package does not read is refused the same way', async () => {
    const root = await fixture();
    await Bun.write(
      path.join(root, '.passport.json'),
      `${JSON.stringify({ schemaVersion: 2, identity: { repositoryId: 'owner/fixture' } })}\n`,
    );
    await expect(evaluateQuality({ root })).rejects.toThrow(
      /schemaVersion this package does not read/,
    );
  });
});
