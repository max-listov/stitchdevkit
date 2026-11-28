import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseHostRequirementContext } from '../src/contract/adapters.ts';
import { createChromiumPageProbe } from '../src/probes/chromium.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

/*
 * A `playwright` package that behaves as the real one does where this proof looks. The revision
 * it launches is its own (`revision.txt`). A launch finds the browser in a cache outside the
 * release root or says the executable does not exist. Its installer puts that revision into the
 * cache and marks it installed, skips a revision already marked unless it is forced, removes
 * every other revision unless it is told to keep them, says what it downloads on stdout and why
 * it failed on stderr, and fetches into the temporary directory it is given. Nothing is
 * downloaded.
 */
const FAKE_PLAYWRIGHT_MODULE = [
  "import { existsSync, readFileSync } from 'node:fs';",
  "const cache = new URL('../../../../browser-cache/', import.meta.url);",
  "const revision = readFileSync(new URL('./revision.txt', import.meta.url), 'utf8').trim();",
  "const mode = existsSync(new URL('mode', cache)) ? readFileSync(new URL('mode', cache), 'utf8') : '';",
  'export const chromium = {',
  '  async launch() {',
  "    const executable = new URL('shell-' + revision + '/chrome-headless-shell', cache);",
  '    if (!existsSync(executable))',
  '      throw new Error("launch: Executable doesn\'t exist at " + executable.pathname);',
  "    if (mode === 'missing-libraries')",
  "      throw new Error('launch: error while loading shared libraries: libnss3.so');",
  '    return { async close() {} };',
  '  },',
  '};',
  '',
].join('\n');

const FAKE_PLAYWRIGHT_CLI = [
  "import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
  "import { tmpdir } from 'node:os';",
  "import { join } from 'node:path';",
  "const cache = new URL('../../../../browser-cache/', import.meta.url);",
  "const revision = readFileSync(new URL('./revision.txt', import.meta.url), 'utf8').trim();",
  'mkdirSync(cache, { recursive: true });',
  'const argv = process.argv.slice(2);',
  'const said = { argv, keepsOthers: process.env.PLAYWRIGHT_SKIP_BROWSER_GC ?? null, download: tmpdir() };',
  "appendFileSync(new URL('installs.log', cache), JSON.stringify(said) + '\\n');",
  "const mode = existsSync(new URL('mode', cache)) ? readFileSync(new URL('mode', cache), 'utf8') : '';",
  "writeFileSync(join(tmpdir(), 'playwright-download-part'), 'partial');",
  "if (mode === 'killed') process.kill(process.pid, 'SIGKILL');",
  "if (mode === 'unreachable') {",
  "  console.log('Downloading Chrome Headless Shell from https://download.invalid/shell.zip');",
  "  console.error('error: connect ECONNREFUSED download.invalid');",
  "  console.log('Failed to install browsers');",
  '  process.exit(1);',
  '}',
  'if (!process.env.PLAYWRIGHT_SKIP_BROWSER_GC)',
  '  for (const entry of readdirSync(cache))',
  "    if (entry.startsWith('shell-') && entry !== 'shell-' + revision)",
  '      rmSync(new URL(entry, cache), { recursive: true });',
  "const marker = new URL('shell-' + revision + '/INSTALLATION_COMPLETE', cache);",
  "if (mode !== 'installs-nothing' && (argv.includes('--force') || !existsSync(marker))) {",
  "  mkdirSync(new URL('shell-' + revision + '/', cache), { recursive: true });",
  "  writeFileSync(new URL('shell-' + revision + '/chrome-headless-shell', cache), '');",
  "  writeFileSync(marker, '');",
  '}',
  '',
].join('\n');

interface Install {
  argv: string[];
  keepsOthers: string | null;
  download: string;
}

