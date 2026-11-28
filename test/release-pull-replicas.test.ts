import { expect, test } from 'bun:test';
import { createWireClient } from '@stitchwire/client';
import { NodeUpdateResultSchema } from '../packages/sdk/release/src/node/update/contract.ts';
import {
  PullReplicasSchema,
  updatePullReplica,
} from '../scripts/release-pull-replicas.ts';

const approval = { version: '0.238.0', releaseDigest: 'a'.repeat(64) };
const authority = { ...approval, revision: 432 };
const receipt = NodeUpdateResultSchema.parse({
  schema: 'node-update/v1',
  operationId: crypto.randomUUID(),
  status: 'current',
  mode: 'apply',
  fromVersion: approval.version,
  target: authority,
  available: authority,
  observedVersion: approval.version,
  selfVerification: 'verified',
  proof: {
    version: approval.version,
    planeVersion: approval.version,
    resident: 'ready',
    available: authority,
    inventory: { outcome: 'ok', errors: 0 },
  },
  detail: 'verified signed origin',
  stage: 'self-verification',
  checkedAt: new Date().toISOString(),
  elapsedMs: 1,
  transferredBytes: 0,
});
type WireAnswer = Awaited<
  ReturnType<Parameters<typeof updatePullReplica>[0]['client']['call']>
>;
const wireAnswer: WireAnswer = {
  v: 7,
  id: crypto.randomUUID(),
  ts: new Date().toISOString(),
  from: 'laptop',
  code: 0,
  stdout: JSON.stringify(receipt),
  stderr: '',
  failure: 'none',
  detail: 'completed',
  truncated: false,
  refusal: 'none',
  retryAfterMs: null,
  transportCause: null,
};

async function invoke(answer = wireAnswer) {
  const calls: unknown[] = [];
  const outcome = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 50_000,
    approval,
    /* A controlled clock: the call states the full budget, not a clock-dependent remainder. */
    now: () => 0,
    client: {
      async call(request) {
        calls.push(request);
        return answer;
      },
    },
  });
  return { outcome, calls };
}

test('pull delivery invokes only the native updater and checks the frozen authority', async () => {
  const { calls, outcome } = await invoke();
  expect(calls).toEqual([{ to: 'laptop', argv: ['devkit-update'], timeoutMs: 50_000 }]);
  expect(outcome.status).toBe('current');
  expect(outcome.detail).toMatch(/ in \d+ s$/);
  expect(JSON.parse(outcome.update ?? '{}')).toEqual(receipt);
  expect(
    (
      await invoke({
        ...wireAnswer,
        stdout: `${JSON.stringify({ stage: 'delivery' })}\n${JSON.stringify({ ...receipt, status: 'updated' })}`,
      })
    ).outcome.status,
  ).toBe('updated');
});

test.each([
  { observedVersion: '0.237.0' },
  { mode: 'check' },
  { status: 'held' },
  { selfVerification: 'not-run' },
  { target: { ...authority, releaseDigest: 'b'.repeat(64) } },
  { available: null },
  { proof: null },
  { proof: { ...receipt.proof, inventory: { outcome: 'degraded', errors: 1 } } },
  { proof: { ...receipt.proof, planeVersion: '0.237.0' } },
  {
    proof: {
      ...receipt.proof,
      available: { ...authority, releaseDigest: 'b'.repeat(64) },
    },
  },
])('a successful command with an unproven receipt fails: %p', async (change) => {
  const { outcome } = await invoke({
    ...wireAnswer,
    stdout: JSON.stringify({ ...receipt, ...change }),
  });
  expect(outcome.status).toBe('failed');
  expect(outcome.detail).toContain('did not verify the frozen release');
});

