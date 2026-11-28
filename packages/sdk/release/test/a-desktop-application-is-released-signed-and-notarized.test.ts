import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type DesktopReleaseHost,
  loadPreparedDesktopUpdate,
  prepareDesktopUpdate,
  publishPreparedDesktopUpdate,
  tauriUpdateManifest,
  verifyDesktopApplication,
} from '../src/desktop/desktop-release.ts';
import {
  type DesktopReleaseInput,
  defineDesktopRelease,
  PreparedDesktopUpdateSchema,
} from '../src/desktop/desktop-release-declaration.ts';
import type {
  DesktopStep,
  DesktopStepResult,
} from '../src/desktop/desktop-release-steps.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';

/*
 * A desktop release is a sequence of Apple tools, and only a Mac with a Developer ID and a notary
 * profile runs them. What DevKit owns is the sequence and the judgement of each answer: what is
 * signed before what, which answer is a refusal although it exits zero, and that nothing reaches
 * the output directory unless every check passed. This file answers as a Mac would and asserts
 * exactly that; the tools themselves are Apple's.
 */

const tempRoot = temporaryRoots();
/** Bun does not reset an exit status assigned `undefined`, so a test that sets one puts back `0`. */
const CLEAN_EXIT_CODE = 0;
afterEach(() => {
  process.exitCode = CLEAN_EXIT_CODE;
});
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
  nested: [
    {
      path: 'Contents/MacOS/desktop-runtime',
      entitlements: 'src-tauri/runtime-entitlements.plist',
      required: ['com.apple.security.cs.allow-jit'],
      forbidden: ['keychain-access-groups', 'com.apple.application-identifier'],
    },
    {
      path: 'Contents/Resources/helpers/bin/indexer',
      entitlements: 'src-tauri/runtime-entitlements.plist',
    },
  ],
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

const plist = (keys: readonly string[]) =>
  `<?xml version="1.0"?><plist><dict>${keys.map((key) => `<key>${key}</key><true/>`).join('')}</dict></plist>`;

interface MacAnswers {
  identities: string;
  notarization: string;
  gatekeeper: string;
  runtimeFlags: string;
  entitlements: (file: string) => string[];
  bundleVersion: string;
  bundleExecutable: string;
  onStep?: (step: DesktopStep) => Promise<void> | void;
}

const defaults = (version: string): MacAnswers => ({
  identities: `  1) 0123456789ABCDEF "${IDENTITY}"\n     1 valid identities found\n`,
  notarization: JSON.stringify({ id: 'submission-1', status: 'Accepted' }),
  gatekeeper: `accepted\nsource=Notarized Developer ID\norigin=${IDENTITY}`,
  runtimeFlags: 'flags=0x10000(runtime)',
  entitlements: (file) =>
    file.endsWith('desktop-runtime') || file.endsWith('/Example')
      ? ['com.apple.security.cs.allow-jit']
      : [],
  bundleVersion: version,
  bundleExecutable: 'Example',
});

/** A Mac that answers every step of the release, and the list of steps in the order it ran them. */
async function mac(overrides: Partial<MacAnswers> = {}) {
  const projectRoot = await tempRoot('desktop-release-');
  await mkdir(path.join(projectRoot, 'src-tauri/.updater'), { recursive: true });
  await writeFile(path.join(projectRoot, 'src-tauri/.updater/updater.key'), 'key\n');
  const answers = { ...defaults('1.4.0'), ...overrides };
  const steps: DesktopStep[] = [];
  const ok = (stdout = '', stderr = ''): DesktopStepResult => ({
    exitCode: 0,
    stdout,
    stderr,
  });
  const run = async (step: DesktopStep): Promise<DesktopStepResult> => {
    steps.push(step);
    await answers.onStep?.(step);
    const [tool, ...args] = step.argv;
    const last = args.at(-1) ?? '';
    if (tool === 'git') return ok(args[0] === 'rev-parse' ? `${SHA}\n` : '');
    if (tool === 'security') return ok(answers.identities);
    if (tool === 'bun' && step.name === 'build') {
      await mkdir(path.join(projectRoot, APP, 'Contents/MacOS'), { recursive: true });
      return ok();
    }
    if (tool === 'plutil' && args[1] === 'CFBundleExecutable')
      return ok(`${answers.bundleExecutable}\n`);
    if (tool === 'plutil') return ok(`${answers.bundleVersion}\n`);
    if (tool === 'xcrun' && args[0] === 'notarytool')
      return ok(args[1] === 'submit' ? answers.notarization : '[]');
    if (tool === 'xcrun' || tool === 'ditto') return ok();
    if (tool === 'spctl') return ok('', answers.gatekeeper);
    if (tool === 'codesign' && args[0] === '-dv')
      return ok(
        '',
        `Executable=${last}\nIdentifier=test.example\nCodeDirectory v=20500 size=1 ${answers.runtimeFlags} hashes=1\nAuthority=${IDENTITY}\nAuthority=Developer ID Certification Authority\nTeamIdentifier=ABCDE12345\n`,
      );
    if (tool === 'codesign' && args[0] === '-d')
      return ok(plist(answers.entitlements(last)));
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
  };
  const host: DesktopReleaseHost = { run, platform: 'darwin' };
  return { projectRoot, steps, host };
}

