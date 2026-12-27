import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProductInstallerDeclaration,
  publishInstallableRelease,
  readNotaryCredentials,
  readReleaseKeys,
  requireNotarized,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import type { MacosCommandRunner } from 'stitchkit/service-host/macos';
import {
  realCommands,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { notarizeRelease } from '../src/installable-release/notarize.ts';
import {
  forgetSigningIdentity,
  importSigningIdentity,
} from '../src/installable-release/signing-identity.ts';
import {
  demoArchiveInstaller,
  demoInstaller,
  packArchive,
  writePrograms,
} from './fixtures/installable-common.ts';
import { demoPrivateKey, demoProduct } from './fixtures/installable-demo.ts';

const roots = temporaryRoots();

const demoRelease = {
  version: '1.0.0',
  assets: [{ name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' }],
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await runProcess(['git', ...args], cwd);
  if (exitCode !== 0) throw new Error(stderr);
  return stdout.trim();
}

/** A tool of macOS that answers what the test says and keeps what it was asked. */
function macTools(
  answer: (args: readonly string[]) => {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  },
) {
  const asked: string[][] = [];
  const runner: MacosCommandRunner = {
    runCommand: async (tool, args) => {
      asked.push([path.basename(tool), ...args]);
      return { exitCode: 0, stdout: '', stderr: '', ...answer(args) };
    },
  };
  return { asked, runner };
}

interface GithubRelease {
  tag_name: string;
  draft: boolean;
  assets: { name: string; digest: string }[];
}

/** A checkout with a sealed release beside its commit, a real origin, and a GitHub that holds releases. */
async function publishable(
  change: {
    readonly without?: string;
    readonly unsigned?: boolean;
    /** A file GitHub loses on the way. */
    readonly loses?: string;
    /** What the tags start with, for a product that shares its repository. */
    readonly tagPrefix?: string;
  } = {},
) {
  const base = await roots('installable-publish-');
  const [root, origin] = [path.join(base, 'checkout'), path.join(base, 'origin.git')];
  await mkdir(root);
  await git(base, 'init', '--quiet', '--bare', '-b', 'main', origin);
  await git(root, 'init', '--quiet', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await git(root, 'remote', 'add', 'origin', origin);
  await writeFile(path.join(root, '.gitignore'), 'dist/\n');
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'start');
  const product = change.tagPrefix
    ? { ...demoProduct, tagPrefix: change.tagPrefix }
    : demoProduct;
  const installer = { ...demoInstaller, product };
  const folder = await writePrograms(path.join(root, 'dist/release'), '1.0.0');
  if (change.without) await rm(path.join(folder, change.without));
  await sealInstallableRelease({
    folder,
    installer,
    partial: change.without !== undefined,
    release: demoRelease,
    privateKeys: change.unsigned ? [] : [demoPrivateKey],
  });

  const releases: GithubRelease[] = [];
  /* The commands run for real; GitHub and the address of the origin are the only ones answered here. */
  const { commands, asked } = realCommands(root, (argv) => {
    if (startsWith(argv, 'git', 'remote', 'get-url'))
      return { stdout: `https://github.com/${demoProduct.repository}.git` };
    if (startsWith(argv, 'gh', 'api', '--method', 'POST'))
      return { stdout: 'What changed' };
    if (startsWith(argv, 'gh', 'api')) return { stdout: JSON.stringify(releases) };
    if (startsWith(argv, 'gh', 'release', 'edit')) {
      for (const release of releases) release.draft = false;
      return {};
    }
    return startsWith(argv, 'gh', 'release', 'create') ? { stdout: '' } : undefined;
  });
  const github: typeof commands = {
    ...commands,
    capture: async (argv, options) => {
      const answer = await commands.capture(argv, options);
      if (startsWith(argv, 'gh', 'release', 'create')) {
        const files = argv.filter((word) => path.dirname(word) === folder);
        releases.push({
          tag_name: argv[3] ?? '',
          draft: true,
          assets: await Promise.all(
            files
              .filter((file) => path.basename(file) !== change.loses)
              .map(async (file) => ({
                name: path.basename(file),
                digest: `sha256:${await fileSha256(file)}`,
              })),
          ),
        });
      }
      return answer;
    },
  };
  const said: string[] = [];
  const publish = (
    options: { platform?: NodeJS.Platform; runner?: MacosCommandRunner } = {},
  ) =>
    publishInstallableRelease({
      root,
      folder: 'dist/release',
      product,
      installer,
      commands: github,
      say: (line) => said.push(line),
      platform: 'linux',
      ...options,
    });
  const opened = () => asked.some((argv) => startsWith(argv, 'gh', 'release', 'edit'));
  return { root, origin, folder, releases, asked, said, publish, opened };
}

describe('a sealed release is published from its checkout', () => {
  test('the tag, the commit and exactly the sealed files, and a second run changes nothing', async () => {
    const { root, origin, folder, releases, asked, said, publish } = await publishable();
    const head = await git(root, 'rev-parse', 'HEAD');
    expect(await publish()).toEqual({
      version: '1.0.0',
      tag: 'v1.0.0',
      notarizationChecked: false,
    });
    expect(await git(origin, 'rev-parse', 'v1.0.0^{commit}', 'main')).toBe(
      `${head}\n${head}`,
    );
    expect(releases).toMatchObject([{ tag_name: 'v1.0.0', draft: false }]);
    expect(releases[0]?.assets.map(({ name }) => name).sort()).toEqual(
      (await readdir(folder)).sort(),
    );
    expect(said).toContain(
      '· notarization: only a Mac can ask Apple, so it was not checked here',
    );
    const before = asked.length;
    await publish();
    expect(
      asked.slice(before).filter((argv) => startsWith(argv, 'gh', 'release')),
    ).toEqual([]);
  });

  test('a product with tags of its own is never the latest release, and its changes count from its own version', async () => {
    const { root, releases, asked, publish } = await publishable({ tagPrefix: 'demo-v' });
    await git(root, 'tag', 'demo-v0.9.0');
    await git(root, 'tag', 'demo-v0.10.0');
    await git(root, 'commit', '--quiet', '--allow-empty', '-m', 'the other product');
    await git(root, 'tag', 'v7.0.0');
    expect(await publish()).toMatchObject({ tag: 'demo-v1.0.0' });
    expect(releases).toMatchObject([{ tag_name: 'demo-v1.0.0', draft: false }]);
    const of = (...words: string[]) => asked.find((argv) => startsWith(argv, ...words));
    expect(of('gh', 'release', 'edit')).toContain('--latest=false');
    expect(of('gh', 'api', '--method', 'POST')).toContain(
      'previous_tag_name=demo-v0.10.0',
    );
  });

  test('a job that a tag started publishes the commit it stands on', async () => {
    const { root, releases, publish } = await publishable();
    await git(root, 'tag', '-a', 'v1.0.0', '-m', '1.0.0');
    await git(root, 'push', '--quiet', 'origin', 'main', 'v1.0.0');
    await git(root, 'checkout', '--quiet', '--detach', 'v1.0.0');
    await publish();
    expect(releases).toMatchObject([{ tag_name: 'v1.0.0', draft: false }]);
  });

  test('nothing leaves the machine for a release that is not whole, signed and committed', async () => {
    const partial = await publishable({ without: 'demo-tool-linux-arm64' });
    await expect(partial.publish()).rejects.toMatchObject({
      code: 'installable-release-incomplete',
    });
    const unsigned = await publishable({ unsigned: true });
    await expect(unsigned.publish()).rejects.toMatchObject({
      code: 'installable-release-unverified',
    });
    const dirty = await publishable();
    await writeFile(path.join(dirty.root, 'new.ts'), 'new\n');
    await expect(dirty.publish()).rejects.toMatchObject({
      code: 'installable-release-tree-dirty',
    });
    for (const { origin, releases } of [partial, unsigned, dirty]) {
      expect(await git(origin, 'tag', '--list')).toBe('');
      expect(releases).toEqual([]);
    }
  });

  test('a tag of another commit and a file GitHub lost keep the release closed', async () => {
    const moved = await publishable();
    await git(moved.root, 'tag', '-a', 'v1.0.0', '-m', '1.0.0');
    await git(moved.root, 'push', '--quiet', 'origin', 'v1.0.0');
    await git(moved.root, 'commit', '--quiet', '--allow-empty', '-m', 'later');
    await expect(moved.publish()).rejects.toThrow('release-tag-moved');
    const lost = await publishable({ loses: 'demo-tool-linux-x64' });
    await expect(lost.publish()).rejects.toThrow('release-assets-diverged');
    expect([moved.opened(), lost.opened()]).toEqual([false, false]);
  });

  test('on a Mac a program Apple has not notarized stops it before the tag', async () => {
    const { origin, publish } = await publishable();
    const refused = macTools((args) =>
      args.at(-1)?.endsWith('darwin-x64')
        ? { exitCode: 3, stderr: 'test-requirement: code failed' }
        : {},
    );
    await expect(
      publish({ platform: 'darwin', runner: refused.runner }),
    ).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringContaining('demo-tool-darwin-x64'),
    });
    expect(await git(origin, 'tag', '--list')).toBe('');
    const accepted = macTools(() => ({}));
    expect(await publish({ platform: 'darwin', runner: accepted.runner })).toMatchObject({
      notarizationChecked: true,
    });
    expect(accepted.asked.map((args) => path.basename(args.at(-1) ?? '')).sort()).toEqual(
      ['demo-tool-darwin-arm64', 'demo-tool-darwin-x64'],
    );
  });

  test('requireNotarized and publish verify every Mach-O binary inside a multi-binary macOS archive and fail closed', async () => {
    const work = await roots('installable-notarize-archive-');
    // Minimal 64-bit Mach-O header (MH_CIGAM_64) for deterministic cross-platform tests.
    const macho64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const tree = path.join(work, 'tree');
    await mkdir(path.join(tree, 'bin'), { recursive: true });
    await writeFile(path.join(tree, 'bin/demo-tool'), macho64);
    await writeFile(path.join(tree, 'bin/demo-tool-guard'), macho64);
    await writeFile(path.join(tree, 'README.txt'), 'plain documentation\n');
    const archive = path.join(work, 'demo-tool-1.0.0-darwin-arm64.tar.gz');
    await packArchive(archive, tree, ['bin', 'README.txt']);

    // Positive: both Mach-O binaries are checked; plain text files are skipped.
    const bothOk = macTools(() => ({}));
    await requireNotarized([archive], bothOk.runner);
    expect(bothOk.asked.map((args) => path.basename(args.at(-1) ?? '')).sort()).toEqual([
      'demo-tool',
      'demo-tool-guard',
    ]);

    // Red control: if the second binary (`demo-tool-guard`) is not notarized, verification fails naming it.
    const guardRefused = macTools((args) =>
      path.basename(args.at(-1) ?? '') === 'demo-tool-guard'
        ? { exitCode: 3, stderr: 'test-requirement: code failed' }
        : {},
    );
    await expect(requireNotarized([archive], guardRefused.runner)).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringContaining(
        'demo-tool-1.0.0-darwin-arm64.tar.gz (bin/demo-tool-guard)',
      ),
    });

    // Fail-closed red control: an archive holding no Mach-O binaries (only Linux ELF + text) is refused.
    const emptyTree = path.join(work, 'elf-tree');
    await mkdir(path.join(emptyTree, 'bin'), { recursive: true });
    await writeFile(path.join(emptyTree, 'bin/demo-tool'), elf);
    await writeFile(path.join(emptyTree, 'README.txt'), 'no mac binary\n');
    const elfArchive = path.join(work, 'demo-tool-1.0.0-darwin-x64.tar.gz');
    await packArchive(elfArchive, emptyTree, ['bin', 'README.txt']);
    const neverAsked = macTools(() => ({}));
    await expect(requireNotarized([elfArchive], neverAsked.runner)).rejects.toMatchObject(
      {
        code: 'installable-release-not-notarized',
        message: expect.stringContaining('holds no macOS binary or application'),
      },
    );
    expect(neverAsked.asked).toEqual([]);

    // End-to-end through publishInstallableRelease on macOS with `kind: 'archive'`.
    const base = await roots('installable-publish-archive-');
    const [root, origin] = [path.join(base, 'checkout'), path.join(base, 'origin.git')];
    await mkdir(root);
    await git(base, 'init', '--quiet', '--bare', '-b', 'main', origin);
    await git(root, 'init', '--quiet', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await git(root, 'remote', 'add', 'origin', origin);
    await writeFile(path.join(root, '.gitignore'), 'dist/\n');
    await git(root, 'add', '--all');
    await git(root, 'commit', '--quiet', '-m', 'start');
    const folder = path.join(root, 'dist/release');
    await mkdir(folder, { recursive: true });
    for (const system of demoArchiveInstaller.systems) {
      await packArchive(path.join(folder, `demo-tool-1.0.0-${system}.tar.gz`), tree, [
        'bin',
        'README.txt',
      ]);
    }
    await writeFile(path.join(folder, 'licenses.txt'), 'the licenses\n');
    await sealInstallableRelease({
      folder,
      installer: demoArchiveInstaller,
      release: demoRelease,
      privateKeys: [demoPrivateKey],
    });
    const releases: GithubRelease[] = [];
    const { commands } = realCommands(root, (argv) => {
      if (startsWith(argv, 'git', 'remote', 'get-url'))
        return { stdout: `https://github.com/${demoProduct.repository}.git` };
      if (startsWith(argv, 'gh', 'api', '--method', 'POST'))
        return { stdout: 'Archive release' };
      if (startsWith(argv, 'gh', 'api')) return { stdout: JSON.stringify(releases) };
      if (startsWith(argv, 'gh', 'release', 'edit')) {
        for (const release of releases) release.draft = false;
        return {};
      }
      return startsWith(argv, 'gh', 'release', 'create') ? { stdout: '' } : undefined;
    });
    const github: typeof commands = {
      ...commands,
      capture: async (argv, options) => {
        const answer = await commands.capture(argv, options);
        if (startsWith(argv, 'gh', 'release', 'create')) {
          const files = argv.filter((word) => path.dirname(word) === folder);
          releases.push({
            tag_name: argv[3] ?? '',
            draft: true,
            assets: await Promise.all(
              files.map(async (file) => ({
                name: path.basename(file),
                digest: `sha256:${await fileSha256(file)}`,
              })),
            ),
          });
        }
        return answer;
      },
    };
    const publishArchive = (runner: MacosCommandRunner) =>
      publishInstallableRelease({
        root,
        folder: 'dist/release',
        product: demoProduct,
        installer: demoArchiveInstaller,
        commands: github,
        say: () => {},
        platform: 'darwin',
        runner,
      });

    // Red control: publish stops before tagging when `demo-tool-guard` inside an archive fails notarization.
    await expect(publishArchive(guardRefused.runner)).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringContaining('demo-tool-guard'),
    });
    expect(await git(origin, 'tag', '--list')).toBe('');

    // Positive: publish checks both binaries inside both darwin archives (4 codesign calls total).
    const accepted = macTools(() => ({}));
    expect(await publishArchive(accepted.runner)).toMatchObject({
      version: '1.0.0',
      notarizationChecked: true,
    });
    expect(accepted.asked.map((args) => path.basename(args.at(-1) ?? '')).sort()).toEqual(
      ['demo-tool', 'demo-tool', 'demo-tool-guard', 'demo-tool-guard'],
    );
  });

  test('requireNotarized retries Apple CloudKit ticket propagation for standalone Mach-O binaries and fails fast on bundles or signature errors', async () => {
    const work = await roots('installable-notarize-cloudkit-');
    const macho64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
    const tree = path.join(work, 'tree');
    await mkdir(path.join(tree, 'bin'), { recursive: true });
    await writeFile(path.join(tree, 'bin/demo-tool'), macho64);
    const archive = path.join(work, 'demo-tool-1.0.0-darwin-arm64.tar.gz');
    await packArchive(archive, tree, ['bin']);
    const pendingStderr =
      'demo-tool: test-requirement: code failed to satisfy specified code requirement(s)\n';

    // Positive: standalone Mach-O inside .tar.gz retries with backoff (15s -> 22.5s -> 30s) until CloudKit ticket propagates.
    let clockMs = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];
    let calls = 0;
    const propagating = macTools(() => {
      calls += 1;
      return calls <= 3 ? { exitCode: 3, stderr: pendingStderr } : { exitCode: 0 };
    });
    await requireNotarized([archive], propagating.runner, {
      say: (line) => logs.push(line),
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });
    expect(calls).toBe(4);
    expect(sleeps).toEqual([15_000, 22_500, 30_000]);
    expect(logs.some((line) => line.includes('waiting for Apple CloudKit ticket'))).toBe(
      true,
    );
    expect(logs.some((line) => line.includes('Apple CloudKit ticket confirmed'))).toBe(
      true,
    );

    // Red control 1: bounded budget expires cleanly and names attempt count and elapsed time.
    let budgetClockMs = 0;
    const budgetSleeps: number[] = [];
    let budgetCalls = 0;
    const neverPropagates = macTools(() => {
      budgetCalls += 1;
      return { exitCode: 3, stderr: pendingStderr };
    });
    await expect(
      requireNotarized([archive], neverPropagates.runner, {
        maxWaitMs: 60_000,
        initialDelayMs: 15_000,
        maxDelayMs: 30_000,
        now: () => budgetClockMs,
        sleep: async (ms) => {
          budgetSleeps.push(ms);
          budgetClockMs += ms;
        },
      }),
    ).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringMatching(/after 4 attempts over 60s/),
    });
    expect(budgetCalls).toBe(4);
    expect(budgetSleeps).toEqual([15_000, 22_500, 22_500]);

    // Red control 2: non-CloudKit codesign errors (e.g. unsigned binary) fail fast with zero retries.
    const unsignedSleeps: number[] = [];
    let unsignedCalls = 0;
    const unsigned = macTools(() => {
      unsignedCalls += 1;
      return { exitCode: 1, stderr: 'code object is not signed at all\n' };
    });
    await expect(
      requireNotarized([path.join(tree, 'bin/demo-tool')], unsigned.runner, {
        sleep: async (ms) => {
          unsignedSleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringContaining('code object is not signed at all'),
    });
    expect(unsignedCalls).toBe(1);
    expect(unsignedSleeps).toEqual([]);

    // Red control 3: stapled .app bundle fails fast without CloudKit waiting.
    const appPath = path.join(work, 'Demo.app');
    await mkdir(appPath, { recursive: true });
    const appSleeps: number[] = [];
    let appCalls = 0;
    const appRefused = macTools(() => {
      appCalls += 1;
      return { exitCode: 3, stderr: pendingStderr };
    });
    await expect(
      requireNotarized([appPath], appRefused.runner, {
        sleep: async (ms) => {
          appSleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({
      code: 'installable-release-not-notarized',
      message: expect.stringContaining('Demo.app'),
    });
    expect(appCalls).toBe(1);
    expect(appSleeps).toEqual([]);
  });
});

describe('the secrets of a publisher follow from the id of the product', () => {
  const secrets = (home: string, environment: Record<string, string> = {}) => ({
    id: 'demo-tool',
    home,
    environment,
  });

  test('the key is in variables on a runner and in a file on a Mac', async () => {
    const home = await roots('installable-key-');
    await expect(readReleaseKeys(secrets(home))).rejects.toMatchObject({
      code: 'installable-release-key-missing',
      message: expect.stringContaining('DEMO_TOOL_RELEASE_SIGNING_KEY'),
    });
    /* An unset secret of a runner is an empty text, and that is no key. */
    expect(
      await readReleaseKeys(
        secrets(home, {
          DEMO_TOOL_RELEASE_SIGNING_KEY: 'one',
          DEMO_TOOL_RELEASE_PREVIOUS_KEY: '',
        }),
      ),
    ).toEqual(['one\n']);
    const module = path.join(home, 'product.ts');
    await writeFile(
      module,
      `export const installer = ${JSON.stringify(demoInstaller satisfies ProductInstallerDeclaration)};\nexport const release = ${JSON.stringify(demoRelease)};\n`,
    );
    const run = async (...args: string[]) => {
      let out = '';
      const write = (text: string) => {
        out += text;
      };
      const code = await runDevkitCli({
        args: ['installable', ...args, '--product', module],
        cwd: home,
        env: { HOME: home },
        stdout: write,
        stderr: write,
      });
      return { code, out };
    };
    const made = await run('new-key');
    const file = path.join(home, '.config/demo-tool/release-signing.pem');
    expect(made.code).toBe(0);
    expect(made.out).toContain('BEGIN PUBLIC KEY');
    expect(made.out).not.toContain('PRIVATE KEY');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const key = await readFile(file, 'utf8');
    expect(await readReleaseKeys(secrets(home))).toEqual([key]);
    expect(await run('new-key')).toMatchObject({
      code: 1,
      out: expect.stringContaining('installable-release-key-exists'),
    });
    expect(await readFile(file, 'utf8')).toBe(key);

    /* What the module says about the release is enough: no second file, and no key on the command line. */
    await writePrograms(path.join(home, 'release'), '1.0.0');
    await writeFile(file, demoPrivateKey);
    expect(await run('seal', '--folder', 'release')).toMatchObject({
      code: 0,
      out: expect.stringContaining('signed with demo-2026'),
    });
    expect(await run('seal', '--folder', 'release', '--unsigned')).toMatchObject({
      code: 0,
      out: expect.stringContaining('unsigned'),
    });
    expect(
      await run('seal', '--folder', 'release', '--unsigned', '--key', file),
    ).toMatchObject({ code: 2 });
  });

  test('Apple is asked with a key or a profile, and a release without either stops', async () => {
    const home = await roots('installable-notary-');
    expect(await readNotaryCredentials(secrets(home))).toBeNull();
    const program = path.join(home, 'demo-tool');
    const { asked, runner } = macTools(() => ({}));
    await expect(
      notarizeRelease({ ...secrets(home), paths: [program], runner }),
    ).rejects.toMatchObject({ code: 'installable-release-notary-missing' });
    expect(asked).toEqual([]);
    await expect(
      readNotaryCredentials(secrets(home, { DEMO_TOOL_NOTARY_KEY: '/key.p8' })),
    ).rejects.toMatchObject({ code: 'installable-release-notary-incomplete' });
    expect(
      await readNotaryCredentials(
        secrets(home, {
          DEMO_TOOL_NOTARY_KEY: '/key.p8',
          DEMO_TOOL_NOTARY_KEY_ID: 'K1',
          DEMO_TOOL_NOTARY_ISSUER: 'team',
        }),
      ),
    ).toEqual({ keyPath: '/key.p8', keyId: 'K1', issuer: 'team' });
    await mkdir(path.join(home, '.config/demo-tool'), { recursive: true });
    await writeFile(path.join(home, '.config/demo-tool/notary-profile'), 'family\n');
    expect(await readNotaryCredentials(secrets(home))).toEqual({
      keychainProfile: 'family',
    });
  });

  test('a Mac of a workflow gets the identity in a keychain of its own and loses it again', async () => {
    const folder = await roots('installable-identity-');
    const environment = {
      RUNNER_TEMP: folder,
      APPLE_CERTIFICATE: Buffer.from('certificate').toString('base64'),
      APPLE_CERTIFICATE_PASSWORD: 'opens-it',
      APPLE_NOTARY_KEY: 'notary',
    };
    const { asked, runner } = macTools((args) =>
      args[0] === 'find-identity'
        ? {
            stdout: `  1) ${'A'.repeat(40)} "Developer ID Application: Example (ABCDE12345)"\n     1 valid identities found\n`,
          }
        : {},
    );
    expect(await importSigningIdentity({ environment, runner })).toEqual({
      identity: 'Developer ID Application: Example (ABCDE12345)',
      notaryKey: path.join(folder, 'notary.p8'),
    });
    expect(asked.map(([, step]) => step)).toEqual([
      'create-keychain',
      'set-keychain-settings',
      'unlock-keychain',
      'import',
      'set-key-partition-list',
      'list-keychains',
      'find-identity',
    ]);
    expect(await readdir(folder)).toEqual(['notary.p8']);
    await forgetSigningIdentity({ environment, runner });
    expect(asked.at(-1)?.[1]).toBe('delete-keychain');
    expect(await readdir(folder)).toEqual([]);

    const refusing = macTools((args) =>
      args[0] === 'import' ? { exitCode: 1, stderr: 'MAC verification failed' } : {},
    );
    const failure = await importSigningIdentity({
      environment,
      runner: refusing.runner,
    }).catch((cause: unknown) => String(cause));
    expect(failure).toContain('MAC verification failed');
    expect(failure).not.toContain('opens-it');
    expect(await readdir(folder)).toEqual([]);
    await expect(
      importSigningIdentity({ environment: {}, runner }),
    ).rejects.toMatchObject({ code: 'installable-release-identity-missing' });
  });
});
