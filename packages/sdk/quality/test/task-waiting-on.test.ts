import { expect, test } from 'bun:test';
import {
  readTaskWaitingOn,
  TASK_WAITING_ON_CONFORMANCE,
  TaskWaitingOnResultSchema,
  TaskWaitingOnSchema,
} from 'stitchdevkit/quality/backlog/browser';

for (const item of TASK_WAITING_ON_CONFORMANCE) {
  test(`waiting-on public corpus: ${item.name}`, () => {
    const result = readTaskWaitingOn(item.frontmatter);
    expect({
      status: result.status,
      accepted: result.accepted,
      rejectedIndices: result.rejected.map((entry) => entry.index),
      errorReasons: result.errors.map((issue) => issue.reason),
    }).toEqual(item.expected);
    expect(TaskWaitingOnResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(
      result,
    );
    for (const issue of [
      ...result.errors,
      ...result.rejected.flatMap((entry) => entry.issues),
    ]) {
      expect(issue.line).toBeGreaterThan(0);
      expect(issue.column).toBeGreaterThan(0);
      expect(issue.message).not.toBe('');
      expect(typeof issue.raw).toBe('string');
    }
  });
}

test('one rejected entry preserves every bad field and exact original source', () => {
  const source =
    'title: Review\nwaiting-on:\n  - kind: consumer\n    what: Review result\n';
  const result = readTaskWaitingOn(source);
  expect(result.rejected).toHaveLength(1);
  expect(result.rejected[0]).toMatchObject({
    index: 0,
    raw: 'kind: consumer\n    what: Review result\n',
    issues: [
      {
        reason: 'waiting-on-invalid-entry',
        path: ['waiting-on', 0, 'who'],
        line: 3,
        column: 5,
      },
      {
        reason: 'waiting-on-invalid-entry',
        path: ['waiting-on', 0, 'kind'],
        line: 3,
        column: 11,
        raw: 'consumer\n',
      },
    ],
  });
});

test('schema and parser apply the same strict field grammar without presentation defaults', () => {
  const input = { who: ' owner ', what: ' Review result ' };
  expect(TaskWaitingOnSchema.parse(input)).toEqual({
    who: 'owner',
    what: 'Review result',
  });
  expect(
    readTaskWaitingOn(`waiting-on: [${JSON.stringify(input)}]`).accepted[0]?.value,
  ).toEqual(TaskWaitingOnSchema.parse(input));
  expect(
    TaskWaitingOnSchema.safeParse({ who: 'owner', what: 'result', detail: null }).success,
  ).toBe(false);
  expect(
    TaskWaitingOnResultSchema.safeParse({
      status: 'invalid',
      accepted: [],
      rejected: [],
      errors: [],
    }).success,
  ).toBe(false);
});

test('absent waits do not take over validation of other header fields', () => {
  for (const source of [
    'title: A task: with colon',
    'title: A\ntitle: B',
    'release-requirements: [{registry: npm, registry: npm}]',
  ]) {
    expect(readTaskWaitingOn(source)).toEqual({
      status: 'absent',
      accepted: [],
      rejected: [],
      errors: [],
    });
  }
});

test('rejected list and entry aliases name the exact anchored field', () => {
  for (const source of [
    'waits: &waits [{who: owner, what: Fine}, {who: release, what: Wrong}]\nwaiting-on: *waits',
    'wait: &wait {who: release, what: Wrong}\nwaiting-on: [*wait]',
  ]) {
    const issue = readTaskWaitingOn(source).rejected[0]?.issues[0];
    expect(issue).toMatchObject({
      line: 1,
      column: source.indexOf('release') + 1,
      raw: 'release',
    });
  }
});
