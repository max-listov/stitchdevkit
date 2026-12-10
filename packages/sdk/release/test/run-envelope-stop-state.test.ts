import { describe, expect, test } from 'bun:test';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import {
  type CapturedCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageCaptureInput,
} from '../src/engine/command.ts';
import { runEnvelopeUnitName } from '../src/run/envelope.ts';
import {
  type RunEnvelopeManager,
  reconcileRunScopeState,
  stopRunEnvelopeScope,
} from '../src/run/envelope-stop.ts';

const UNIT = 'devkit-run-012345abcdef.scope';
const TERMINAL = 'LoadState=loaded\nControlGroup=\nActiveState=inactive\nSubState=dead';
const MISSING = TERMINAL.replace('LoadState=loaded', 'LoadState=not-found');
/** What systemd shows for a scope it stopped after the kernel killed a process in it for memory. */
const FAILED = TERMINAL.replace('ActiveState=inactive', 'ActiveState=failed').replace(
  'SubState=dead',
  'SubState=failed',
);
const ACTIVE = TERMINAL.replace('ControlGroup=', 'ControlGroup=/run.scope').replace(
  'ActiveState=inactive',
  'ActiveState=active',
);
const REAPING = TERMINAL.replace(
  'ControlGroup=',
  `ControlGroup=/dev.slice/dev-workload.slice/${UNIT}`,
)
  .replace('ActiveState=inactive', 'ActiveState=deactivating')
  .replace('SubState=dead', 'SubState=stop-sigkill');
const COLLECTING = TERMINAL.replace(
  'ControlGroup=',
  `ControlGroup=/dev.slice/dev-workload.slice/${UNIT}`,
);

function answer(exitCode: number, stdout = '', stderr = ''): CapturedCommand {
  return { exitCode, stdout, stderr };
}

/** No systemd operation runs: every command crosses the production bounded query seam. */
function managerAnswers(input: {
  kill?: CapturedCommand | Error;
  stop?: CapturedCommand | Error;
  show?:
    | CapturedCommand
    | Error
    | ((command: StageCaptureInput) => CapturedCommand | Error);
}) {
  const calls: StageCaptureInput[] = [];
  const capture: StageCapture = async (command) => {
    calls.push(command);
    const action = command.args.find((value) => ['kill', 'stop', 'show'].includes(value));
    const result =
      action === 'kill'
        ? (input.kill ?? answer(1, '', 'Invalid argument'))
        : action === 'stop'
          ? (input.stop ?? answer(1))
          : action === 'show'
            ? (input.show ?? answer(0, TERMINAL))
            : new Error('Unexpected manager command');
    const observed = typeof result === 'function' ? result(command) : result;
    if (observed instanceof Error) throw observed;
    return observed;
  };
  return { calls, capture };
}

