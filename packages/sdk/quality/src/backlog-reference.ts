import { z } from 'zod';

/**
 * The grammar of a reference between backlog documents.
 *
 * One rule generates the whole shape: a reference names a file, never a stage.
 * A task moves between `inbox/`, `planned/`, `in-progress/`, `icebox/` and
 * `done/` several times in its life, so any reference carrying a stage is a
 * breakage scheduled for the moment its target moves — measured, not imagined:
 * one backlog carried thirty-two stage-path links of which six were already
 * dead before anyone looked.
 *
 * The key of a cross-repository reference is opaque here on purpose. Which keys
 * exist is a registry the consumer supplies, and the registry is the older
 * authority: identity is issued to a repository, not claimed by it. A package
 * that also decided the shape of a key would be a second issuing authority,
 * and two authorities over one name eventually disagree.
 */

export const BacklogStageSchema = z.enum([
  'inbox',
  'planned',
  'in-progress',
  'icebox',
  'done',
]);
export type BacklogStage = z.infer<typeof BacklogStageSchema>;
export const BACKLOG_STAGES: readonly BacklogStage[] = [
  'inbox',
  'planned',
  'in-progress',
  'icebox',
  'done',
];

/**
 * A task file name, which is also the task's identity.
 *
 * There is no separate `id:` field and deliberately so: across a fleet of some
 * three thousand tasks an explicit identifier had been adopted by one. A
 * convention nobody follows is not an identity scheme, and the file name is the
 * one identifier every tool already reads.
 */
const TASK_NAME = /^\d{4}-\d{2}-\d{2}-[^/:\s]+\.md$/;

/** Whether `name` is a task's name: its date, then its words (`2026-11-24-result.md`). */
export function isTaskFileName(name: string): boolean {
  return TASK_NAME.test(name);
}
const STAGE_SEGMENT = new RegExp(`(?:^|/)(?:${BACKLOG_STAGES.join('|')})/`);

/**
 * Whether a token claims to name a document at all.
 *
 * A reference field legitimately holds things that are not references: the
 * conveyor convention writes phase labels (`depends-on: [S1, S3]`), and the
 * backlog convention writes a sentence when a dependency lives in another
 * project and has no file here. Judging those by the grammar of a file name
 * would make this package a second authority over a convention it does not
 * own — and it would be loud about it, twenty findings in one repository where
 * nothing was wrong, which is how a gate teaches people to stop reading it.
 *
 * The line is drawn by the claim rather than by the field: a token carrying a
 * path separator, a `.md`, or a task's date prefix asserts that a document is
 * there, and an assertion can be wrong. `S3` asserts nothing, has no stability
 * to lose, and is none of this contract's business. The cost is stated: a bare
 * `placement-binding-catalog` reads as a note here, while
 * `2026-08-24-placement-binding-catalog` is caught as the broken task name it
 * is.
 */
const CLAIMS_DOCUMENT = /\.md$|^\d{4}-\d{2}-\d{2}-/;

export const BacklogReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('task'), name: z.string().regex(TASK_NAME) }),
  z.strictObject({
    kind: z.literal('foreign-task'),
    key: z.string().min(1),
    name: z.string().regex(TASK_NAME),
  }),
  z.strictObject({
    kind: z.literal('foreign-path'),
    key: z.string().min(1),
    path: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal('local-path'), path: z.string().min(1) }),
]);
export type BacklogReference = z.infer<typeof BacklogReferenceSchema>;

/**
 * Why a token was refused, in the words the writer needs to fix it.
 *
 * Refusals are part of the grammar rather than an afterthought: two independent
 * readers of one grammar always agree on the happy path and diverge at the
 * edge, so the edge is what a conformance corpus has to pin. A stage in a
 * reference is the refusal that matters most — the alternative, resolving it
 * helpfully by name, would hide the violation while appearing to work, and six
 * dead links stayed invisible for exactly that reason.
 */
export const BacklogRefusalSchema = z.strictObject({
  reason: z.enum([
    'empty',
    'stage-in-reference',
    'malformed-task-name',
    'empty-key',
    'empty-target',
    'whitespace',
    'not-a-reference',
  ]),
  hint: z.string().min(1),
});
export type BacklogRefusal = z.infer<typeof BacklogRefusalSchema>;

export type BacklogReferenceResult =
  | { ok: true; reference: BacklogReference }
  | { ok: false; refusal: BacklogRefusal };

/** The bare task name a reference points at, when it points at a task at all. */
export function referencedTaskName(reference: BacklogReference): string | null {
  return reference.kind === 'task' || reference.kind === 'foreign-task'
    ? reference.name
    : null;
}

