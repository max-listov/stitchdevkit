import { describe, expect, test } from 'bun:test';
import {
  type DarwinProcessTable,
  darwinProcessUse,
  type ProcessPathsRead,
  parseOpenFiles,
  parseProcessCommands,
} from '../src/system/darwin-process-use.ts';

/*
 * macOS shows what a process holds to its own account and to root. Whatever could not be read must
 * end in "not known", because the answer decides whether a directory is deleted.
 */

const ME = 501;
const SELF = { pid: 10, account: ME };

interface FakeProcess {
  account: number;
  /** What the read of its paths answers; a process of another account must not be asked. */
  read?: ProcessPathsRead;
  command?: string;
  /** It ends after it was listed: at the first question, or once its paths were asked for. */
  endsAt?: 'account' | 'command';
}

function table(
  processes: Record<number, FakeProcess>,
  lsof?: string,
): DarwinProcessTable {
  const asked = new Map<number, number>();
  return {
    pids: () => [SELF.pid, ...Object.keys(processes).map(Number)],
    accountOf: (pid) => {
      const times = (asked.get(pid) ?? 0) + 1;
      asked.set(pid, times);
      const found = processes[pid];
      if (!found || found.endsAt === 'account') return null;
      return found.endsAt === 'command' && times > 1 ? null : found.account;
    },
    pathsOf: (pid) => {
      const read = processes[pid]?.read;
      if (!read) throw new Error(`the paths of ${pid} were asked for`);
      return read;
    },
    openFiles: async (pids) => {
      if (lsof === undefined) throw new Error(`lsof was asked about ${pids.join(', ')}`);
      return parseOpenFiles(lsof);
    },
    commands: async () =>
      new Map(
        Object.entries(processes).flatMap(([pid, { command }]) =>
          command === undefined ? [] : [[Number(pid), command] as const],
        ),
      ),
  };
}

const read = (...paths: string[]): ProcessPathsRead => ({ state: 'read', paths });

describe('what the processes of a Mac use', () => {
  test('its own processes answer with their paths, those of others with their command line', async () => {
    expect(
      await darwinProcessUse(
        table({
          11: { account: ME, read: read('/work', '/cache/file'), command: 'mine' },
          12: { account: 0, command: '/usr/libexec/daemon /cache' },
        }),
        SELF,
      ),
    ).toEqual([
      { paths: ['/work', '/cache/file'] },
      { command: '/usr/libexec/daemon /cache' },
    ]);
  });

  test('root reads the paths of every account', async () => {
    const processes = { 11: { account: ME, read: read('/work'), command: 'x' } };
    expect(await darwinProcessUse(table(processes), { pid: 10, account: 0 })).toEqual([
      { paths: ['/work'] },
    ]);
  });

  test('one process that runs and could not be read makes the whole answer unknown', async () => {
    const known = { account: ME, read: read('/work') };
    const unreadable = { account: ME, read: { state: 'unreadable' } as const };
    expect(await darwinProcessUse(table({ 11: known, 12: unreadable }), SELF)).toBeNull();
    /* Another account, still running, and no line of `ps` about it. */
    expect(
      await darwinProcessUse(table({ 11: known, 12: { account: 0 } }), SELF),
    ).toBeNull();
    expect(await darwinProcessUse({ ...table({}), pids: () => null }, SELF)).toBeNull();
  });

  test('a file the system keeps back from its own account is asked of lsof, and of no other process', async () => {
    const kept: ProcessPathsRead = {
      ...{ state: 'partial', paths: ['/'], refused: [3, 7] },
    };
    const processes = {
      11: { account: ME, read: read('/work') },
      12: { account: ME, read: kept },
    };
    const answer = ['p12', 'fcwd', 'n/', 'f3', 'n/vault/a', 'f5', 'n/other'];
    expect(
      await darwinProcessUse(table(processes, [...answer, 'f7', 'n/b'].join('\n')), SELF),
    ).toEqual([{ paths: ['/work'] }, { paths: ['/'] }, { paths: ['/vault/a', '/b'] }]);
    /* It did not answer for one of them: the process runs, and what it holds is not known. */
    for (const rest of [[], ['f7', 'nFD info error: Operation not permitted']])
      expect(
        await darwinProcessUse(table(processes, [...answer, ...rest].join('\n')), SELF),
      ).toBeNull();
    const ended = { 12: { account: ME, read: kept, endsAt: 'command' as const } };
    expect(await darwinProcessUse(table(ended, ''), SELF)).toEqual([
      { paths: ['/'] },
      { paths: [] },
    ]);
  });

  test('the listing of lsof is read by descriptor, with the bytes it does not print', () => {
    const listing = 'p7\nftxt\nn/bin/a\nf4\nn/a b/\\xd0\\x96\nf5\nn->0x1\np8\nf4\nn/c\n';
    expect(parseOpenFiles(listing)).toEqual(
      new Map([
        [7, new Map([[4, ['/a b/\\xd0\\x96', '/a b/Ж']]])],
        [8, new Map([[4, ['/c']]])],
      ]),
    );
  });

  test('a process that ended while it was read uses nothing', async () => {
    expect(
      await darwinProcessUse(
        table({
          11: { account: ME, endsAt: 'account' },
          12: { account: ME, read: { state: 'gone' } },
          13: { account: 0, endsAt: 'command' },
          14: { account: ME, read: read('/work') },
        }),
        SELF,
      ),
    ).toEqual([{ paths: ['/work'] }]);
  });

  test('the listing of ps is read by number, whatever the command holds', () => {
    expect([
      ...parseProcessCommands('    1 /sbin/launchd\n  812 /A B/c --x  1 2\n 9 \n\n'),
    ]).toEqual([
      [1, '/sbin/launchd'],
      [812, '/A B/c --x  1 2'],
      [9, ''],
    ]);
  });
});
