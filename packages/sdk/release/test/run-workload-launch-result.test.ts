import { describe, expect, test } from 'bun:test';
import type { RunWorkloadFailure } from '../src/run/workload/contract.ts';
import { RunWorkloadError } from '../src/run/workload/errors.ts';
import type { WorkloadLaunchResult } from '../src/run/workload/launch-contract.ts';
import {
  describeLaunchProtocol,
  failedLaunchResult,
  launchExitCode,
  launchResultOf,
  parseLaunchArguments,
} from '../src/run/workload/launch-result.ts';
import type { NodeRunWorkloadOutcome } from '../src/run/workload.ts';

const ADMISSION = 'c01bfe0f-47fc-49ed-93bc-b41e94ef534c';

describe('the launcher arguments are two absolute, distinct files', () => {
  test('the request and result flags with absolute paths are accepted', () => {
    expect(
      parseLaunchArguments(['--request', '/run/a.json', '--result', '/run/b.json']),
    ).toEqual({ requestFile: '/run/a.json', resultFile: '/run/b.json' });
  });

  const refused: [string, string[]][] = [
    ['no arguments', []],
    ['a missing result file', ['--request', '/run/a.json', '--result']],
    ['an extra argument', ['--request', '/run/a.json', '--result', '/run/b.json', 'x']],
    ['swapped flags', ['--result', '/run/a.json', '--request', '/run/b.json']],
    ['a relative request path', ['--request', 'a.json', '--result', '/run/b.json']],
    ['a relative result path', ['--request', '/run/a.json', '--result', 'b.json']],
    [
      'one file for both documents',
      ['--request', '/run/a.json', '--result', '/run/./a.json'],
    ],
  ];
  for (const [name, args] of refused)
    test(`refuses ${name}`, () => {
      expect(() => parseLaunchArguments(args)).toThrow(
        'run-workload-launch-argument-invalid',
      );
    });
});

describe('the launch result names why a launch failed', () => {
  test('a named workload error reports its code and its whole message as the detail', () => {
    expect(
      failedLaunchResult(
        new RunWorkloadError('run-workload-supervisor-unavailable', 'no parent'),
      ),
    ).toEqual({
      schema: 'node-workload-result/v1',
      status: 'failed',
      reason: 'run-workload-supervisor-unavailable',
      detail: 'run-workload-supervisor-unavailable: no parent',
    });
  });

  test('any other error reports the generic reason and keeps its native code in the detail', () => {
    const result = failedLaunchResult(
      Object.assign(new Error('disk is gone'), { code: 'EIO' }),
    );
    expect(result).toMatchObject({ status: 'failed', reason: 'run-workload-failed' });
    expect(result.status === 'failed' && result.detail).toBe('disk is gone [EIO]');
  });

  test('an error that is not an Error is reported as text', () => {
    expect(failedLaunchResult('plain text')).toMatchObject({
      reason: 'run-workload-failed',
      detail: 'plain text',
    });
  });
});

describe('a workload outcome becomes a launch result', () => {
  const completed: NodeRunWorkloadOutcome = {
    status: 'completed',
    admissionId: ADMISSION,
    exitCode: 3,
    signal: null,
    reason: null,
    stdout: new TextEncoder().encode('payload bytes'),
    stderr: new Uint8Array(),
  };

  test('a completed run drops the payload bytes and carries no failures key when there are none', () => {
    const result = launchResultOf(completed);
    expect(result).toEqual({
      schema: 'node-workload-result/v1',
      status: 'completed',
      admissionId: ADMISSION,
      exitCode: 3,
      signal: null,
      reason: null,
    });
    expect('failures' in result).toBe(false);
  });

  test('recorded failures are carried', () => {
    const failures: RunWorkloadFailure[] = [
      { source: 'monitor', message: 'm', detail: 'd' },
    ];
    expect(launchResultOf({ ...completed, reason: 'm', failures })).toMatchObject({
      reason: 'm',
      failures,
    });
  });

  test('a refusal passes through whole', () => {
    expect(
      launchResultOf({ status: 'refused', reason: 'run-x', detail: 'because' }),
    ).toEqual({
      schema: 'node-workload-result/v1',
      status: 'refused',
      reason: 'run-x',
      detail: 'because',
    });
  });
});

describe('the launcher exit code tells a refusal from a failure from a payload code', () => {
  const completed = (exitCode: number | null): WorkloadLaunchResult => ({
    schema: 'node-workload-result/v1',
    status: 'completed',
    admissionId: ADMISSION,
    exitCode,
    signal: null,
    reason: null,
  });

  test('125 refused, 126 failed, otherwise the payload code', () => {
    expect(
      launchExitCode({
        schema: 'node-workload-result/v1',
        status: 'refused',
        reason: 'r',
        detail: '',
      }),
    ).toBe(125);
    expect(
      launchExitCode({
        schema: 'node-workload-result/v1',
        status: 'failed',
        reason: 'r',
        detail: '',
      }),
    ).toBe(126);
    expect(launchExitCode(completed(0))).toBe(0);
    expect(launchExitCode(completed(42))).toBe(42);
    expect(launchExitCode(completed(null))).toBe(1);
  });
});

describe('--describe prints the protocol of the launcher', () => {
  test('it names the command, the exit codes and both document schemas', () => {
    const protocol = describeLaunchProtocol();
    expect(protocol).toMatchObject({
      schema: 'node-workload-protocol/v1',
      command: 'node-workload-run',
      exitCodes: { refused: 125, failed: 126 },
    });
    expect(JSON.stringify(protocol.request)).toContain('node-workload-request/v1');
    expect(JSON.stringify(protocol.result)).toContain('node-workload-result/v1');
  });
});
