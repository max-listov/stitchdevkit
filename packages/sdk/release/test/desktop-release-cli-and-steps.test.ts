import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LSREGISTER_PATH } from 'stitchkit/service-host/macos';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadPreparedDesktopUpdate } from '../src/desktop/desktop-release.ts';
import { runDesktopReleaseCommand } from '../src/desktop/desktop-release-command.ts';
import {
  type DesktopReleaseInput,
  defineDesktopRelease,
} from '../src/desktop/desktop-release-declaration.ts';
import {
  type DesktopReleaseHost,
  type DesktopStep,
  type DesktopStepResult,
  desktopStepEnvironment,
  judgeEntitlements,
  runDesktopStep,
} from '../src/desktop/desktop-release-steps.ts';
import { ReleaseUsageError } from '../src/runner/release-usage-error.ts';
import { answerOfflineSandbox } from './fixtures/offline-sandbox.ts';

const tempRoot = temporaryRoots();
const IDENTITY = 'Developer ID Application: Example Maker (ABCDE12345)';
const SHA = 'a'.repeat(40);
const APP = 'src-tauri/target/release/bundle/macos/Example.app';

const RELEASE: DesktopReleaseInput['release'] = {
  id: 'example-desktop',
  appBundle: APP,
  executable: 'Example',
  app: {
    entitlements: 'src-tauri/entitlements.plist',
    required: ['com.apple.security.cs.allow-jit'],
  },
  nested: [],
  signing: { identity: IDENTITY },
  notarization: { keychainProfile: 'Example' },
  update: {
    platform: 'darwin-aarch64',
    privateKeyFile: 'src-tauri/.updater/updater.key',
    channels: {
      dev: 'https://dev.example.test/api',
      prod: 'https://api.example.test/api',
    },
  },
};

function release(overrides: Partial<DesktopReleaseInput> = {}) {
  return defineDesktopRelease({
    release: RELEASE,
    build: () => ({ argv: ['bun', 'run', 'tauri', 'build'] }),
    smoke: ({ executablePath }) => ({ argv: [executablePath, '--smoke'] }),
    ...overrides,
  });
}

async function macFixture() {
  const projectRoot = await tempRoot('desktop-cli-');
  await mkdir(path.join(projectRoot, 'src-tauri/.updater'), { recursive: true });
  await writeFile(path.join(projectRoot, 'src-tauri/.updater/updater.key'), 'key\n');
  const steps: DesktopStep[] = [];
  const ok = (stdout = '', stderr = ''): DesktopStepResult => ({
    exitCode: 0,
    stdout,
    stderr,
  });
  const host: DesktopReleaseHost = {
    platform: 'darwin',
    run: async (step) => {
      steps.push(step);
      const sandboxed = await answerOfflineSandbox(step);
      if (sandboxed) return sandboxed;
      const [tool, ...args] = step.argv;
      const last = args.at(-1) ?? '';
      if (tool === 'git') return ok(args[0] === 'rev-parse' ? `${SHA}\n` : '');
      if (tool === 'security')
        return ok(`  1) 0123456789ABCDEF "${IDENTITY}"\n     1 valid identities found\n`);
      if (tool === 'bun' && step.name === 'build') {
        await mkdir(path.join(projectRoot, APP, 'Contents/MacOS'), { recursive: true });
        return ok();
      }
      if (tool === 'plutil' && args[1] === 'CFBundleExecutable') return ok('Example\n');
      if (tool === 'plutil') return ok('1.4.0\n');
      if (tool === 'xcrun' && args[0] === 'notarytool')
        return ok(
          args[1] === 'submit'
            ? JSON.stringify({ id: 'sub-1', status: 'Accepted' })
            : '[]',
        );
      if (tool === 'xcrun' || tool === 'ditto') return ok();
      if (tool === LSREGISTER_PATH) return ok();
      if (tool === 'spctl')
        return ok('', `accepted\nsource=Notarized Developer ID\norigin=${IDENTITY}`);
      if (tool === 'codesign' && args[0] === '-dv')
        return ok(
          '',
          `Executable=${last}\nIdentifier=test.example\nCodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nAuthority=${IDENTITY}\nTeamIdentifier=ABCDE12345\n`,
        );
      if (tool === 'codesign' && args[0] === '-d')
        return ok(
          '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
        );
      if (tool === 'codesign') return ok();
      if (tool === '/usr/bin/tar' && args.includes('-czf')) {
        await writeFile(args[args.indexOf('-czf') + 1] ?? '', 'package bytes');
        return ok();
      }
      if (tool === '/usr/bin/tar') {
        await mkdir(path.join(last, 'Example.app/Contents'), { recursive: true });
        return ok();
      }
      if (step.name === 'update signature') {
        await writeFile(`${last}.sig`, 'minisign-signature\n');
        return ok();
      }
      return { exitCode: 127, stdout: '', stderr: `no such tool: ${tool}` };
    },
  };
  return { projectRoot, steps, host };
}