test('offline is deferred; timeout, refusal, truncation and foreign answers are failures without retry', async () => {
  const offline = await invoke({
    ...wireAnswer,
    code: 1,
    from: 'broker',
    failure: 'offline',
    transportCause: 'target-offline',
    detail: 'target is offline',
    stdout: '',
  });
  expect(offline.outcome.status).toBe('deferred');
  for (const change of [
    { failure: 'timeout', code: 1, detail: 'acknowledgement timed out' },
    { failure: 'denied', refusal: 'policy', code: 1 },
    { truncated: true },
    { code: 4 },
    { from: 'other' },
  ] satisfies Array<Partial<typeof wireAnswer>>) {
    const { outcome, calls } = await invoke({ ...wireAnswer, ...change });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toMatch(/^Wire update refused after \d+ s \(deadline 50 s\)/);
    expect(calls).toHaveLength(1);
  }
  for (const stdout of ['', '{}', 'garbage'])
    expect((await invoke({ ...wireAnswer, stdout })).outcome.status).toBe('failed');
});

test('a refused update carries what the node said: its own result, a raw line, or nothing', async () => {
  const refused = NodeUpdateResultSchema.parse({
    ...receipt,
    status: 'failed',
    selfVerification: 'not-run',
    stage: 'self-verification',
    detail: 'node-update-candidate-export-mismatch',
  });
  const said = async (stdout: string) =>
    (await invoke({ ...wireAnswer, code: 1, stdout })).outcome.detail;
  expect(await said(`${JSON.stringify(refused)}\n`)).toContain(
    'node said: failed at self-verification: node-update-candidate-export-mismatch (the cause is on that node, under its state root: a file in node-update-failures/, or node-update-failure.log when the node was older than 0.266.1)',
  );
  expect(await said('a line that is not a result')).toContain(
    'node said: a line that is not a result',
  );
  expect(await said('')).toContain('node said: nothing');
});

test('local transport failure is unproven, never deferred or successful', async () => {
  const outcome = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 10_000,
    now: () => 0,
    approval,
    client: {
      async call() {
        throw new Error('door disconnected');
      },
    },
  });
  expect(outcome.status).toBe('failed');
  expect(outcome.detail).toContain('door disconnected');
});

test('a lost link is asked again within the deadline and named when the deadline ends', async () => {
  const lost = {
    ...wireAnswer,
    code: 1,
    failure: 'transport',
    detail: 'laptop disconnected before answering',
    stdout: '',
  } satisfies typeof wireAnswer;
  let clock = 0;
  const waited: number[] = [];
  const answers = [lost, wireAnswer];
  const recovered = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 20_000,
    approval,
    now: () => clock,
    wait: async (ms) => {
      waited.push(ms);
      clock += ms;
    },
    client: {
      async call() {
        return answers.shift() ?? lost;
      },
    },
  });
  expect(recovered.status).toBe('current');
  expect(waited).toEqual([5000]);
  clock = 0;
  const unrecovered = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 12_000,
    approval,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    client: {
      async call() {
        return lost;
      },
    },
  });
  expect(unrecovered.status).toBe('failed');
  expect(unrecovered.detail).toContain('last link failure: laptop disconnected');
});

test('only explicit updater contention is waited for within one publication deadline', async () => {
  const busy = NodeUpdateResultSchema.parse({
    ...receipt,
    status: 'busy',
    stage: 'preflight',
    detail: 'node-update-busy',
    selfVerification: 'not-run',
    proof: null,
    target: null,
    available: null,
  });
  let clock = 0;
  const calls: number[] = [];
  const outcome = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 2000,
    approval,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    client: {
      async call(request) {
        if (request.timeoutMs === undefined)
          throw new Error('publisher omitted its remaining deadline');
        calls.push(request.timeoutMs);
        return calls.length === 1
          ? { ...wireAnswer, code: 4, stdout: JSON.stringify(busy) }
          : wireAnswer;
      },
    },
  });
  expect(outcome.status).toBe('current');
  expect(calls).toEqual([2000, 1750]);
  clock = 0;
  const expired = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 1000,
    approval,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    client: {
      async call() {
        return { ...wireAnswer, code: 4, stdout: JSON.stringify(busy) };
      },
    },
  });
  expect(expired.status).toBe('failed');
  expect(expired.detail).toContain('node-update-deadline');
  expect(expired.detail).toContain('node-update-busy');
});

