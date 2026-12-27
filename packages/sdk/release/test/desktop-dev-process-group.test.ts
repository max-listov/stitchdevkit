import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { onDesktopDevLeaderExit, processGone } from '../src/desktop-dev/leader.ts';
import {
  groupGone,
  listNonZombieGroupMembers,
  matchesOwnerCommand,
  parseGroupRecord,
  parseNonZombieGroupMembers,
  retireDesktopDevGroup,
} from '../src/desktop-dev/process-group.ts';

const tempRoot = temporaryRoots();
const OWNER_MATCHER = /\/scripts\/dev\/owner\.ts\s*$/u;

describe('zombie-safe processGone, EPERM refusal, and portable groupGone', () => {
  test('processGone returns true on ESRCH or Z-state, NEVER on EPERM, and rejects non-positive/non-integer PIDs fail-closed', async () => {
    for (const invalidPid of [0, -1, Number.NaN, 1.5]) {
      let called = false;
      expect(
        await processGone(invalidPid, {
          killZero: () => {
            called = true;
          },
          queryState: async () => {
            called = true;
            return null;
          },
        }),
      ).toBe(false);
      expect(called).toBe(false);
    }

    // Positive control: ESRCH means gone.
    expect(
      await processGone(999999, {
        killZero: () => {
          throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        },
      }),
    ).toBe(true);

    // Positive control: zombie state Z or empty ps state for same-UID process means gone.
    expect(
      await processGone(process.pid, {
        killZero: () => undefined,
        queryState: async () => 'Z+',
      }),
    ).toBe(true);
    expect(
      await processGone(process.pid, {
        killZero: () => undefined,
        queryState: async () => null,
      }),
    ).toBe(true);

    // A process that takes signal 0 while the process table does not answer is not known to be gone.
    expect(
      await processGone(process.pid, {
        killZero: () => undefined,
        queryState: async () => {
          throw new Error('command-timeout-exceeded');
        },
      }),
    ).toBe(false);

    // Negative control: live same-UID process is NOT gone.
    expect(await processGone(process.pid)).toBe(false);

    // Negative control (CRITICAL): EPERM (foreign-UID live process) MUST return false even if ps would return empty.
    let psCalled = false;
    expect(
      await processGone(1, {
        killZero: () => {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        },
        queryState: async () => {
          psCalled = true;
          return null;
        },
      }),
    ).toBe(false);
    expect(psCalled).toBe(false);
  });

  test('retireDesktopDevGroup skips a zombie member without cwd but refuses a foreign-UID live process (EPERM)', async () => {
    const root = await tempRoot('desktop-dev-group-zombie-');
    const recordFile = path.join(root, 'group.json');
    await writeFile(recordFile, JSON.stringify({ owner: 2 ** 22 - 3, pid: 5000 }));

    // Positive control: member 5001 became a zombie between ps and lsof (cwd === null, processGone === true) -> skipped, group drained cleanly!
    const signalled: number[] = [];
    let drained = false;
    await retireDesktopDevGroup(recordFile, root, {
      ownerCommandMatcher: OWNER_MATCHER,
      ports: {
        ownerExists: () => false,
        groupMembers: async () => (drained ? [] : [5001, 5002]),
        cwdOf: async (pid) => (pid === 5001 ? null : root),
        isGone: async (pid) =>
          processGone(pid, {
            killZero: () => undefined,
            queryState: async () => (pid === 5001 ? 'Z' : 'S'),
          }),
        signalGroup: (pgid) => {
          signalled.push(pgid);
          drained = true;
        },
      },
    });
    expect(signalled).toEqual([5000]);
    expect(await Bun.file(recordFile).exists()).toBe(false);

    // Negative control: foreign-UID live process (cwd === null, killZero throws EPERM -> processGone === false) -> MUST refuse DEV_GROUP_OWNERSHIP_UNPROVEN without signalling!
    await writeFile(recordFile, JSON.stringify({ owner: 2 ** 22 - 3, pid: 6000 }));
    const refusedSignals: number[] = [];
    let caught: unknown = null;
    try {
      await retireDesktopDevGroup(recordFile, root, {
        ownerCommandMatcher: OWNER_MATCHER,
        ports: {
          ownerExists: () => false,
          groupMembers: async () => [6001],
          cwdOf: async () => null,
          isGone: (pid) =>
            processGone(pid, {
              killZero: () => {
                throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
              },
            }),
          signalGroup: (pgid) => {
            refusedSignals.push(pgid);
          },
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(isDesktopDevError(caught, 'DEV_GROUP_OWNERSHIP_UNPROVEN')).toBe(true);
    expect(refusedSignals).toEqual([]);
    expect(await Bun.file(recordFile).exists()).toBe(true);
  });

  test('group record validation, owner matching, recycled PID, and timeout handling', async () => {
    const root = await tempRoot('desktop-dev-group-rules-');
    expect(
      matchesOwnerCommand('/usr/bin/bun /r/scripts/dev/owner.ts', OWNER_MATCHER),
    ).toBe(true);
    expect(matchesOwnerCommand('/usr/bin/vim notes.txt', OWNER_MATCHER)).toBe(false);
    expect(matchesOwnerCommand('', (cmd) => cmd.length > 0)).toBe(false);

    expect(
      parseNonZombieGroupMembers(
        '  100 100 Ss\n  101 100 Z+\n  102 100 S\n  200 200 S\n',
        100,
      ),
    ).toEqual([100, 102]);

    expect(() => parseGroupRecord('{"owner":"me","pid":1}')).toThrow(
      'Invalid process-group record',
    );

    // Live matching owner blocks a second start.
    const file = path.join(root, 'group.json');
    await writeFile(file, JSON.stringify({ owner: process.pid, pid: 2 ** 22 - 5 }));
    let ownerErr: unknown = null;
    try {
      await retireDesktopDevGroup(file, root, {
        ownerCommandMatcher: OWNER_MATCHER,
        ports: {
          commandOf: async () => 'bun /repo/scripts/dev/owner.ts',
          groupMembers: async () => [],
        },
      });
    } catch (error) {
      ownerErr = error;
    }
    expect(isDesktopDevError(ownerErr, 'DEV_OWNER_ALREADY_RUNNING')).toBe(true);

    // Recycled PID running something else allows stale record retirement.
    await retireDesktopDevGroup(file, root, {
      ownerCommandMatcher: OWNER_MATCHER,
      ports: {
        commandOf: async () => '/usr/bin/editor README.md',
        groupMembers: async () => [],
      },
    });
    expect(await Bun.file(file).exists()).toBe(false);

    // Group that never drains escalates SIGTERM -> SIGKILL, waits grace, then hits DEV_GROUP_DRAIN_TIMEOUT.
    await writeFile(file, JSON.stringify({ owner: 2 ** 22 - 9, pid: 7777 }));
    let clock = 0;
    const signalsSent: Array<[number, 'SIGTERM' | 'SIGKILL']> = [];
    let drainErr: unknown = null;
    try {
      await retireDesktopDevGroup(file, root, {
        ownerCommandMatcher: OWNER_MATCHER,
        timeoutMs: 300,
        pollMs: 100,
        ports: {
          ownerExists: () => false,
          groupMembers: async () => [7777],
          cwdOf: async () => root,
          signalGroup: (pgid, sig) => {
            signalsSent.push([pgid, sig]);
          },
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      });
    } catch (error) {
      drainErr = error;
    }
    expect(isDesktopDevError(drainErr, 'DEV_GROUP_DRAIN_TIMEOUT')).toBe(true);
    expect(signalsSent).toEqual([
      [7777, 'SIGTERM'],
      [7777, 'SIGKILL'],
    ]);
  });

  test('retireDesktopDevGroup skips signalling when provenMembers is zero and drains cleanly on SIGKILL escalation', async () => {
    const root = await tempRoot('desktop-dev-group-proven-kill-');
    const file = path.join(root, 'group.json');

    // Every listed member became a zombie/exited before cwd verification -> provenMembers === 0 -> NEVER signal -pgid!
    await writeFile(file, JSON.stringify({ owner: 2 ** 22 - 11, pid: 8100 }));
    const zombieOnlySignals: Array<[number, 'SIGTERM' | 'SIGKILL']> = [];
    await retireDesktopDevGroup(file, root, {
      ownerCommandMatcher: OWNER_MATCHER,
      ports: {
        ownerExists: () => false,
        groupMembers: async () => [8101, 8102],
        cwdOf: async () => null,
        isGone: async () => true,
        signalGroup: (pgid, sig) => {
          zombieOnlySignals.push([pgid, sig]);
        },
      },
    });
    expect(zombieOnlySignals).toEqual([]);
    expect(await Bun.file(file).exists()).toBe(false);

    // Stubborn group ignores SIGTERM until deadline, then exits upon SIGKILL escalation within grace period.
    await writeFile(file, JSON.stringify({ owner: 2 ** 22 - 12, pid: 8200 }));
    let clock = 0;
    let alive = true;
    const escalated: Array<[number, 'SIGTERM' | 'SIGKILL']> = [];
    await retireDesktopDevGroup(file, root, {
      ownerCommandMatcher: OWNER_MATCHER,
      timeoutMs: 300,
      pollMs: 100,
      ports: {
        ownerExists: () => false,
        groupMembers: async () => (alive ? [8201] : []),
        cwdOf: async () => root,
        signalGroup: (pgid, sig) => {
          escalated.push([pgid, sig]);
          if (sig === 'SIGKILL') alive = false;
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });
    expect(escalated).toEqual([
      [8200, 'SIGTERM'],
      [8200, 'SIGKILL'],
    ]);
    expect(await Bun.file(file).exists()).toBe(false);

    // ESRCH on SIGKILL escalation (group exited right after SIGTERM deadline) is tolerated cleanly.
    await writeFile(file, JSON.stringify({ owner: 2 ** 22 - 13, pid: 8300 }));
    let clock2 = 0;
    let goneAfterKillAttempt = false;
    await retireDesktopDevGroup(file, root, {
      ownerCommandMatcher: OWNER_MATCHER,
      timeoutMs: 200,
      pollMs: 100,
      ports: {
        ownerExists: () => false,
        groupMembers: async () => (goneAfterKillAttempt ? [] : [8301]),
        cwdOf: async () => root,
        signalGroup: (_pgid, sig) => {
          if (sig === 'SIGKILL') {
            goneAfterKillAttempt = true;
            throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
          }
        },
        now: () => clock2,
        sleep: async (ms) => {
          clock2 += ms;
        },
      },
    });
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test('real Linux process group retirement canonicalizes symlinked repositoryRoot and rejects outside cwd', async () => {
    const root = await tempRoot('desktop-dev-real-group-');
    const realRepo = path.join(root, 'real-repo');
    const linkRepo = path.join(root, 'link-repo');
    const outsideDir = path.join(root, 'outside');
    await mkdir(realRepo, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(realRepo, linkRepo);

    // Positive control: group running inside realRepo retired when caller passes symlink linkRepo.
    const owned = spawnUnderTest(['bash', '-c', 'sleep 30 & wait'], { cwd: realRepo });
    const ownedRecord = path.join(root, 'owned.json');
    await writeFile(ownedRecord, JSON.stringify({ owner: 2 ** 22 - 7, pid: owned.pid }));
    try {
      await until(async () => (await listNonZombieGroupMembers(owned.pid)).length >= 2);
      await retireDesktopDevGroup(ownedRecord, linkRepo, {
        ownerCommandMatcher: OWNER_MATCHER,
        timeoutMs: 10_000,
      });
      expect(await Bun.file(ownedRecord).exists()).toBe(false);
      expect(await groupGone(owned.pid)).toBe(true);
    } finally {
      await stopProcessGroup(owned);
    }

    // Negative control: group running in outsideDir MUST NOT be signalled.
    const foreign = spawnUnderTest(['bash', '-c', 'sleep 30 & wait'], {
      cwd: outsideDir,
    });
    const foreignRecord = path.join(root, 'foreign.json');
    await writeFile(
      foreignRecord,
      JSON.stringify({ owner: 2 ** 22 - 9, pid: foreign.pid }),
    );
    try {
      await until(async () => (await listNonZombieGroupMembers(foreign.pid)).length >= 2);
      let err: unknown = null;
      try {
        await retireDesktopDevGroup(foreignRecord, linkRepo, {
          ownerCommandMatcher: OWNER_MATCHER,
          timeoutMs: 5_000,
        });
      } catch (caught) {
        err = caught;
      }
      expect(isDesktopDevError(err, 'DEV_GROUP_OWNERSHIP_UNPROVEN')).toBe(true);
      expect(await groupGone(foreign.pid)).toBe(false);
    } finally {
      await stopProcessGroup(foreign);
    }
  });

  test('onDesktopDevLeaderExit invokes finish once via process-table poll even without exit event', async () => {
    const emitter = new EventEmitter();
    const fakeChild = Object.assign(emitter, {
      pid: 424242,
      exitCode: null,
      signalCode: null,
    });
    const finishes: Array<[number | null, string | null]> = [];
    let checks = 0;
    const watcher = onDesktopDevLeaderExit(
      fakeChild,
      async (code, signal) => {
        finishes.push([code, signal]);
      },
      {
        pollMs: 15,
        gone: async () => {
          checks += 1;
          return checks >= 2;
        },
      },
    );
    try {
      await until(() => finishes.length === 1);
      // Subsequent exit event must not invoke finish a second time.
      emitter.emit('exit', 0, null);
      expect(finishes).toEqual([[null, null]]);
    } finally {
      watcher.stop();
    }
  });
});