function release(overrides: Partial<DesktopReleaseInput> = {}) {
  return defineDesktopRelease({
    release: RELEASE,
    build: ({ version, channelUrl }) => ({
      argv: [
        'bun',
        'run',
        'tauri',
        'build',
        '--bundles',
        'app',
        '--config',
        JSON.stringify({ version, url: channelUrl }),
      ],
    }),
    ...overrides,
  });
}

async function prepare(
  host: Awaited<ReturnType<typeof mac>>,
  options: { signedOnly?: boolean; channel?: string } = {},
) {
  return prepareDesktopUpdate({
    release: release(),
    projectRoot: host.projectRoot,
    channel: options.channel ?? 'prod',
    version: '1.4.0',
    notes: 'Faster start.',
    outputDirectory: path.join(host.projectRoot, 'out'),
    ...(options.signedOnly ? { signedOnly: true } : {}),
    host: host.host,
    write: () => {},
  });
}

const names = (steps: readonly DesktopStep[]) => steps.map((step) => step.name);

describe('a desktop release', () => {
  test('signs inside out, notarizes, verifies the bundle and its unpacked package, and writes a receipt', async () => {
    const host = await mac();
    const receiptPath = await prepare(host);
    const order = names(host.steps);

    /* Nested binaries first and the deepest first: a container signed before its content is broken by it. */
    const signs = order.filter((name) => name.startsWith('sign '));
    expect(signs).toEqual([
      'sign Contents/Resources/helpers/bin/indexer',
      'sign Contents/MacOS/desktop-runtime',
      'sign bundle',
    ]);
    const at = (name: string) => order.indexOf(name);
    expect(at('notary profile')).toBeLessThan(at('build'));
    expect(at('sign bundle')).toBeLessThan(at('notarize'));
    expect(at('notarize')).toBeLessThan(at('staple'));
    expect(at('staple')).toBeLessThan(at('gatekeeper'));
    expect(at('update package')).toBeLessThan(at('unpack update'));
    expect(order.lastIndexOf('gatekeeper')).toBeGreaterThan(at('unpack update'));
    expect(at('update signature')).toBeGreaterThan(order.lastIndexOf('gatekeeper'));

    /* Every signature carries the hardened runtime and a secure timestamp, as notarization demands. */
    for (const step of host.steps.filter((s) => s.name.startsWith('sign ')))
      expect(step.argv).toEqual(
        expect.arrayContaining([
          '--options',
          'runtime',
          '--timestamp',
          '--sign',
          IDENTITY,
        ]),
      );
    /* The update key travels by path; a key in the environment cannot be signed with instead. */
    const signer = host.steps.find((step) => step.name === 'update signature');
    expect(signer?.withoutEnvironment).toEqual([
      'TAURI_SIGNING_PRIVATE_KEY',
      'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
    ]);
    expect(signer?.argv).toEqual(expect.arrayContaining(['--app-version', '1.4.0']));
    /* The build is told the channel it compiles its update origin from and streams tail output. */
    const buildStep = host.steps.find((step) => step.name === 'build');
    expect(buildStep?.argv.at(-1)).toContain('https://api.example.test/api');
    expect(buildStep?.output).toBe('tail');
    /* Archiving and unpacking invoke /usr/bin/tar explicitly, never an ambient PATH tar. */
    expect(host.steps.find((step) => step.name === 'update package')?.argv[0]).toBe(
      '/usr/bin/tar',
    );
    expect(host.steps.find((step) => step.name === 'unpack update')?.argv[0]).toBe(
      '/usr/bin/tar',
    );
    /* Entitlements are read in the XML form without the deprecated ':' path prefix. */
    const entitlementReads = host.steps
      .filter((step) => step.name.startsWith('entitlements of '))
      .map((step) => step.argv.slice(0, -1).join(' '));
    expect(entitlementReads.length).toBeGreaterThan(0);
    expect(new Set(entitlementReads)).toEqual(
      new Set(['codesign -d --entitlements - --xml']),
    );

    const { receipt, packagePath } = await loadPreparedDesktopUpdate(receiptPath);
    expect(receipt).toMatchObject({
      schema: 'desktop-prepared-update/v1',
      applicationId: 'example-desktop',
      channel: 'prod',
      version: '1.4.0',
      platform: 'darwin-aarch64',
      sourceSha: SHA,
      packageFile: 'example-desktop_1.4.0_darwin-aarch64.app.tar.gz',
      signature: 'minisign-signature',
      notarized: true,
      totalBytes: 'package bytes'.length,
    });
    expect(await readFile(packagePath, 'utf8')).toBe('package bytes');
    expect(
      tauriUpdateManifest({
        receipt,
        url: 'https://cdn.example.test/p.tar.gz',
        publishedAt: new Date('2026-11-22T00:00:00Z'),
      }),
    ).toEqual({
      version: '1.4.0',
      notes: 'Faster start.',
      pub_date: '2026-11-22T00:00:00.000Z',
      platforms: {
        'darwin-aarch64': {
          signature: 'minisign-signature',
          url: 'https://cdn.example.test/p.tar.gz',
        },
      },
    });
  });

  test('a signed-only build for its own team is not sent to Apple and not judged by Gatekeeper', async () => {
    const host = await mac();
    const receipt = await loadPreparedDesktopUpdate(
      await prepare(host, { signedOnly: true }),
    );
    const order = names(host.steps);
    for (const step of [
      'notary profile',
      'notarize',
      'staple',
      'stapled ticket',
      'gatekeeper',
    ])
      expect(order).not.toContain(step);
    expect(receipt.receipt.notarized).toBe(false);
  });

  test('only macOS releases one', async () => {
    const host = await mac();
    await expect(
      prepareDesktopUpdate({
        release: release(),
        projectRoot: host.projectRoot,
        channel: 'prod',
        version: '1.4.0',
        notes: 'n',
        outputDirectory: path.join(host.projectRoot, 'out'),
        host: { ...host.host, platform: 'linux' },
        write: () => {},
      }),
    ).rejects.toThrow(
      'desktop-release-requires-macos: codesign, notarytool and Gatekeeper exist only on macOS; this is linux',
    );
    expect(host.steps).toEqual([]);
  });
});