describe('a failed scope command is reconciled only against exact terminal manager state', () => {
  test.each([
    { name: 'inactive loaded unit after a failed stop', show: answer(0, TERMINAL) },
    {
      name: 'inactive loaded unit after a successful stop',
      show: answer(0, TERMINAL),
      stop: answer(0),
    },
    { name: 'collected unit with show exit zero', show: answer(0, MISSING) },
    { name: 'collected unit with show exit four', show: answer(4, MISSING) },
    {
      name: 'collected unit after stop exit five',
      show: answer(0, MISSING),
      stop: answer(5),
    },
    {
      name: 'unit systemd stopped as failed after an OOM kill, refusing the kill',
      show: answer(0, FAILED),
      stop: answer(0),
    },
    {
      name: 'already ended unit after unavailable kill and stop',
      show: answer(0, TERMINAL),
      kill: new Error('Kill unavailable'),
      stop: new Error('Stop unavailable'),
    },
  ])('$name is absent', async (scenario) => {
    const manager = managerAnswers(scenario);
    expect(
      await stopRunEnvelopeScope({
        unit: UNIT,
        manager: 'system',
        capture: manager.capture,
      }),
    ).toEqual({ status: 'absent', unit: UNIT });
    expect(manager.calls).toHaveLength(3);
  });

  test.each([
    { name: 'active populated scope', show: answer(0, ACTIVE) },
    {
      name: 'active scope with an empty ControlGroup',
      show: answer(0, TERMINAL.replace('ActiveState=inactive', 'ActiveState=active')),
    },
    {
      name: 'activating scope',
      show: answer(0, TERMINAL.replace('ActiveState=inactive', 'ActiveState=activating')),
    },
    {
      name: 'deactivating scope',
      show: answer(
        0,
        TERMINAL.replace('ActiveState=inactive', 'ActiveState=deactivating'),
      ),
    },
    {
      name: 'failed scope that still holds its cgroup',
      show: answer(0, FAILED.replace('ControlGroup=', 'ControlGroup=/run.scope')),
    },
    {
      name: 'failed scope with a nonterminal substate',
      show: answer(0, FAILED.replace('SubState=failed', 'SubState=stop-sigterm')),
    },
    {
      name: 'inactive scope with a populated cgroup identity',
      show: answer(0, TERMINAL.replace('ControlGroup=', 'ControlGroup=/run.scope')),
    },
    {
      name: 'inactive scope with a nonterminal substate',
      show: answer(0, TERMINAL.replace('SubState=dead', 'SubState=stop-sigterm')),
    },
    {
      name: 'contradictory not-found active scope',
      show: answer(0, MISSING.replace('inactive', 'active')),
    },
    { name: 'unreadable show', show: new Error('Manager unavailable') },
    { name: 'nonzero show of a loaded unit', show: answer(1, TERMINAL) },
    { name: 'unrecognized show exit for not-found', show: answer(5, MISSING) },
    { name: 'unknown load state', show: answer(0, TERMINAL.replace('loaded', 'error')) },
    { name: 'empty show', show: answer(0) },
    {
      name: 'successful stop with a surviving cgroup',
      stop: answer(0),
      show: answer(0, ACTIVE),
    },
    {
      name: 'not-loaded stop with a surviving cgroup',
      stop: answer(5),
      show: answer(0, ACTIVE),
    },
  ])('$name remains unstoppable', async (scenario) => {
    const manager = managerAnswers(scenario);
    expect(
      await stopRunEnvelopeScope({
        unit: UNIT,
        manager: 'system',
        capture: manager.capture,
      }),
    ).toMatchObject({ status: 'unstoppable', unit: UNIT });
    expect(manager.calls).toHaveLength(3);
  });

  for (const property of TERMINAL.split('\n')) {
    test(`missing ${property.split('=')[0]} cannot prove an absent scope`, async () => {
      const show = TERMINAL.split('\n')
        .filter((line) => line !== property)
        .join('\n');
      const manager = managerAnswers({ show: answer(0, show) });
      expect(
        await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
      ).toMatchObject({ status: 'unstoppable' });
    });

    test(`duplicated ${property.split('=')[0]} cannot prove an absent scope`, async () => {
      const manager = managerAnswers({ show: answer(0, `${TERMINAL}\n${property}`) });
      expect(
        await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
      ).toMatchObject({ status: 'unstoppable' });
    });
  }

  test.each([
    `${TERMINAL}\nunstructured output`,
    TERMINAL.replace('ControlGroup=', 'ControlGroup'),
    TERMINAL.replace('LoadState=loaded', 'Unexpected=loaded'),
    TERMINAL.replace('SubState=dead', 'SubState=dead\r'),
  ])('malformed manager properties refuse (%s)', async (show) => {
    const manager = managerAnswers({ show: answer(0, show) });
    expect(
      await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
    ).toMatchObject({ status: 'unstoppable' });
  });

  test('a successful kill cannot prove teardown while the scope remains active', async () => {
    const manager = managerAnswers({
      kill: answer(0),
      stop: answer(1),
      show: answer(0, ACTIVE),
    });
    expect(
      await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
    ).toMatchObject({
      status: 'unstoppable',
      unit: UNIT,
    });
    expect(manager.calls).toHaveLength(3);
  });

  test.each([answer(0, TERMINAL), answer(0, MISSING), answer(4, MISSING)])(
    'a successful kill is stopped only after complete empty terminal proof: %j',
    async (show) => {
      const manager = managerAnswers({ kill: answer(0), stop: answer(1), show });
      expect(
        await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
      ).toEqual({
        status: 'stopped',
        unit: UNIT,
      });
      expect(manager.calls).toHaveLength(3);
    },
  );

  test.each([
    answer(0, ''),
    answer(0, `${TERMINAL}\nControlGroup=`),
    answer(0, TERMINAL.replace('inactive', 'active')),
    answer(0, TERMINAL.replace('dead', 'unknown')),
    answer(1, TERMINAL),
    new Error('Manager unavailable after kill'),
  ])(
    'kill success cannot replace malformed, live or unavailable state: %j',
    async (show) => {
      const manager = managerAnswers({ kill: answer(0), stop: answer(0), show });
      expect(
        await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture }),
      ).toMatchObject({
        status: 'unstoppable',
        unit: UNIT,
      });
      expect(manager.calls).toHaveLength(3);
    },
  );

  const managers: RunEnvelopeManager[] = ['user', 'system'];
  for (const which of managers)
    test(`kill, stop and show use the same bounded ${which} manager`, async () => {
      const manager = managerAnswers({});
      expect(
        await stopRunEnvelopeScope({
          unit: UNIT,
          manager: which,
          capture: manager.capture,
        }),
      ).toMatchObject({ status: 'absent' });
      expect(manager.calls).toHaveLength(3);
      for (const call of manager.calls) {
        expect(call.args).toContain(`--${which}`);
        expect(call.args).toContain(UNIT);
        expect(call.pathPolicy).toBe('bounded-system');
        expect(call.cwd).toBe('/');
        expect(call.descendants).toBe('terminate-after-leader');
        expect(call.timeoutMs).toBeGreaterThan(0);
        expect(call.timeoutMs).toBeLessThanOrEqual(STAGE_QUERY_TIMEOUT_MS);
        expect(call.output).toEqual({
          capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES },
          exit: 'judge',
        });
      }
      const show = manager.calls.find((call) => call.args.includes('show'));
      expect(show?.args).toContain(
        '--property=LoadState,ControlGroup,ActiveState,SubState',
      );
    });

  test.each([
    'ssh.service',
    'dev-workload.slice',
    'session-1.scope',
    'not a unit name!',
    '--all',
    'devkit-run-ABCDEF012345.scope',
    `${UNIT}/../ssh.service`,
    `devkit-${'a'.repeat(255)}-012345abcdef.scope`,
  ])('invalid or foreign unit %s refuses before any manager command', async (unit) => {
    const manager = managerAnswers({});
    expect(await stopRunEnvelopeScope({ unit, capture: manager.capture })).toMatchObject({
      status: 'unstoppable',
      detail: 'run scope name is invalid',
    });
    expect(manager.calls).toEqual([]);
  });

  test('a generated scope label is accepted without requiring a product prefix', async () => {
    const unit = runEnvelopeUnitName('consumer-gate');
    const manager = managerAnswers({});
    expect(await stopRunEnvelopeScope({ unit, capture: manager.capture })).toEqual({
      status: 'absent',
      unit,
    });
  });

  test('an unverified teardown retains every command outcome and the actual surviving state', async () => {
    const manager = managerAnswers({
      kill: answer(1, 'kill output', 'auxiliary Invalid argument'),
      stop: answer(1, 'stop output', 'stop failed'),
      show: answer(0, ACTIVE, 'show diagnostic'),
    });
    const stop = await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture });
    expect(stop.status).toBe('unstoppable');
    if (stop.status !== 'unstoppable')
      throw new Error('Expected a surviving scope refusal');
    for (const observed of [
      'systemctl kill exit=1',
      'kill output',
      'auxiliary Invalid argument',
      'systemctl stop exit=1',
      'stop output',
      'stop failed',
      'systemctl show exit=0',
      JSON.stringify(ACTIVE),
      'show diagnostic',
    ])
      expect(stop.detail).toContain(observed);
  });

  test.each([
    { name: 'kill', kill: new Error('kill transport failed') },
    { name: 'stop', stop: new Error('stop transport failed') },
    { name: 'show', show: new Error('show transport failed') },
  ])('an unavailable $name command retains its own cause', async (scenario) => {
    const manager = managerAnswers({ show: answer(0, ACTIVE), ...scenario });
    const stop = await stopRunEnvelopeScope({ unit: UNIT, capture: manager.capture });
    expect(stop.status).toBe('unstoppable');
    if (stop.status !== 'unstoppable') throw new Error('Expected an unverified refusal');
    expect(stop.detail).toContain(
      `systemctl ${scenario.name} unavailable: ${scenario.name} transport failed`,
    );
  });
});

