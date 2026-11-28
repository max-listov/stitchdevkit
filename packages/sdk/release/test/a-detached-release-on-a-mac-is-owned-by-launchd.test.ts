import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  launchdJobArguments,
  launchdReleaseDomain,
  launchdReleaseEnvironment,
  launchdReleaseLabel,
  launchdReleasePlist,
  submitLaunchdRelease,
} from '../src/artifact/launcher-launchd.ts';

/*
 * A release started over a connection outlives it only if a service manager owns it. On Linux
 * that is `systemd-run`; on macOS it is launchd, through a one-shot job the guardian writes. The
 * job's bytes and its domain are checked here; that launchd runs it is the Mac's own acceptance.
 */

const tempRoot = temporaryRoots();
const INVOCATION = '3a60581a-a736-49ae-9665-3873e17ed588';

test('the job runs the guardian once, keeps its helpers and escapes every argument', () => {
  const plist = launchdReleasePlist({
    label: launchdReleaseLabel(INVOCATION),
    domain: 'gui/501',
    plistFile: '/runtime/state/launchers/x/launchd.plist',
    environment: launchdReleaseEnvironment({
      home: '/Users/example-user',
      bun: '/Users/example-user/.bun/bin/bun',
      caller: { PATH: '/usr/bin:relative/bin' },
    }),
    argv: ['/Users/example-user/.bun/bin/bun', 'observer.js', 'run', 'a<b>&"c"'],
  });
  expect(plist).toContain(
    `<key>Label</key><string>com.stitchdevkit.release.${INVOCATION}</string>`,
  );
  expect(plist).toContain('<key>RunAtLoad</key><true/>');
  expect(plist).toContain('<key>KeepAlive</key><false/>');
  expect(plist).toContain('<key>AbandonProcessGroup</key><true/>');
  expect(plist).toContain('<string>a&lt;b&gt;&amp;&quot;c&quot;</string>');
  expect(plist).toContain(
    `<string>gui/501/com.stitchdevkit.release.${INVOCATION}</string>`,
  );
  expect(plist).toContain('<key>HOME</key><string>/Users/example-user</string>');
  expect(plist).not.toContain('a<b>');
});

/* The launcher passes `launchd <id> <sha> "$RELEASE_HOME" "$BUN_BIN" <job…>`; a swapped or short list is refused. */
test('the guardian reads home, then bun, then the job, and refuses anything else', async () => {
  expect(
    launchdJobArguments([
      '/Users/example-user',
      '/usr/local/bin/bun',
      '/usr/local/bin/bun',
      'run',
    ]),
  ).toEqual({
    home: '/Users/example-user',
    bun: '/usr/local/bin/bun',
    job: ['/usr/local/bin/bun', 'run'],
  });
  expect(() =>
    launchdJobArguments(['/Users/example-user', '/usr/local/bin/bun']),
  ).toThrow('launcher-launchd-arguments-refused');
  expect(() => launchdJobArguments(['', '/usr/local/bin/bun', 'job'])).toThrow(
    'launcher-launchd-arguments-refused',
  );
  /* The launcher's own call, read from the script: home before bun, the job after them. */
  const launcher = await readFile(
    path.join(import.meta.dir, '../src/artifact/release-launcher.sh'),
    'utf8',
  );
  expect(launcher).toContain(
    'observer.js" launchd "$INVOCATION_ID" "$SHA" "$RELEASE_HOME" "$BUN_BIN" \\',
  );
});

test('a launchctl that cannot run leaves no plist', async () => {
  const root = await tempRoot('launchd-missing-');
  await expect(
    submitLaunchdRelease({
      root,
      invocationId: INVOCATION,
      home: '/Users/example-user',
      bun: '/usr/local/bin/bun',
      argv: ['/usr/local/bin/bun', 'observer.js', 'run'],
      uid: 501,
      run: async (args) => {
        if (args[0] === 'print') return { exitCode: 0, stderr: '' };
        throw new Error('spawn /bin/launchctl ENOENT');
      },
    }),
  ).rejects.toThrow('ENOENT');
  expect(await readdir(root)).toEqual([]);
});

/*
 * launchd starts a job with nothing of its caller's environment. The job finds bun where the
 * account keeps it and Homebrew's node that pm2 runs on, and keeps the launcher's node scope:
 * measured on a Mac, without these the engine could not find bun, pm2 could not find node, and a
 * staged node's release wrote the account's own node state.
 */
