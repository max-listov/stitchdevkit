import { describe, expect, test } from 'bun:test';
import {
  runEnvelopeCommand,
  runEnvelopeUnitName,
} from '../packages/sdk/release/src/run/envelope.ts';
import { stopRunEnvelopeScope } from '../packages/sdk/release/src/run/envelope-stop.ts';
import type { GateScope } from '../scripts/gate-scope.ts';
import {
  describeScopeMemory,
  nameScopeOutOfMemory,
  readScopeMemory,
  type ScopeMemoryVerdict,
  scopeMemoryVerdict,
} from '../scripts/gate-scope-memory.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { runProcess } from './fixtures/run-process.ts';

/*
 * Two release attempts ended `bun terminated by SIGTERM` over a list of tests, and the cause — the
 * kernel killing a compiler at the scope's memory limit, systemd then stopping the scope — was found
 * only in the kernel journal, by hand. The refusal now reads that journal by the scope's name.
 */

const UNIT = 'devkit-run-0123456789ab.scope';
const SCOPE: GateScope = { unit: UNIT, manager: 'system' };
const SLICE = '/work.slice';

/** One `journalctl -o json` line, with the fields the verdict reads. */
function record(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

const STARTED = record({
  MESSAGE: `Started ${UNIT} - bun run gates.`,
  MESSAGE_ID: '39f53479d3a045ac8e11786248231fbf',
  _TRANSPORT: 'journal',
});
const SYSTEMD_KILL = record({
  MESSAGE: `${UNIT}: A process of this unit has been killed by the OOM killer.`,
  MESSAGE_ID: 'fe6faa94e7774663a0da52717891d8ef',
  _TRANSPORT: 'journal',
});
function kernelKill(input: {
  limited: string;
  task: string;
  unit?: string;
  pid: number;
}) {
  const victim = `${SLICE}/${input.unit ?? UNIT}`;
  return record({
    MESSAGE: `oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=work.slice,mems_allowed=0,oom_memcg=${input.limited},task_memcg=${victim},task=${input.task},pid=${input.pid},uid=1000`,
    _TRANSPORT: 'kernel',
  });
}

describe('the verdict comes from what the kernel and systemd recorded about the scope', () => {
  test('a kill at the scope own limit names the process and the cgroup whose limit was reached', () => {
    const journal = [
      STARTED,
      SYSTEMD_KILL,
      kernelKill({ limited: `${SLICE}/${UNIT}`, task: 'tsc', pid: 668864 }),
    ].join('\n');
    expect(scopeMemoryVerdict(journal, UNIT)).toEqual({
      status: 'out-of-memory',
      kills: [{ task: 'tsc', pid: 668864, limitedCgroup: `${SLICE}/${UNIT}` }],
      systemdRecords: 1,
    });
  });

  test('a run that started and was killed for nothing is within its limit', () => {
    expect(scopeMemoryVerdict(STARTED, UNIT)).toEqual({ status: 'within-limit' });
  });

  test("another scope's kill is not this scope's", () => {
    const journal = [
      STARTED,
      kernelKill({
        limited: `${SLICE}/devkit-run-ffffffffffff.scope`,
        unit: 'devkit-run-ffffffffffff.scope',
        task: 'bun',
        pid: 7,
      }),
    ].join('\n');
    expect(scopeMemoryVerdict(journal, UNIT)).toEqual({ status: 'within-limit' });
  });

  test('no record of the scope starting is a journal this reader cannot see, never a run within its limit', () => {
    const verdict = scopeMemoryVerdict('', UNIT);
    expect(verdict.status).toBe('unread');
    /* The control: the same kill, read without the start record, still is not taken as an answer. */
    const blind = scopeMemoryVerdict(
      kernelKill({ limited: `${SLICE}/${UNIT}`, task: 'tsc', pid: 1 }),
      UNIT,
    );
    expect(blind.status).toBe('unread');
  });

  test('a message journald kept as bytes is read as text', () => {
    const bytes = [...new TextEncoder().encode(`Started ${UNIT} - x`)];
    const journal = record({
      MESSAGE: bytes,
      MESSAGE_ID: '39f53479d3a045ac8e11786248231fbf',
      _TRANSPORT: 'journal',
    });
    expect(scopeMemoryVerdict(journal, UNIT)).toEqual({ status: 'within-limit' });
  });
});

describe('the line a refusal leads with', () => {
  test('the scope, its limit, how many processes the kernel killed and which', () => {
    const line = describeScopeMemory(
      UNIT,
      {
        status: 'out-of-memory',
        kills: [
          { task: 'tsc', pid: 1, limitedCgroup: `${SLICE}/${UNIT}` },
          { task: 'tsc', pid: 2, limitedCgroup: `${SLICE}/${UNIT}` },
        ],
        systemdRecords: 2,
      },
      7168,
    );
    expect(line).toStartWith(
      `gate-scope-out-of-memory: ${UNIT} reached its memory limit of 7168 MiB; the kernel killed 2 processes (tsc pid 1, tsc pid 2) in it, and systemd then stopped the whole scope, so every command still running in it ended by SIGTERM.`,
    );
  });

  test('a slice above the scope that reached its own limit first is named as the limit', () => {
    const line = describeScopeMemory(
      UNIT,
      {
        status: 'out-of-memory',
        kills: [{ task: 'bun', pid: 3, limitedCgroup: SLICE }],
        systemdRecords: 1,
      },
      7168,
    );
    expect(line).toContain(
      `${UNIT} ran out of memory: ${SLICE} reached its own limit first`,
    );
    expect(line).not.toContain('7168');
  });

  test('a kill systemd recorded without the kernel line still names memory', () => {
    const line = describeScopeMemory(
      UNIT,
      { status: 'out-of-memory', kills: [], systemdRecords: 1 },
      null,
    );
    expect(line).toStartWith(
      `gate-scope-out-of-memory: ${UNIT} reached its memory limit; systemd recorded 1 kill by the OOM killer in it`,
    );
  });
});

describe('a failure in a gate scope is led by its memory when memory was the cause', () => {
  const SIGTERM = 'bun terminated by SIGTERM: \n  test/a.test.ts\n  test/b.test.ts';
  const OUT_OF_MEMORY: ScopeMemoryVerdict = {
    status: 'out-of-memory',
    kills: [{ task: 'tsc', pid: 9, limitedCgroup: `${SLICE}/${UNIT}` }],
    systemdRecords: 1,
  };

  /** The error a promise rejects with; a fulfilled promise or a non-Error rejection fails the test. */
  async function rejection(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof Error) return error;
      throw error;
    }
    throw new Error('expected the run to fail');
  }

  async function failure(verdict: ScopeMemoryVerdict, scope: GateScope | null = SCOPE) {
    const asked: Date[] = [];
    const original = new Error(SIGTERM);
    const thrown = await rejection(
      nameScopeOutOfMemory({
        scope,
        memoryMb: 7168,
        read: async (_scope, since) => {
          asked.push(since);
          return verdict;
        },
        action: async () => {
          throw original;
        },
      }),
    );
    return { asked, original, thrown };
  }

  test('out of memory: the memory line first, then the list of interrupted tests', async () => {
    const { thrown, original } = await failure(OUT_OF_MEMORY);
    expect(thrown.message.split('\n')[0]).toStartWith(
      `gate-scope-out-of-memory: ${UNIT}`,
    );
    expect(thrown.message).toEndWith(SIGTERM);
    expect(thrown.cause).toBe(original);
  });

  test('within the limit: the failure travels unchanged', async () => {
    const { thrown, original } = await failure({ status: 'within-limit' });
    expect(thrown).toBe(original);
  });

  test('unread: the failure first, then the question left open', async () => {
    const { thrown } = await failure({ status: 'unread', detail: 'no access' });
    expect(thrown.message).toStartWith(SIGTERM);
    expect(thrown.message).toContain(
      `gate-scope-memory-unread: whether ${UNIT} ran out of memory was not read: no access.`,
    );
  });

  test('a reader that throws is an unread answer, not a lost failure', async () => {
    const original = new Error(SIGTERM);
    const thrown = await rejection(
      nameScopeOutOfMemory({
        scope: SCOPE,
        memoryMb: 7168,
        read: async () => {
          throw new Error('journal gone');
        },
        action: async () => {
          throw original;
        },
      }),
    );
    expect(thrown.message).toContain('was not read: journal gone');
    expect(thrown.cause).toBe(original);
  });

  test('a run that passed reads nothing, and a run without a scope reads nothing', async () => {
    let asked = 0;
    const value = await nameScopeOutOfMemory({
      scope: SCOPE,
      memoryMb: 7168,
      read: async () => {
        asked += 1;
        return OUT_OF_MEMORY;
      },
      action: async () => 'green',
    });
    expect(value).toBe('green');
    expect(asked).toBe(0);
    const unscoped = await failure(OUT_OF_MEMORY, null);
    expect(unscoped.asked).toEqual([]);
    expect(unscoped.thrown).toBe(unscoped.original);
  });

  test('a scope in a user manager is not read from the system journal', async () => {
    expect(await readScopeMemory({ unit: UNIT, manager: 'user' }, new Date())).toEqual({
      status: 'unread',
      detail: `${UNIT} lives in a user's own manager, whose journal is not read here`,
    });
  });
});