function advancingClock() {
  let elapsed = 0;
  return {
    now: () => elapsed,
    sleep: async (milliseconds: number) => {
      elapsed += milliseconds;
    },
    advance: (milliseconds: number) => {
      elapsed += milliseconds;
    },
  };
}

describe('only exact shutdown or collection states receive bounded follow-up queries', () => {
  test.each([REAPING, COLLECTING])(
    'a pending state reaches the same strict terminal proof: %s',
    async (pending) => {
      for (const terminal of [
        answer(0, TERMINAL),
        answer(0, MISSING),
        answer(4, MISSING),
      ]) {
        const clock = advancingClock();
        let queries = 0;
        const manager = managerAnswers({
          show: () => {
            clock.advance(20);
            return ++queries === 1 ? answer(0, pending) : terminal;
          },
        });
        const reconciled = await reconcileRunScopeState({
          unit: UNIT,
          manager: 'system',
          capture: manager.capture,
          clock,
        });
        expect(reconciled).toEqual({
          last: { result: terminal },
          queries: 2,
          deadlineExpired: false,
        });
        const [first, second] = manager.calls;
        expect(first?.timeoutMs).toBe(STAGE_QUERY_TIMEOUT_MS);
        expect(second?.timeoutMs).toBeGreaterThan(0);
        expect(second?.timeoutMs).toBeLessThan(STAGE_QUERY_TIMEOUT_MS);
        expect(manager.calls.every((call) => call.args.includes('--system'))).toBe(true);
        expect(manager.calls.every((call) => call.args.includes(UNIT))).toBe(true);
        expect(manager.calls.every((call) => call.args.includes('show'))).toBe(true);
        expect(clock.now()).toBeLessThan(STAGE_QUERY_TIMEOUT_MS);
      }
    },
  );

  test.each([REAPING, COLLECTING])(
    'public stop requires final empty cgroup after: %s',
    async (pending) => {
      let queries = 0;
      const manager = managerAnswers({
        show: () => answer(0, ++queries === 1 ? pending : MISSING),
      });
      expect(
        await stopRunEnvelopeScope({
          unit: UNIT,
          manager: 'system',
          capture: manager.capture,
        }),
      ).toEqual({ status: 'absent', unit: UNIT });
      expect(manager.calls.filter((call) => call.args.includes('kill'))).toHaveLength(1);
      expect(manager.calls.filter((call) => call.args.includes('stop'))).toHaveLength(1);
      expect(manager.calls.filter((call) => call.args.includes('show'))).toHaveLength(2);
    },
  );

  test.each([REAPING, COLLECTING])(
    'a persistent pending state exhausts one query budget: %s',
    async (pending) => {
      const clock = advancingClock();
      const manager = managerAnswers({ show: answer(0, pending) });
      const reconciled = await reconcileRunScopeState({
        unit: UNIT,
        manager: 'system',
        capture: manager.capture,
        clock,
      });
      expect(reconciled.deadlineExpired).toBe(true);
      expect(reconciled.last.result).toEqual(answer(0, pending));
      expect(reconciled.queries).toBeGreaterThan(1);
      expect(clock.now()).toBe(STAGE_QUERY_TIMEOUT_MS);
      expect(manager.calls.at(-1)?.timeoutMs).toBeLessThan(STAGE_QUERY_TIMEOUT_MS);
      expect(
        manager.calls.every(
          (call) =>
            call.timeoutMs !== undefined &&
            call.timeoutMs > 0 &&
            call.timeoutMs <= STAGE_QUERY_TIMEOUT_MS,
        ),
      ).toBe(true);
    },
  );

  test('a live populated scope ends reconciliation immediately even after stop success', async () => {
    let queries = 0;
    const manager = managerAnswers({
      stop: answer(0),
      show: () => answer(0, ++queries === 1 ? REAPING : ACTIVE),
    });
    const stopped = await stopRunEnvelopeScope({
      unit: UNIT,
      manager: 'system',
      capture: manager.capture,
    });
    expect(stopped.status).toBe('unstoppable');
    expect(manager.calls.filter((call) => call.args.includes('show'))).toHaveLength(2);
    if (stopped.status !== 'unstoppable')
      throw new Error('Expected the live scope refusal');
    expect(stopped.detail).toContain(JSON.stringify(ACTIVE));
  });

  test('malformed, nonterminal and foreign cgroup states stop follow-up reads', async () => {
    for (const state of [
      `${REAPING}\nControlGroup=`,
      REAPING.replace('SubState=stop-sigkill', 'SubState=unknown'),
      REAPING.replace(UNIT, 'foreign.scope'),
      REAPING.replace('/dev.slice/', '/dev.slice/../'),
      COLLECTING.replace(UNIT, 'foreign.scope'),
    ]) {
      const clock = advancingClock();
      let queries = 0;
      const manager = managerAnswers({
        show: () => answer(0, ++queries === 1 ? REAPING : state),
      });
      const reconciled = await reconcileRunScopeState({
        unit: UNIT,
        manager: 'system',
        capture: manager.capture,
        clock,
      });
      expect(reconciled.last.result).toEqual(answer(0, state));
      expect(reconciled.queries).toBe(2);
      expect(reconciled.deadlineExpired).toBe(false);
    }
  });

  test('a failed follow-up query preserves its cause and cannot establish absence', async () => {
    const clock = advancingClock();
    let queries = 0;
    const failure = new Error('follow-up manager query unavailable');
    const manager = managerAnswers({
      show: () => (++queries === 1 ? answer(0, REAPING) : failure),
    });
    const reconciled = await reconcileRunScopeState({
      unit: UNIT,
      manager: 'system',
      capture: manager.capture,
      clock,
    });
    expect(reconciled.last).toEqual({ result: null, cause: failure });
    expect(reconciled.queries).toBe(2);
    expect(reconciled.deadlineExpired).toBe(false);
  });

  test('a slow follow-up receives only the remaining deadline and cannot renew it', async () => {
    const clock = advancingClock();
    let queries = 0;
    const manager = managerAnswers({
      show: (command) => {
        queries++;
        clock.advance(queries === 1 ? 30_000 : (command.timeoutMs ?? 0));
        return answer(0, REAPING);
      },
    });
    const reconciled = await reconcileRunScopeState({
      unit: UNIT,
      manager: 'system',
      capture: manager.capture,
      clock,
    });
    expect(reconciled.deadlineExpired).toBe(true);
    expect(reconciled.queries).toBe(2);
    expect(reconciled.last.result).toEqual(answer(0, REAPING));
    expect(manager.calls.at(-1)?.timeoutMs).toBeLessThan(30_000);
    expect(clock.now()).toBe(STAGE_QUERY_TIMEOUT_MS);
  });
});

