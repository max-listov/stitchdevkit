import { describe, expect, test } from 'bun:test';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { readTaskCard } from '../src/task-card.ts';
import { TaskCardSchema } from '../src/task-card-schema.ts';
import { taskExecutor } from '../src/task-executor.ts';
import { type TaskWaitWorld, taskWaits } from '../src/task-waits.ts';

const vocabulary = documentVocabulary('en');
const FILE = 'docs/backlog/planned/2026-12-01-example.md';
const card = (header: string, body = '', file = FILE) =>
  readTaskCard({ file, text: `---\n${header}\n---\n${body}`, vocabulary });

describe('a task card', () => {
  test('holds every field of the header, and an absent one is null or an empty list', () => {
    const read = card(
      [
        'title: Example',
        'description: What it does',
        'status: planned',
        'category: bug',
        'priority: high',
        'pipeline: example-line',
        'order: 0',
        'created: 2026-12-01 10:00 +00:00',
        'requested-by: example/consumer',
        'implementation-repository: example/library',
        'workItemId: 6f8c6a52-2f0f-4a55-8b0b-1c2b7a3d9e10',
        'handoffId: 7f8c6a52-2f0f-4a55-8b0b-1c2b7a3d9e10',
        'because: the check asks for it',
        'defrost: a second reader appears',
        'voices: [abcd1234, efgh5678]',
        'depends-on: 2026-11-01-first.md, example/library:2026-11-02-second.md',
        'blocked-by:',
        '  - 2026-11-03-third.md',
        'related:',
        '  - ref: 2026-11-04-parent.md',
        '    relation: part-of',
        'footprint: {"paths":["src/**"],"ignoredFiles":"exclude-git-ignored"}',
        'budget: 10',
      ].join('\n'),
    );
    expect(TaskCardSchema.parse(read)).toEqual(read);
    expect(read).toMatchObject({
      name: '2026-12-01-example.md',
      stage: 'planned',
      outboxRecipient: null,
      order: 0,
      requestedBy: 'example/consumer',
      implementationRepository: 'example/library',
      because: 'the check asks for it',
      defrost: 'a second reader appears',
      voices: ['abcd1234', 'efgh5678'],
      dependsOn: ['2026-11-01-first.md', 'example/library:2026-11-02-second.md'],
      blockedBy: ['2026-11-03-third.md'],
      relations: [{ ref: '2026-11-04-parent.md', relation: 'part-of' }],
      footprint: { paths: ['src/**'] },
      header: { budget: 10 },
      effort: null,
      tags: [],
      errors: [],
    });
  });

  test('says where each relation is written, in a list of either form', () => {
    const placed = (header: string) =>
      card(header).relations.map(({ ref, line, column }) => [ref, line, column]);
    expect(placed('title: A\nrelated: [2026-11-01-a.md, "2026-11-02-b.md"]')).toEqual([
      ['2026-11-01-a.md', 2, 11],
      ['2026-11-02-b.md', 2, 28],
    ]);
    expect(placed('title: A\nrelated:\n  - 2026-11-01-a.md')).toEqual([
      ['2026-11-01-a.md', 3, 5],
    ]);
  });

  test('is made of a damaged header too, with the damage and its line', () => {
    const nested = card('title: Example\ndescription: One: two\npriority: low');
    expect(nested).toMatchObject({
      title: 'Example',
      description: 'One: two',
      priority: 'low',
    });
    expect(nested.errors[0]).toMatchObject({ field: null, line: 3 });
    const rows = card(
      [
        'title: Example',
        'title: Again',
        'participants:',
        '  - role: implemented',
        '    address: host-a:worker',
        '    title: Kit: the panel',
        '    at: 2026-12-01 10:00 +00:00',
        'voices: [abcd1234',
        'priority: low',
      ].join('\n'),
    );
    expect(rows).toMatchObject({ title: 'Example', priority: 'low' });
    expect(rows.participants[0]).toMatchObject({
      address: 'host-a:worker',
      title: 'Kit: the panel',
    });
    expect(rows.errors.length).toBeGreaterThan(0);
    const none = readTaskCard({ file: FILE, text: '# Heading\n', vocabulary });
    expect(none).toMatchObject({ title: 'Heading', participants: [], relations: [] });
    expect(none.errors).toEqual([
      {
        reason: 'header-absent',
        field: null,
        line: 1,
        message: 'the file has no header',
      },
    ]);
    const open = readTaskCard({ file: FILE, text: '---\ntitle: A\n\n# B\n', vocabulary });
    expect(open.errors.map(({ reason }) => reason)).toEqual(['header-unclosed']);
    const wrong = card('title: Example\norder: later\ndepends-on:\n  - role: led');
    expect(wrong.errors.map(({ field, line }) => ({ field, line }))).toEqual([
      { field: 'order', line: 3 },
      { field: 'depends-on', line: 4 },
    ]);
  });

  test('names a sentence that YAML cut at a comment, and only a sentence', () => {
    const cut = card(
      'priority: high # agreed\ntitle: Repair the tables (feedback #8309)\ndescription: "All of it #1"',
    );
    expect(cut).toMatchObject({
      title: 'Repair the tables (feedback',
      description: 'All of it #1',
      priority: 'high',
    });
    expect(cut.errors).toEqual([
      {
        reason: 'text-cut',
        field: 'title',
        line: 3,
        message: expect.stringContaining('#8309)'),
      },
    ]);
  });

  test('names a word outside the vocabulary, and reads the older one it stands for', () => {
    expect(card('category: fix\npriority: urgent')).toMatchObject({
      category: 'bug',
      categoryError: 'fix is written bug',
      priority: null,
      priorityError: 'urgent is not a priority this package knows',
    });
  });

  test('counts every box once: by the exact heading, and the rest in other', () => {
    const { progress } = card(
      'title: Example',
      [
        '## Plan',
        '- [x] First',
        '  - [ ] A step of it',
        '  Rollout: seen after the release',
        '- [ ] Second',
        '## Implementation plan',
        '- [x] Under a name nobody declared',
        '## Acceptance',
        '- [ ] It works',
        '- Moved: 2026-12-02-other.md',
        '```',
        '- [ ] a sample',
        '```',
      ].join('\n'),
    );
    expect(progress).toEqual({
      plan: { done: 1, total: 2 },
      acceptance: { done: 0, total: 1 },
      other: { done: 1, total: 1 },
      moved: 1,
      rejected: 0,
      rollout: 1,
    });
    expect(
      readTaskCard({ file: FILE, text: '- [ ] a', vocabulary: null }).progress,
    ).toBeNull();
  });

  test('takes its place from the path, in either separator', () => {
    const at = (file: string) => {
      const { stage, outboxRecipient, name } = card('title: Example', '', file);
      return { stage, outboxRecipient, name };
    };
    expect(at('docs/outbox/library/draft.md')).toEqual({
      stage: null,
      outboxRecipient: 'library',
      name: 'draft.md',
    });
    expect(at('docs\\backlog\\in-progress\\a.md').stage).toBe('in-progress');
    expect(at('docs/backlog/planned/deeper/a.md').stage).toBeNull();
  });
});

