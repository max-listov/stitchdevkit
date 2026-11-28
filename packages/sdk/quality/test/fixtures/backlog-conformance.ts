import type { BacklogReferenceResult } from '../../src/backlog-reference.ts';

/**
 * The grammar as data, so a second reader can be held to it without importing
 * the parser.
 *
 * Consuming the parser is the better answer and the one to prefer: two
 * implementations agree only on the cases somebody thought of. This corpus
 * exists for the reader that genuinely cannot import — a different runtime, a
 * repository that may not vendor — and it is shipped as a package export rather
 * than a test file, because tests do not travel in the artifact.
 *
 * Two properties make it a proof rather than a mirror. Every `expect` is
 * written by hand: generating it from the parser would pin the parser's
 * agreement with itself, and a defect here would travel to the second reader as
 * the specification. And refusals are mandatory — the happy path is where two
 * parsers always agree, so a corpus of valid tokens measures nothing.
 */
export type BacklogConformanceCase = {
  /** Why this case exists; a case nobody can explain is a case nobody can fix. */
  readonly about: string;
  readonly token: string;
  readonly expect: BacklogReferenceResult;
};

export const BACKLOG_REFERENCE_CONFORMANCE: readonly BacklogConformanceCase[] =
  Object.freeze([
    {
      about: 'A bare task name is the ordinary reference and its own identity.',
      token: '2026-09-01-a-task.md',
      expect: { ok: true, reference: { kind: 'task', name: '2026-09-01-a-task.md' } },
    },
    {
      about: 'A key and a bare name reach a task in another backlog.',
      token: 'owner/repo:2026-09-01-a-task.md',
      expect: {
        ok: true,
        reference: {
          kind: 'foreign-task',
          key: 'owner/repo',
          name: '2026-09-01-a-task.md',
        },
      },
    },
    {
      about: 'A key and a path reach a stable document, which does not move by stage.',
      token: 'owner/repo:docs/decisions/a-decision.md',
      expect: {
        ok: true,
        reference: {
          kind: 'foreign-path',
          key: 'owner/repo',
          path: 'docs/decisions/a-decision.md',
        },
      },
    },
    {
      about: 'A path with no key is literal and resolves inside the writing repository.',
      token: 'docs/architecture/a-subsystem.md',
      expect: {
        ok: true,
        reference: { kind: 'local-path', path: 'docs/architecture/a-subsystem.md' },
      },
    },
    /*
     * The refusal the contract exists for. Six references in one migration
     * pointed at stages their targets had already left, and a parser that
     * resolved them helpfully by name would have reported success on all six —
     * hiding the violation while appearing to work, which is how the stage form
     * survived long enough to break thirty-two links.
     */
    {
      about: 'A stage in a reference is refused, and the refusal carries the repair.',
      token: 'docs/backlog/inbox/2026-09-01-a-task.md',
      expect: {
        ok: false,
        refusal: {
          reason: 'stage-in-reference',
          hint: 'A reference names a file, never a stage: write 2026-09-01-a-task.md',
        },
      },
    },
    {
      about: 'A stage is refused across a key too; the key does not excuse it.',
      token: 'owner/repo:docs/backlog/done/2026-09-01-a-task.md',
      expect: {
        ok: false,
        refusal: {
          reason: 'stage-in-reference',
          hint: 'A reference names a file, never a stage: write 2026-09-01-a-task.md',
        },
      },
    },
    {
      about: 'A single segment that is not a task name is not silently a path.',
      token: 'a-task.md',
      expect: {
        ok: false,
        refusal: {
          reason: 'malformed-task-name',
          hint: 'A task is named YYYY-MM-DD-name.md; a-task.md is neither that nor a path',
        },
      },
    },
    {
      about: 'A key with nothing after it names no document.',
      token: 'owner/repo:',
      expect: {
        ok: false,
        refusal: {
          reason: 'empty-target',
          hint: 'A key alone names no document; write owner/repo:<task>.md or owner/repo:<path>',
        },
      },
    },
    {
      about: 'A colon with nothing before it has no repository to name.',
      token: ':2026-09-01-a-task.md',
      expect: {
        ok: false,
        refusal: {
          reason: 'empty-key',
          hint: 'A cross-repository reference names the repository before the colon',
        },
      },
    },
    {
      about:
        'Surrounding space is refused rather than trimmed: the writer sees the cause.',
      token: ' 2026-09-01-a-task.md',
      expect: {
        ok: false,
        refusal: {
          reason: 'whitespace',
          hint: 'A reference carries no surrounding space',
        },
      },
    },
    /*
     * A reference field legitimately holds things that are not references, and
     * a grammar that judged them would be a second authority over a convention
     * it does not own. The refusal exists so the contract can stay silent
     * about them deliberately rather than by omission.
     */
    {
      about: 'A conveyor phase label names no document and is not judged as one.',
      token: 'S3',
      expect: {
        ok: false,
        refusal: {
          reason: 'not-a-reference',
          hint: 'S3 names no document; it reads as a label or a note, and the contract governs references',
        },
      },
    },
    {
      about: 'A date prefix is a claim to be a task, so a missing extension is a defect.',
      token: '2026-09-01-a-task',
      expect: {
        ok: false,
        refusal: {
          reason: 'malformed-task-name',
          hint: 'A task is named YYYY-MM-DD-name.md; 2026-09-01-a-task is neither that nor a path',
        },
      },
    },
  ]);

