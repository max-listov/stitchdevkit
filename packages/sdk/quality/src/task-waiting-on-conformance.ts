import type { TaskWaitingOnAccepted, TaskWaitingOnIssue } from './task-waiting-on.ts';

export type TaskWaitingOnConformanceCase = {
  name: string;
  frontmatter: string;
  expected: {
    status: 'absent' | 'valid' | 'invalid';
    accepted: TaskWaitingOnAccepted[];
    rejectedIndices: number[];
    errorReasons: TaskWaitingOnIssue['reason'][];
  };
};
const owner: TaskWaitingOnAccepted = {
  index: 0,
  value: { who: 'owner', what: 'Review result' },
};
const valid = (
  name: string,
  frontmatter: string,
  accepted = [owner],
): TaskWaitingOnConformanceCase => ({
  name,
  frontmatter,
  expected: { status: 'valid', accepted, rejectedIndices: [], errorReasons: [] },
});
const rejected = (name: string, value: string): TaskWaitingOnConformanceCase => ({
  name,
  frontmatter: `waiting-on: [${value}]`,
  expected: { status: 'invalid', accepted: [], rejectedIndices: [0], errorReasons: [] },
});
const invalid = (
  name: string,
  frontmatter: string,
  reason: TaskWaitingOnIssue['reason'] = 'waiting-on-invalid-yaml',
  count = 1,
): TaskWaitingOnConformanceCase => ({
  name,
  frontmatter,
  expected: {
    status: 'invalid',
    accepted: [],
    rejectedIndices: [],
    errorReasons: Array.from({ length: count }, () => reason),
  },
});