describe('what refuses before the build', () => {
  test('a keychain without the identity', async () => {
    const host = await mac({ identities: '     0 valid identities found\n' });
    await expect(prepare(host)).rejects.toThrow(
      `desktop-release-identity-missing: this keychain holds no valid ${IDENTITY}`,
    );
    expect(names(host.steps)).not.toContain('build');
  });

  test('a channel the declaration does not name', async () => {
    const host = await mac();
    await expect(prepare(host, { channel: 'stage' })).rejects.toThrow(
      'desktop-release-channel-unknown: stage; the declaration names dev, prod',
    );
    expect(host.steps).toEqual([]);
  });

  test('an absent update key', async () => {
    const host = await mac();
    await Bun.file(
      path.join(host.projectRoot, 'src-tauri/.updater/updater.key'),
    ).delete();
    await expect(prepare(host)).rejects.toThrow('desktop-release-update-key-missing');
    expect(names(host.steps)).not.toContain('build');
  });

  test('an output that already holds a prepared update stops before the build runs', async () => {
    const host = await mac();
    const out = path.join(host.projectRoot, 'out');
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, 'prepared-update.json'), 'a prepared update\n');
    await expect(prepare(host)).rejects.toThrow('desktop-release-output-occupied');
    expect(host.steps).toEqual([]);
    expect(await readFile(path.join(out, 'prepared-update.json'), 'utf8')).toBe(
      'a prepared update\n',
    );
  });
});

describe('a prepare that was killed between its package and its receipt', () => {
  test('left a package and no receipt, which is not a prepared update and is replaced by the next prepare', async () => {
    const host = await mac();
    const out = path.join(host.projectRoot, 'out');
    const packagePath = path.join(out, 'example-desktop_1.4.0_darwin-aarch64.app.tar.gz');
    await mkdir(out, { recursive: true });
    await writeFile(packagePath, 'the package of a prepare that never wrote its receipt');

    const receiptPath = await prepare(host);
    const { receipt } = await loadPreparedDesktopUpdate(receiptPath);
    expect(receipt.packageFile).toBe(path.basename(packagePath));
    expect(Bun.file(packagePath).size).toBe(receipt.totalBytes);
    expect(await readFile(packagePath, 'utf8')).not.toContain('never wrote its receipt');
  });
});