/**
 * Wait until systemd has finished transitioning the scope out of live states (`activating`,
 * `active`, `deactivating`). Reading `systemctl show` as soon as `systemd-run --scope` exits can
 * observe the still-active unit with its initial `Result=success` before systemd records the
 * terminal `failed` state.
 */
async function waitForSettledScopeState(unit: string): Promise<string> {
  return untilRead(
    async () => {
      const state = await runProcess(
        [
          'systemctl',
          'show',
          unit,
          '--property=Result,ActiveState,SubState,ControlGroup',
        ],
        '/',
        { timeoutMs: 10_000 },
      );
      return state.stdout;
    },
    (stdout) => {
      const active = /^ActiveState=(?<state>.+)$/mu.exec(stdout)?.groups?.state;
      return (
        active !== undefined &&
        active !== 'activating' &&
        active !== 'active' &&
        active !== 'deactivating'
      );
    },
    15_000,
    `settled ActiveState for ${unit}`,
  );
}

/**
 * Run a transient scope until systemd leaves it `failed/failed` for `expectedResult`, returning
 * its settled `systemctl show` output and unit name.
 *
 * systemd does not serialize a transient scope's `ScopeResult` across `systemctl daemon-reload`:
 * a sibling native test reloading systemd right after the failure flips `Result=` back to
 * `success` while keeping `ActiveState=failed` (the journal still holds the original reason), and
 * a reload during `stop-sigterm` can turn a `RuntimeMaxSec` timeout into `inactive/dead`. Retrying
 * setup on that narrow reload collision guarantees `stopRunEnvelopeScope` is always tested against
 * a real `failed/failed` scope whose cause is proven by `Result=` or its unit journal.
 */
