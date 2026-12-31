import { describe, expect, test } from 'bun:test';
import { chmod, readlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { thisAccountName } from '../../src/this-account.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { SystemdManagedPolicySchema } from '../src/contract/systemd-policy.ts';
import {
  assertNodeDirectoriesReachable,
  judgeNodeDirectoryReach,
  readUnitAccount,
  type UnitAccount,
} from '../src/engine/node-directory-reach.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A bot's unit declared `telegram-bot-api-files`, the node answered `/srv/bot-api/files`, and the unit
 * gained `ReadWritePaths=` for it. The directory belongs to the Bot API server's account at mode
 * 700. The unit ran as root, which entered it under the previous DevKit, whose units kept every
 * capability; the new sandbox renders `CapabilityBoundingSet=`, so root was one more account
 * without a way in. The release switched to it, the bot failed its startup on the directory, and
 * verify found no process: three minutes without the bot. The release asks before it switches.
 */

const tempRoot = temporaryRoots();

const POLICY = SystemdManagedPolicySchema.parse({
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 64,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 1_000 },
});
const RELAXED = SystemdManagedPolicySchema.parse({
  ...POLICY,
  isolation: {
    relax: [
      {
        setting: 'capabilities',
        reason: 'the bot reads the Bot API server files, mode 700 under its account',
      },
    ],
  },
});

const root: UnitAccount = { user: 'root', uid: 0, gids: [0] };
const botApi = { uid: 101, gid: 101, mode: 0o700 };

async function projectWith(input: {
  user: string;
  policy: typeof POLICY;
  directory: string;
  /** The fixture whose repository and roots the project releases; a fresh one by default. */
  fixture?: Awaited<ReturnType<typeof createReleaseFixture>>;
}) {
  const fixture = input.fixture ?? (await createReleaseFixture());
  return boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-bot': {
          unit: 'fixture-bot.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: input.user,
            group: input.user,
            policy: input.policy,
            nodeDirectories: ['telegram-bot-api-files'],
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    nodeDirectoryGrants: { 'telegram-bot-api-files': input.directory },
  });
}

describe('a unit that cannot enter its node directory is refused before the switch', () => {
  test('root without capabilities is judged by the mode like any account', () => {
    expect(
      judgeNodeDirectoryReach({ account: root, capabilities: false, directory: botApi }),
    ).toEqual({ reachable: false, held: 'as another account it holds none of rwx' });
    expect(
      judgeNodeDirectoryReach({ account: root, capabilities: true, directory: botApi }),
    ).toEqual({ reachable: true });
    const bot: UnitAccount = { user: 'bot', uid: 1001, gids: [1001, 101] };
    expect(
      judgeNodeDirectoryReach({
        account: bot,
        capabilities: false,
        directory: { ...botApi, mode: 0o770 },
      }),
    ).toEqual({ reachable: true });
    expect(
      judgeNodeDirectoryReach({
        account: bot,
        capabilities: false,
        directory: { ...botApi, mode: 0o750 },
      }),
    ).toEqual({ reachable: false, held: 'through its group it holds r-x of rwx' });
    /* Capabilities are root's: an ordinary account that keeps them gains nothing. */
    expect(
      judgeNodeDirectoryReach({ account: bot, capabilities: true, directory: botApi }),
    ).toEqual({ reachable: false, held: 'through its group it holds none of rwx' });
  });

  test('the release names the directory, its owner and mode, the account and what to declare', async () => {
    const readers = {
      account: async () => root,
      ownership: async () => botApi,
    };
    const confined = await projectWith({
      user: 'root',
      policy: POLICY,
      directory: '/srv/bot-api/files',
    });
    await expect(assertNodeDirectoriesReachable(confined, readers)).rejects.toThrow(
      "node-directory-unreachable: fixture-bot cannot use telegram-bot-api-files (/srv/bot-api/files, owner uid 101 gid 101, mode 700): it runs as root (uid 0) and its sandbox empties the capabilities (CapabilityBoundingSet=) root would pass the mode with, and as another account it holds none of rwx; give root the directory through its owner or group, or relax the isolation setting 'capabilities' with its reason",
    );
    const relaxed = await projectWith({
      user: 'root',
      policy: RELAXED,
      directory: '/srv/bot-api/files',
    });
    expect(await assertNodeDirectoriesReachable(relaxed, readers)).toBeUndefined();
  });

  test('the node is asked for the account and the directory it really has', async () => {
    const me = { ...userInfo(), username: thisAccountName() };
    const account = await readUnitAccount(me.username, me.username);
    expect(account.uid).toBe(me.uid);
    expect(account.gids).toContain(me.gid);
    const directory = await tempRoot('node-directory-reach-');
    await chmod(directory, 0o700);
    const project = await projectWith({ user: me.username, policy: POLICY, directory });
    expect(await assertNodeDirectoriesReachable(project)).toBeUndefined();
    /* Its owner, missing write permission (r-x of rwx), is refused whoever runs the test, root included,
     * while staying readable to the run-scratch ceiling watchdog. */
    await chmod(directory, 0o500);
    await expect(assertNodeDirectoriesReachable(project)).rejects.toThrow(
      `fixture-bot cannot use telegram-bot-api-files (${directory}, owner uid ${me.uid} gid `,
    );
    await chmod(directory, 0o700);
  });

  /*
   * The refusal exists so that the release never switches to a unit that will fail on its first
   * file. The engine is asked the whole way: a release already serves, the next one is refused at
   * admission, and `current` still names the release that served before.
   */
  test('a refused release leaves current on the release that served', async () => {
    const me = { ...userInfo(), username: thisAccountName() };
    const f = await createReleaseFixture();
    await runRelease(ReleaseOptionsSchema.parse(f.options));
    const served = await readlink(path.join(f.runtimeRoot, 'current'));

    const git = (...args: string[]) =>
      requireProcessSync(['git', ...args], f.publisherRoot).trim();
    git('commit', '--allow-empty', '-m', 'second release');
    git('push', 'origin', 'HEAD');
    const second = git('rev-parse', 'HEAD');
    await syncSource(ReleaseOptionsSchema.parse({ ...f.options, sha: second }));

    const directory = await tempRoot('node-directory-closed-');
    await chmod(directory, 0o500);
    const closed = await projectWith({
      user: me.username,
      policy: POLICY,
      directory,
      fixture: f,
    });
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...f.options,
          command: 'auto',
          sha: second,
          project: closed,
        }),
      ),
    ).rejects.toThrow(
      'node-directory-unreachable: fixture-bot cannot use telegram-bot-api-files',
    );
    expect(await readlink(path.join(f.runtimeRoot, 'current'))).toBe(served);
    await chmod(directory, 0o700);

    /* Control: the same commit with the fixture's own project switches. */
    await runRelease(
      ReleaseOptionsSchema.parse({ ...f.options, command: 'auto', sha: second }),
    );
    expect(await readlink(path.join(f.runtimeRoot, 'current'))).not.toBe(served);
  }, 180_000);
});
