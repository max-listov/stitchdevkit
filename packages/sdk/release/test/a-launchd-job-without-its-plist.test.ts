import { describe, expect, test } from 'bun:test';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import { launchdJobPlatform } from '../src/runtime/driver/launchd-ownership.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

/* The job-level lines of `launchctl print gui/<uid>/<label>`, tab-indented as launchd prints them. */
const printed = (label: string, lines: string[]) =>
  [
    `gui/501/${label} = {`,
    '\tactive count = 1',
    ...lines.map((line) => `\t${line}`),
    '\tenvironment = {',
    '\t\tpath = /nested/value/is/not/the/job',
    '\t}',
    '}',
  ].join('\n');

describe('a launchd job whose plist is not named after it, or who has none', () => {
  test('loaded from a plist on the system volume: the platform', () => {
    expect(
      launchdJobPlatform(
        printed('com.apple.Dock.agent', [
          'path = /System/Library/LaunchAgents/com.apple.Dock.plist',
          'type = LaunchAgent',
          'program = /System/Library/CoreServices/Dock.app/Contents/MacOS/Dock',
        ]),
      ),
    ).toEqual({
      evidence: 'macos-system-volume',
      packages: [],
      path: '/System/Library/LaunchAgents/com.apple.Dock.plist',
    });
  });

  test('no plist, a program on the system volume: the platform', () => {
    expect(
      launchdJobPlatform(
        printed('com.apple.XProtect.agent.scan', [
          'program = /Library/Apple/System/Library/CoreServices/XProtect.app/Contents/MacOS/XProtect',
        ]),
      ),
    ).toMatchObject({ evidence: 'macos-system-volume' });
    expect(
      launchdJobPlatform(
        printed('application.com.apple.mail.1.2', [
          'program = /System/Applications/Mail.app/Contents/MacOS/Mail',
          'bundle id = com.apple.mail',
        ]),
      ),
    ).toEqual({
      evidence: 'macos-system-volume',
      packages: ['com.apple.mail'],
      path: '/System/Applications/Mail.app',
    });
  });

  test('an application a person opened: by its bundle, never by the pid in its label', () => {
    const chrome = (pid: number) =>
      launchdJobPlatform(
        printed(`application.com.google.Chrome.${pid}.${pid + 1}`, [
          'program = /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          'bundle id = com.google.Chrome',
        ]),
      );
    expect(chrome(100)).toEqual({
      evidence: 'macos-application',
      packages: ['com.google.Chrome'],
      path: '/Applications/Google Chrome.app',
    });
    expect(chrome(9000)).toEqual(chrome(100));
  });

  test('an installed product stays without evidence', () => {
    /* Its plist is in /Library: somebody installed it, `com.apple.` or not. */
    expect(
      launchdJobPlatform(
        printed('com.apple.lookalike', [
          'path = /Library/LaunchAgents/com.apple.lookalike.plist',
          'program = /usr/bin/true',
        ]),
      ),
    ).toBeNull();
    /* No plist and a program outside any bundle and off the volume. */
    expect(
      launchdJobPlatform(printed('com.example.tool', ['program = /usr/local/bin/tool'])),
    ).toBeNull();
    /* A bundle without the bundle id launchd would print for an application. */
    expect(
      launchdJobPlatform(
        printed('com.example.helper', [
          'program = /Applications/Example.app/Contents/MacOS/helper',
        ]),
      ),
    ).toBeNull();
    /* A nested `path` is not the job's plist. */
    expect(launchdJobPlatform(printed('com.example.bare', []))).toBeNull();
  });

  test('the listing asks only about jobs the plist check did not settle', async () => {
    const asked: string[] = [];
    const adapter = createLaunchdRuntimeAdapter({
      nodeId: 'node-alpha',
      bootId: async () => 'boot',
      enumerate: { domains: [{ domain: 'gui', osUid: 501 }] },
      systemJob: async (label) =>
        label === 'com.apple.named'
          ? {
              evidence: 'macos-system-volume',
              packages: [],
              path: '/System/Library/LaunchAgents/com.apple.named.plist',
            }
          : null,
      command: hostCommandStub(async ({ args }) => {
        const [, address] = args;
        if (address === 'gui/501')
          return {
            exitCode: 0,
            stderr: '',
            stdout: [
              'gui/501 = {',
              '\tservices = {',
              '\t\t101\t0\tcom.apple.named',
              '\t\t102\t0\tapplication.com.google.Chrome.1.2',
              '\t\t-\t0\tcom.example.gone',
              '\t}',
              '}',
            ].join('\n'),
          };
        asked.push(address ?? '');
        if (address === 'gui/501/com.example.gone')
          return { exitCode: 113, stderr: 'not found', stdout: '' };
        return {
          exitCode: 0,
          stderr: '',
          stdout: printed('application.com.google.Chrome.1.2', [
            'program = /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            'bundle id = com.google.Chrome',
          ]),
        };
      }),
    });
    const listing = await adapter.listObserved?.({
      signal: new AbortController().signal,
    });
    if (listing?.status !== 'listed') throw new Error('launchd did not list');
    const byLabel = new Map(listing.targets.map((target) => [target.identity, target]));
    expect(asked).toEqual([
      'gui/501/application.com.google.Chrome.1.2',
      'gui/501/com.example.gone',
    ]);
    expect(byLabel.get('com.apple.named')?.platform?.evidence).toBe(
      'macos-system-volume',
    );
    expect(byLabel.get('application.com.google.Chrome.1.2')?.platform?.evidence).toBe(
      'macos-application',
    );
    expect(byLabel.get('com.example.gone')?.platform).toBeUndefined();
  });
});