describe('the executor of a task', () => {
  const journal = (...rows: string[]) =>
    taskExecutor(
      card(
        `participants:\n${rows.map((row) => `  - {${row}, at: 2026-12-01 10:00 +00:00}`).join('\n')}`,
      ).participants,
    );
  const AUTHOR = 'role: authored, harness: Example, model: m, address: "host-a:author"';
  const HANDED =
    'role: handed-over, harness: Example, model: m, address: "host-a:author"';

  test('is who took it, and never who wrote or passed it on', () => {
    const taken =
      'role: implemented, harness: Example, model: m, address: "host-b:worker/w1"';
    expect(journal(AUTHOR, HANDED)).toBeNull();
    expect(journal(AUTHOR, taken, HANDED)).toEqual({
      address: 'host-b:worker/w1',
      session: 'host-b:worker',
      role: 'implemented',
      at: '2026-12-01 10:00 +00:00',
    });
  });

  test('is nobody once a person took it, and is read from a one-line signature', () => {
    const old = 'role: led, who: "Example · m · host-c:lead"';
    expect(journal(old)?.session).toBe('host-c:lead');
    expect(journal(old, 'role: implemented, name: Someone')).toBeNull();
  });
});

describe('the waits of a task', () => {
  const NOW = Date.parse('2026-12-10T12:00:00Z');
  const stages: Record<string, 'planned' | 'done' | 'icebox'> = {
    '2026-11-01-open.md': 'planned',
    '2026-11-02-closed.md': 'done',
    '2026-11-03-frozen.md': 'icebox',
  };
  const world: TaskWaitWorld = {
    now: NOW,
    taskOf: (ref) => {
      const stage = stages[ref];
      return stage === undefined ? null : { stage };
    },
    publicationOf: () => 'not-published',
  };
  const states = (header: string, known = world, file = FILE) =>
    taskWaits(card(header, '', file), known).map(
      ({ source, state, reason }) => `${source} ${state} ${reason}`,
    );

  test('hold while a dependency is open, end when it closes, and are unknown when it is not found', () => {
    expect(
      states(
        [
          'depends-on: [2026-11-01-open.md, 2026-11-02-closed.md, 2026-11-03-frozen.md]',
          'blocked-by: [2026-11-01-open.md, 2026-11-04-lost.md, S3]',
        ].join('\n'),
      ),
    ).toEqual([
      'depends-on holds task-open',
      'depends-on released task-closed',
      'depends-on holds task-frozen',
      'blocked-by unknown task-not-found',
      'blocked-by unknown not-a-task-reference',
    ]);
  });

  test('of an event end with its term, and a person is waited for past theirs', () => {
    const until = (who: string, at: string) =>
      states(`waiting-on:\n  - {who: ${who}, what: an answer, until: "${at}"}`);
    expect(until('event', '2026-12-10 11:59 +00:00')).toEqual([
      'waiting-on released event-passed',
    ]);
    expect(until('event', '2026-12-10')).toEqual(['waiting-on holds declared']);
    expect(until('event', '2026-12-09')).toEqual(['waiting-on released event-passed']);
    expect(until('owner', '2026-12-09')).toEqual(['waiting-on holds declared']);
    expect(states('waiting-on:\n  - {who: somebody, what: an answer}')).toEqual([
      'waiting-on unknown unreadable',
    ]);
  });

  test('of a closed dependency last until what it requires is published', () => {
    const header = [
      'depends-on: 2026-11-02-closed.md',
      'release-requirements:',
      '  - {task: 2026-11-02-closed.md, project: library, registry: npm, package: library, version: 1.2.0}',
    ].join('\n');
    const answered = (publication: 'published' | 'not-published' | 'unknown') =>
      states(header, { ...world, publicationOf: () => publication });
    expect(answered('not-published')).toEqual(['depends-on holds not-published']);
    expect(answered('unknown')).toEqual(['depends-on unknown publication-unknown']);
    expect(answered('published')).toEqual(['depends-on released published']);
  });

  test('need the fields they are made of and no whole card', () => {
    const kept = {
      stage: 'planned' as const,
      dependsOn: ['2026-11-01-open.md'],
      blockedBy: [],
      waitingOn: [],
      waitingOnErrors: [],
      checkedBy: [],
      releaseRequirements: [],
    };
    expect(taskWaits(kept, world).map(({ reason }) => reason)).toEqual(['task-open']);
  });

  test('are none for a task that is closed', () => {
    const closed = 'docs/backlog/done/2026-12-01-example.md';
    expect(states('depends-on: 2026-11-01-open.md', world, closed)).toEqual([]);
  });
});