describe('runDesktopReleaseCommand CLI parser', () => {
  test('executes prepare (including notes starting with --), verify, and publish', async () => {
    const fixture = await macFixture();
    const lines: string[] = [];
    const delivered: string[] = [];
    const desktopRelease = release({
      publish: async ({ receipt }) => {
        delivered.push(`${receipt.channel}:${receipt.version}:${receipt.notes}`);
      },
    });

    await runDesktopReleaseCommand({
      release: desktopRelease,
      projectRoot: fixture.projectRoot,
      args: [
        'prepare',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        '-- fix crash',
        '--output',
        'out',
      ],
      host: fixture.host,
      write: (line) => lines.push(line),
    });
    const receiptPath = path.join(fixture.projectRoot, 'out/prepared-update.json');
    const loaded = await loadPreparedDesktopUpdate(receiptPath);
    expect(loaded.receipt.notes).toBe('-- fix crash');

    await runDesktopReleaseCommand({
      release: desktopRelease,
      projectRoot: fixture.projectRoot,
      args: ['verify', '--app', APP, '--signed-only'],
      host: fixture.host,
      write: (line) => lines.push(line),
    });
    expect(lines.at(-1)).toContain('verifies as signed');

    await runDesktopReleaseCommand({
      release: desktopRelease,
      projectRoot: fixture.projectRoot,
      args: ['publish', '--receipt', 'out/prepared-update.json'],
      host: fixture.host,
      write: (line) => lines.push(line),
    });
    expect(delivered).toEqual(['prod:1.4.0:-- fix crash']);
    expect(lines.at(-1)).toContain('handed to the prod publisher');
  });

  test('rejects unknown flags, duplicate flags, unexpected positionals, and missing values', async () => {
    const fixture = await macFixture();
    const desktopRelease = release();
    const expectUsageError = async (args: readonly string[], pattern: string) => {
      try {
        await runDesktopReleaseCommand({
          release: desktopRelease,
          projectRoot: fixture.projectRoot,
          args,
          host: fixture.host,
          write: () => {},
        });
        throw new Error(`expected ReleaseUsageError for ${args.join(' ')}`);
      } catch (error) {
        if (!(error instanceof ReleaseUsageError)) throw error;
        expect(error.reason).toContain(pattern);
      }
    };

    await expectUsageError(
      [
        'prepare',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        'ok',
        '--output',
        'out',
        '--signed_only',
      ],
      'unknown desktop option: --signed_only',
    );
    await expectUsageError(
      [
        'prepare',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        'ok',
        '--output',
        'out',
        '--dry-run',
      ],
      'unknown desktop option: --dry-run',
    );
    await expectUsageError(
      [
        'prepare',
        '--channel',
        'dev',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        'ok',
        '--output',
        'out',
      ],
      'duplicate option: --channel',
    );
    await expectUsageError(
      [
        'prepare',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        'ok',
        '--output',
        'out',
        '--signed-only',
        '--signed-only',
      ],
      'duplicate option: --signed-only',
    );
    await expectUsageError(
      ['verify', '--app', APP, 'extra-positional'],
      'unexpected argument: extra-positional',
    );
    await expectUsageError(
      ['publish', '--receipt', 'out/prepared-update.json', '--signed-only'],
      'unknown desktop option: --signed-only',
    );
    await expectUsageError(['verify', '--app'], '--app needs a value');
    /* A value may begin with a dash; it may not be another option of the same command. */
    await expectUsageError(
      [
        'prepare',
        '--channel',
        'prod',
        '--version',
        '1.4.0',
        '--notes',
        'ok',
        '--output',
        '--signed-only',
      ],
      '--output needs a value, and is followed by the option --signed-only',
    );
    await expectUsageError(
      ['prepare', '--channel', '--version', '1.4.0'],
      '--channel needs a value, and is followed by the option --version',
    );
    await expectUsageError(['publish'], 'desktop needs --receipt');
    await expectUsageError([], 'name a desktop command');
    expect(fixture.steps).toEqual([]);
  });
});