/** Portable independent expectations; consumers execute this same corpus through their adapter. */
export const TASK_WAITING_ON_CONFORMANCE: readonly TaskWaitingOnConformanceCase[] = [
  {
    name: 'absent',
    frontmatter: 'title: A task',
    expected: { status: 'absent', accepted: [], rejectedIndices: [], errorReasons: [] },
  },
  {
    name: 'empty header',
    frontmatter: '',
    expected: { status: 'absent', accepted: [], rejectedIndices: [], errorReasons: [] },
  },
  valid('empty list', 'waiting-on: []', []),
  valid('block', 'waiting-on:\n  - who: owner\n    what: Review result'),
  valid('flow', 'waiting-on: [{who: owner, what: Review result}]'),
  valid('flow header', '{waiting-on: [{who: owner, what: Review result}]}'),
  valid(
    'quoted key and CRLF',
    '"waiting-on":\r\n  - who: owner\r\n    what: Review result # explanation',
  ),
  valid(
    'multiline and trim',
    'waiting-on:\n  - who: " owner "\n    what: >-\n      Review\n      result',
  ),
  valid(
    'literal detail',
    'waiting-on:\n  - who: owner\n    what: Review result\n    detail: |-\n      First line\n      Second line',
    [{ index: 0, value: { ...owner.value, detail: 'First line\nSecond line' } }],
  ),
  valid(
    'all recipients',
    'waiting-on: [{who: owner, what: A}, {who: session, what: B}, {who: event, what: C}, {who: task, what: D}]',
    [
      { index: 0, value: { who: 'owner', what: 'A' } },
      { index: 1, value: { who: 'session', what: 'B' } },
      { index: 2, value: { who: 'event', what: 'C' } },
      { index: 3, value: { who: 'task', what: 'D' } },
    ],
  ),
  valid(
    'optional strings',
    'waiting-on: [{who: session, address: "host:session", what: Review result, detail: "", since: "unknown", recorded: "", until: "later"}]',
    [
      {
        index: 0,
        value: {
          who: 'session',
          address: 'host:session',
          what: 'Review result',
          detail: '',
          since: 'unknown',
          recorded: '',
          until: 'later',
        },
      },
    ],
  ),
  valid(
    'entry alias',
    'waiting-on:\n  - &review {who: owner, what: Review result}\n  - *review',
    [owner, { ...owner, index: 1 }],
  ),
  valid(
    'list alias',
    'waits: &waits [{who: owner, what: Review result}]\nwaiting-on: *waits',
  ),
  valid('what at limit', `waiting-on: [{who: owner, what: '${'a'.repeat(300)}'}]`, [
    { index: 0, value: { who: 'owner', what: 'a'.repeat(300) } },
  ]),
  valid(
    'detail at limit',
    `waiting-on: [{who: owner, what: Review result, detail: '${'a'.repeat(1000)}'}]`,
    [{ index: 0, value: { ...owner.value, detail: 'a'.repeat(1000) } }],
  ),
  rejected('unknown key and missing recipient', '{kind: consumer, what: Review result}'),
  rejected('unknown recipient', '{who: release, what: Review result}'),
  rejected('empty subject', "{who: owner, what: ''}"),
  rejected('whitespace subject', "{who: owner, what: '   '}"),
  rejected('numeric subject', '{who: owner, what: 5}'),
  rejected('boolean recipient', '{who: true, what: Review result}'),
  rejected('what beyond limit', `{who: owner, what: '${'a'.repeat(301)}'}`),
  rejected(
    'detail beyond limit',
    `{who: owner, what: Review result, detail: '${'a'.repeat(1001)}'}`,
  ),
  ...['address', 'detail', 'since', 'recorded', 'until'].map((field) =>
    rejected(`${field} has wrong type`, `{who: owner, what: Review result, ${field}: 7}`),
  ),
  rejected('null entry', 'null'),
  rejected('scalar entry', 'owner'),
  rejected('cyclic value stays serializable', '&cycle {who: owner, what: *cycle}'),
  invalid('null field', 'waiting-on:', 'waiting-on-not-a-list'),
  invalid('scalar field', 'waiting-on: owner', 'waiting-on-not-a-list'),
  invalid(
    'mapping field',
    'waiting-on: {who: owner, what: Review result}',
    'waiting-on-not-a-list',
  ),
  invalid('scalar header', 'owner'),
  invalid('malformed YAML', 'waiting-on: [{who:', 'waiting-on-invalid-yaml', 2),
  invalid('duplicate field', 'waiting-on: []\nwaiting-on: []'),
  invalid(
    'duplicate entry key',
    'waiting-on: [{who: owner, who: session, what: Review result}]',
  ),
  invalid('unknown tag', 'waiting-on: [!custom {who: owner, what: Review result}]'),
  invalid('unresolved alias', 'waiting-on: [*missing]'),
  invalid('multiple documents', 'waiting-on: []\n---\nwaiting-on: []'),
  invalid(
    'multiple documents after absent wait',
    'title: A\n---\nwaiting-on: [{who: release, what: Wrong}]',
  ),
  {
    name: 'invalid list alias retains accepted indices',
    frontmatter:
      'waits: &waits [{who: owner, what: Review result}, {who: release, what: Wrong}]\nwaiting-on: *waits',
    expected: {
      status: 'invalid',
      accepted: [owner],
      rejectedIndices: [1],
      errorReasons: [],
    },
  },
  {
    name: 'invalid entry alias',
    frontmatter: 'wait: &wait {who: release, what: Wrong}\nwaiting-on: [*wait]',
    expected: { status: 'invalid', accepted: [], rejectedIndices: [0], errorReasons: [] },
  },
  invalid(
    'alias expansion ceiling',
    'a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nwaiting-on: *c',
  ),
  {
    name: 'mixed list retains indices',
    frontmatter:
      'waiting-on: [{who: owner, what: Review result}, {who: release, what: Invalid}, {who: event, what: Window ends}]',
    expected: {
      status: 'invalid',
      accepted: [owner, { index: 2, value: { who: 'event', what: 'Window ends' } }],
      rejectedIndices: [1],
      errorReasons: [],
    },
  },
];
