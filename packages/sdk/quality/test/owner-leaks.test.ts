import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { DEVKIT_PRIVATE_NAMES_ENV, inspectOwnerLeaks } from '../src/owner-leaks.ts';
import {
  compilePrivateNamesMatcher,
  findOwnerHomePathInLine,
  parsePrivateNamesFile,
} from '../src/owner-leaks-patterns.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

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
    expect(help.out).toContain('Usage: devkit-quality owner-leaks');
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
});
