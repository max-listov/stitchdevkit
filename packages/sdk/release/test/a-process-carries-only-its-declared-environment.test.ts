import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { describeUndeclaredEnvironment } from '../src/engine/stages/undeclared-environment.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  VERIFY_FIXTURE_PROCESS,
  verifyReleaseStateFixture,
} from './fixtures/verify-release-state.ts';

let printed: string[] = [];
let reportConsole: { mockRestore(): void } | undefined;
beforeEach(() => {
  printed = [];
  reportConsole = spyOn(console, 'log').mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
});
afterEach(() => reportConsole?.mockRestore());

function withObserved(
  project: Parameters<typeof boundReleaseProject>[0],
  undeclared: Record<string, string[]>,
  policy?: 'warn' | 'refuse',
) {
  return boundReleaseProject({
    ...project,
    processActivation: {
      ...project.processActivation,
      ...(policy ? { undeclaredEnvironment: policy } : {}),
    },
    processSupervisor: {
      ...project.processSupervisor,
      observeUndeclaredEnvironment: async () => undeclared,
    },
  });
}

test('verification records undeclared names, warns with the names and never the values', async () => {
  const f = await verifyReleaseStateFixture();
  const project = withObserved(f.options.project, {
    [VERIFY_FIXTURE_PROCESS]: ['OPERATOR_TOKEN'],
  });
  const report = await verifyRelease({ ...f.options, project }, {});
  expect(report.undeclaredEnvironment).toEqual({
    [VERIFY_FIXTURE_PROCESS]: ['OPERATOR_TOKEN'],
  });
  expect(printed.join('\n')).toContain(
    `⚠ ${VERIFY_FIXTURE_PROCESS} carries environment its generation does not declare: OPERATOR_TOKEN;`,
  );
});

test('a clean process is recorded as clean and says nothing', async () => {
  const f = await verifyReleaseStateFixture();
  const project = withObserved(f.options.project, {});
  const report = await verifyRelease({ ...f.options, project }, {});
  expect(report.undeclaredEnvironment).toEqual({});
  expect(printed.join('\n')).not.toContain('does not declare');
});

test('a project that refuses undeclared environment fails verification on it', async () => {
  const f = await verifyReleaseStateFixture();
  const project = withObserved(
    f.options.project,
    { [VERIFY_FIXTURE_PROCESS]: ['OPERATOR_TOKEN'] },
    'refuse',
  );
  await expect(
    verifyRelease({ ...f.options, command: 'deploy', project }, {}),
  ).rejects.toThrow(
    `process-environment-undeclared: ${VERIFY_FIXTURE_PROCESS} (OPERATOR_TOKEN)`,
  );
});

test('a recovery or rollback verification only warns, even when the project refuses', async () => {
  const f = await verifyReleaseStateFixture();
  const project = withObserved(
    f.options.project,
    { [VERIFY_FIXTURE_PROCESS]: ['OPERATOR_TOKEN'] },
    'refuse',
  );
  const report = await verifyRelease(
    { ...f.options, command: 'deploy', project },
    {},
    { logWindow: 'verification' },
  );
  expect(report.undeclaredEnvironment).toEqual({
    [VERIFY_FIXTURE_PROCESS]: ['OPERATOR_TOKEN'],
  });
});

test('the supervisor is told the names of the private snapshot the verification holds', async () => {
  const f = await verifyReleaseStateFixture();
  const told: (readonly string[])[] = [];
  const project = boundReleaseProject({
    ...f.options.project,
    processSupervisor: {
      ...f.options.project.processSupervisor,
      observeUndeclaredEnvironment: async (_context, input) => {
        told.push(input.privateEnvironmentNames);
        return {};
      },
    },
  });
  await verifyRelease(
    { ...f.options, project },
    { FIXTURE_PRIVATE_TOKEN: 'never-printed', FIXTURE_PRIVATE_URL: 'never-printed' },
  );
  expect(told).toEqual([['FIXTURE_PRIVATE_TOKEN', 'FIXTURE_PRIVATE_URL']]);
  expect(printed.join('\n')).not.toContain('never-printed');
});

test('the warning says how the process came to carry the names', () => {
  expect(describeUndeclaredEnvironment('api', ['X'], 'reconcile')).toBe(
    '⚠ api carries environment its generation does not declare: X; it was started by this release with them',
  );
  expect(describeUndeclaredEnvironment('api', ['X', 'Y'], 'reload')).toBe(
    '⚠ api carries environment its generation does not declare: X, Y; this release reloaded it, and it keeps what an earlier start merged until it is started afresh',
  );
  expect(describeUndeclaredEnvironment('api', ['X'], 'skip')).toContain(
    'this release did not restart it',
  );
});

test('an observation that fails only warns, unless the project refuses', async () => {
  const f = await verifyReleaseStateFixture();
  const failing = (policy?: 'refuse') =>
    boundReleaseProject({
      ...f.options.project,
      processActivation: {
        ...f.options.project.processActivation,
        ...(policy ? { undeclaredEnvironment: policy } : {}),
      },
      processSupervisor: {
        ...f.options.project.processSupervisor,
        observeUndeclaredEnvironment: async () => {
          throw new Error('supervisor inspection unavailable');
        },
      },
    });
  const report = await verifyRelease({ ...f.options, project: failing() }, {});
  expect(report.undeclaredEnvironment).toBeUndefined();
  expect(printed.join('\n')).toContain(
    'could not be compared with their generations: supervisor inspection unavailable',
  );
  await expect(
    verifyRelease({ ...f.options, command: 'deploy', project: failing('refuse') }, {}),
  ).rejects.toThrow('supervisor inspection unavailable');
});
