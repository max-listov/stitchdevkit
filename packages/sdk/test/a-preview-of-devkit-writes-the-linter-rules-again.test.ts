import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { runPackagePreviewCli } from '../src/package-preview-cli.ts';

/*
 * The linter rules that depend on the boundaries of a project are files of the project, written by
 * `devkit quality plugins`. Another DevKit in the project leaves them as they were, and then the
 * linter goes on with the rules of the version before while the policy is no longer active. So the
 * preview of DevKit has the installed command write them, in both directions. The DevKit here is a
 * package whose command writes its own version, installed for real by Bun, offline.
 */

const tempRoot = temporaryRoots();
const RULE = '.devkit/plugins/no-restricted.grit';

/** A command that writes its version as the rule, or refuses like a policy with a rule nobody judged. */
const COMMAND = (version: string, refuses: boolean) => `#!/usr/bin/env bun
import path from 'node:path';
const [area, verb, directory] = Bun.argv.slice(2);
if (area !== 'quality' || verb !== 'plugins' || directory === undefined) process.exit(2);
${refuses ? "console.error('1 rule is neither adopted nor deferred: new-rule'); process.exit(1);" : ''}
await Bun.write(path.join(directory, 'no-restricted.grit'), '${version}\\n');
`;

async function packed(version: string, refuses = false): Promise<string> {
  const tree = await tempRoot('preview-rules-package-');
  await writeFile(
    path.join(tree, 'package.json'),
    JSON.stringify({ name: 'stitchdevkit', version, bin: { devkit: './devkit.js' } }),
  );
  await writeFile(path.join(tree, 'devkit.js'), COMMAND(version, refuses));
  const made = await runProcess(['bun', 'pm', 'pack', '--quiet'], tree);
  expect(made.exitCode, made.stderr).toBe(0);
  const archive = (await readdir(tree)).find((entry) => entry.endsWith('.tgz'));
  return path.join(tree, archive ?? '');
}

/** A project on version 1.0.0, declared at its root or by one member, with the rule of that version. */
async function project(options: { member?: boolean; rules?: boolean } = {}) {
  const root = await tempRoot('preview-rules-project-');
  const dependency = { stitchdevkit: `file:${await packed('1.0.0')}` };
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'sample',
      private: true,
      ...(options.member
        ? { workspaces: ['packages/*'] }
        : { devDependencies: dependency }),
    }),
  );
  if (options.member) {
    await mkdir(path.join(root, 'packages/tools'), { recursive: true });
    await writeFile(
      path.join(root, 'packages/tools/package.json'),
      JSON.stringify({ name: '@sample/tools', devDependencies: dependency }),
    );
  }
  if (options.rules !== false) {
    await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });
    await writeFile(path.join(root, RULE), '1.0.0\n');
  }
  const installed = await runProcess(['bun', 'install', '--no-progress'], root);
  expect(installed.exitCode, installed.stderr).toBe(0);
  return root;
}

async function preview(...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runPackagePreviewCli(argv, { stdout: (line) => lines.push(line) });
  return { code, text: lines.join('\n') };
}

const rule = (root: string) => readFile(path.join(root, RULE), 'utf8');

describe('a preview of DevKit and the linter rules of the project', () => {
  test('the installed command writes them on the way in and on the way back', async () => {
    const root = await project();
    const archive = await packed('1.1.0');

    const planned = await preview('add', archive, root);
    expect(planned.code).toBe(0);
    expect(await rule(root)).toBe('1.0.0\n');

    const added = await preview('add', archive, root, '--confirm');
    expect(added.code).toBe(0);
    expect(added.text).toContain(`linter rules written again: ${RULE}`);
    expect(await rule(root)).toBe('1.1.0\n');

    const repeated = await preview('add', archive, root, '--confirm');
    expect(repeated.text).toContain('are those of this version');

    const retired = await preview('retire', 'stitchdevkit', root, '--confirm');
    expect(retired.code).toBe(0);
    expect(await rule(root)).toBe('1.0.0\n');
  }, 120_000);

  test('a DevKit that only a member declares writes them too', async () => {
    const root = await project({ member: true });
    const added = await preview('add', await packed('1.1.0'), root, '--confirm');
    expect(added.code).toBe(0);
    expect(await rule(root)).toBe('1.1.0\n');
  }, 120_000);

  test('a refusal leaves the package in place, says why and ends with 1', async () => {
    const root = await project();
    const added = await preview('add', await packed('1.1.0', true), root, '--confirm');
    expect(added.code).toBe(1);
    expect(added.text).toContain('✓ stitchdevkit 1.1.0 previewed');
    expect(added.text).toContain('the policy is not active');
    expect(added.text).toContain('new-rule');
    expect(added.text).toContain('devkit quality plugins');
    expect(await rule(root)).toBe('1.0.0\n');
    expect((await preview(root)).code).toBe(0);
  }, 120_000);

  test('a project without rules gets none', async () => {
    const root = await project({ rules: false });
    const added = await preview('add', await packed('1.1.0'), root, '--confirm');
    expect(added.code).toBe(0);
    expect(added.text).not.toContain('linter rules');
    expect(await readdir(path.join(root, '.devkit'))).toEqual(['previews']);
  }, 120_000);
});
