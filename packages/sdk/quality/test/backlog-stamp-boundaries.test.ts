import { expect, test } from 'bun:test';
import { backlogProject, categoryTask } from './fixtures/backlog-project.ts';

const participant = [
  '--participant',
  'role=implemented,harness=Codex Desktop,model=gpt-6.1-sol',
  '--participant-policy',
  'public-source',
];

test('participant stamp uses canonical stage authority and validates the written document', async () => {
  const p = await backlogProject({ implementedRoleSince: '2026-11-04' });
  const task = 'docs/backlog/planned/2026-11-04-task.md';
  await p.put(task, categoryTask());
  const before = await p.read(task);
  const blocked = await p.invoke(['stamp', ...participant, task]);
  expect(blocked.code).toBe(1);
  expect(blocked.err).toContain('implemented-without-work');
  expect(await p.read(task)).toBe(before);

  for (const file of ['docs/outbox/planned/parcel.md', 'docs/research/planned/note.md']) {
    await p.put(file, categoryTask());
    const document = await p.invoke(['stamp', ...participant, file]);
    expect(document.code, document.err).toBe(0);
    expect(await p.read(file)).toContain('role: implemented');
  }

  const retiredOutbox = 'docs/backlog/outbox/planned/parcel.md';
  await p.put(retiredOutbox, categoryTask());
  const retiredResult = await p.invoke(['stamp', ...participant, retiredOutbox]);
  expect(retiredResult.code).toBe(1);
  expect(retiredResult.err).toContain('outbox-canonical-path');

  const misplaced = 'docs/backlog/runtime/2026-11-04-task.md';
  await p.put(misplaced, categoryTask());
  const result = await p.invoke(['stamp', ...participant, misplaced]);
  expect(result.code).toBe(1);
  expect(result.err).toContain('unknown-stage-folder');
  expect(result.out).toContain('participant at');
  expect(await p.read(misplaced)).toContain('role: implemented');
});

test('participant stamp reads expanded roots and checks the same task body as ordinary stamp', async () => {
  const p = await backlogProject();
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      layout: { backlogRoots: ['data/projects/*/docs/backlog'] },
      rules: {
        taskBodySince: '2026-11-04',
        implementedRoleSince: '2026-11-04',
        vocabulary: 'ru',
      },
    }),
  );
  const canonical = 'data/projects/alpha/docs/backlog/in-progress/2026-11-04-task.md';
  await p.put(
    canonical,
    `${categoryTask({ stage: 'in-progress' })}\n- [ ] A box outside the plan and acceptance.\n`,
  );
  const invalidBody = await p.invoke(['stamp', ...participant, canonical]);
  expect(invalidBody.code).toBe(1);
  expect(invalidBody.err).not.toContain('unknown-stage-folder');
  expect(invalidBody.err).toContain('checkbox-outside-plan-and-acceptance');
  expect(invalidBody.out).toContain('participant at');
  const misplaced = 'data/projects/alpha/docs/backlog/.runtime/2026-11-04-task.md';
  await p.put(misplaced, categoryTask());
  const invalidLocation = await p.invoke(['stamp', ...participant, misplaced]);
  expect(invalidLocation.code).toBe(1);
  expect(invalidLocation.err).toContain('unknown-stage-folder');
});
