import { expect, test } from 'bun:test';
import {
  describeRunWorkloadFailure,
  RunWorkloadCleanupFailed,
  RunWorkloadError,
  RunWorkloadErrorCodeSchema,
  runWorkloadFailureCode,
} from '../src/run/workload/errors.ts';

test('a named failure reads as it always read: its code, then its detail, no second code', () => {
  expect(new RunWorkloadError('run-workload-launch-fenced').message).toBe(
    'run-workload-launch-fenced',
  );
  const fenced = new RunWorkloadError(
    'run-workload-launch-fenced',
    'cache lease differs',
  );
  expect(fenced.message).toBe('run-workload-launch-fenced: cache lease differs');
  expect(describeRunWorkloadFailure(fenced)).toBe(
    'run-workload-launch-fenced: cache lease differs',
  );
  expect(runWorkloadFailureCode(fenced)).toBe('run-workload-launch-fenced');
});

test('a native failure keeps its errno beside its message and is not a named failure', () => {
  const native = Object.assign(new Error('filesystem refused'), { code: 'EIO' });
  expect(describeRunWorkloadFailure(native)).toBe('filesystem refused [EIO]');
  expect(runWorkloadFailureCode(native)).toBeNull();
  /* The text of a code is not the code: only the named class carries one. */
  expect(runWorkloadFailureCode(new Error('run-workload-launch-fenced'))).toBeNull();
});

test('the cause of a named failure follows it into the description', () => {
  const failure = new RunWorkloadError(
    'run-admissions-unreadable',
    'registry IO failed',
    {
      cause: Object.assign(new Error('input/output error'), { code: 'EIO' }),
    },
  );
  expect(describeRunWorkloadFailure(failure)).toBe(
    'run-admissions-unreadable: registry IO failed\ninput/output error [EIO]',
  );
});

test('a failed cleanup lists every member under one code', () => {
  const cleanup = new RunWorkloadCleanupFailed([
    new RunWorkloadError('run-workload-scratch-exceeded'),
    new Error('rm failed'),
  ]);
  expect(runWorkloadFailureCode(cleanup)).toBe('run-workload-cleanup-failed');
  expect(describeRunWorkloadFailure(cleanup)).toBe(
    'run-workload-cleanup-failed\nrun-workload-scratch-exceeded\nrm failed',
  );
});

test('every code is a kebab-case run-* word, so a receipt reason is never prose', () => {
  for (const code of RunWorkloadErrorCodeSchema.options)
    expect(code).toMatch(/^run-[a-z]+(?:-[a-z]+)*$/);
});
