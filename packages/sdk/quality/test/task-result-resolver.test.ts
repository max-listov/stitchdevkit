import { expect, test } from 'bun:test';
import {
  ReleaseRequirementSchema,
  readReleaseRequirements,
} from '../src/release-requirements.ts';
import { releaseVersionAfter } from '../src/task-result-contract.ts';
import { resolveReleaseRequirements } from '../src/task-result-resolver.ts';

const TASK = 'example/library:2026-10-01-feature.md';
const identity = {
  task: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
  implementationId: '80ae9a20-0a74-4baf-984f-cec97c0aa064',
};
const coordinates = {
  task: TASK,
  project: 'library',
  registry: 'npm',
  package: '@example/library',
};
const resultRequirement = ReleaseRequirementSchema.parse({
  ...coordinates,
  requires: 'task-result',
  result: identity,
});
const exact = ReleaseRequirementSchema.parse({ ...coordinates, version: '2.0.0' });
const page = {
  status: 'ok',
  schema: 'task-result-publications/v1',
  publications: [
    {
      project: 'library',
      registry: 'npm',
      package: '@example/library',
      version: '2.0.0',
      sourceSha: 'a'.repeat(40),
    },
  ],
  nextCursor: 'cursor-1',
  complete: true,
  historyComplete: true,
};

test('handoff requirement needs no future version; one parser preserves exact shapes and both YAML layouts', () => {
  const flow = `depends-on: ${TASK}\nrelease-requirements: [${JSON.stringify({ ...coordinates, requires: 'task-result', result: identity })}, ${JSON.stringify({ ...coordinates, version: '2.0.0' })}]`;
  expect(readReleaseRequirements(flow)).toEqual({
    status: 'valid',
    requirements: [resultRequirement, exact],
  });
  expect(
    readReleaseRequirements(
      `depends-on: ${TASK}\nrelease-requirements:\n  - task: ${TASK}\n    project: library\n    registry: npm\n    package: '@example/library'\n    requires: task-result\n    result:\n      task: {kind: task-address, address: '${TASK}'}\n      implementationId: ${identity.implementationId}`,
    ),
  ).toMatchObject({ status: 'valid' });
  for (const invalid of [
    { ...coordinates, requires: 'task-result' },
    { ...coordinates, requires: 'task-result', result: identity, version: '3.0.0' },
    { ...coordinates, requires: 'task-result', result: identity, after: '^1.0.0' },
    {
      ...coordinates,
      requires: 'task-result',
      result: { ...identity, implementationId: 'short' },
    },
    {
      ...coordinates,
      requires: 'task-result',
      result: {
        ...identity,
        task: {
          kind: 'task-address',
          address: 'example/library:docs/backlog/done/2026-10-01-feature.md',
        },
      },
    },
    {
      ...coordinates,
      requires: 'task-result',
      result: {
        ...identity,
        task: { kind: 'task-address', address: 'example/library:2026-10-01-other.md' },
      },
    },
  ])
    expect(ReleaseRequirementSchema.safeParse(invalid).success).toBe(false);
  expect(
    readReleaseRequirements(
      `release-requirements: [${JSON.stringify({ ...coordinates, requires: 'task-result', result: identity })}]`,
    ),
  ).toMatchObject({
    status: 'invalid',
    issues: [{ reason: 'release-requirement-missing-edge' }],
  });
});

test('final page at exact page budget is complete, and extra pages remain bounded without false absence', async () => {
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [exact, resultRequirement],
        readPage: async () => page,
        maxPages: 1,
      })
    ).results.map((entry) => entry.status),
  ).toEqual(['satisfied', 'waiting']);
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [exact],
        readPage: async () => ({ ...page, complete: false }),
        maxPages: 1,
      })
    ).results[0],
  ).toMatchObject({ status: 'unavailable', reason: 'history-budget-exceeded' });
  let reads = 0;
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [exact],
        readPage: async () => {
          reads++;
          return reads === 1
            ? { ...page, complete: false, publications: [] }
            : { ...page, nextCursor: 'cursor-2' };
        },
        maxPages: 2,
      })
    ).results[0]?.status,
  ).toBe('satisfied');
  expect(reads).toBe(2);
});

