import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import { launchdCommandOwner } from '../src/supervisor/launchd-application.ts';
import {
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
  unstampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  launchdJobLaunch,
  signOwnedLaunchdPlist,
} from '../src/supervisor/launchd-signed-launcher.ts';

/*
 * macOS files a LaunchAgent, its Login Items row and its children's permission requests under the
 * program launchd starts. A job of `devkit process` or `devkit dev` is started through the signed
 * StitchDevKit launcher with `AssociatedBundleIdentifiers` naming its bundle, so it is the app's,
 * not the interpreter's. A plist written before that is moved in place, keeping every other key; a
 * plist that associates a bundle with an unsigned program, or one StitchDevKit does not own, is
 * refused with the reason.
 */

const LAUNCHER = {
  executable:
    '/Users/fixture-user/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
  bundleIdentifier: 'com.stitchdevkit.agent',
};
const COMMAND: [string, ...string[]] = ['/opt/homebrew/bin/bun', 'run', 'src/server.ts'];

function render(launcher: typeof LAUNCHER | null, command = COMMAND) {
  return renderManagedLaunchdPlist({
    label: 'com.stitchdevkit.process.api',
    programArguments: command,
    launcher,
    workingDirectory: '/Users/fixture-user/api',
    homeDir: '/Users/fixture-user',
    env: { NODE_ENV: 'development' },
    port: 4100,
    runAtLoad: true,
    keepAlive: { successfulExit: false },
    throttleInterval: 2,
    exitTimeoutSec: 10,
    standardOutPath: '/Users/fixture-user/logs/api.log',
    standardErrorPath: '/Users/fixture-user/logs/api.log',
  });
}

const listed = (xml: string, key: string) => {
  const value = parsePlistDict(xml).get(key);
  return value?.kind === 'array'
    ? value.items.map((item) => (item.kind === 'string' ? item.value : '?'))
    : null;
};

describe('a managed LaunchAgent and the signed launcher', () => {
  test('is rendered to start its command through the launcher under its bundle', async () => {
    const xml = await render(LAUNCHER);
    expect(listed(xml, 'ProgramArguments')).toEqual([LAUNCHER.executable, ...COMMAND]);
    expect(listed(xml, 'AssociatedBundleIdentifiers')).toEqual([
      LAUNCHER.bundleIdentifier,
    ]);
    expect(launchdJobLaunch(xml, LAUNCHER)).toEqual({ launch: 'signed' });
    /* The PATH a job sees is still built for the command it runs, not for the launcher. */
    const environment = parsePlistDict(xml).get('EnvironmentVariables');
    const pathValue =
      environment?.kind === 'dict' ? environment.entries.get('PATH') : undefined;
    expect(pathValue?.kind === 'string' ? pathValue.value : '').toContain(
      '/opt/homebrew/bin',
    );
  });

  test('says how a job is started: directly, or with a bundle and no signed program', async () => {
    const direct = await render(null);
    expect(launchdJobLaunch(direct, LAUNCHER)).toEqual({
      launch: 'direct',
      program: COMMAND[0],
    });
    const lonely = direct.replace(
      '    <key>ProgramArguments</key>',
      '    <key>AssociatedBundleIdentifiers</key>\n    <array>\n      <string>com.stitchdevkit.agent</string>\n    </array>\n    <key>ProgramArguments</key>',
    );
    expect(launchdJobLaunch(lonely, LAUNCHER)).toEqual({
      launch: 'mismatched',
      reason: `AssociatedBundleIdentifiers names com.stitchdevkit.agent, but the job starts ${COMMAND[0]}, not the signed launcher ${LAUNCHER.executable}`,
    });
    const otherBundle = (await render(LAUNCHER)).replace(
      '<string>com.stitchdevkit.agent</string>',
      '<string>org.example.other</string>',
    );
    expect(launchdJobLaunch(otherBundle, LAUNCHER).launch).toBe('mismatched');
  });

  test('moves a direct plist to the launcher in place, keeping every other key and its owner', async () => {
    const metadata = { name: 'api', executable: 'bun', args: ['run', 'src/server.ts'] };
    const direct = stampManagedLaunchdPlist(await render(null), 'quick-run', metadata);
    const moved = signOwnedLaunchdPlist(direct.contents, 'quick-run', LAUNCHER);
    if (moved.status !== 'migrated') throw new Error('a direct plist was not moved');
    const owned = unstampManagedLaunchdPlist(moved.contents, 'quick-run');
    expect(owned?.metadata).toEqual(metadata);
    /* The moved plist is the one a fresh render with the launcher gives. */
    expect(owned?.body).toBe(await render(LAUNCHER));
    expect(signOwnedLaunchdPlist(moved.contents, 'quick-run', LAUNCHER)).toEqual({
      status: 'signed',
    });
  });

  test('refuses to move a plist it does not own, or one with a bundle and no signed program', async () => {
    expect(() => signOwnedLaunchdPlist(direct(), 'quick-run', LAUNCHER)).toThrow(
      'the plist is not owned by StitchDevKit',
    );
    const lonely = stampManagedLaunchdPlist(
      (await render(null)).replace(
        '    <key>ProgramArguments</key>',
        '    <key>AssociatedBundleIdentifiers</key>\n    <array>\n      <string>com.stitchdevkit.agent</string>\n    </array>\n    <key>ProgramArguments</key>',
      ),
      'quick-run',
      { name: 'api' },
    );
    expect(() => signOwnedLaunchdPlist(lonely.contents, 'quick-run', LAUNCHER)).toThrow(
      'launchd-plist-invalid: AssociatedBundleIdentifiers names com.stitchdevkit.agent, but the job starts',
    );
    /* A plist owned as a DEV stand role is not a quick-run plist. */
    const stand = stampManagedLaunchdPlist(await render(null), 'dev-stand', { id: 'x' });
    expect(() => signOwnedLaunchdPlist(stand.contents, 'quick-run', LAUNCHER)).toThrow(
      'not owned by StitchDevKit',
    );
  });
});

