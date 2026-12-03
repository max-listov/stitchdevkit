import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { EpochCliError } from '../src/epochs/cli-error.ts';
import { initEpochTemplates } from '../src/epochs/init.ts';

const tempRoot = temporaryRoots();

async function stage() {
  const root = await tempRoot('epochs-init-');
  const templates = path.join(root, 'templates');
  const project = path.join(root, 'project');
  await mkdir(path.join(templates, 'docs/epochs'), { recursive: true });
  await mkdir(path.join(templates, 'scripts'), { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(path.join(templates, 'docs/epochs/README.md'), 'rules\n');
  await writeFile(path.join(templates, 'docs/epochs/_template-journal.md'), 'journal\n');
  await writeFile(path.join(templates, 'scripts/epoch-probe.ts'), 'probe\n');
  const lines: string[] = [];
  const init = (force: boolean) =>
    initEpochTemplates({
      projectRoot: project,
      templateRoot: templates,
      force,
      write: (line) => lines.push(line),
    });
  return { project, templates, lines, init };
}

describe('epoch init', () => {
  test('lays down every file of the template directory at the same relative path and says what it wrote', async () => {
    const { project, lines, init } = await stage();
    expect(await init(false)).toBe(0);
    expect(await readFile(path.join(project, 'docs/epochs/README.md'), 'utf8')).toBe(
      'rules\n',
    );
    expect(await readFile(path.join(project, 'scripts/epoch-probe.ts'), 'utf8')).toBe(
      'probe\n',
    );
    expect(lines.filter((line) => line.startsWith('wrote '))).toEqual([
      'wrote docs/epochs/README.md',
      'wrote docs/epochs/_template-journal.md',
      'wrote scripts/epoch-probe.ts',
    ]);
    /* A project that keeps only its declaration runs the epoch commands through devkit-release. */
    expect(lines.join('\n')).toContain('"epoch:status": "devkit-release epoch status"');
    expect(lines.join('\n')).not.toContain('epoch.ts');
  });

  test('a project with its own runner file is given the epoch commands of that runner', async () => {
    const { project, lines, init } = await stage();
    await mkdir(path.join(project, 'scripts/release'), { recursive: true });
    await writeFile(path.join(project, 'scripts/release/runner.ts'), '// runner\n');
    await init(false);
    expect(lines.join('\n')).toContain(
      '"epoch:status": "bun scripts/release/runner.ts epoch status"',
    );
    expect(lines.join('\n')).not.toContain('devkit-release');
  });

  test('prints the package.json scripts and leaves the project package.json as it is', async () => {
    const { project, lines, init } = await stage();
    const manifest = '{ "name": "mine", "scripts": { "test": "x" } }\n';
    await writeFile(path.join(project, 'package.json'), manifest);
    await init(true);
    expect(await readFile(path.join(project, 'package.json'), 'utf8')).toBe(manifest);
    expect(lines.join('\n')).toContain('your file stays yours');
  });

  test('never overwrites a file of the project without --force', async () => {
    const { project, templates, lines, init } = await stage();
    await mkdir(path.join(project, 'docs/epochs'), { recursive: true });
    await writeFile(path.join(project, 'docs/epochs/README.md'), 'mine\n');
    await init(false);
    expect(await readFile(path.join(project, 'docs/epochs/README.md'), 'utf8')).toBe(
      'mine\n',
    );
    expect(lines).toContain('kept docs/epochs/README.md (exists; --force replaces it)');
    expect(lines).toContain('wrote scripts/epoch-probe.ts');

    await writeFile(path.join(templates, 'docs/epochs/README.md'), 'rules v2\n');
    await init(true);
    expect(await readFile(path.join(project, 'docs/epochs/README.md'), 'utf8')).toBe(
      'rules v2\n',
    );
  });

  test('a missing or empty template directory is refused, not reported as success', async () => {
    const { project, templates } = await stage();
    const write = () => {};
    await expect(
      initEpochTemplates({
        projectRoot: project,
        templateRoot: path.join(templates, 'nope'),
        force: false,
        write,
      }),
    ).rejects.toBeInstanceOf(EpochCliError);
    await mkdir(path.join(project, 'empty'));
    await expect(
      initEpochTemplates({
        projectRoot: project,
        templateRoot: path.join(project, 'empty'),
        force: false,
        write,
      }),
    ).rejects.toThrow('holds no epoch templates');
  });
});
