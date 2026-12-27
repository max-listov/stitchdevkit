import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { DEVKIT_PRIVATE_NAMES_ENV, inspectOwnerLeaks } from '../src/owner-leaks.ts';
import {
  compilePrivateNamesMatcher,
  findOwnerHomePathInLine,
  parsePrivateNamesFile,
} from '../src/owner-leaks-patterns.ts';
import { parsePassport } from '../src/passport.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const WORKSPACE = path.resolve(devkitPackageRoot, '../..');

function macHome(login: string, tail: string): string {
  return ['/', 'Users', '/', login, '/', tail].join('');
}

function linuxHome(login: string, tail: string): string {
  return ['/', 'home', '/', login, '/', tail].join('');
}

function winHome(login: string, tail: string): string {
  return ['C:', '\\', 'Users', '\\', login, '\\', tail].join('');
}

const EXEMPT_TAG = ['// ', 'owner-home-path:'].join('');

async function runCli(
  argv: string[],
  cwd: string,
  environment: Readonly<Record<string, string | undefined>> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    environment,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function createMinimalProject(
  files: Record<string, string>,
  passportOverrides: Record<string, unknown> = {},
): Promise<string> {
  const root = await tempRoot('owner-leaks-');
  const passport = {
    schemaVersion: 1,
    identity: {
      repositoryId: 'acme/sample-app',
      project: 'sample-app',
    },
    rules: {
      noBiomeProfile: 'a fixture',
      scan: { roots: ['src'] },
    },
    ...passportOverrides,
  };
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(passport, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'sample-app', type: 'module' }, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, 'tsconfig.json'),
    `${JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src'] }, null, 2)}\n`,
  );
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

describe('owner-home-path structural detector', () => {
  test('flags real macOS, Windows, file:// and Linux home paths', () => {
    expect(
      findOwnerHomePathInLine(`const p = "${macHome('jdoe', 'repo/app.ts')}";`),
    ).toBe(macHome('jdoe', 'repo/app.ts'));
    expect(findOwnerHomePathInLine(`const p = "${winHome('jdoe', 'Documents')}";`)).toBe(
      winHome('jdoe', 'Documents'),
    );
    expect(
      findOwnerHomePathInLine(
        `const escaped = "C:\\\\Users\\\\jdoe\\\\projects\\\\app";`,
      ),
    ).toBe('C:\\\\Users\\\\jdoe\\\\projects\\\\app');
    expect(
      findOwnerHomePathInLine(`url = "file://${linuxHome('jdoe', 'custom/path')}"`),
    ).toBe(linuxHome('jdoe', 'custom/path'));
    expect(
      findOwnerHomePathInLine(`key = "${linuxHome('jdoe', '.ssh/id_ed25519')}"`),
    ).toBe(linuxHome('jdoe', '.ssh/id_ed25519'));
    expect(findOwnerHomePathInLine(`dir = "${linuxHome('jdoe', 'projects/app')}"`)).toBe(
      linuxHome('jdoe', 'projects/app'),
    );
  });

  test('allows synthetic placeholder names, HTTP(S) URL pathnames and web/API routes', () => {
    expect(
      findOwnerHomePathInLine(`const p = "${macHome('tester', 'repo/app.ts')}";`),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(`const p = "${macHome('example-user', 'Library/Logs')}";`),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(`const p = "${linuxHome('runner', 'work/repo')}";`),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(`const p = "${linuxHome('alice', '.config/app')}";`),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(`route("${linuxHome('devices', 'list')}")`),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(`route("${linuxHome('dashboard', 'overview')}")`),
    ).toBeNull();
    expect(findOwnerHomePathInLine(`route("${linuxHome('orders', '123')}")`)).toBeNull();
    expect(
      findOwnerHomePathInLine(
        `const link = "https://example.invalid${macHome('jdoe', 'profile')}";`,
      ),
    ).toBeNull();
    expect(
      findOwnerHomePathInLine(
        `const link = "https://example.invalid${linuxHome('jdoe', 'projects')}";`,
      ),
    ).toBeNull();
  });
});