function direct(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '  <dict>',
    '    <key>Label</key>',
    '    <string>com.example.foreign</string>',
    '    <key>ProgramArguments</key>',
    '    <array>',
    '      <string>/usr/bin/true</string>',
    '    </array>',
    '  </dict>',
    '</plist>',
    '',
  ].join('\n');
}

const tempRoot = temporaryRoots();

test('a verified application runs only its own command and survives restart with the same arguments', async () => {
  const root = await tempRoot('app-owner-');
  const bundle = path.join(root, 'Fixture App.app');
  const binary = path.join(bundle, 'Contents/MacOS/Fixture App');
  await mkdir(path.dirname(binary), { recursive: true });
  await writeFile(binary, 'fixture');
  const command: [string, ...string[]] = [binary, '--service', 'two words'];
  const checks: string[][] = [];
  const verify = async (argv: string[]) => {
    checks.push(argv);
    if (argv[2] === 'CFBundleExecutable') return 'Fixture App';
    if (argv[2] === 'CFBundleIdentifier') return 'example.fixture';
    return '';
  };
  expect(await launchdCommandOwner(COMMAND[0], LAUNCHER, verify)).toBe(LAUNCHER);
  expect(checks).toEqual([]);
  const owner = await launchdCommandOwner(binary, LAUNCHER, verify);
  expect(checks.at(-1)).toEqual([
    '/usr/bin/codesign',
    '--verify',
    '--strict',
    '-R=anchor apple generic and identifier "example.fixture"',
    bundle,
  ]);
  const xml = await render(owner, command);
  expect(listed(xml, 'ProgramArguments')).toEqual(command);
  expect(listed(xml, 'AssociatedBundleIdentifiers')).toEqual(['example.fixture']);
  expect(launchdJobLaunch(xml, owner)).toEqual({ launch: 'signed' });
  expect(
    launchdJobLaunch(xml.replace('example.fixture', 'example.other'), owner).launch,
  ).toBe('mismatched');
  const altered = xml.replace(
    '<key>Label</key>',
    '<key>Program</key><string>/bin/false</string><key>Label</key>',
  );
  expect(launchdJobLaunch(altered, owner).launch).toBe('mismatched');
  await expect(render(owner)).rejects.toThrow('Only the verified main executable');
  const owned = stampManagedLaunchdPlist(await render(null, command), 'quick-run', {
    name: 'fixture',
  });
  const result = signOwnedLaunchdPlist(owned.contents, 'quick-run', owner);
  if (result.status !== 'migrated')
    throw new Error('Expected the direct application to be associated');
  expect(unstampManagedLaunchdPlist(result.contents, 'quick-run')?.body).toBe(xml);
  expect(signOwnedLaunchdPlist(result.contents, 'quick-run', owner)).toEqual({
    status: 'signed',
  });
  await expect(
    launchdCommandOwner(binary, LAUNCHER, async (argv) => {
      if (argv[0] === '/usr/bin/codesign') throw new Error('invalid signature');
      return verify(argv);
    }),
  ).rejects.toThrow('invalid signature');
  await expect(
    launchdCommandOwner(path.join(path.dirname(binary), 'Other'), LAUNCHER, verify),
  ).rejects.toThrow('own main executable');
  const linked = path.join(root, 'Other.app/Contents/MacOS/Fixture App');
  await mkdir(path.dirname(linked), { recursive: true });
  await symlink(binary, linked);
  await expect(launchdCommandOwner(linked, LAUNCHER, verify)).rejects.toThrow(
    'own main executable',
  );
});
