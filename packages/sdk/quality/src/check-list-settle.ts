import { readFile } from 'node:fs/promises';
import type { RunTime } from '../../src/run-times.ts';
import {
  type CheckListEntry,
  checkListEntries,
  describeEntry,
  type ReturnedCheck,
  withReturned,
} from './check-list.ts';
import { documentPassportAt } from './document-passport.ts';
import type { StampEnvironment } from './document-stamp-zone.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { answerCheck, type TaskCheck } from './task-check.ts';
import type { FoundTask } from './task-find.ts';
import { changeTask } from './task-move.ts';
import { withTicks } from './task-text.ts';

/*
 * What ended runs say into the common list of a batch. The newest answer of a run stands, in both directions: a
 * check that was green in one round and red in the next is open again, so what is ticked was green in the last
 * round it was in. A red one goes back to the session that wrote the code; its task stays closed.
 */

/** How a run and what it said are written into a task. */
export type SaidOf = (
  check: Pick<TaskCheck, 'run' | 'parts'>,
  kind: 'passed' | 'failed',
  parts: readonly string[],
  runs: readonly RunTime[],
) => string;

type EntryAnswer =
  | { readonly kind: 'passed'; readonly said: string }
  | { readonly kind: 'failed'; readonly said: string }
  | null;

async function answerOf(
  { runs, since, item, block }: CheckListEntry,
  runsOf: (check: TaskCheck) => Promise<RunTime[]>,
  saidOf: SaidOf,
): Promise<EntryAnswer> {
  if (runs.length === 0 || since === null) return null;
  /* One ticked by hand is somebody's word, and no run takes it back. */
  if (item.state === 'done' && !block.some((line) => RUN_ID.test(line))) return null;
  const proofs: string[] = [];
  for (const named of runs) {
    const check: TaskCheck = { ...named, items: [item.text.slice(0, 500)], since };
    const { verdict, runs: by } = answerCheck(check, await runsOf(check));
    if (verdict.kind === 'silent') continue;
    /* Told already: a list is settled after every run, and most of them say nothing new. */
    const isTold = by.every(({ id }) => block.some((line) => line.includes(id)));
    if (verdict.kind === 'failed') {
      if (isTold && item.state === 'open') return null;
      return { kind: 'failed', said: saidOf(named, 'failed', verdict.parts, by) };
    }
    proofs.push(saidOf(named, 'passed', named.parts ?? [], by));
  }
  return item.state === 'open' && proofs.length === runs.length
    ? { kind: 'passed', said: proofs.join('; ') }
    : null;
}

const RUN_ID = /`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`/;

export interface SettledList {
  readonly name: string;
  readonly file: string;
  /** The checks proven now. */
  readonly passed: number;
  /** The ones a run just failed, each with the session it goes back to. */
  readonly returned: readonly ReturnedCheck[];
  readonly open: number;
}

/** Write what the runs say into one task that is a common list; `null` when they say nothing new. */
export async function settleCheckList(
  { card, absolute }: FoundTask,
  options: {
    readonly runsOf: (check: TaskCheck) => Promise<RunTime[]>;
    readonly saidOf: SaidOf;
    readonly environment: StampEnvironment;
    readonly cwd: string;
    readonly label: string | undefined;
  },
): Promise<SettledList | null> {
  const source = await readFile(absolute, 'utf8');
  if (!source.includes('`run:')) return null;
  const vocabulary = declaredVocabulary(
    (await documentPassportAt(absolute))?.passport.rules?.vocabulary,
  );
  if (vocabulary === null) return null;
  const { label } = options;
  const answers = new Map<string, NonNullable<EntryAnswer>>();
  const keyOf = (entry: CheckListEntry) => entry.block.join('\n');
  for (const entry of checkListEntries(source, vocabulary)) {
    if (label !== undefined && !entry.runs.some(({ run }) => run === label)) continue;
    const answer = await answerOf(entry, options.runsOf, options.saidOf);
    if (answer !== null) answers.set(keyOf(entry), answer);
  }
  if (answers.size === 0) return null;
  const returned: ReturnedCheck[] = [];
  let passed = 0;
  let open = 0;
  await changeTask(
    absolute,
    {
      kind: 'rewrite',
      /* Read again under the lock: an entry somebody changed meanwhile keeps what they wrote. */
      text: (current) => {
        let next = current;
        /* From the last one up, so the lines of those above stay where they were read. */
        for (const entry of checkListEntries(current, vocabulary).toReversed()) {
          const answer = answers.get(keyOf(entry));
          if (answer === undefined) continue;
          if (answer.kind === 'failed') {
            next = withReturned(next, entry, answer.said, vocabulary);
            returned.unshift({
              session: entry.session,
              task: entry.task,
              item: entry.taskItem,
              text: entry.item.text,
              said: answer.said,
            });
          } else {
            next = withTicks(
              withReturned(next, entry, null, vocabulary),
              [{ item: entry.item.id, evidence: answer.said }],
              vocabulary,
            );
            passed += 1;
          }
        }
        open = checkListEntries(next, vocabulary).filter(
          ({ item }) => item.state === 'open',
        ).length;
        return next;
      },
    },
    { signer: null, environment: options.environment, callerDirectory: options.cwd },
  );
  return { name: card.name, file: absolute, passed, returned, open };
}

/** The list as an operator reads it: what went back, by the session that has to mend it. */
export function describeSettledList({
  name,
  passed,
  returned,
  open,
}: SettledList): string[] {
  const sessions = Map.groupBy(returned, ({ session }) => session ?? 'nobody is named');
  return [
    `${name}: ${passed} proven now, ${returned.length} returned, ${open} open`,
    ...[...sessions].flatMap(([session, checks]) => [
      `  returned to ${session}:`,
      ...checks.map(
        ({ task, item, said }) =>
          `    ${describeEntry({ task, taskItem: item })}: ${said}`,
      ),
    ]),
  ];
}