async function startFailedScope(input: {
  scopeArgs: readonly string[];
  expectedResult: string;
  expectedJournalLine: string;
}): Promise<{ unit: string; state: string }> {
  const attempts = 3;
  let lastState = '';
  let lastJournal = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const unit = runEnvelopeUnitName('devkit-run');
    await runProcess(
      ['systemd-run', '--scope', '--quiet', '--unit', unit, ...input.scopeArgs],
      '/',
      { timeoutMs: 60_000 },
    ).catch((error: unknown) => {
      /* systemd or the kernel stopping the scope is the subject; anything else fails the proof. */
      if (!(error instanceof Error && /SIG(KILL|TERM)$/.test(error.message))) throw error;
    });
    const state = await waitForSettledScopeState(unit);
    lastState = state;
    if (state.includes('ActiveState=failed') && state.includes('SubState=failed')) {
      if (state.includes(`Result=${input.expectedResult}`)) return { unit, state };
      const journal = await runProcess(
        ['journalctl', '-u', unit, '--no-pager', '--output=cat'],
        '/',
        { timeoutMs: 10_000 },
      );
      lastJournal = journal.stdout;
      if (lastJournal.includes(input.expectedJournalLine)) return { unit, state };
    }
    await runProcess(['systemctl', 'reset-failed', unit], '/', {
      timeoutMs: 10_000,
    }).catch(() => undefined);
  }
  throw new Error(
    `scope did not settle as failed (${input.expectedResult}) after ${attempts} attempts: ${JSON.stringify(lastState)} journal=${JSON.stringify(lastJournal)}`,
  );
}