describe('what refuses after it, leaving nothing in the output', () => {
  const refuses = async (overrides: Partial<MacAnswers>, message: string) => {
    const host = await mac(overrides);
    await expect(prepare(host)).rejects.toThrow(message);
    expect(
      await Bun.file(path.join(host.projectRoot, 'out/prepared-update.json')).exists(),
    ).toBe(false);
    expect(
      await Bun.file(
        path.join(
          host.projectRoot,
          'out/example-desktop_1.4.0_darwin-aarch64.app.tar.gz',
        ),
      ).exists(),
    ).toBe(false);
    return host;
  };

  test('a submission Apple rejected, although notarytool exits zero', async () => {
    const host = await refuses(
      { notarization: JSON.stringify({ id: 'submission-2', status: 'Invalid' }) },
      'desktop-release-notarization-rejected: Apple answered Invalid for submission submission-2; xcrun notarytool log submission-2 names the reason',
    );
    expect(names(host.steps)).not.toContain('staple');
  });

  test('Gatekeeper accepting without naming a notarized Developer ID', async () => {
    await refuses(
      { gatekeeper: 'accepted\nsource=Developer ID' },
      'desktop-release-gatekeeper-unnotarized',
    );
  });

  test('a signature without the hardened runtime', async () => {
    await refuses(
      { runtimeFlags: 'flags=0x0(none)' },
      'desktop-release-hardened-runtime-missing: bundle is signed without the hardened runtime',
    );
  });

  test('a nested binary granted the application keychain', async () => {
    await refuses(
      {
        entitlements: (file) =>
          file.endsWith('desktop-runtime')
            ? ['com.apple.security.cs.allow-jit', 'keychain-access-groups']
            : ['com.apple.security.cs.allow-jit'],
      },
      'desktop-release-entitlement-forbidden: Contents/MacOS/desktop-runtime is signed with keychain-access-groups',
    );
  });

  test('a JIT runtime signed without its entitlement', async () => {
    await refuses(
      {
        entitlements: (file) =>
          file.endsWith('/Example') ? ['com.apple.security.cs.allow-jit'] : [],
      },
      'desktop-release-entitlement-missing: Contents/MacOS/desktop-runtime is signed without com.apple.security.cs.allow-jit',
    );
  });

  test('a bundle that says another version than the one asked for', async () => {
    const host = await refuses(
      { bundleVersion: '1.3.9' },
      'desktop-release-version-mismatch: asked for 1.4.0, the bundle says 1.3.9',
    );
    expect(names(host.steps).filter((name) => name.startsWith('sign '))).toEqual([]);
  });

  test('a bundle whose Info.plist CFBundleExecutable does not match the declaration', async () => {
    await refuses(
      { bundleExecutable: 'OtherBinary' },
      'desktop-release-executable-mismatch: declaration names Example, Info.plist CFBundleExecutable says OtherBinary',
    );
  });

  test('a receipt write failure rolls back the package archive from outputDirectory', async () => {
    let outputDir = '';
    const host = await mac({
      onStep: async (step) => {
        if (step.name !== 'update signature') return;
        await mkdir(outputDir, { recursive: true });
        await writeFile(path.join(outputDir, 'prepared-update.json'), 'concurrent\n');
      },
    });
    outputDir = path.join(host.projectRoot, 'out');
    await expect(prepare(host)).rejects.toThrow();
    expect(
      await Bun.file(
        path.join(outputDir, 'example-desktop_1.4.0_darwin-aarch64.app.tar.gz'),
      ).exists(),
    ).toBe(false);
    expect(await readFile(path.join(outputDir, 'prepared-update.json'), 'utf8')).toBe(
      'concurrent\n',
    );
  });
});