describe('private-names external dictionary parser and matcher', () => {
  test('parses comments, whole words and prefix:<literal>, and rejects empty prefix:', () => {
    const parsed = parsePrivateNamesFile(
      [
        '# comment line',
        '',
        'HomeTV',
        '  prefix:198.51.100.  ',
        'prefix:studio-box',
        'HomeTV',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      words: ['HomeTV'],
      prefixes: ['198.51.100.', 'studio-box'],
    });
    expect(() => parsePrivateNamesFile('prefix:   \n')).toThrow(
      'owner-leaks-invalid-private-names',
    );
  });

  test('matches whole words with Unicode boundaries and prefix: substrings inside URLs/paths', () => {
    const match = compilePrivateNamesMatcher(
      parsePrivateNamesFile(
        ['HomeTV', 'prefix:198.51.100.', 'prefix:studio-box'].join('\n'),
      ),
    );
    expect(match('display: hometv in living room')).toBe('hometv');
    expect(match('const id = "myhometv2";')).toBeNull();
    expect(match('const id = "super_hometv";')).toBeNull();
    expect(match('const endpoint = "http://198.51.100.42:8080/api";')).toBe(
      '198.51.100.',
    );
    expect(match('const endpoint = "http://192.0.2.10:8080/api";')).toBeNull();
    expect(match('host = "studio-box-m2.local"')).toBe('studio-box');
  });
});