describe('judgeEntitlements structural XML plist parser', () => {
  const xml = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${body}</plist>`;

  test('treats <false/> and empty containers as not granted, and ignores XML comments and nested keys', () => {
    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml('<dict><key>com.apple.security.cs.allow-jit</key><false/></dict>'),
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: [],
      }),
    ).toThrow('desktop-release-entitlement-missing');

    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><key>com.apple.security.cs.allow-jit</key><true/><key>keychain-access-groups</key><false/></dict>',
        ),
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: ['keychain-access-groups'],
      }),
    ).not.toThrow();

    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><!-- <key>com.apple.security.cs.allow-jit</key><true/> --></dict>',
        ),
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: [],
      }),
    ).toThrow('desktop-release-entitlement-missing');

    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><!-- <key>keychain-access-groups</key><true/> --><key>com.apple.security.cs.allow-jit</key><true/></dict>',
        ),
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: ['keychain-access-groups'],
      }),
    ).not.toThrow();

    /* Nested dict keys are not top-level entitlements. */
    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><key>outer</key><dict><key>com.apple.security.cs.allow-jit</key><true/><key>keychain-access-groups</key><true/></dict></dict>',
        ),
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: [],
      }),
    ).toThrow('desktop-release-entitlement-missing');

    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><key>outer</key><dict><key>keychain-access-groups</key><true/></dict></dict>',
        ),
        required: [],
        forbidden: ['keychain-access-groups'],
      }),
    ).not.toThrow();

    /* Non-empty array/string/dict counts as granted; empty ones do not. */
    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml(
          '<dict><key>keychain-access-groups</key><array><string>ABCDE12345.app</string></array></dict>',
        ),
        required: [],
        forbidden: ['keychain-access-groups'],
      }),
    ).toThrow('desktop-release-entitlement-forbidden');

    expect(() =>
      judgeEntitlements({
        label: 'runtime',
        plist: xml('<dict><key>keychain-access-groups</key><array/></dict>'),
        required: [],
        forbidden: ['keychain-access-groups'],
      }),
    ).not.toThrow();

    /* Self-closing empty <dict/> is valid when nothing is required. */
    expect(() =>
      judgeEntitlements({
        label: 'helper',
        plist: xml('<dict/>'),
        required: [],
        forbidden: ['keychain-access-groups'],
      }),
    ).not.toThrow();
  });

  test('fails closed on empty, non-XML, or malformed plist even when required is empty', () => {
    const malformed = [
      '',
      '   \n  ',
      'not xml at all',
      '<dict><key>a</key><true/></dict>',
      '<plist><array/></plist>',
      '<plist/>',
      '<plist><dict><key>a</key></dict></plist>',
      '<plist><dict><true/></dict></plist>',
      '<plist><dict><key>a</key><true/></dict></plist>trailing',
      '<plist><dict><!-- unclosed</dict></plist>',
      '<plist><dict><key>a</key><false/><key>a</key><true/></dict></plist>',
      '<plist><dict><key>a</key><bogus/></dict></plist>',
    ];
    for (const plist of malformed) {
      expect(() =>
        judgeEntitlements({
          label: 'helper',
          plist,
          required: [],
          forbidden: [],
        }),
      ).toThrow('desktop-release-entitlements-invalid');
    }
  });
});

describe('runDesktopStep', () => {
  test('applies environment additions and strips withoutEnvironment keys', async () => {
    const previous = Bun.env.DESKTOP_STEP_TEST_STRIP;
    Bun.env.DESKTOP_STEP_TEST_STRIP = 'secret-from-parent';
    try {
      const result = await runDesktopStep({
        name: 'env check',
        argv: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({ stripped: process.env.DESKTOP_STEP_TEST_STRIP ?? null, added: process.env.DESKTOP_STEP_TEST_ADD ?? null }))',
        ],
        environment: { DESKTOP_STEP_TEST_ADD: 'added-value' },
        withoutEnvironment: ['DESKTOP_STEP_TEST_STRIP'],
        timeoutMs: 10_000,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        stripped: null,
        added: 'added-value',
      });
    } finally {
      if (previous === undefined) delete Bun.env.DESKTOP_STEP_TEST_STRIP;
      else Bun.env.DESKTOP_STEP_TEST_STRIP = previous;
    }
  });

  test('strips inherited Bun inspector variables without dropping prototype-named keys while honoring explicit additions', () => {
    const ambient = {
      PATH: '/usr/bin',
      KEEP_ME: 'kept',
      toString: 'not-an-inspector-key',
      BUN_INSPECT: '1',
      BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale.sock',
      BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
      BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
    };
    const stripped = desktopStepEnvironment({}, ambient);
    if (stripped === 'ambient') throw new Error('expected declared environment');
    expect(stripped.declared.KEEP_ME).toBe('kept');
    expect(Object.getOwnPropertyDescriptor(stripped.declared, 'toString')?.value).toBe(
      'not-an-inspector-key',
    );
    expect(stripped.declared.BUN_INSPECT).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_CONNECT_TO).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_NOTIFY).toBeUndefined();
    expect(stripped.declared.BUN_INSPECT_PRELOAD).toBeUndefined();

    const overridden = desktopStepEnvironment(
      { environment: { BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9229/explicit' } },
      ambient,
    );
    if (overridden === 'ambient') throw new Error('expected declared environment');
    expect(overridden.declared.BUN_INSPECT_CONNECT_TO).toBe(
      'ws://127.0.0.1:9229/explicit',
    );
    expect(overridden.declared.BUN_INSPECT).toBeUndefined();
  });

  test('streams tail output beyond 4 MiB without aborting verbose builds', async () => {
    const result = await runDesktopStep({
      name: 'verbose build',
      argv: [
        process.execPath,
        '-e',
        'const chunk = "a".repeat(256 * 1024); for (let i = 0; i < 20; i++) process.stdout.write(chunk); process.stdout.write("BUILD_END_MARKER");',
      ],
      output: 'tail',
      timeoutMs: 15_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith('BUILD_END_MARKER')).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(256 * 1024);
  });
});