/** Render a reference back to its written form; `parse(format(x)) === x`. */
export function formatBacklogReference(reference: BacklogReference): string {
  switch (reference.kind) {
    case 'task':
      return reference.name;
    case 'foreign-task':
      return `${reference.key}:${reference.name}`;
    case 'foreign-path':
      return `${reference.key}:${reference.path}`;
    case 'local-path':
      return reference.path;
  }
}

/**
 * Read one written token as a reference.
 *
 * The separator is `:`, and that it can never appear in the right-hand side is
 * not luck: the repository-content declaration this package already ships
 * refuses `:` inside a repository-relative path. The two are pinned together by
 * a test rather than left to agree by accident.
 */
export function parseBacklogReference(token: string): BacklogReferenceResult {
  if (token !== token.trim()) {
    return {
      ok: false,
      refusal: { reason: 'whitespace', hint: 'A reference carries no surrounding space' },
    };
  }
  if (token === '') {
    return {
      ok: false,
      refusal: { reason: 'empty', hint: 'A reference names something' },
    };
  }
  const separator = token.indexOf(':');
  if (separator === -1) return parseLocalToken(token);

  const key = token.slice(0, separator);
  const target = token.slice(separator + 1);
  if (key === '') {
    return {
      ok: false,
      refusal: {
        reason: 'empty-key',
        hint: 'A cross-repository reference names the repository before the colon',
      },
    };
  }
  if (target === '') {
    return {
      ok: false,
      refusal: {
        reason: 'empty-target',
        hint: `A key alone names no document; write ${key}:<task>.md or ${key}:<path>`,
      },
    };
  }
  if (STAGE_SEGMENT.test(target)) return stageRefusal(target);
  if (!target.includes('/')) {
    if (TASK_NAME.test(target)) {
      return { ok: true, reference: { kind: 'foreign-task', key, name: target } };
    }
    return CLAIMS_DOCUMENT.test(target)
      ? malformedTaskName(target)
      : notADocument(target);
  }
  return { ok: true, reference: { kind: 'foreign-path', key, path: target } };
}

function parseLocalToken(token: string): BacklogReferenceResult {
  if (STAGE_SEGMENT.test(token)) return stageRefusal(token);
  if (!token.includes('/')) {
    if (TASK_NAME.test(token))
      return { ok: true, reference: { kind: 'task', name: token } };
    return CLAIMS_DOCUMENT.test(token) ? malformedTaskName(token) : notADocument(token);
  }
  return { ok: true, reference: { kind: 'local-path', path: token } };
}

function notADocument(token: string): BacklogReferenceResult {
  return {
    ok: false,
    refusal: {
      reason: 'not-a-reference',
      hint: `${token} names no document; it reads as a label or a note, and the contract governs references`,
    },
  };
}

/**
 * The refusal carries the repair, because it is always the same repair: drop
 * the stage and keep the name. Resolving it silently is the one behaviour worse
 * than failing, since a reference that survives its target's next move by being
 * guessed at teaches the writer that stages are fine.
 */
function stageRefusal(target: string): BacklogReferenceResult {
  const name = target.split('/').pop() ?? target;
  return {
    ok: false,
    refusal: {
      reason: 'stage-in-reference',
      hint: `A reference names a file, never a stage: write ${name}`,
    },
  };
}

function malformedTaskName(token: string): BacklogReferenceResult {
  return {
    ok: false,
    refusal: {
      reason: 'malformed-task-name',
      hint: `A task is named YYYY-MM-DD-name.md; ${token} is neither that nor a path`,
    },
  };
}

/**
 * Split one written value of a reference-bearing field into tokens.
 *
 * A comma list and a semicolon list mean the same thing, so accepting one and
 * refusing the other would make the contract about punctuation.
 *
 * A YAML sequence does NOT arrive here, and the comment that used to claim it
 * did was the whole defect: a sequence is a property of the document, not of a
 * value, so a function reading one line could never see the second item. It
 * read as covered, the check reported green, and a hundred and sixty-eight
 * stage references sat inside sequences across eighteen backlogs — twenty-five
 * of them in this project's own, whose gate said every reference named a file.
 * Sequences are unfolded by the field scanner in `backlog-contract`, which is
 * the layer that can see more than one line.
 */
export function splitReferenceValue(value: string): string[] {
  return value
    .split(/[,;]/)
    .map((token) => token.trim())
    .filter((token) => token !== '' && token !== '—' && token !== '-');
}
