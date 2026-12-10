import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { packageArchiveName } from '../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { parseHostAppsInstallOptions } from '../src/host-apps/install-cli-options.ts';

/*
 * A node updates by installing the package of the next version with `bun add` and running that
 * version's own installer, called by the updater of the version it is on. Everything the old
 * updater relies on is a contract between two versions: the archive's name, the installer's
 * command name and the arguments it sends. These are frozen here as an updater of 0.225 sends them,
 * so a later installer that would refuse an older updater fails this test instead of every node.
 */

const PACKAGE = path.resolve(import.meta.dir, '../../package.json');
const UPDATER_SENDS = [
  '--target-root',
  '/',
  '--expected-authority',
  '/var/lib/stitchdevkit/update/expected-authority.json',
  '--cancellation-file',
  '/var/lib/stitchdevkit/update/cancellation.json',
  '--home-directory',
  '/home/operator',
];

test('the installer accepts the invocation an updater of 0.225 sends', () => {
  expect(parseHostAppsInstallOptions(UPDATER_SENDS)).toMatchObject({
    targetRoot: '/',
    expectedAuthority: '/var/lib/stitchdevkit/update/expected-authority.json',
    cancellationFile: '/var/lib/stitchdevkit/update/cancellation.json',
    homeDirectory: '/home/operator',
  });
  /* The shortest call an updater makes: no authority to expect, no home of its own. */
  expect(
    parseHostAppsInstallOptions(['--target-root', '/', '--cancellation-file', '/c.json']),
  ).toMatchObject({ targetRoot: '/', cancellationFile: '/c.json' });
});

test('the package an updater adds and the installer it runs keep their names', async () => {
  expect(packageArchiveName(DEVKIT_PACKAGE_NAME, '0.225.0')).toBe(
    'stitchdevkit-0.225.0.tgz',
  );
  const manifest = JSON.parse(await readFile(PACKAGE, 'utf8'));
  expect(manifest.name).toBe('stitchdevkit');
  /*
   * The updater of the previous release looks the installer up by this bin name in the candidate it
   * adds, so the name stays until no node runs that updater; the current updater reads the same
   * program from the package's entrypoints.
   */
  expect(manifest.bin).toEqual({ devkit: './release/src/devkit-cli.ts' });
  expect(manifest.entrypoints['apps-install']).toBe(
    './release/src/host-apps/install-cli.ts',
  );
  /* The updater that calls it names the same program and sends the same arguments. */
  const updater = await readFile(
    path.resolve(import.meta.dir, '../src/node/update/apply.ts'),
    'utf8',
  );
  expect(updater).toContain("'apps-install'");
  for (const flag of [
    '--target-root',
    '--expected-authority',
    '--cancellation-file',
    '--home-directory',
  ])
    expect(updater).toContain(`'${flag}'`);
});