/*
 * A release's gate scope was stopped by systemd after the kernel killed a compiler in it for
 * memory, and the release refused with `run-scope-unstoppable` instead: the unit sat `failed/failed`
 * with no cgroup until it was collected, and only `inactive/dead` was read as ended. A scope
 * without `--collect` keeps that state, so the proof does not depend on catching a moment.
 */
testRequiring(missingFrom(needs.linux(), needs.root(), needs.systemd()))(
  'a scope systemd stopped as failed after an OOM kill is ended, not unstoppable',
  async () => {
    let unit: string | null = null;
    try {
      const settled = await startFailedScope({
        scopeArgs: [
          '-p',
          'MemoryMax=96M',
          '-p',
          'MemorySwapMax=0',
          process.execPath,
          '-e',
          'const kept = []; for (;;) kept.push(Buffer.alloc(8 * 1024 * 1024, 1));',
        ],
        expectedResult: 'oom-kill',
        expectedJournalLine: "Failed with result 'oom-kill'",
      });
      unit = settled.unit;
      expect(settled.state).toContain('ActiveState=failed');
      expect(settled.state).toContain('SubState=failed');
      /* `systemctl kill` of a failed unit may succeed or refuse; either way the unit has ended. */
      const stop = await stopRunEnvelopeScope({ unit, manager: 'system' });
      expect(stop).toMatchObject({ unit });
      expect(['stopped', 'absent']).toContain(stop.status);
    } finally {
      if (unit !== null)
        await runProcess(['systemctl', 'reset-failed', unit], '/', {
          timeoutMs: 10_000,
        }).catch(() => undefined);
    }
  },
  120_000,
);

/*
 * Deterministic complement to the OOM proof: systemd stops the scope itself on `RuntimeMaxSec`
 * without relying on kernel cgroup memory-event ordering, always leaving `failed/failed` with
 * `Result=timeout` and an empty cgroup.
 */
testRequiring(missingFrom(needs.linux(), needs.root(), needs.systemd()))(
  'a scope systemd stopped as failed after RuntimeMaxSec is ended, not unstoppable',
  async () => {
    let unit: string | null = null;
    try {
      const settled = await startFailedScope({
        scopeArgs: ['-p', 'RuntimeMaxSec=1', '/bin/sleep', '30'],
        expectedResult: 'timeout',
        expectedJournalLine: 'Scope reached runtime time limit',
      });
      unit = settled.unit;
      expect(settled.state).toContain('ActiveState=failed');
      expect(settled.state).toContain('SubState=failed');
      const stop = await stopRunEnvelopeScope({ unit, manager: 'system' });
      expect(stop).toMatchObject({ unit });
      expect(['stopped', 'absent']).toContain(stop.status);
    } finally {
      if (unit !== null)
        await runProcess(['systemctl', 'reset-failed', unit], '/', {
          timeoutMs: 10_000,
        }).catch(() => undefined);
    }
  },
  120_000,
);
