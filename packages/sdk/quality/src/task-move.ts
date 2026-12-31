import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { isMissing, lstatOrNull } from '../../src/fs-presence.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { withOrderedHeader } from './document-header-order.ts';
import { numberFor } from './document-id.ts';
import { DOCUMENT_ID_FIELD } from './document-id-schema.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { withParticipantRow } from './document-participants.ts';
import { documentPassportAt } from './document-passport.ts';
import { documentStamp, headerOrderOf, stampFrontmatter } from './document-stamp.ts';
import {
  ownerNames,
  resolveDocumentStampZone,
  type StampEnvironment,
} from './document-stamp-zone.ts';
import { type DocumentVocabulary, declaredVocabulary } from './document-vocabulary.ts';
import { type KeptLiveNumbers, withLiveNumbersKept } from './live-numbers.ts';
import { sessionKeyOf } from './participant-identity.ts';
import { inspectDocumentBody } from './task-body-document.ts';
import { readTaskCard } from './task-card.ts';
import type { TaskCard } from './task-card-schema.ts';
import type { TaskCheck } from './task-check.ts';
import { type AskedCheck, checksWith, documentSecond } from './task-check-write.ts';
import { type TaskExecutor, taskExecutor } from './task-executor.ts';
import { openWork, TaskNotFinishedError } from './task-open-work.ts';
import { inspectOwnerWitness } from './task-owner-witness.ts';
import { inspectRequiredSections } from './task-sections.ts';
import type { TaskSigner } from './task-signer.ts';
import {
  type NamedTaskItem,
  namedTaskItems,
  type TaskTick,
  taskItemOf,
  withChecks,
  withHeaderField,
  withHeaderOrder,
  withMovedItems,
  withTicks,
  withWaits,
} from './task-text.ts';
import type { TaskWaitingOn } from './task-waiting-on.ts';
import { assertTaskWaitingOnDocument } from './task-waiting-on-write.ts';

/** What a command does with a task. */
export type TaskChange =
  | { readonly kind: 'take'; readonly takeOver: boolean }
  | {
      readonly kind: 'hold';
      readonly waits: readonly TaskWaitingOn[];
      readonly after: readonly string[];
    }
  | {
      readonly kind: 'done';
      /** Open items that go on in another task: written as moved there, without a tick. */
      readonly moved?: { readonly items: readonly string[]; readonly to: string };
    }
  | { readonly kind: 'freeze'; readonly reason: string; readonly until: string }
  | { readonly kind: 'tick'; readonly ticks: readonly TaskTick[] }
  /** The code is written and waits for a run. */
  | ({ readonly kind: 'check' } & AskedCheck)
  /** Lines of the body of an open task; `written` is told the text before and after, and nothing when it stays. */
  | {
      readonly kind: 'rewrite';
      readonly text: (source: string, vocabulary: DocumentVocabulary) => string;
      readonly written?: (before: string, after: string) => void;
    }
  /** What the runs answered, as `task-check-result.ts` reads it from the text under the lock. */
  | { readonly kind: 'settle'; readonly settle: SettleChecks };

/** The checks that stay and the items that are proven, from the task as it is under the lock. */
export type SettleChecks = (
  card: TaskCard,
  items: readonly NamedTaskItem[],
) => { readonly checks: readonly TaskCheck[]; readonly ticks: readonly TaskTick[] };

export interface TaskChanged {
  readonly file: string;
  readonly from: BacklogStage;
  readonly stage: BacklogStage;
  readonly title: string;
  readonly at: string;
  /** The waits a task taken into work no longer has. */
  readonly dropped: readonly TaskWaitingOn[];
  /** The items it closed, by the names `devkit task show` gives them. */
  readonly ticked: readonly string[];
  /** What closing did with the live numbers of the task; `null` when it has none or is not closed. */
  readonly numbers: KeptLiveNumbers | null;
}

const STAGE_OF = {
  take: 'in-progress',
  hold: 'planned',
  done: 'done',
  freeze: 'icebox',
} as const satisfies Partial<Record<TaskChange['kind'], BacklogStage>>;