describe('inspectOwnerLeaks and CLI integration', () => {
  test('inspectOwnerLeaks catches leaks, honors documented exemptions, refuses idle exemptions and skips binaries', async () => {
    const root = await tempRoot('owner-leaks-inspect-');
    const dictDir = await tempRoot('owner-leaks-dict-');
    const dictPath = path.join(dictDir, 'private-names.txt');
    await writeFile(
      dictPath,
      ['# Private dictionary outside repo', 'LivingRoomTV', 'prefix:198.51.100.'].join(
        '\n',
      ),
    );

    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src/clean.ts'),
      `export const api = '${linuxHome('devices', 'list')}';\nexport const demo = '${macHome('tester', 'demo')}';\n`,
    );
    await writeFile(
      path.join(root, 'src/leaks.ts'),
      [
        `export const badMac = '${macHome('jdoe', 'secret')}';`,
        `export const badSubnet = 'http://198.51.100.7/status';`,
        `export const badWord = 'Paired with LivingRoomTV';`,
        `export const allowed = '${macHome('jdoe', 'fixture')}'; ${EXEMPT_TAG} synthetic test case`,
        `${EXEMPT_TAG} leftover unused marker`,
        'export const fine = 1;',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'src/binary.dat'),
      Buffer.concat([Buffer.from(macHome('jdoe', 'bin')), Buffer.from([0, 1, 2])]),
    );

    const report = await inspectOwnerLeaks({
      root,
      privateNamesFile: dictPath,
    });
    expect(report.status).toBe('violations');
    expect(report.checkedFiles).toBe(2);
    expect(report.privatePatternCount).toBe(2);
    expect(report.findings).toEqual([
      {
        file: 'src/leaks.ts',
        line: 1,
        kind: 'owner-home-path',
        match: macHome('jdoe', 'secret'),
      },
      {
        file: 'src/leaks.ts',
        line: 2,
        kind: 'private-name',
        match: '198.51.100.',
      },
      {
        file: 'src/leaks.ts',
        line: 3,
        kind: 'private-name',
        match: 'LivingRoomTV',
      },
      {
        file: 'src/leaks.ts',
        line: 5,
        kind: 'owner-home-path',
        match: 'idle owner-home-path: exemption',
      },
    ]);
  });

  test('owner-leaks CLI supports explicit paths, --json without dictionary disclosure, --help and fail-closed missing dictionary', async () => {
    const root = await tempRoot('owner-leaks-cli-');
    const dictDir = await tempRoot('owner-leaks-cli-dict-');
    const dictPath = path.join(dictDir, 'private-names.txt');
    await writeFile(dictPath, 'UltraSecretDevice\nprefix:198.51.100.\n');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src/clean.ts'),
      `export const route = '${linuxHome('devices', 'list')}';\n`,
    );
    await writeFile(
      path.join(root, 'src/bad.ts'),
      `export const url = 'http://198.51.100.5';\n`,
    );

    const help = await runCli(['owner-leaks', '--help'], root);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: devkit quality owner-leaks');
    expect(help.out).toContain(DEVKIT_PRIVATE_NAMES_ENV);

    const cleanJson = await runCli(
      ['owner-leaks', '--private-names', dictPath, '--json', 'src/clean.ts'],
      root,
    );
    expect(cleanJson.code).toBe(0);
    expect(cleanJson.out).not.toContain('UltraSecretDevice');
    expect(cleanJson.out).not.toContain('198.51.100.');
    expect(cleanJson.err).toBe('');
    const parsed = JSON.parse(cleanJson.out);
    expect(parsed).toMatchObject({
      schema: 'owner-leaks/v1',
      status: 'clean',
      checkedFiles: 1,
      ownerHomePathEnabled: true,
      privatePatternCount: 2,
      findings: [],
    });

    const badEnv = await runCli(['owner-leaks', 'src/bad.ts'], root, {
      [DEVKIT_PRIVATE_NAMES_ENV]: dictPath,
    });
    expect(badEnv.code).toBe(1);
    expect(badEnv.err).toContain('src/bad.ts:1: private-name (198.51.100.)');

    const missingDict = await runCli(
      ['owner-leaks', '--private-names', path.join(dictDir, 'does-not-exist.txt')],
      root,
    );
    expect(missingDict.code).toBe(2);
    expect(missingDict.err).toContain('private-names-file-missing');
  });

  test('quality check runs owner-home-path by default for product repos, supports DEVKIT_PRIVATE_NAMES and --private-names, and respects own-private and deferral', async () => {
    const dictDir = await tempRoot('owner-leaks-check-dict-');
    const dictPath = path.join(dictDir, 'private-names.txt');
    await writeFile(dictPath, 'PrivateDeviceToken\nprefix:198.51.100.\n');

    const leakProject = await createMinimalProject({
      'src/app.ts': `export const home = '${macHome('jdoe', 'repo')}';\n`,
    });
    const blocked = await runCli(['check'], leakProject);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('→ owner leaks');
    expect(blocked.err).toContain('src/app.ts:1  owner-home-path');

    const deferredProject = await createMinimalProject(
      {
        'src/app.ts': `export const home = '${macHome('jdoe', 'repo')}';\n`,
      },
      {
        rules: {
          biomeProfile: 'core',
          scan: { roots: ['src'] },
          deferred: {
            'owner-home-path': 'temporary migration waiver',
          },
        },
      },
    );
    const deferredRun = await runCli(['check'], deferredProject);
    expect(deferredRun.out).not.toContain('→ owner leaks');

    const privateRepo = await createMinimalProject(
      {
        'src/app.ts': `export const home = '${macHome('jdoe', 'repo')}';\nexport const host = 'http://198.51.100.9';\n`,
      },
      {
        identity: {
          repositoryId: 'acme/sample-app-dev',
          project: 'sample-app',
          policy: 'own-private',
        },
      },
    );
    const privateDefault = await runCli(['check'], privateRepo);
    expect(privateDefault.out).not.toContain('→ owner leaks');

    const privateWithDict = await runCli(
      ['check', '--private-names', dictPath],
      privateRepo,
    );
    expect(privateWithDict.code).toBe(1);
    expect(privateWithDict.out).toContain('→ owner leaks');
    expect(privateWithDict.err).toContain('private-name (198.51.100.)');
    expect(privateWithDict.err).not.toContain('owner-home-path');

    const cleanProduct = await createMinimalProject({
      'src/app.ts': `export const route = '${linuxHome('devices', 'list')}';\nexport const url = 'http://198.51.100.2';\n`,
    });
    const envBlocked = await runCli(['check'], cleanProduct, {
      [DEVKIT_PRIVATE_NAMES_ENV]: dictPath,
    });
    expect(envBlocked.code).toBe(1);
    expect(envBlocked.err).toContain('src/app.ts:2  private-name (198.51.100.)');

    const missingInCheck = await runCli(
      ['check', '--private-names', path.join(dictDir, 'missing.txt')],
      cleanProduct,
    );
    expect(missingInCheck.code).toBe(1);
    expect(missingInCheck.err).toContain('private-names-file-missing');
  });

  test('parses allow:<path-or-glob> directives and refuses unsafe repository-wide allow patterns', () => {
    const parsed = parsePrivateNamesFile(
      [
        '# Private dictionary',
        'SecretCodename',
        'prefix:home-lan-',
        'allow:.passport.json',
        'allow:packages/*/package.json',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      words: ['SecretCodename'],
      prefixes: ['home-lan-'],
      allowPaths: ['.passport.json', 'packages/*/package.json'],
    });
    for (const invalid of [
      'allow:',
      'allow:   ',
      'allow:/etc/passwd',
      'allow:../outside.ts',
      'allow:*',
      'allow:**',
      'allow:**/*',
    ]) {
      expect(() => parsePrivateNamesFile(`${invalid}\n`)).toThrow(
        'owner-leaks-invalid-private-names',
      );
    }
  });

  test('auto-discovers and merges machine-level and paired -dev dictionaries, honors metadata/allow exemptions, reports clean CI explicitly, and blocks leaks until cleaned', async () => {
    const workspaceGroup = await tempRoot('owner-leaks-pair-');
    const productRoot = path.join(workspaceGroup, 'client-app');
    const devRoot = path.join(workspaceGroup, 'client-app-dev');
    const xdgHome = await tempRoot('owner-leaks-xdg-');
    const machineDict = path.join(xdgHome, 'devkit', 'private-names.txt');

    await mkdir(path.join(productRoot, 'src/prompts'), { recursive: true });
    await mkdir(path.join(productRoot, 'docs'), { recursive: true });
    await mkdir(path.join(productRoot, 'node_modules/.bin'), { recursive: true });
    await symlink(
      path.join(WORKSPACE, 'node_modules/.bin/tsc'),
      path.join(productRoot, 'node_modules/.bin/tsc'),
    );
    await symlink(
      path.join(WORKSPACE, 'node_modules/typescript'),
      path.join(productRoot, 'node_modules/typescript'),
    );
    await mkdir(path.join(devRoot, '.devkit'), { recursive: true });
    await mkdir(path.dirname(machineDict), { recursive: true });

    // Public/client passport refuses rules.privateNames directly inside the client repo.
    expect(() =>
      parsePassport({
        text: JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'jdoe-org/client-app', project: 'client-app' },
          rules: { privateNames: 'private-names.txt' },
        }),
        root: productRoot,
      }),
    ).toThrow(/own-private/);

    await writeFile(
      path.join(productRoot, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'jdoe-org/client-app',
            project: 'client-app',
          },
          rules: {
            noBiomeProfile: 'a fixture',
            scan: { roots: ['src'] },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(productRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'client-app',
          type: 'module',
          exports: { '.': './src/index.ts' },
          repository: 'https://github.com/jdoe-org/client-app',
          description: 'Neutral product description',
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(productRoot, 'tsconfig.json'),
      `${JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src'] }, null, 2)}\n`,
    );
    await writeFile(
      path.join(productRoot, 'src/index.ts'),
      'import { prompt } from "./prompts/decide.ts";\nexport const greeting = `${prompt}`;\n',
    );
    await writeFile(
      path.join(productRoot, 'src/prompts/decide.ts'),
      'export const prompt = "Choose the target TV device in the living room.";\n',
    );
    await writeFile(
      path.join(productRoot, 'docs/notes.md'),
      '# Notes\n\nAll examples use neutral synthetic fixtures.\n',
    );

    // Paired own-private workspace passport (no dictionary file yet).
    await writeFile(
      path.join(devRoot, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'jdoe-org/client-app-dev',
            project: 'client-app',
            policy: 'own-private',
          },
          source: {
            repositoryId: 'jdoe-org/client-app',
            policy: 'client-source',
            documentationRoot: 'docs',
          },
        },
        null,
        2,
      )}\n`,
    );

    // 1. Clean CI machine (no machine config, no paired dictionary): passes explicitly without silent disguise.
    const cleanCi = await runCli(['check'], productRoot, {});
    expect(cleanCi.code, `${cleanCi.out}\n${cleanCi.err}`).toBe(0);
    expect(cleanCi.out).toContain('private-name dictionary not present on this machine');

    // 2. Machine-level dictionary + paired -dev default (.devkit/private-names.txt) auto-discovered & merged.
    await writeFile(
      machineDict,
      [
        '# Owner personal terms',
        'jdoe-org',
        'LivingRoomAppleTV',
        'prefix:studio-box',
      ].join('\n'),
    );
    await writeFile(
      path.join(devRoot, '.devkit/private-names.txt'),
      ['# Project private terms', 'SecretClientProject', 'allow:docs/exempt.md'].join(
        '\n',
      ),
    );
    // Allowed file under allow:docs/exempt.md may mention a private term without tripping private-name.
    await writeFile(
      path.join(productRoot, 'docs/exempt.md'),
      '# Exempt\n\nReference to SecretClientProject.\n',
    );

    // Clean run succeeds despite jdoe-org appearing in .passport.json repositoryId and package.json repository URL.
    const cleanMerged = await runCli(['check'], productRoot, {
      XDG_CONFIG_HOME: xdgHome,
    });
    expect(cleanMerged.code, `${cleanMerged.out}\n${cleanMerged.err}`).toBe(0);
    expect(cleanMerged.out).toContain(
      '4 private pattern(s) from machine config + paired workspace',
    );
    expect(cleanMerged.out).not.toContain('LivingRoomAppleTV');
    expect(cleanMerged.out).not.toContain('SecretClientProject');
    expect(cleanMerged.out).not.toContain(machineDict);

    // 3. Inject personal device (machine dict), private project (paired dict) and leak in package.json description -> fails with path, line and synthetic replacement rule.
    await writeFile(
      path.join(productRoot, 'src/prompts/decide.ts'),
      [
        'export const prompt = "Target LivingRoomAppleTV";',
        'export const note = "synced with SecretClientProject";',
      ].join('\n'),
    );
    await writeFile(
      path.join(productRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'client-app',
          type: 'module',
          exports: { '.': './src/index.ts' },
          repository: 'https://github.com/jdoe-org/client-app',
          description: 'Internal tool for jdoe-org hardware',
        },
        null,
        2,
      )}\n`,
    );

    const leaked = await runCli(['check'], productRoot, {
      XDG_CONFIG_HOME: xdgHome,
    });
    expect(leaked.code).toBe(1);
    expect(leaked.err).toContain(
      'src/prompts/decide.ts:1  private-name (LivingRoomAppleTV)',
    );
    expect(leaked.err).toContain(
      'src/prompts/decide.ts:2  private-name (SecretClientProject)',
    );
    expect(leaked.err).toContain('package.json:8  private-name (jdoe-org)');
    expect(leaked.err).toContain('replace with neutral synthetic placeholder data');

    // 4. Clean the leaks -> devkit quality check returns green.
    await writeFile(
      path.join(productRoot, 'src/prompts/decide.ts'),
      'export const prompt = "Target BedroomTV";\n',
    );
    await writeFile(
      path.join(productRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'client-app',
          type: 'module',
          exports: { '.': './src/index.ts' },
          repository: 'https://github.com/jdoe-org/client-app',
          description: 'Neutral product description',
        },
        null,
        2,
      )}\n`,
    );
    const cleaned = await runCli(['check'], productRoot, {
      XDG_CONFIG_HOME: xdgHome,
    });
    expect(cleaned.code, `${cleaned.out}\n${cleaned.err}`).toBe(0);
    expect(cleaned.out).toContain('✅ quality:');

    // 5. Paired -dev declaring rules.privateNames to a missing file fails closed.
    await writeFile(
      path.join(devRoot, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'jdoe-org/client-app-dev',
            project: 'client-app',
            policy: 'own-private',
          },
          source: {
            repositoryId: 'jdoe-org/client-app',
            policy: 'client-source',
            documentationRoot: 'docs',
          },
          rules: {
            privateNames: 'tools/missing-private-names.txt',
          },
        },
        null,
        2,
      )}\n`,
    );
    const missingDeclared = await runCli(['check'], productRoot, {});
    expect(missingDeclared.code).toBe(1);
    expect(missingDeclared.err).toContain('private-names-file-missing');
  });
});