describe('verify and publish', () => {
  test('verify judges a bundle on its own', async () => {
    const host = await mac();
    await mkdir(path.join(host.projectRoot, APP), { recursive: true });
    await verifyDesktopApplication({
      release: release(),
      appPath: path.join(host.projectRoot, APP),
      notarized: true,
      host: host.host,
    });
    expect(names(host.steps)).toContain('bundle executable');
    expect(names(host.steps)).toContain('gatekeeper');
    expect(names(host.steps).some((name) => name.startsWith('sign '))).toBe(false);
  });

  test('publish hands the re-hashed package to the project, and refuses bytes that changed', async () => {
    const host = await mac();
    const receiptPath = await prepare(host);
    const delivered: string[] = [];
    const publishing = release({
      publish: async ({ receipt, packagePath }) => {
        delivered.push(`${receipt.version} ${path.basename(packagePath)}`);
      },
    });
    await publishPreparedDesktopUpdate({ release: publishing, receiptPath });
    expect(delivered).toEqual(['1.4.0 example-desktop_1.4.0_darwin-aarch64.app.tar.gz']);

    await writeFile(
      path.join(
        path.dirname(receiptPath),
        'example-desktop_1.4.0_darwin-aarch64.app.tar.gz',
      ),
      'other bytes',
    );
    await expect(
      publishPreparedDesktopUpdate({ release: publishing, receiptPath }),
    ).rejects.toThrow('desktop-release-package-changed');
    expect(delivered).toHaveLength(1);
    await expect(
      publishPreparedDesktopUpdate({ release: release(), receiptPath }),
    ).rejects.toThrow('desktop-release-publisher-undeclared');
  });

  test('publish refuses signed-only, unknown channel, mismatched channelUrl, or wrong platform receipts', async () => {
    const delivered: string[] = [];
    const publish = async () => {
      delivered.push('published');
    };

    const signedOnlyHost = await mac();
    const signedOnlyReceipt = await prepare(signedOnlyHost, { signedOnly: true });
    await expect(
      publishPreparedDesktopUpdate({
        release: release({ publish }),
        receiptPath: signedOnlyReceipt,
      }),
    ).rejects.toThrow('desktop-release-not-notarized');

    const notarizedHost = await mac();
    const receiptPath = await prepare(notarizedHost);
    const base = PreparedDesktopUpdateSchema.parse(
      JSON.parse(await readFile(receiptPath, 'utf8')),
    );

    const writeReceipt = async (
      overrides: Partial<typeof base> & { channelUrl?: string },
    ) => {
      const file = path.join(path.dirname(receiptPath), 'tampered-receipt.json');
      await writeFile(file, JSON.stringify({ ...base, ...overrides }));
      return file;
    };

    await expect(
      publishPreparedDesktopUpdate({
        release: release({ publish }),
        receiptPath: await writeReceipt({ channel: 'staging' }),
      }),
    ).rejects.toThrow('desktop-release-channel-unknown');

    await expect(
      publishPreparedDesktopUpdate({
        release: release({ publish }),
        receiptPath: await writeReceipt({
          channelUrl: 'https://evil.example.test/api',
        }),
      }),
    ).rejects.toThrow('desktop-release-channel-url-mismatch');

    await expect(
      publishPreparedDesktopUpdate({
        release: release({ publish }),
        receiptPath: await writeReceipt({ platform: 'darwin-x86_64' }),
      }),
    ).rejects.toThrow('desktop-release-platform-mismatch');

    await expect(
      publishPreparedDesktopUpdate({
        release: release({ publish }),
        receiptPath: await writeReceipt({ channelUrl: 'http://api.example.test/api' }),
      }),
    ).rejects.toThrow('an update channel uses https');

    expect(delivered).toEqual([]);
  });
});