test('the job finds bun and node, and keeps the node scope of the launcher', () => {
  const environment = new Map(
    launchdReleaseEnvironment({
      home: '/Users/example-user',
      bun: '/Users/example-user/.bun/bin/bun',
      caller: {
        PATH: '/Users/example-user/.local/bin:relative/bin:/usr/bin',
        DEVKIT_NODE_ROOT: '/private/tmp/node',
        PM2_HOME: '/private/tmp/pm2',
        UNRELATED: 'kept out',
      },
    }),
  );
  const searchPath = environment.get('PATH')?.split(':') ?? [];
  expect(searchPath[0]).toBe('/Users/example-user/.bun/bin');
  expect(searchPath).toContain('/Users/example-user/.local/bin');
  expect(searchPath).toContain('/opt/homebrew/bin');
  expect(searchPath).not.toContain('relative/bin');
  expect(new Set(searchPath).size).toBe(searchPath.length);
  expect(environment.get('DEVKIT_NODE_ROOT')).toBe('/private/tmp/node');
  expect(environment.get('PM2_HOME')).toBe('/private/tmp/pm2');
  expect(environment.has('UNRELATED')).toBeFalse();
  /* A scope the launcher does not have is not invented. */
  const plain = new Map(
    launchdReleaseEnvironment({ home: '/h', bun: '/b/bun', caller: {} }),
  );
  expect(plain.has('DEVKIT_NODE_ROOT')).toBeFalse();
  expect(plain.has('PM2_HOME')).toBeFalse();
});

test('root releases in the system domain, a console user in gui, a background user in user', async () => {
  const answers = (gui: number) => async (args: string[]) => ({
    exitCode: args[0] === 'print' ? gui : 0,
    stderr: '',
  });
  expect(await launchdReleaseDomain(0, answers(0))).toBe('system');
  expect(await launchdReleaseDomain(501, answers(0))).toBe('gui/501');
  expect(await launchdReleaseDomain(501, answers(113))).toBe('user/501');
});

test('a refused bootstrap is named and leaves no plist behind', async () => {
  const root = await tempRoot('launchd-release-');
  const calls: string[][] = [];
  await expect(
    submitLaunchdRelease({
      root,
      invocationId: INVOCATION,
      home: '/Users/example-user',
      bun: '/usr/local/bin/bun',
      argv: ['/usr/local/bin/bun', 'observer.js', 'run'],
      uid: 501,
      run: async (args) => {
        calls.push(args);
        return args[0] === 'print'
          ? { exitCode: 0, stderr: '' }
          : { exitCode: 5, stderr: 'Bootstrap failed: 5: Input/output error' };
      },
    }),
  ).rejects.toThrow(
    'release-detach-launchd-refused: launchctl bootstrap gui/501 exited 5: Bootstrap failed: 5: Input/output error',
  );
  expect(calls).toEqual([
    ['print', 'gui/501'],
    ['bootstrap', 'gui/501', path.join(root, 'launchd.plist')],
  ]);
  expect(await readdir(root)).toEqual([]);
});

test('the job passes the guardian exit status through and removes its own plist', async () => {
  const root = await tempRoot('launchd-job-');
  const plistFile = path.join(root, 'launchd.plist');
  await submitLaunchdRelease({
    root,
    invocationId: INVOCATION,
    home: root,
    bun: process.execPath,
    argv: ['/bin/sh', '-c', 'exit 7'],
    uid: 501,
    run: async () => ({ exitCode: 0, stderr: '' }),
  });
  /* What launchd would execute, read back from the plist it was given. */
  const plist = await readFile(plistFile, 'utf8');
  const program = [...plist.matchAll(/<string>([^<]*)<\/string>/g)]
    .map((match) => match[1] ?? '')
    .slice(1, 11)
    .map((value) =>
      value
        .replaceAll('&quot;', '"')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&'),
    );
  const [shell, ...rest] = program.slice(0, program.indexOf('exit 7') + 1);
  if (!shell) throw new Error('job program missing');
  const job = await runProcess([shell, ...rest], root);
  expect(job.exitCode).toBe(7);
  expect(await readdir(root)).toEqual([]);
});
