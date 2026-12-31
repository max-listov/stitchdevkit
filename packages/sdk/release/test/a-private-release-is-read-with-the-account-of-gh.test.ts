import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import {
  type ProductInstallerDeclaration,
  renderProductInstaller,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { commonRelease, demoInstaller } from './fixtures/installable-common.ts';
import { demoProduct } from './fixtures/installable-demo.ts';
import { installerMachine, SYSTEM_PATH } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();
const { repository } = demoProduct;
const shared: ProductInstallerDeclaration = {
  ...demoInstaller,
  product: { ...demoProduct, tagPrefix: 'demo-v' },
};

/** The programs of this computer without its `gh`. */
async function programsWithoutGh(): Promise<string> {
  const folder = await roots('installer-programs-');
  const seen = new Set(['gh', 'curl']);
  for (const from of SYSTEM_PATH.split(':')) {
    for (const name of await readdir(from).catch(() => [])) {
      if (seen.has(name)) continue;
      seen.add(name);
      await symlink(path.join(from, name), path.join(folder, name));
    }
  }
  return folder;
}

/**
 * GitHub with releases, and a computer whose `curl` finds it there. The real curl asks, so its codes and its
 * words are its own. `gh` answers for somebody who has signed in, for somebody who has not, or is absent.
 */
async function github(options: {
  readonly declaration?: ProductInstallerDeclaration;
  readonly releases: Readonly<Record<string, string>>;
  readonly tags?: readonly string[];
  readonly isPrivate?: boolean;
  /** A tag GitHub does not answer for now. */
  readonly silentAbout?: string;
  /** Tags whose release was made before this installer: it is there and has none of its files. */
  readonly older?: readonly string[];
  /** A file GitHub lists and does not give for now. */
  readonly stuck?: string;
  readonly gh: 'signed in' | 'signed out' | 'absent';
  /** The curl 8.14.1 of macOS 27.3: with `--retry` it ends with 0 after an answer that `--fail` refuses. */
  readonly curlForgets?: boolean;
  /** Where `gh` is: on the PATH, or where Homebrew or the person puts it and a service does not look. */
  readonly ghIn?: 'path' | 'brew' | 'home';
}) {
  const { declaration = demoInstaller, releases, isPrivate = false } = options;
  const site = await roots('installer-github-');
  for (const [tag, version] of Object.entries(releases))
    await cp(
      await commonRelease(
        path.join(await roots('installer-release-'), 'r'),
        version,
        declaration,
      ),
      path.join(site, tag),
      { recursive: true },
    );
  const older = options.older ?? [];
  for (const tag of older) await writeFileUnder(site, `${tag}/demo-tool.zip`);
  const latest = [...Object.keys(releases), ...older].at(-1) ?? '';
  /* What GitHub says of each release itself. */
  for (const tag of [...Object.keys(releases), ...older])
    await writeFileUnder(
      site,
      `pages/${tag}`,
      JSON.stringify(
        {
          tag_name: tag,
          assets: (await readdir(path.join(site, tag))).map((name) => ({ name })),
        },
        null,
        2,
      ),
    );
  if (options.stuck) await rm(path.join(site, options.stuck));
  const refs = (options.tags ?? Object.keys(releases)).map((tag) => ({
    ref: `refs/tags/${tag}`,
  }));
  await writeFile(path.join(site, 'refs.json'), JSON.stringify(refs));
  const web: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async ({ url }) => {
      const asked = new URL(url).pathname.slice(1);
      web.push(asked);
      if (options.silentAbout && asked.includes(options.silentAbout))
        return new Response('Forbidden', { status: 403 });
      if (isPrivate) return new Response('Not Found', { status: 404 });
      if (asked === `api/repos/${repository}/git/matching-refs/tags/demo-v`)
        return Response.json(refs, { status: 200 });
      const file = Bun.file(
        path.join(
          site,
          asked
            .replace(`api/repos/${repository}/releases/latest`, `pages/${latest}`)
            .replace(`api/repos/${repository}/releases/tags/`, 'pages/')
            .replace(`web/${repository}/releases/`, '')
            .replace(/^latest\/download/, latest)
            .replace(/^download\//, ''),
        ),
      );
      return (await file.exists())
        ? new Response(file)
        : new Response('Not Found', { status: 404 });
    },
  });
  const [programs, tools] = [await programsWithoutGh(), await roots('installer-tools-')];
  await writeFileExactMode(
    path.join(tools, 'curl'),
    `#!/bin/sh
for word in "$@"; do
  shift
  case "$word" in
    https://github.com/*) word="http://127.0.0.1:${server.port}/web/\${word#https://github.com/}" ;;
    https://api.github.com/*) word="http://127.0.0.1:${server.port}/api/\${word#https://api.github.com/}" ;;
    =https) word='=http' ;;
  esac
  set -- "$@" "$word"
done
'${Bun.which('curl', { PATH: SYSTEM_PATH })}' "$@"
code=$?
[ $code -ne 22 ] || exit ${options.curlForgets ? 0 : 22}
exit $code
`,
    { mode: 0o755 },
  );
  const machine = await installerMachine({ PATH: `${tools}:${programs}` });
  const brew = await roots('installer-brew-');
  const place = { path: tools, brew, home: machine.file('.local/bin') };
  const ghFolder = place[options.ghIn ?? 'path'];
  await mkdir(ghFolder, { recursive: true });
  if (options.gh !== 'absent')
    await writeFileExactMode(
      path.join(ghFolder, 'gh'),
      `#!/bin/sh
cat >/dev/null
printf '%s\\n' "$*" >>'${site}/gh'
if [ '${options.gh}' = 'signed out' ]; then echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4; fi
case "$1 $2" in
  'release view') echo '${latest}' ;;
  'release download') cp "${site}/$3/$7" "\${10}" 2>/dev/null || { echo 'no assets match the file pattern' >&2; exit 1; } ;;
  'api repos/${repository}/releases/tags/'*) cat "${site}/pages/\${2##*/}" 2>/dev/null || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; } ;;
  'api '*) cat '${site}/refs.json' ;;
esac
`,
      { mode: 0o755 },
    );
  /* This computer may have a `gh` with a real account in these folders. */
  const rendered = renderProductInstaller(declaration);
  expect(rendered).toContain(BREW_FOLDERS);
  const script = rendered.replace(BREW_FOLDERS, brew);
  /* As a person runs it: the script is the input of the shell. */
  const spoken = (...words: string[]) =>
    machine.run([
      '-c',
      'script=$1; shift; printf "%s" "$script" | /bin/sh -s -- "$@"',
      'sh',
      script,
      ...words,
    ]);
  return {
    ...machine,
    site,
    web,
    asked: async () =>
      (await readFile(path.join(site, 'gh'), 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean),
    spoken,
    piped: (...words: string[]) => spoken('--json', ...words),
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

/** Where Homebrew and a person's own installs keep programs, as the installer looks for `gh`. */
const BREW_FOLDERS = '/opt/homebrew/bin:/usr/local/bin';

async function writeFileUnder(folder: string, name: string, text = ''): Promise<void> {
  await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
  await writeFile(path.join(folder, name), text);
}

const NO_ACCESS = `${repository} has no such release, or it is private and this computer may not read it. Sign in and run the same command again: gh auth login`;

test('a private release is installed with the account of gh, after one question without it', async () => {
  await using world = await github({
    releases: { 'v1.0.0': '1.0.0', 'v1.1.0': '1.1.0' },
    isPrivate: true,
    gh: 'signed in',
  });
  expect(await world.piped('--version', '1.0.0')).toMatchObject({ exitCode: 0 });
  expect(await world.read('service')).toBe('1.0.0');
  expect(world.web).toEqual([`web/${repository}/releases/download/v1.0.0/SHA256SUMS`]);
  const latest = await world.piped();
  expect(latest).toMatchObject({ exitCode: 0 });
  expect(await world.read('service')).toBe('1.1.0');
  /* The refusal was answered, so nobody reads of it. */
  expect(latest.stderr).not.toContain('404');
  expect(world.web).toHaveLength(2);
});

test('the account proves nothing: a changed file is refused as before', async () => {
  await using world = await github({
    releases: { 'v1.0.0': '1.0.0' },
    isPrivate: true,
    gh: 'signed in',
  });
  await writeFile(path.join(world.site, 'v1.0.0/SHA256SUMS'), 'changed\n');
  expect(await world.piped()).toMatchObject({
    exitCode: 3,
    reason: expect.stringContaining('signature'),
  });
  expect(await Bun.file(world.command).exists()).toBe(false);
});

test('without an account the refusal says both reasons and the command', async () => {
  for (const gh of ['signed out', 'absent'] as const) {
    await using world = await github({
      releases: { 'v1.0.0': '1.0.0' },
      isPrivate: true,
      gh,
    });
    expect({ gh, ...(await world.piped()) }).toMatchObject({
      gh,
      exitCode: 3,
      stdout: '',
      reason: NO_ACCESS,
    });
    expect(await Bun.file(world.command).exists()).toBe(false);
  }
});

test('a curl that forgets its exit code after a refusal changes nothing', async () => {
  await using outside = await github({
    releases: { 'v1.0.0': '1.0.0' },
    isPrivate: true,
    gh: 'absent',
    curlForgets: true,
  });
  expect(await outside.piped()).toMatchObject({ exitCode: 3, reason: NO_ACCESS });
  await using inside = await github({
    releases: { 'v1.0.0': '1.0.0' },
    isPrivate: true,
    gh: 'signed in',
    curlForgets: true,
  });
  expect(await inside.piped()).toMatchObject({ exitCode: 0 });
  expect(await inside.read('service')).toBe('1.0.0');
  /* The newest tag has no release yet, so the one before it is taken. */
  await using among = await github({
    declaration: shared,
    releases: { 'demo-v1.10.0': '1.10.0' },
    tags: ['demo-v1.10.0', 'demo-v1.11.0'],
    gh: 'absent',
    curlForgets: true,
  });
  expect(await among.piped()).toMatchObject({ exitCode: 0 });
  expect(await among.read('service')).toBe('1.10.0');
});

test('gh is asked after a refusal and after nothing else', async () => {
  await using open = await github({ releases: { 'v1.0.0': '1.0.0' }, gh: 'signed in' });
  expect(await open.piped()).toMatchObject({ exitCode: 0 });
  expect(await open.asked()).toEqual([]);

  const gone = await github({ releases: { 'v1.0.0': '1.0.0' }, gh: 'signed in' });
  await gone[Symbol.asyncDispose]();
  const lost = await gone.piped();
  expect(lost).toMatchObject({
    exitCode: 3,
    reason: expect.stringContaining('Check the connection'),
  });
  expect(lost.stderr).toContain('curl:');
  expect(await gone.asked()).toEqual([]);
});

test('a product that shares its repository is found among its own tags', async () => {
  const releases = {
    'demo-v1.9.0': '1.9.0',
    'demo-v1.10.0': '1.10.0',
    'v7.0.0': '1.0.0',
  };
  /* 1.11.0 is being published: its tag is there and its release is not. */
  const tags = [
    'demo-v1.10.0',
    'demo-v1.11.0',
    'demo-v1.9.0',
    'demo-v2.0.0-beta.1',
    'demo-v3',
  ];
  for (const isPrivate of [false, true]) {
    await using world = await github({
      declaration: shared,
      releases,
      tags,
      isPrivate,
      gh: 'signed in',
    });
    expect(await world.piped()).toMatchObject({ exitCode: 0 });
    expect(await world.read('service')).toBe('1.10.0');
    expect(world.web.filter((asked) => asked.includes('latest'))).toEqual([]);
    expect((await world.asked()).length > 0).toBe(isPrivate);
  }
  await using empty = await github({
    declaration: shared,
    releases: {},
    tags: ['demo-v2.0.0-beta.1'],
    gh: 'signed in',
  });
  expect(await empty.piped()).toMatchObject({
    exitCode: 3,
    reason: `${repository} has no release of Demo Tool yet.`,
  });
  expect(renderProductInstaller(shared)).toContain(
    `https://github.com/${repository}/releases/download/demo-v<version>/install.sh`,
  );
});

test('a newest version that cannot be read now is no reason to install an older one', async () => {
  await using world = await github({
    declaration: shared,
    releases: { 'demo-v1.10.0': '1.10.0' },
    tags: ['demo-v1.10.0', 'demo-v1.11.0'],
    isPrivate: true,
    silentAbout: 'demo-v1.11.0',
    gh: 'signed in',
  });
  expect(await world.piped()).toMatchObject({ exitCode: 3 });
  expect(await Bun.file(world.command).exists()).toBe(false);
});

test('gh is found where a window or a service does not look, and the person still reads of their PATH', async () => {
  for (const ghIn of ['brew', 'home'] as const) {
    await using world = await github({
      releases: { 'v1.0.0': '1.0.0' },
      isPrivate: true,
      gh: 'signed in',
      ghIn,
    });
    expect({ ghIn, ...(await world.spoken()) }).toMatchObject({
      ghIn,
      exitCode: 0,
      stdout: expect.stringContaining('Add it to your PATH'),
    });
    expect(await world.read('service')).toBe('1.0.0');
  }
});

test('a release without the files of this installer is said to be there', async () => {
  const cases = [
    { isPrivate: true, gh: 'signed in', declaration: demoInstaller, tag: 'v0.6.1' },
    { isPrivate: false, gh: 'absent', declaration: demoInstaller, tag: 'v0.6.1' },
    { isPrivate: true, gh: 'signed in', declaration: shared, tag: 'demo-v1.11.0' },
    { isPrivate: false, gh: 'absent', declaration: shared, tag: 'demo-v1.11.0' },
  ] as const;
  for (const { tag, ...one } of cases) {
    await using world = await github({
      ...one,
      /* An older version that could be installed is not taken in its place. */
      releases: one.declaration === shared ? { 'demo-v1.10.0': '1.10.0' } : {},
      tags: ['demo-v1.10.0', 'demo-v1.11.0'],
      older: [tag],
    });
    const { reason, exitCode } = await world.piped();
    const named = one.declaration === shared || one.isPrivate ? ` ${tag}` : '';
    expect({ tag, exitCode, reason }).toEqual({
      tag,
      exitCode: 3,
      reason: `${repository} has the release${named}, but without SHA256SUMS, so this installer cannot install it. Nothing was installed.`,
    });
    expect(await Bun.file(world.command).exists()).toBe(false);
  }
});

test('a file that the release lists and does not give is a matter of the connection', async () => {
  await using world = await github({
    releases: { 'v1.0.0': '1.0.0' },
    stuck: 'v1.0.0/SHA256SUMS',
    isPrivate: true,
    gh: 'signed in',
  });
  expect(await world.piped()).toMatchObject({
    exitCode: 3,
    reason: expect.stringContaining('Check the connection'),
  });
});
