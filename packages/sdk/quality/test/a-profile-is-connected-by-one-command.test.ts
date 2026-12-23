import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import {
  isParametrised,
  PARAMETRISED_RULES,
  templateNames,
} from '../src/policy-plugins.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const WORKSPACE = path.resolve(devkitPackageRoot, '../..');

/** A repository with DevKit and Biome installed the way a package manager links them. */
async function repository(input: {
  rules?: object;
  biome?: string;
  installBiome?: boolean;
}): Promise<string> {
  const root = await tempRoot('devkit-connect-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
  if (input.installBiome !== false)
    await symlink(
      path.join(WORKSPACE, 'node_modules/.bin/biome'),
      path.join(root, 'node_modules/.bin/biome'),
    );
  await writeFile(path.join(root, 'src/index.ts'), 'export const one = 1;\n');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'acme/sample' },
        rules: { scan: { roots: ['src'] }, ...input.rules },
      },
      null,
      2,
    )}\n`,
  );
  if (input.biome !== undefined)
    await writeFile(path.join(root, 'biome.json'), input.biome);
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

const text = (root: string, file: string) => readFile(path.join(root, file), 'utf8');

describe('devkit quality connect', () => {
  test('takes a repository without a profile to an active one, and the linter runs its rules', async () => {
    const root = await repository({});
    expect((await run(root, 'policy')).code).toBe(1);
    const connected = await run(root, 'connect');
    expect(connected.err).toBe('');
    expect(connected.code).toBe(0);
    expect(connected.out).toContain('✅ policy active in biome.json');
    expect(await text(root, '.passport.json')).toContain('"biomeProfile": "strict"');

    const lint = () =>
      runProcess([path.join(root, 'node_modules/.bin/biome'), 'check'], root);
    const clean = await lint();
    expect(clean.exitCode, clean.stderr).toBe(0);
    await writeFile(
      path.join(root, 'src/index.ts'),
      'export const one = value as string;\n',
    );
    const refused = await lint();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('Fix the source type');
  });

  test('keeps what the project wrote, and a second run changes no byte', async () => {
    const root = await repository({
      biome: `{
  // the reason for the width
  "formatter": { "lineWidth": 77 },
  "extends": ["stitchdevkit/quality/biome-tailwind"],
  "files": { "includes": ["src/**"] },
  "plugins": [
    "./tools/own-rule.grit",
    { "path": "./copies/no-sparkles.grit", "includes": ["**", "!**/*.test.ts"] }
  ],
  "overrides": [{ "includes": ["src/env.ts"], "linter": { "enabled": false } }]
}
`,
    });
    await mkdir(path.join(root, 'tools'));
    await writeFile(
      path.join(root, 'tools/own-rule.grit'),
      'engine biome(1.0)\nlanguage js\n\n`neverWritten()`\n',
    );
    const first = await run(root, 'connect');
    expect(first.err).toBe('');
    expect(first.code).toBe(0);
    const written = await text(root, 'biome.json');
    expect(written).toContain('// the reason for the width');
    expect(written).toContain('"lineWidth": 77');
    expect(written).toContain('stitchdevkit/quality/biome-tailwind');
    expect(written).toContain('./tools/own-rule.grit');
    expect(written).toContain('src/env.ts');
    /* A copy of a rule the package ships now names the package, with the scope the project gave it. */
    expect(written).not.toContain('./copies/');
    /* The project's own rule is the project's: its directory is not one the rules are written into. */
    expect(await text(root, 'tools/own-rule.grit')).toContain('neverWritten');
    expect(written).toContain('./.devkit/plugins/restricted-imports.json');
    expect(written).toContain('!**/*.test.ts');

    const passport = await text(root, '.passport.json');
    const second = await run(root, 'connect');
    expect(second.code).toBe(0);
    expect(second.out).toContain('already names stitchdevkit/quality/biome');
    expect(await text(root, 'biome.json')).toBe(written);
    expect(await text(root, '.passport.json')).toBe(passport);
  });

  test('the rules written into a project are the templates with a boundary in them', () => {
    expect(
      templateNames(PACKAGE_ROOT).filter((name) =>
        isParametrised(readFileSync(path.join(PACKAGE_ROOT, 'plugins', name), 'utf8')),
      ),
    ).toEqual([...PARAMETRISED_RULES]);
  });

  test('adds a rule the configuration lacks, and moves between the profiles', async () => {
    const root = await repository({});
    expect((await run(root, 'connect', 'core')).code).toBe(0);
    const full = await text(root, 'biome.json');
    expect(full).toContain('"stitchdevkit/quality/biome-core"');
    /* What an update that ships a new rule leaves behind: a list without it. */
    await writeFile(
      path.join(root, 'biome.json'),
      full.replace(/\s*"[^"]*no-sparkles\.grit",/, ''),
    );
    expect((await run(root, 'policy')).err).toContain('no-sparkles.grit');
    const again = await run(root, 'connect');
    expect(again.code).toBe(0);
    expect(again.out).toContain('added to biome.json: no-sparkles.grit');

    expect((await run(root, 'connect', 'strict')).code).toBe(0);
    const strict = await text(root, 'biome.json');
    expect(strict).toContain('"stitchdevkit/quality/biome"');
    expect(strict).not.toContain('biome-core');
    expect(await text(root, '.passport.json')).toContain('"biomeProfile": "strict"');
  });

  test('leaves a deferred rule out and refuses what it cannot connect, writing nothing', async () => {
    const deferred = await repository({
      rules: { biomeProfile: 'strict', deferred: { 'no-sparkles.grit': 'our mark' } },
      installBiome: false,
    });
    const connected = await run(deferred, 'connect');
    expect(connected.code).toBe(0);
    expect(connected.out).toContain('@biomejs/biome is not installed here');
    expect(await text(deferred, 'biome.json')).not.toContain('no-sparkles');

    const declined = await repository({ rules: { noBiomeProfile: 'generated code' } });
    expect(await run(declined, 'connect')).toMatchObject({
      code: 1,
      err: expect.stringContaining('generated code'),
    });
    const broken = await repository({ biome: '{ "extends": [' });
    const passport = await text(broken, '.passport.json');
    expect(await run(broken, 'connect')).toMatchObject({
      code: 1,
      err: expect.stringContaining('not a JSON object'),
    });
    expect(await text(broken, '.passport.json')).toBe(passport);
    expect((await run(broken, 'connect', 'loose')).code).toBe(2);
    await rm(path.join(broken, '.passport.json'));
    expect(await run(broken, 'connect')).toMatchObject({
      code: 1,
      err: expect.stringContaining('.passport.json is not in'),
    });
  });
});