test('unavailable, expired, unsupported, malformed and stuck readers cannot become not-published', async () => {
  for (const [value, reason] of [
    [{ schema: 'publication-runs/v1', status: 'ok', runs: [] }, 'unsupported-schema'],
    [{ ...page, historyComplete: false }, 'history-expired'],
    [{ ...page, publications: [{ version: '2.0.0' }] }, 'incomplete-link'],
  ])
    expect(
      (
        await resolveReleaseRequirements({
          requirements: [resultRequirement],
          readPage: async () => value,
        })
      ).results[0],
    ).toMatchObject({ status: 'unavailable', reason });
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [resultRequirement],
        readPage: async () => {
          throw new Error('private raw reason');
        },
      })
    ).results[0],
  ).toMatchObject({
    status: 'unavailable',
    reason: 'history-unavailable',
    cause: 'private raw reason',
  });
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [resultRequirement],
        readPage: async () => ({ ...page, complete: false }),
        maxPages: 3,
      })
    ).results[0],
  ).toMatchObject({ status: 'unavailable', reason: 'history-corrupt' });
  expect(
    (
      await resolveReleaseRequirements({
        requirements: [resultRequirement],
        readPage: async () => new Promise(() => {}),
        timeoutMs: 10,
      })
    ).results[0],
  ).toMatchObject({ status: 'unavailable', reason: 'history-unavailable' });
});

test('an unavailable verdict keeps what the reader or the schema said; a healthy history carries no cause', async () => {
  const malformed = await resolveReleaseRequirements({
    requirements: [resultRequirement],
    readPage: async () => ({ ...page, publications: [{ version: '2.0.0' }] }),
  });
  expect(malformed.results[0]).toMatchObject({
    status: 'unavailable',
    reason: 'incomplete-link',
    cause: expect.stringContaining('project'),
  });
  const healthy = await resolveReleaseRequirements({
    requirements: [exact],
    readPage: async () => page,
  });
  expect(healthy.results[0]).not.toHaveProperty('cause');
});

test('work-item release requirements parse without implementationId and resolve against verified published workItems or taskResults', async () => {
  const workItemReq = ReleaseRequirementSchema.parse({
    ...coordinates,
    requires: 'work-item',
    workItem: identity.task,
    after: '1.9.0',
  });
  const byAddressReq = ReleaseRequirementSchema.parse({
    ...coordinates,
    requires: 'work-item',
    workItem: { kind: 'task-address', address: TASK },
  });
  expect(
    readReleaseRequirements(
      `depends-on: ${TASK}\nrelease-requirements:\n  - task: ${TASK}\n    project: library\n    registry: npm\n    package: '@example/library'\n    requires: work-item\n    workItem:\n      kind: work-item\n      id: ${identity.task.id}\n    after: 1.9.0`,
    ),
  ).toEqual({ status: 'valid', requirements: [workItemReq] });
  expect(
    ReleaseRequirementSchema.safeParse({
      ...coordinates,
      requires: 'work-item',
      workItem: { kind: 'task-address', address: 'example/library:2026-10-01-other.md' },
    }).success,
  ).toBe(false);

  const absentMapping = await resolveReleaseRequirements({
    requirements: [workItemReq],
    readPage: async () => page,
  });
  expect(absentMapping.results[0]).toMatchObject({
    status: 'waiting',
    reason: 'work-item-mapping-absent',
  });

  const oldBaseline = await resolveReleaseRequirements({
    requirements: [workItemReq],
    readPage: async () => ({
      ...page,
      publications: [
        {
          ...page.publications[0],
          version: '1.9.0',
          workItems: [identity.task],
        },
      ],
    }),
  });
  expect(oldBaseline.results[0]).toMatchObject({
    status: 'waiting',
    reason: 'baseline-not-advanced',
  });

  const satisfied = await resolveReleaseRequirements({
    requirements: [workItemReq, byAddressReq],
    readPage: async () => ({
      ...page,
      publications: [
        {
          ...page.publications[0],
          version: '2.0.0',
          workItems: [identity.task, { kind: 'task-address', address: TASK }],
        },
      ],
    }),
  });
  expect(satisfied.results.map((entry) => entry.status)).toEqual([
    'satisfied',
    'satisfied',
  ]);
});

test('measured baseline uses SemVer precedence without guessing newer version or build metadata', () => {
  for (const fixture of [
    { value: '2.0.0', baseline: '1.9.9', expected: true },
    { value: '1.0.0', baseline: '1.0.0-rc.1', expected: true },
    { value: '1.0.0-rc.10', baseline: '1.0.0-rc.2', expected: true },
    { value: '1.0.0-1', baseline: '1.0.0-alpha', expected: false },
    { value: '1.0.0+next', baseline: '1.0.0+old', expected: false },
    { value: '1.0.0-rc.1', baseline: '1.0.0', expected: false },
  ])
    expect(releaseVersionAfter(fixture.value, fixture.baseline)).toBe(fixture.expected);
});