const movesTo = (change: TaskChange): BacklogStage | null =>
  change.kind === 'tick' ||
  change.kind === 'check' ||
  change.kind === 'settle' ||
  change.kind === 'rewrite'
    ? null
    : STAGE_OF[change.kind];

/** The lines of a finding are those of the text that was not written, so each names its item instead. */
export const refusal = (findings: readonly BacklogFinding[], what: string): string =>
  [
    what,
    ...findings.map(({ token, reason, hint }) => `  ${reason} «${token}» — ${hint}`),
  ].join('\n');

/** Whether the signer is the one who does the task: one session, or in a public journal one harness and model. */
function isExecutor(
  card: TaskCard,
  executor: TaskExecutor | null,
  signer: TaskSigner | null,
): boolean {
  if (signer === null) return false;
  if (executor !== null)
    return (
      signer.address !== undefined &&
      sessionKeyOf(executor.address) === sessionKeyOf(signer.address)
    );
  const row = card.participants.findLast(
    ({ role }) => role === 'implemented' || role === 'led',
  );
  if (row === undefined) return false;
  return signer.name === undefined
    ? row.harness === signer.harness && row.model === signer.model
    : row.name === signer.name;
}

function headerEdit(
  source: string,
  change: TaskChange,
  card: TaskCard,
  order: readonly string[],
) {
  let next = source;
  const set = (field: string, value: string | readonly string[] | null) => {
    next = withHeaderField(next, field, value, order);
  };
  const stage = movesTo(change);
  if (stage !== null) set('status', stage);
  if (change.kind === 'done') next = withWaits(withChecks(next, [], order), [], order);
  if (change.kind === 'take') {
    next = withWaits(next, [], order);
    if (card.stage === 'icebox')
      for (const field of ['defrost', 'because']) set(field, null);
  }
  if (change.kind === 'hold') {
    if (change.waits.length > 0)
      next = withWaits(next, [...card.waitingOn, ...change.waits], order);
    if (change.after.length > 0)
      set('depends-on', [...new Set([...card.dependsOn, ...change.after])]);
  }
  if (change.kind === 'freeze') {
    set('because', change.reason);
    set('defrost', change.until);
  }
  return next;
}

/** Refuse a change the task as it stands does not allow. */
function admit(
  card: TaskCard,
  change: TaskChange,
  mine: boolean,
  executor: TaskExecutor | null,
) {
  const { stage } = card;
  if (stage === null) throw new Error(`task-outside-stages: ${card.file}`);
  if (stage === 'done' || (stage === 'icebox' && change.kind !== 'take'))
    throw new Error(
      `task-not-open: ${card.name} is in ${stage}${stage === 'done' ? '; what is left of it is a new task' : '; take it first'}`,
    );
  if (change.kind === 'take' && stage === 'in-progress' && !mine && !change.takeOver) {
    const row = card.participants.findLast(
      ({ role }) => role === 'implemented' || role === 'led',
    );
    throw new Error(
      `task-taken: ${executor?.address ?? row?.name ?? row?.harness ?? 'somebody'} does ${card.name}${row === undefined ? '' : ` since ${row.at}`}; add --take-over when that session gave it up`,
    );
  }
  if (change.kind === 'check' && stage !== 'in-progress')
    throw new Error(`task-not-in-work: ${card.name} is in ${stage}; take it first`);
  if (change.kind === 'hold' && change.waits.length === 0 && change.after.length === 0)
    throw new Error('task-hold-reason-required: say what the task waits for');
  return stage;
}

/** The row the journal gets, or `null` when it already says who does the work. */
function rowFor(
  change: TaskChange,
  card: TaskCard,
  mine: boolean,
): 'implemented' | 'edited' | null {
  if (mine) return null;
  const taken = card.participants.some(
    ({ role }) => role === 'implemented' || role === 'led',
  );
  return change.kind === 'take' || (change.kind === 'done' && !taken)
    ? 'implemented'
    : 'edited';
}

