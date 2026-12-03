import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { inspectRuleLinks, quotedPath } from '../src/rule-links.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('rule-links-');
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents);
  }
  return root;
}

/*
 * A rule kept citing a section cut from its document for three weeks and nothing turned red. The
 * paths a declared rule file quotes under a declared root must exist; a template or a word in
 * backticks is not a path and is not checked.
 */
const RULES = `# Rules

Read \`docs/architecture/release.md\` before a release, and \`docs/architecture/cut.md\` for the rest.
The runner is \`scripts/release.ts:12\`; its section is \`docs/architecture/release.md#order\`.
Templates are not paths: \`docs/backlog/<stage>/*.md\`, \`src/{a,b}.ts\`, \`bun run gates\`, \`zod\`.
`;

test('a quoted path under a declared root that does not exist is a finding with its line', async () => {
  const root = await repository({
    'CLAUDE.md': RULES,
    'docs/architecture/release.md': '# Release\n',
    'scripts/release.ts': '',
  });
  expect(
    await inspectRuleLinks({
      root,
      declaration: { files: ['CLAUDE.md'], linkRoots: ['docs', 'scripts/'] },
    }),
  ).toEqual([
    {
      file: 'CLAUDE.md',
      line: 3,
      link: 'docs/architecture/cut.md',
      reason: 'rule-link-missing',
    },
  ]);
});

test('the place inside a file — a line, a range of lines, a column or an anchor — is not part of its path', () => {
  const roots = ['scripts'];
  for (const suffix of [':12', ':12-20', ':12:5', '#section'])
    expect(quotedPath(`scripts/release.ts${suffix}`, roots)).toBe('scripts/release.ts');
});

test('templates, commands, words and paths outside the roots are not read as links', () => {
  const roots = ['docs', 'scripts'];
  expect(quotedPath('docs/backlog/<stage>/*.md', roots)).toBeNull();
  expect(quotedPath('src/{a,b}.ts', roots)).toBeNull();
  expect(quotedPath('bun run gates', roots)).toBeNull();
  expect(quotedPath('zod', roots)).toBeNull();
  expect(quotedPath('documentation/x.md', roots)).toBeNull();
  expect(quotedPath('scripts/release.ts:12', roots)).toBe('scripts/release.ts');
  expect(quotedPath('docs/a.md#order', roots)).toBe('docs/a.md');
});

test('the command reads the declaration from the passport and refuses when there is none', async () => {
  const passport = (layout: unknown) =>
    `${JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'owner/fixture' }, ...(layout ? { layout } : {}) })}\n`;
  const declared = await repository({
    '.passport.json': passport({
      ruleFiles: { files: ['CLAUDE.md'], linkRoots: ['docs'] },
    }),
    'CLAUDE.md': RULES,
    'docs/architecture/release.md': '# Release\n',
  });
  const run = async (cwd: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSemanticCli(['rule-links'], {
      cwd,
      packageRoot: PACKAGE_ROOT,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const red = await run(declared);
  expect(red.code).toBe(1);
  expect(red.out).toContain(
    'CLAUDE.md:3 rule-link-missing: docs/architecture/cut.md does not exist',
  );
  const undeclared = await repository({ '.passport.json': passport(null) });
  const nothing = await run(undeclared);
  expect(nothing.code).toBe(2);
  expect(nothing.err).toContain('declares no layout.ruleFiles');
});

test('quoted paths inside fenced code blocks are ignored while paths outside fences keep exact line numbers', async () => {
  const root = await repository({
    'CLAUDE.md': [
      '# Rules',
      '',
      '~~~markdown',
      'Example: `docs/missing-tilde.md`',
      '~~~',
      '````markdown',
      '```',
      'Example: `docs/missing-nested.md`',
      '```',
      'Still fenced: `docs/missing-quad.md`',
      '````',
      'Real citation: `docs/missing-real.md` and `docs/present.md`.',
      '',
    ].join('\n'),
    'docs/present.md': '# Present\n',
  });
  expect(
    await inspectRuleLinks({
      root,
      declaration: { files: ['CLAUDE.md'], linkRoots: ['docs'] },
    }),
  ).toEqual([
    {
      file: 'CLAUDE.md',
      line: 12,
      link: 'docs/missing-real.md',
      reason: 'rule-link-missing',
    },
  ]);
});
