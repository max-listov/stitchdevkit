import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { whyNotHere } from '../src/installable-release/proof-machine.ts';

const roots = temporaryRoots();

/*
 * The first macOS product proved itself against one application in `/Applications`, shared by every
 * clean home folder of the proof. The account and the installer say so before anything is installed.
 */
test('an installer of a machine-wide application is not proved under an account that may write there', async () => {
  const root = await roots('installable-machine-');
  const applications = path.join(root, 'Applications');
  await mkdir(applications);
  const ask = async (
    script: string,
    options: { platform?: NodeJS.Platform; at?: string } = {},
  ) => {
    const installer = path.join(root, 'install.sh');
    await writeFile(installer, script);
    return await whyNotHere({
      installers: [installer],
      platform: options.platform ?? 'darwin',
      applications: options.at ?? applications,
    });
  };
  const shared = 'APP="/Applications/Demo.app"\nmv "$NEW" "$APP"\n';
  expect(await ask(shared)).toContain('share one installed application');
  expect(await ask('DEST=/Applications\n')).toContain('share one installed application');

  /* An account that may not write there, another system, and an application of the home folder. */
  expect(await ask(shared, { at: path.join(root, 'absent') })).toBeNull();
  expect(await ask(shared, { platform: 'linux' })).toBeNull();
  for (const own of [
    'APP="$HOME/Applications/Demo.app"\n',
    ['APP="$', '{HOME}/Applications/Demo.app"\n'].join(''),
    'mkdir -p ~/Applications\n',
  ])
    expect(await ask(own)).toBeNull();
});