/**
 * The same reading against a real kernel: a scope whose payload outgrows its `MemoryMax` is killed,
 * and the reader finds the kill by the scope's name; a scope whose payload does not, beside it, is
 * within its limit. Root, because only a system scope is logged to the system journal and only root
 * is sure to read the kernel's lines there.
 */
describe('a real scope that outgrows its memory is named by the journal', () => {
  const nativeTest = testRequiring(
    missingFrom(
      needs.linux(),
      needs.root(),
      needs.systemd(),
      needs.command('journalctl'),
    ),
  );
  const BUDGET = { memoryMb: 96, cpuPercent: 100, scratchMb: 16 };

  async function runInScope(script: string): Promise<{ scope: GateScope; since: Date }> {
    const unit = runEnvelopeUnitName('devkit-run');
    const scope: GateScope = { unit, manager: 'system' };
    const since = new Date();
    const [launcher = 'systemd-run', ...launcherArguments] = runEnvelopeCommand(BUDGET, {
      unit,
      manager: 'system',
    });
    try {
      await runProcess(
        [launcher, ...launcherArguments, process.execPath, '-e', script],
        '/',
        {
          timeoutMs: 60_000,
        },
      ).catch((error: unknown) => {
        /* The kernel killing the payload is the subject; anything else is a failure of the proof. */
        if (!(error instanceof Error && error.message.endsWith('SIGKILL'))) throw error;
      });
    } finally {
      await stopRunEnvelopeScope(scope).catch(() => undefined);
    }
    return { scope, since };
  }

  nativeTest(
    'the kernel kill in the scope is read by its name, and a scope that stayed within its limit reads as within it',
    async () => {
      const grown = await runInScope(
        'const kept = []; for (;;) kept.push(Buffer.alloc(8 * 1024 * 1024, 1));',
      );
      const verdict = await readScopeMemory(grown.scope, grown.since);
      expect(verdict.status).toBe('out-of-memory');
      if (verdict.status !== 'out-of-memory') return;
      expect(verdict.kills.length).toBeGreaterThan(0);
      expect(verdict.kills[0]?.limitedCgroup).toEndWith(`/${grown.scope.unit}`);
      expect(describeScopeMemory(grown.scope.unit, verdict, BUDGET.memoryMb)).toStartWith(
        `gate-scope-out-of-memory: ${grown.scope.unit} reached its memory limit of 96 MiB; the kernel killed`,
      );

      const calm = await runInScope('Buffer.alloc(1024, 1);');
      expect(await readScopeMemory(calm.scope, calm.since)).toEqual({
        status: 'within-limit',
      });
    },
    120_000,
  );
});