test('all deadline exits after busy contention report busyness and holder, while pure stalls do not', async () => {
  const busyHolder = { pid: 4242, acquiredAt: '2026-01-01T00:00:00.000Z' };
  const busyWithHolder = NodeUpdateResultSchema.parse({
    ...receipt,
    status: 'busy',
    stage: 'preflight',
    detail: 'node-update-busy',
    selfVerification: 'not-run',
    proof: null,
    target: null,
    available: null,
    busyHolder,
  });
  const busyNoHolder = NodeUpdateResultSchema.parse({
    ...receipt,
    status: 'busy',
    stage: 'preflight',
    detail: 'node-update-busy',
    selfVerification: 'not-run',
    proof: null,
    target: null,
    available: null,
  });

  /* 1. Remaining below MIN_CALL_TIMEOUT_MS after busy answers (with and without holder). */
  const cases: Array<{ payload: typeof busyWithHolder; expectsHolder: boolean }> = [
    { payload: busyWithHolder, expectsHolder: true },
    { payload: busyNoHolder, expectsHolder: false },
  ];
  for (const { payload, expectsHolder } of cases) {
    let clock = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 2_000,
      approval,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      client: {
        async call() {
          clock += 900;
          return { ...wireAnswer, code: 4, stdout: JSON.stringify(payload) };
        },
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).toContain('node-update-busy');
    if (expectsHolder) {
      expect(outcome.detail).toContain('pid 4242');
      expect(outcome.detail).toContain('2026-01-01T00:00:00.000Z');
    } else {
      expect(outcome.detail).not.toContain('pid ');
    }
  }

  /* 2. Busy answer arriving at or past timeoutMs is counted before failing the deadline. */
  {
    let clock = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 10_000,
      approval,
      now: () => clock,
      client: {
        async call() {
          clock = 10_000;
          return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
        },
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).toContain('1 node-update-busy response');
    expect(outcome.detail).toContain('pid 4242');
  }

  /* 3. Final Wire command timeout (transportCause: null) on remaining < 10 s after busy answers, strictly before timeoutMs. */
  {
    let clock = 0;
    let calls = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 30_000,
      approval,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      client: {
        async call() {
          calls += 1;
          if (calls <= 2) {
            clock += 10_000;
            return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
          }
          clock += 9_400;
          return {
            ...wireAnswer,
            code: 1,
            failure: 'timeout',
            transportCause: null,
            detail: 'command timed out',
            stdout: '',
          };
        },
      },
    });
    expect(clock).toBeLessThan(30_000);
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).toContain('2 node-update-busy responses');
    expect(outcome.detail).toContain('pid 4242');
  }

  /* 3b. Negative control: broker acknowledgement-timeout after a busy answer is NOT masked as full-deadline busyness. */
  {
    let clock = 0;
    let calls = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 30_000,
      approval,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      client: {
        async call() {
          calls += 1;
          if (calls === 1) {
            clock += 10_000;
            return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
          }
          clock += 5_000;
          return {
            ...wireAnswer,
            code: 1,
            failure: 'timeout',
            transportCause: 'acknowledgement-timeout',
            detail: 'acknowledgement timed out',
            stdout: '',
          };
        },
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('Wire update refused');
    expect(outcome.detail).toContain('acknowledgement timed out');
    expect(outcome.detail).not.toContain('node stayed busy');
  }

  /* 3c. One busy answer, then a call given 290 s that ends in a Wire timeout: the node took the lock and was updating. */
  {
    let clock = 0;
    let calls = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 300_000,
      approval,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      client: {
        async call(request) {
          calls += 1;
          if (calls === 1) {
            clock += 10_000;
            return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
          }
          if (request.timeoutMs === undefined)
            throw new Error('the publisher bounds every call');
          clock += request.timeoutMs - 1;
          return {
            ...wireAnswer,
            code: 1,
            failure: 'timeout',
            transportCause: null,
            detail: 'command timed out',
            stdout: '',
          };
        },
      },
    });
    expect(calls).toBe(2);
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).not.toContain('stayed busy');
    expect(outcome.detail).not.toContain('full 300000 ms deadline');
    expect(outcome.detail).toContain('1 node-update-busy response');
    expect(outcome.detail).toContain('pid 4242');
    expect(outcome.detail).toContain('accepted the update and did not finish');
    expect(outcome.detail).toContain('289750 ms');
  }

  /* 4. Real deadline timer firing during a follow-up call after busy answers preserves busy diagnostics. */
  {
    let calls = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 1_000,
      approval,
      wait: async () => {},
      client: {
        async call() {
          calls += 1;
          if (calls === 1)
            return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
          return new Promise(() => {});
        },
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).toContain('1 node-update-busy response');
    expect(outcome.detail).toContain('pid 4242');
  }

  /* 5. Mixed busy + transport failures report both causes rather than claiming pure busyness. */
  {
    let clock = 0;
    let calls = 0;
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 15_000,
      approval,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      client: {
        async call() {
          calls += 1;
          if (calls === 1) {
            clock += 5_000;
            return { ...wireAnswer, code: 4, stdout: JSON.stringify(busyWithHolder) };
          }
          clock += 5_000;
          return {
            ...wireAnswer,
            code: 1,
            failure: 'transport',
            detail: 'laptop disconnected',
            stdout: '',
          };
        },
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).toContain('1 node-update-busy response');
    expect(outcome.detail).toContain('pid 4242');
    expect(outcome.detail).toContain('1 transport failure');
    expect(outcome.detail).toContain('last link failure: laptop disconnected');
  }

  /* 6. Exit 4 with non-JSON stdout falls through to Wire update refused without SyntaxError. */
  {
    const { outcome } = await invoke({
      ...wireAnswer,
      code: 4,
      stdout: 'not-valid-json',
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('Wire update refused');
    expect(outcome.detail).toContain('node said: not-valid-json');
  }

  /* 7. Truncated exit 4 busy answer includes holder in whatTheNodeSaid. */
  {
    const { outcome } = await invoke({
      ...wireAnswer,
      code: 4,
      truncated: true,
      stdout: JSON.stringify(busyWithHolder),
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node said: busy at preflight: node-update-busy');
    expect(outcome.detail).toContain('pid 4242');
  }

  /* 8. Negative control: pure deadline stall without any busy answer never claims busyness. */
  {
    const outcome = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 1_000,
      approval,
      client: {
        call: () => new Promise(() => {}),
      },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('node-update-deadline');
    expect(outcome.detail).not.toContain('node-update-busy');
  }
});

test('the publication deadline respects real Wire bounds, refuses late proof and cancels a stalled call', async () => {
  const client = createWireClient({ socketPath: '/tmp/nonexistent-devkit-wire.sock' });
  try {
    expect(() =>
      client.call({ to: 'laptop', argv: ['devkit-update'], timeoutMs: 750 }),
    ).toThrow('Invalid Wire client request');
  } finally {
    client.close();
  }
  for (const elapsed of [999, 1100]) {
    let clock = 0;
    const result = await updatePullReplica({
      node: 'laptop',
      timeoutMs: 1000,
      approval,
      now: () => clock,
      client: {
        async call() {
          clock = elapsed;
          return wireAnswer;
        },
      },
    });
    expect(result.status).toBe(elapsed < 1000 ? 'current' : 'failed');
    if (elapsed >= 1000) expect(result.detail).toContain('node-update-deadline');
  }
  let signal: AbortSignal | undefined;
  const stalled = await updatePullReplica({
    node: 'laptop',
    timeoutMs: 1000,
    approval,
    client: {
      call(_request, options) {
        signal = options?.signal;
        return new Promise(() => {});
      },
    },
  });
  expect(stalled.status).toBe('failed');
  expect(stalled.detail).toContain('node-update-deadline');
  expect(signal?.aborted).toBe(true);
});

test('operator declaration cannot smuggle arguments, duplicate nodes or an unbounded deadline', () => {
  const valid = { socketPath: '/run/wire.sock', timeoutMs: 50_000, nodes: ['laptop'] };
  expect(PullReplicasSchema.safeParse(valid).success).toBe(true);
  for (const change of [
    { nodes: ['laptop', 'laptop'] },
    { nodes: ['--bad'] },
    { nodes: [] },
    { nodes: ['laptop --shell'] },
    { argv: ['sh'] },
    { timeoutMs: 890_001 },
    { socketPath: 'relative' },
    { socketPath: '/run/wire\n.sock' },
  ])
    expect(PullReplicasSchema.safeParse({ ...valid, ...change }).success).toBe(false);
});
