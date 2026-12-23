import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { releaseDeployConfigOf } from '../src/release/project-declaration.ts';
import { inspectStaticSiteProducer } from '../src/static-site/static-site-producer-readiness.ts';
import { defineStaticSiteRelease } from '../src/static-site/static-site-release.ts';

/*
 * A repository's gates are its `.devkit/gate.json`, or else the default gate of its `package.json`
 * scripts — the rule a first installation and `devkit-verify --gate` follow. A site follows it too:
 * its declaration may pass the scripts (and the passport) instead of a declaration file, and the
 * release runs the gates an update would, the quality step included when the passport owes it.
 */

const tempRoot = temporaryRoots();
const SCRIPTS = {
  build: 'astro build',
  check: 'astro check',
  lint: 'biome check .',
  test: 'bun test',
};
const PASSPORT = {
  schemaVersion: 1,
  identity: { repositoryId: 'owner/landing' },
  rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
};

function site(gate: Parameters<typeof defineStaticSiteRelease>[0]['site']['gate']) {
  return defineStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**', 'package.json', 'bun.lock'],
      scripts: { build: 'build' },
      gate,
      serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: { branch: 'main' },
  });
}

const gatesOf = (release: ReturnType<typeof site>) =>
  Object.entries(release.project.componentCommands?.gates ?? {}).map(([id, gate]) => [
    id,
    [gate.executable, ...gate.args].join(' '),
  ]);

test('the gates of a site without a declaration file are the default gate of its scripts', () => {
  expect(gatesOf(site({ packageScripts: SCRIPTS }))).toEqual([
    ['landing-check', 'bun run check'],
    ['landing-lint', 'bun run lint'],
    ['landing-test', 'bun run test'],
    ['landing-build', 'bun run build'],
  ]);
  /* A passport with rules owes the quality step, run as an update runs it. */
  expect(gatesOf(site({ packageScripts: SCRIPTS, passport: PASSPORT }))).toEqual([
    ['landing-check', 'bun run check'],
    ['landing-lint', 'bun run lint'],
    ['landing-quality', 'bun devkit quality check'],
    ['landing-test', 'bun run test'],
    ['landing-build', 'bun run build'],
  ]);
  /* Without a `test` script there is no default gate, and the declaration says which script is missing. */
  expect(() =>
    site({ packageScripts: { build: 'astro build', check: 'astro check' } }),
  ).toThrow('package.json is missing required default gate script(s): test');
  /* A declaration file is still the gates, as written. */
  expect(gatesOf(site({ schemaVersion: 1, commands: ['bun run check'] }))).toEqual([
    ['landing-check', 'bun run check'],
  ]);
});

async function repository(scripts: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-site-default-gate-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'landing', scripts }),
  );
  await git(root, 'init', '-b', 'main');
  return root;
}

const gateCheckOf = async (root: string, release: ReturnType<typeof site>) =>
  (
    await inspectStaticSiteProducer(
      releaseDeployConfigOf({ staticSiteRelease: release }, root),
    )
  ).find((check) => check.id === 'gate-declaration');

test('the first release is ready on the gates of the scripts, and names a declaration that differs', async () => {
  const root = await repository(SCRIPTS);
  const derived = site({ packageScripts: SCRIPTS });
  expect(await gateCheckOf(root, derived)).toMatchObject({
    status: 'ready',
    detail:
      'the release runs the gates of the package.json scripts, as an update does without .devkit/gate.json: bun run check, bun run lint, bun run test, bun run build',
  });
  /* A release that runs other gates than the scripts give is named against them. */
  expect(
    await gateCheckOf(root, site({ schemaVersion: 1, commands: ['bun run check'] })),
  ).toMatchObject({
    status: 'conflicting',
    detail:
      'an update without .devkit/gate.json runs the gates of the package.json scripts, bun run check, bun run lint, bun run test, bun run build, and the release runs bun run check',
  });
  /* A declaration file, once written, is the gates: the derived release is named against it. */
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun run check'] }),
  );
  expect((await gateCheckOf(root, derived))?.status).toBe('conflicting');
});

test('a repository whose scripts give no default gate is told which script and the command that declares one', async () => {
  const root = await repository({ build: 'astro build', check: 'astro check' });
  const check = await gateCheckOf(
    root,
    site({ schemaVersion: 1, commands: ['bun run check'] }),
  );
  expect(check?.status).toBe('missing');
  expect(check?.detail).toContain(
    'package.json is missing required default gate script(s): test',
  );
  expect(check?.remediation).toBe(`devkit gate-declaration '${root}' --scripts check`);
});