export interface TaskWriter {
  /** Who signs; `null` for a record of a run, which is no participant and gets no row. */
  readonly signer: TaskSigner | null;
  readonly environment: StampEnvironment;
  readonly callerDirectory: string;
  readonly now?: Date;
}

/**
 * One change of a task: its folder, `status`, dates, journal and items together, or nothing at all.
 *
 * Everything is judged on the finished text before a byte is written. The journal gets a row only when it
 * does not say yet who does the work: the session that took a task closes it without signing again.
 */
export async function changeTask(
  file: string,
  change: TaskChange,
  writer: TaskWriter,
): Promise<TaskChanged> {
  return withDocumentLock(file, async (lock) => {
    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error))
        throw new Error(
          `task-moved-away: ${path.basename(file)} left ${path.basename(path.dirname(file))} while this command waited for it; look where it is now`,
        );
      throw error;
    }
    assertTaskWaitingOnDocument(source, file);
    const governing = await documentPassportAt(file);
    if (governing === null)
      throw new Error(`task-passport-required: no .passport.json above ${file}`);
    const root = governing.directory;
    const order = headerOrderOf(governing);
    const vocabulary = declaredVocabulary(governing.passport.rules?.vocabulary);
    const card = readTaskCard({
      file: path.relative(root, file),
      text: source,
      vocabulary,
    });
    const executor = taskExecutor(card.participants);
    const mine = isExecutor(card, executor, writer.signer);
    const from = admit(card, change, mine, executor);
    const stage = movesTo(change) ?? from;
    const target = path.join(path.dirname(path.dirname(file)), stage, card.name);
    if (stage !== from && (await lstatOrNull(target)) !== null)
      throw new Error(`task-exists: ${path.relative(root, target)} is already there`);

    const now = writer.now ?? new Date();
    let next = source;
    const ticked: string[] = [];
    if (change.kind === 'tick') {
      next = withTicks(next, change.ticks, vocabularyOf(vocabulary));
      const items = namedTaskItems(source, vocabularyOf(vocabulary));
      for (const { item } of change.ticks) ticked.push(taskItemOf(items, item).id);
    }
    if (change.kind === 'done' && change.moved !== undefined)
      next = withMovedItems(next, change.moved, vocabularyOf(vocabulary));
    if (change.kind === 'tick' && card.checkedBy.length > 0)
      next = withChecks(
        next,
        readTaskCard({ file: card.file, text: next, vocabulary }).checkedBy,
        order,
      );
    next = headerEdit(next, change, card, order);
    /* A task from before the numbers gets one as it is next moved; the check names one that is wrong. */
    const number =
      movesTo(change) !== null && card.id === null
        ? await numberFor(root, path.relative(root, file))
        : null;
    if (number !== null) next = withHeaderField(next, DOCUMENT_ID_FIELD, number, order);
    const { source: worded, kept: numbers } =
      change.kind === 'done'
        ? await withLiveNumbersKept(next, writer.environment)
        : { source: next, kept: null };
    next = worded;
    const { signer } = writer;
    const zone = await resolveDocumentStampZone({
      file,
      governing,
      environment: writer.environment,
    });
    const at = documentStamp(now, zone.zone);
    if (change.kind === 'check')
      next = withChecks(
        next,
        checksWith(
          card.checkedBy,
          change,
          namedTaskItems(source, vocabularyOf(vocabulary)),
          /* Rounded up: sources taken in the same second may be from before the last edit. */
          documentSecond(new Date(Math.ceil(now.getTime() / 1_000) * 1_000), zone.zone),
        ),
        order,
      );
    if (change.kind === 'settle' || change.kind === 'rewrite') {
      const words = vocabularyOf(vocabulary);
      if (change.kind === 'rewrite') next = change.text(next, words);
      else {
        const settled = change.settle(card, namedTaskItems(source, words));
        next = withChecks(withTicks(next, settled.ticks, words), settled.checks, order);
      }
      if (next === source)
        return {
          file,
          from,
          stage,
          title: card.title,
          at,
          dropped: [],
          ticked: [],
          numbers: null,
        };
    }
    const role = signer === null ? null : rowFor(change, card, mine);
    if (role !== null && signer !== null)
      ({ source: next } = await withParticipantRow(
        { real: file, source: next },
        { ...writer, now, stage, fields: { role, ...signer } },
      ));
    next = stampFrontmatter({
      source: next,
      fields: change.kind === 'done' ? ['updated', 'completed'] : ['updated'],
      stamp: at,
      fieldOrder: order,
    });
    if (movesTo(change) !== null) next = withHeaderOrder(next, order);
    next = withOrderedHeader(next) ?? next;
    assertTaskWaitingOnDocument(next, file);
    /* A task is taken with what the repository requires of it, and is not closed to be rid of the question. */
    if ((change.kind === 'take' || change.kind === 'done') && vocabulary !== null) {
      const about = inspectRequiredSections(card.file, next, {
        required: governing.passport.rules?.requiredSections,
        vocabulary,
        stage: change.kind === 'take' ? stage : from,
      });
      if (about.length > 0 && change.kind === 'take')
        throw new Error(
          refusal(about, `task-not-taken: ${card.name}, nothing was changed`),
        );
      if (about.length > 0)
        throw new TaskNotFinishedError(
          refusal(about, `task-not-finished: ${card.name}, nothing was changed`),
        );
    }
    if (change.kind === 'hold' && vocabulary !== null) {
      const names = await ownerNames(writer.environment);
      const about = inspectOwnerWitness(card.file, next, vocabulary, names);
      if (about.length > 0)
        throw new Error(
          refusal(about, `task-not-held: ${card.name}, nothing was changed`),
        );
    }
    if (['done', 'tick', 'settle', 'rewrite'].includes(change.kind)) {
      const findings = await inspectDocumentBody({
        root,
        file: path.relative(root, target),
        markdown: next,
      });
      if (change.kind === 'done') {
        const said = new Set(findings.map(({ line }) => line));
        const open = openWork(card.file, next, vocabularyOf(vocabulary));
        const about = [...findings, ...open.filter(({ line }) => !said.has(line))];
        if (about.length > 0)
          throw new TaskNotFinishedError(
            refusal(about, `task-not-finished: ${card.name}, nothing was changed`),
          );
      }
      const about = newFindings(findings, source, next);
      if (about.length > 0)
        throw new Error(
          refusal(about, `task-not-ticked: ${card.name}, nothing was changed`),
        );
    }
    if (stage !== from) await makeStage(path.dirname(target));
    const attributes = await stat(file);
    await publishDocument(
      file,
      attributes,
      async (staged) => {
        await writeFileExactMode(staged, next, {
          mode: attributes.mode & 0o777,
          flag: 'wx',
        });
        await lock.assertHeld();
      },
      stage === from ? undefined : target,
    );
    if (change.kind === 'rewrite') change.written?.(source, next);
    return {
      file: target,
      from,
      stage,
      title: card.title,
      at,
      dropped: change.kind === 'take' || change.kind === 'done' ? card.waitingOn : [],
      ticked,
      numbers,
    };
  });
}

/** A tick answers for the lines it wrote; what was wrong with the task before it is not its refusal. */
function newFindings(
  findings: readonly BacklogFinding[],
  before: string,
  after: string,
): BacklogFinding[] {
  const known = new Set(before.split('\n'));
  const lines = after.split('\n');
  return findings.filter(({ line }) => !known.has(lines[line - 1] ?? ''));
}

export const VOCABULARY_UNDECLARED =
  'vocabulary-undeclared: rules.vocabulary of .passport.json says in what words the plan and the acceptance are written';

export function vocabularyOf(vocabulary: DocumentVocabulary | null): DocumentVocabulary {
  if (vocabulary === null) throw new Error(VOCABULARY_UNDECLARED);
  return vocabulary;
}

export async function makeStage(directory: string): Promise<void> {
  const like = await stat(path.dirname(directory));
  await mkdirExactMode(directory, { mode: like.mode & 0o777, recursive: true });
}