async function hostWithCandidate(
  revision: string,
  manifest: Record<string, unknown> = { bin: { playwright: 'command-line.js' } },
) {
  const root = await tempRoot('chromium-preparation-');
  const releaseRoot = path.join(root, 'release');
  const cache = path.join(root, 'browser-cache');
  const packageRoot = path.join(releaseRoot, 'app/node_modules/playwright');
  await mkdir(packageRoot, { recursive: true });
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(releaseRoot, 'app/package.json'), '{"type":"module"}\n');
  await writeFile(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name: 'playwright',
      version: '9.8.7',
      type: 'module',
      exports: { '.': './index.js', './package.json': './package.json' },
      ...manifest,
    }),
  );
  await writeFile(path.join(packageRoot, 'index.js'), FAKE_PLAYWRIGHT_MODULE);
  await writeFile(path.join(packageRoot, 'command-line.js'), FAKE_PLAYWRIGHT_CLI);
  await writeFile(path.join(packageRoot, 'revision.txt'), `${revision}\n`);
  const requirement = createChromiumPageProbe({
    id: 'page',
    url: 'https://example.com/',
    cwd: 'app',
    phase: 'post-activation',
  }).prerequisites?.[0];
  const prepare = requirement?.prepare;
  if (!requirement || !prepare) throw new Error('the Chromium probe prepares nothing');
  const context: ReleaseHostRequirementContext = {
    project: portableProject,
    sha: '0'.repeat(40),
    releaseRoot,
    stateRoot: path.join(root, 'state'),
    environment: {},
  };
  return {
    cache,
    packageRoot,
    prepare: () => prepare(context),
    check: () => requirement.check(context),
    mode: (mode: string) => writeFile(path.join(cache, 'mode'), mode),
    upgradePlaywright: (next: string) =>
      writeFile(path.join(packageRoot, 'revision.txt'), `${next}\n`),
    installs: async (): Promise<Install[]> =>
      (await Bun.file(path.join(cache, 'installs.log')).exists())
        ? (await readFile(path.join(cache, 'installs.log'), 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
    revisions: async () =>
      (await readdir(cache)).filter((entry) => entry.startsWith('shell-')).sort(),
  };
}

describe('the browser a Chromium probe launches', () => {
  test('is installed by the candidate’s own Playwright when the host does not hold it', async () => {
    const host = await hostWithCandidate('1248');

    await expect(host.check()).rejects.toThrow("Executable doesn't exist");
    expect(await host.installs()).toEqual([]);

    await host.prepare();
    await host.check();

    const installs = await host.installs();
    expect(installs.map(({ argv, keepsOthers }) => ({ argv, keepsOthers }))).toEqual([
      { argv: ['install', 'chromium', '--only-shell'], keepsOthers: '1' },
    ]);
    expect(await host.revisions()).toEqual(['shell-1248']);
    /* What the installer fetched went into a directory of its own, and that directory is gone. */
    expect(path.basename(installs[0]?.download ?? '')).toStartWith(
      'devkit-chromium-install',
    );
    expect(await Bun.file(installs[0]?.download ?? '').exists()).toBeFalse();
  });

  test('is installed through a command line the package names as one string', async () => {
    const host = await hostWithCandidate('1248', { bin: 'command-line.js' });

    await host.prepare();
    await host.check();

    expect(await host.installs()).toHaveLength(1);
  });

  test('is left alone when it launches: no installer runs', async () => {
    const host = await hostWithCandidate('1248');
    await host.prepare();

    await host.prepare();
    await host.check();

    expect(await host.installs()).toHaveLength(1);
  });

  test('of a newer Playwright is installed beside the one the serving release launches', async () => {
    const host = await hostWithCandidate('1248');
    await host.prepare();

    await host.upgradePlaywright('1254');
    await expect(host.check()).rejects.toThrow('shell-1254');
    await host.prepare();
    await host.check();

    expect(await host.revisions()).toEqual(['shell-1248', 'shell-1254']);
    /* The release that still serves launches its own revision as before. */
    await host.upgradePlaywright('1248');
    await host.check();
  });

  test('that the cache lost is installed again by the next release', async () => {
    const host = await hostWithCandidate('1254');
    await host.prepare();
    await rm(path.join(host.cache, 'shell-1254'), { recursive: true });

    await expect(host.check()).rejects.toThrow("Executable doesn't exist");
    await host.prepare();
    await host.check();

    expect(await host.installs()).toHaveLength(2);
  });

  test('that the cache marks installed without its executable is installed again, once', async () => {
    const host = await hostWithCandidate('1254');
    await host.prepare();
    await rm(path.join(host.cache, 'shell-1254/chrome-headless-shell'));

    await host.prepare();
    await host.check();

    /* The plain run is skipped by the installer's own marker; only then is the revision forced. */
    expect((await host.installs()).map((install) => install.argv)).toEqual([
      ['install', 'chromium', '--only-shell'],
      ['install', 'chromium', '--only-shell'],
      ['install', 'chromium', '--only-shell', '--force'],
    ]);
  });

  test('that cannot be downloaded refuses with what the installer said on both channels', async () => {
    const host = await hostWithCandidate('1254');
    await host.mode('unreachable');

    const refusal = await host.prepare().then(
      () => 'prepared',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(refusal).toStartWith(
      'The installer of Playwright 9.8.7 could not install its Chromium (exit 1): ',
    );
    expect(refusal).toContain(
      'Downloading Chrome Headless Shell from https://download.invalid',
    );
    expect(refusal).toContain('Failed to install browsers');
    expect(refusal).toContain('error: connect ECONNREFUSED download.invalid');
    expect(await host.revisions()).toEqual([]);
    await expect(host.check()).rejects.toThrow('Chromium launch failed');
    /* The part it fetched before it failed is not left on the host. */
    expect(
      await Bun.file((await host.installs())[0]?.download ?? '').exists(),
    ).toBeFalse();
  });

  test('whose installer is killed refuses with the signal and leaves no partial download', async () => {
    const host = await hostWithCandidate('1254');
    await host.mode('killed');

    await expect(host.prepare()).rejects.toThrow(
      'The installer of Playwright 9.8.7 could not install its Chromium (signal SIGKILL)',
    );

    const [install] = await host.installs();
    expect(await Bun.file(install?.download ?? '').exists()).toBeFalse();
  });

  test('that fails to launch for another reason is not downloaded a second time', async () => {
    const host = await hostWithCandidate('1254');
    await host.prepare();
    await host.mode('missing-libraries');

    await expect(host.prepare()).rejects.toThrow(
      'Chromium launch failed after its installation',
    );
    await expect(host.prepare()).rejects.toThrow('error while loading shared libraries');

    expect(
      (await host.installs()).map((install) => install.argv.includes('--force')),
    ).toEqual([false, false, false]);
  });

  test('that no installation brings refuses with the launch failure', async () => {
    const host = await hostWithCandidate('1254');
    await host.mode('installs-nothing');

    await expect(host.prepare()).rejects.toThrow(
      'Chromium launch failed after its installation',
    );
    await expect(host.prepare()).rejects.toThrow("Executable doesn't exist");
  });

  test('of a candidate without a playwright package refuses with that and with what the launch said', async () => {
    const host = await hostWithCandidate('1254');
    await rm(host.packageRoot, { recursive: true });

    const refusal = await host.prepare().then(
      () => 'prepared',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(refusal).toStartWith('No playwright package resolves from ');
    expect(refusal).toContain('so its Chromium cannot be installed. The launch said: ');
    expect(refusal).toContain('playwright');
    expect(await host.installs()).toEqual([]);
  });

  test('of a playwright package that names no command line refuses with that', async () => {
    const host = await hostWithCandidate('1254', {});

    await expect(host.prepare()).rejects.toThrow('names no command line');
    expect(await host.installs()).toEqual([]);
  });
});