/**
 * How a reference-bearing field is written, which is a property of the
 * document and not of a value.
 *
 * This half of the corpus exists because the other half could not have caught
 * the defect that produced it. Every token case here passed while a YAML
 * sequence spread one field over several lines and the checker read only the
 * first: a hundred and sixty-eight stage references sat inside sequences across
 * eighteen backlogs, and the report said every reference named a file. A corpus
 * of tokens measures a parser; the form has to be measured where it lives.
 */
export type BacklogFieldFormCase = {
  readonly about: string;
  readonly document: string;
  /** Field, 1-based line and the written value, in the order they occur. */
  readonly expect: readonly { field: string; line: number; value: string }[];
};

export const BACKLOG_FIELD_FORM_CONFORMANCE: readonly BacklogFieldFormCase[] =
  Object.freeze([
    {
      about: 'A scalar value is one slot on the field line.',
      document: '---\nrelated: 2026-09-01-a.md, 2026-09-01-b.md\n---\n',
      expect: [{ field: 'related', line: 2, value: '2026-09-01-a.md, 2026-09-01-b.md' }],
    },
    {
      about: 'A flow sequence is one slot holding what the brackets enclose.',
      document: '---\ndepends-on: [2026-09-01-a.md, 2026-09-01-b.md]\n---\n',
      expect: [
        { field: 'depends-on', line: 2, value: '2026-09-01-a.md, 2026-09-01-b.md' },
      ],
    },
    {
      about: 'An empty flow sequence is a slot with nothing in it, not an absent field.',
      document: '---\ndepends-on: []\n---\n',
      expect: [{ field: 'depends-on', line: 2, value: '' }],
    },
    /*
     * The case the checker was blind to. Item two is the one that stayed
     * invisible in the report that found this: a reader of the first line
     * alone cannot see it, and a green result read as "no violations".
     */
    {
      about: 'A block sequence is one slot per item, each on its own line.',
      document:
        '---\nrelated:\n  - 2026-09-01-a.md\n  - docs/backlog/done/2026-09-01-b.md\n---\n',
      expect: [
        { field: 'related', line: 3, value: '2026-09-01-a.md' },
        { field: 'related', line: 4, value: 'docs/backlog/done/2026-09-01-b.md' },
      ],
    },
    {
      about: 'A sequence ends where the next field begins; a field is not an item.',
      document: '---\nrelated:\n  - 2026-09-01-a.md\nupdated: 2026-09-01\n---\n',
      expect: [{ field: 'related', line: 3, value: '2026-09-01-a.md' }],
    },
    /*
     * Documenting this contract means writing an example of a bad reference,
     * and the field pass used to run over the whole file — so the document
     * explaining the rule was reported as breaking it, and the fix mode would
     * have rewritten the example into a correct one.
     */
    {
      about: 'A field-shaped line in the body is prose, including inside a fence.',
      document:
        '---\ntitle: A document about the contract\n---\n\n```yaml\nrelated: docs/backlog/done/2026-09-01-b.md\n```\n',
      expect: [],
    },
    {
      about: 'A document with no frontmatter has no fields to read.',
      document: '# A note\n\nrelated: docs/backlog/done/2026-09-01-b.md\n',
      expect: [],
    },
  ]);

/**
 * How one written value splits into tokens. A sequence never reaches this
 * layer — its items are separate lines, and that is `BACKLOG_FIELD_FORM_CONFORMANCE`.
 */
export type BacklogSplitCase = {
  readonly about: string;
  readonly value: string;
  readonly expect: readonly string[];
};

export const BACKLOG_REFERENCE_SPLIT_CONFORMANCE: readonly BacklogSplitCase[] =
  Object.freeze([
    {
      about: 'A comma list is the common form.',
      value: '2026-09-01-a.md, 2026-09-01-b.md',
      expect: ['2026-09-01-a.md', '2026-09-01-b.md'],
    },
    {
      about:
        'Semicolons and commas mean the same thing; punctuation is not the contract.',
      value: '2026-09-01-a.md; 2026-09-01-b.md, owner/repo:2026-09-01-c.md',
      expect: ['2026-09-01-a.md', '2026-09-01-b.md', 'owner/repo:2026-09-01-c.md'],
    },
    {
      about: 'An em dash is how a corpus writes "none"; it is not a reference.',
      value: '—',
      expect: [],
    },
    {
      about: 'Empty entries left by a trailing separator are not tokens.',
      value: '2026-09-01-a.md, ,',
      expect: ['2026-09-01-a.md'],
    },
  ]);