describe('what a declaration cannot be', () => {
  const refused = (change: Partial<DesktopReleaseInput['release']>) => () =>
    defineDesktopRelease({
      release: { ...RELEASE, ...change },
      build: () => ({ argv: ['true'] }),
    });

  test('signed by anything but a Developer ID Application identity', () => {
    expect(
      refused({ signing: { identity: 'Apple Development: Someone (ABCDE12345)' } }),
    ).toThrow('a desktop release is signed with a Developer ID Application identity');
  });

  test('reading updates over http or from this machine', () => {
    expect(
      refused({
        update: { ...RELEASE.update, channels: { dev: 'http://dev.example.test/api' } },
      }),
    ).toThrow('an update channel uses https');
    expect(
      refused({
        update: { ...RELEASE.update, channels: { dev: 'https://localhost/api' } },
      }),
    ).toThrow('an update channel does not point at this machine');
  });

  test('reading updates from this machine under any of its names', () => {
    for (const channel of [
      'https://localhost./api',
      'https://updates.localhost/api',
      'https://mac.local./api',
      'https://127.0.0.1/api',
      'https://127.1/api',
      'https://2130706433/api',
      'https://0.0.0.0/api',
      'https://[::1]/api',
      'https://[::]/api',
      'https://[::ffff:127.0.0.1]/api',
      'https://[::ffff:0.0.0.0]/api',
    ])
      expect(
        refused({ update: { ...RELEASE.update, channels: { dev: channel } } }),
        channel,
      ).toThrow('an update channel does not point at this machine');
    /* Controls: a public name, a public address and a public address mapped into IPv6. */
    for (const channel of [
      'https://api.example.test./api',
      'https://203.0.113.7/api',
      'https://[::ffff:203.0.113.7]/api',
      'https://[2001:db8::1]/api',
    ])
      expect(
        refused({ update: { ...RELEASE.update, channels: { dev: channel } } }),
        channel,
      ).not.toThrow();
  });

  test('a channel that is not a URL is refused by name, in the declaration and in a receipt', () => {
    for (const channel of ['not a url', 'api.example.test/api', '']) {
      const judged = PreparedDesktopUpdateSchema.safeParse({
        schema: 'desktop-prepared-update/v1',
        applicationId: 'example-desktop',
        channel: 'prod',
        channelUrl: channel,
        version: '1.4.0',
        platform: 'darwin-aarch64',
        sourceSha: SHA,
        notes: 'Notes',
        packageFile: 'example.app.tar.gz',
        sha256: 'b'.repeat(64),
        totalBytes: 12,
        signature: 'sig',
        notarized: true,
      });
      expect(judged.success).toBe(false);
      expect(judged.error?.issues.map((issue) => issue.path.join('.'))).toEqual([
        'channelUrl',
      ]);
      expect(
        refused({ update: { ...RELEASE.update, channels: { dev: channel } } }),
      ).toThrow('channels');
    }
  });

  test('the main executable declared as a nested binary', () => {
    expect(
      refused({
        nested: [
          {
            path: 'Contents/MacOS/Example',
            entitlements: 'src-tauri/entitlements.plist',
          },
        ],
      }),
    ).toThrow('the main executable is signed with the bundle, not as a nested binary');
  });

  test('executable or packageFile named dot or dot-dot', () => {
    expect(refused({ executable: '.' })).toThrow(
      'executable names a file, not a relative directory segment',
    );
    expect(refused({ executable: '..' })).toThrow(
      'executable names a file, not a relative directory segment',
    );
    const validReceipt = {
      schema: 'desktop-prepared-update/v1',
      applicationId: 'example-desktop',
      channel: 'prod',
      channelUrl: 'https://api.example.test/api',
      version: '1.4.0',
      platform: 'darwin-aarch64',
      sourceSha: SHA,
      notes: 'Notes',
      packageFile: 'example.app.tar.gz',
      sha256: 'b'.repeat(64),
      totalBytes: 12,
      signature: 'sig',
      notarized: true,
    };
    expect(() =>
      PreparedDesktopUpdateSchema.parse({ ...validReceipt, packageFile: '.' }),
    ).toThrow('packageFile names a file, not a relative directory segment');
    expect(() =>
      PreparedDesktopUpdateSchema.parse({ ...validReceipt, packageFile: '..' }),
    ).toThrow('packageFile names a file, not a relative directory segment');
    expect(() =>
      PreparedDesktopUpdateSchema.parse({
        ...validReceipt,
        channelUrl: 'https://127.0.0.1/api',
      }),
    ).toThrow('an update channel does not point at this machine');
  });
});

describe('the runner command', () => {
  test('desktop is a command of the project runner, with its own usage', async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const projectRoot = await tempRoot('desktop-runner-');
    await runReleaseProjectCommand({
      declaration: { desktopRelease: release() },
      projectRoot,
      args: ['desktop', '--help'],
      write: (line) => lines.push(line),
    });
    expect(lines.join('\n')).toContain('prepare --channel <name> --version <x.y.z>');

    await runReleaseProjectCommand({
      declaration: { desktopRelease: release() },
      projectRoot,
      args: ['desktop', 'ship'],
      writeError: (text) => errors.push(text),
    });
    expect(errors.join('\n')).toContain('error: unknown desktop command: ship');
    expect(process.exitCode).toBe(2);

    await expect(
      runReleaseProjectCommand({
        declaration: {},
        projectRoot,
        args: ['desktop', 'verify'],
      }),
    ).rejects.toThrow('desktop needs a desktop application: export desktopRelease');
  });
});
