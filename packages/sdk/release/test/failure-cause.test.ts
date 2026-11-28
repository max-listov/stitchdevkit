import { describe, expect, test } from 'bun:test';
import { assertSnapshotBinding } from '../src/adapters/process-binding-assertions.ts';
import { describeEnvironmentDifference } from '../src/adapters/systemd-observation.ts';
import { describeAttemptFailure, failureKind } from '../src/engine/attempt.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';

const binding = {
  sha: 'a'.repeat(40),
  releaseRoot: '/srv/example/releases/aaaa',
  outputs: {},
  releaseEnvironment: {},
};

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    pid: 100,
    restartCount: 0,
    startedAt: 1,
    status: 'online',
    cwd: '/srv/example/releases/aaaa',
    executable: '/srv/example/releases/aaaa/server',
    releaseSha: 'a'.repeat(40),
    releaseRoot: '/srv/example/releases/aaaa',
    definitionCanonical: true,
    ...overrides,
  };
}

/**
 * The stage wrapper reports its own message and carries the answer as `cause`.
 *
 * Measured on a live node: a release rolled back with `systemd activation
 * failed`, every `systemctl` in the attempt exited 0, `processActivation` was
 * null and `failureKind` was `AggregateError` — while the application logged a
 * clean boot, a heartbeat and `telegram.listening` within 350 ms, after the
 * rollback had already begun. The sentence that ends the investigation existed
 * at the moment of the throw and reached no reader: not the console, not the
 * attempt log, not the durable record.
 */
describe('a failure says which check refused it', () => {
  test('the cause chain reaches the surfaced sentence', () => {
    const failure = new ProcessActivationFailure(
      'systemd activation failed',
      { actions: {}, after: {}, observation: 'unknown' },
      { cause: new Error('Process binding mismatch: example-api') },
    );

    expect(describeAttemptFailure(failure)).toBe(
      'systemd activation failed: Process binding mismatch: example-api',
    );
    /* The class stays what it was; the sentence is the part that was missing. */
    expect(failureKind(failure)).toBe('ProcessActivationFailure');
  });

  test('a cause that is data is read as data', () => {
    const failure = new Error('NATIVE_CONFIGURATION_MISMATCH', {
      cause: { exitCode: 1, stderr: 'homeserver.yaml differs' },
    });

    expect(describeAttemptFailure(failure)).toBe(
      'NATIVE_CONFIGURATION_MISMATCH: {"exitCode":1,"stderr":"homeserver.yaml differs"}',
    );
  });

  test('an aggregate contributes what its members refused', () => {
    const failure = new AggregateError(
      [
        new Error('Process is not healthy: worker'),
        new Error('Process binding mismatch: api'),
      ],
      'activation failed',
    );

    const detail = describeAttemptFailure(failure);

    expect(detail).toContain('Process is not healthy: worker');
    expect(detail).toContain('Process binding mismatch: api');
  });

  /* A chain with a cycle must not be the reason a failure cannot be recorded. */
  test('a cyclic chain terminates', () => {
    const outer = new Error('outer');
    const inner = new Error('inner', { cause: outer });
    outer.cause = inner;

    expect(describeAttemptFailure(outer)).toBe('outer: inner');
  });

  test('a failure with nothing to say falls back to its kind', () => {
    expect(describeAttemptFailure(new Error(''))).toBe('Error');
    expect(describeAttemptFailure(null)).toBe('UnknownFailure');
  });

  /* Bounded, because it is written into a record that outlives the run. */
  test('a very long chain is bounded', () => {
    const detail = describeAttemptFailure(new Error('x'.repeat(5_000)));

    /* The bound is over the sentence; the ellipsis that marks the cut is three more. */
    expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(2_003);
    expect(detail.endsWith('…')).toBe(true);
  });
});

/**
 * A refusal that compares two values says both of them.
 *
 * `Process binding mismatch: <name>` is true and unusable: it does not say
 * whether the supervisor is still serving the previous release, whether the
 * process came up under a different root, or whether the readback raced the
 * restart — and those have different next moves.
 */
describe('a comparison names what it compared', () => {
  test('a mismatched release names both shas', () => {
    expect(() =>
      assertSnapshotBinding('api', snapshot({ releaseSha: 'b'.repeat(40) }), binding),
    ).toThrow(`observed release ${'b'.repeat(40)}, expected ${'a'.repeat(40)}`);
  });

  test('a mismatched root names both roots', () => {
    expect(() =>
      assertSnapshotBinding(
        'api',
        snapshot({ releaseRoot: '/srv/example/releases/bbbb' }),
        binding,
      ),
    ).toThrow(
      'observed root /srv/example/releases/bbbb, expected /srv/example/releases/aaaa',
    );
  });

  test('an unhealthy process names the status it was in', () => {
    expect(() =>
      assertSnapshotBinding('api', snapshot({ status: 'stopped' }), binding),
    ).toThrow('Process is not healthy: api observed stopped, expected online');
  });

  test('an absent snapshot says there was none', () => {
    expect(() => assertSnapshotBinding('api', undefined, binding)).toThrow(
      'observed no snapshot, expected online',
    );
  });

  /* Only the keys: a release environment carries credentials. */
  test('a differing environment names the keys and never the values', () => {
    const difference = describeEnvironmentDifference(
      [
        ['DATABASE_URL', 'observed-secret'],
        ['STALE_KEY', 'x'],
      ],
      [
        ['DATABASE_URL', 'intended-secret'],
        ['NEW_KEY', 'y'],
      ],
    );

    expect(difference).toContain('changed DATABASE_URL');
    expect(difference).toContain('missing NEW_KEY');
    expect(difference).toContain('unexpected STALE_KEY');
    expect(difference).not.toContain('observed-secret');
    expect(difference).not.toContain('intended-secret');
  });

  /* Equal contents that differ only in order are not a difference. */
  test('an environment that matches reports no key', () => {
    expect(describeEnvironmentDifference([['A', '1']], [['A', '1']])).toBe(
      'no key, only ordering',
    );
  });
});
