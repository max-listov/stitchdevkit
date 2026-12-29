import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { isMissing, lstatOrNull } from '../../src/fs-presence.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { inspectTaskStatement } from './backlog-task-statement.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { withParticipantRow } from './document-participants.ts';
import { documentPassportAt } from './document-passport.ts';
import { documentStamp, headerOrderOf, stampFrontmatter } from './document-stamp.ts';
import {
  ownerNames,
  resolveDocumentStampZone,
  type StampEnvironment,
} from './document-stamp-zone.ts';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  writtenLabel,
} from './document-vocabulary.ts';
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
import type { TaskSigner } from './task-signer.ts';
import {
  type NamedTaskItem,
  namedTaskItems,
  type TaskTick,
  withChecks,
  withHeaderField,
  withHeaderOrder,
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
  | { readonly kind: 'done' }
  | { readonly kind: 'freeze'; readonly reason: string; readonly until: string }
  | { readonly kind: 'tick'; readonly ticks: readonly TaskTick[] }
  /** The code is written and waits for a run. */
  | ({ readonly kind: 'check' } & AskedCheck)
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
  change.kind === 'tick' || change.kind === 'check' || change.kind === 'settle'
    ? null
    : STAGE_OF[change.kind];

/** The lines of a finding are those of the text that was not written, so each names its item instead. */
const refusal = (findings: readonly BacklogFinding[], what: string): string =>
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
  if (change.kind === 'done') next = withChecks(next, [], order);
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
    if (change.kind === 'tick')
      next = withTicks(next, change.ticks, vocabularyOf(vocabulary));
    next = headerEdit(next, change, card, order);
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
    if (change.kind === 'settle') {
      const words = vocabularyOf(vocabulary);
      const settled = change.settle(card, namedTaskItems(source, words));
      next = withChecks(withTicks(next, settled.ticks, words), settled.checks, order);
      if (next === source)
        return { file, from, stage, title: card.title, at, dropped: [], numbers: null };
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
    assertTaskWaitingOnDocument(next, file);
    if (change.kind === 'hold' && vocabulary !== null) {
      const names = await ownerNames(writer.environment);
      const about = inspectOwnerWitness(card.file, next, vocabulary, names);
      if (about.length > 0)
        throw new Error(
          refusal(about, `task-not-held: ${card.name}, nothing was changed`),
        );
    }
    if (change.kind === 'done' || change.kind === 'tick' || change.kind === 'settle') {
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
    return {
      file: target,
      from,
      stage,
      title: card.title,
      at,
      dropped: change.kind === 'take' ? card.waitingOn : [],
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

function vocabularyOf(vocabulary: DocumentVocabulary | null): DocumentVocabulary {
  if (vocabulary === null) throw new Error(VOCABULARY_UNDECLARED);
  return vocabulary;
}

async function makeStage(directory: string): Promise<void> {
  const like = await stat(path.dirname(directory));
  await mkdirExactMode(directory, { mode: like.mode & 0o777, recursive: true });
}

export interface NewTask {
  /** The backlog the task goes to: a directory that holds stages. */
  readonly backlog: string;
  /** Words of the file name after its date. */
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly priority: string;
  readonly requestedBy: string | undefined;
  /** The text under the title; without it the sections stand empty. */
  readonly text: string | undefined;
}

function newTaskSource(
  task: NewTask,
  vocabulary: DocumentVocabulary,
  order: readonly string[],
) {
  let source = '---\n---\n';
  for (const [field, value] of [
    ['title', task.title],
    ['description', task.description],
    ['status', 'inbox'],
    ['requested-by', task.requestedBy ?? null],
    ['category', task.category],
    ['priority', task.priority],
  ] as const)
    source = withHeaderField(source, field, value, order);
  const text =
    task.text?.trim() ??
    (['origin', 'plan', 'acceptance'] as const)
      .map((section) => `## ${writtenLabel(vocabulary, section)}`)
      .join('\n\n');
  return `${source}\n${text.startsWith('# ') ? '' : `# ${task.title}\n\n`}${text}\n`;
}

/** Writes a new task into `inbox`, dated and signed; a refused one leaves no file. */
export async function createTask(
  task: NewTask,
  writer: TaskWriter,
): Promise<TaskChanged> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(task.slug))
    throw new Error(
      `task-name-invalid: ${task.slug}; use small latin letters, digits and hyphens`,
    );
  const governing = await documentPassportAt(path.join(task.backlog, 'inbox'));
  if (governing === null)
    throw new Error(`task-passport-required: no .passport.json above ${task.backlog}`);
  const root = governing.directory;
  const order = headerOrderOf(governing);
  const zone = await resolveDocumentStampZone({
    file: path.join(task.backlog, 'inbox', `${task.slug}.md`),
    governing,
    environment: writer.environment,
  });
  const now = writer.now ?? new Date();
  const at = documentStamp(now, zone.zone);
  const day = at.slice(0, 10);
  const name = /^\d{4}-\d{2}-\d{2}-/.test(task.slug)
    ? `${task.slug}.md`
    : `${day}-${task.slug}.md`;
  const file = path.join(task.backlog, 'inbox', name);
  await makeStage(path.dirname(file));
  return withDocumentLock(file, async (lock) => {
    if ((await lstatOrNull(file)) !== null)
      throw new Error(`task-exists: ${path.relative(root, file)} is already there`);
    const vocabulary = vocabularyOf(
      declaredVocabulary(governing.passport.rules?.vocabulary),
    );
    const signed = await withParticipantRow(
      { real: file, source: newTaskSource(task, vocabulary, order) },
      { ...writer, now, stage: 'inbox', fields: { role: 'authored', ...writer.signer } },
    );
    const source = stampFrontmatter({
      source: signed.source,
      fields: ['created', 'updated'],
      stamp: at,
      fieldOrder: order,
    });
    const relative = path.relative(root, file);
    const card = readTaskCard({ file: relative, text: source, vocabulary });
    const unread = [
      card.categoryError,
      card.priorityError,
      ...card.errors.map(({ message }) => message),
    ];
    const said = unread.filter((message) => message !== null);
    if (said.length > 0) throw new Error(`task-header-invalid: ${said.join('; ')}`);
    const findings = [
      ...inspectTaskStatement(relative, source),
      ...inspectOwnerWitness(
        relative,
        source,
        vocabulary,
        await ownerNames(writer.environment),
      ),
      ...(await inspectDocumentBody({ root, file: relative, markdown: source })),
    ];
    if (findings.length > 0)
      throw new Error(refusal(findings, `task-not-created: ${name}`));
    await publishDocument(file, await stat(path.dirname(file)), async (staged) => {
      await writeFileExactMode(staged, source, { mode: 0o644, flag: 'wx' });
      await lock.assertHeld();
    });
    return {
      file,
      from: 'inbox',
      stage: 'inbox',
      title: card.title,
      at,
      dropped: [],
      numbers: null,
    };
  });
}
