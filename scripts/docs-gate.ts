import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from 'stitchdevkit';
import { stampInstant } from '../packages/sdk/quality/src/document-time.ts';
import { readyVocabularies } from '../packages/sdk/quality/src/document-vocabulary.ts';
import { readPassport } from '../packages/sdk/quality/src/passport.ts';
import {
  describeResearchContract,
  inspectResearchContract,
} from '../packages/sdk/quality/src/research-contract.ts';
import {
  parseTaskBody,
  type TaskBodySection,
} from '../packages/sdk/quality/src/task-body.ts';
import { frontmatterHeader } from '../packages/sdk/src/frontmatter.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';

interface DocumentationFailure {
  file: string;
  detail: string;
}

function frontmatter(source: string): Map<string, string> | null {
  const header = frontmatterHeader(source);
  if (header === null) return null;
  const fields = new Map<string, string>();
  for (const line of header.split('\n')) {
    const separator = line.indexOf(':');
    if (separator < 1 || line.startsWith(' ')) continue;
    fields.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return fields;
}

async function markdownFiles(root: string): Promise<string[]> {
  const files = ['README.md'];
  for (const directory of ['docs/architecture', 'docs/research', 'docs/decisions']) {
    const absolute = path.join(root, directory);
    const entries = await readdir(absolute, {
      withFileTypes: true,
      recursive: true,
    }).catch((error: unknown) => {
      if (directory !== 'docs/architecture' && isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(path.relative(root, path.join(entry.parentPath, entry.name)));
      }
    }
  }
  return files.sort();
}

/**
 * A task states its lifecycle twice: in `status` and in the directory it sits in.
 * Two statements can disagree, and the disagreement is invisible while reading
 * either one alone — an eleven-task conveyor once had every box ticked and every
 * file still in `inbox/`, so the backlog said "idea" about work that shipped.
 */
const BACKLOG_STAGES = ['inbox', 'planned', 'in-progress', 'icebox', 'done'];

async function backlogFiles(
  root: string,
): Promise<Array<{ file: string; stage: string }>> {
  const files: Array<{ file: string; stage: string }> = [];
  for (const stage of BACKLOG_STAGES) {
    const absolute = path.join(root, 'docs/backlog', stage);
    /** A repository without this stage has nothing to disagree with. */
    const entries = await readdir(absolute, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      },
    );
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push({ file: path.join('docs/backlog', stage, entry.name), stage });
      }
    }
  }
  return files.sort((left, right) => left.file.localeCompare(right.file));
}

type TaskItem = ReturnType<typeof parseTaskBody>['items'][number];

/** How much of an item a reading understood: a named section, then labelled fields. */
const understood = (item: TaskItem) =>
  (item.section === 'other' ? 0 : 2) + (item.fields.length > 0 ? 1 : 0);

/**
 * The items of a task, in order.
 *
 * The backlog this gate is given declares no vocabulary of its own, so a task is read in every
 * ready one and each line keeps the reading that understood most of it.
 */
function taskItems(source: string): TaskItem[] {
  const byLine = new Map<number, TaskItem>();
  for (const vocabulary of readyVocabularies())
    for (const item of parseTaskBody(source, vocabulary).items) {
      const known = byLine.get(item.line);
      if (known === undefined || understood(item) > understood(known))
        byLine.set(item.line, item);
    }
  return [...byLine.values()].sort((left, right) => left.line - right.line);
}

/** The section each open checkbox sits in, in order, with the `##` heading that names it. */
function openCheckboxSections(
  source: string,
): Array<{ section: TaskBodySection; heading: string }> {
  return taskItems(source).flatMap((item) => {
    const place = { section: item.section, heading: item.sectionHeading };
    return [
      ...(item.state === 'open' ? [place] : []),
      ...item.steps.filter((step) => !step.done).map(() => place),
    ];
  });
}

function backlogFailures(input: {
  file: string;
  stage: string;
  source: string;
}): DocumentationFailure[] {
  const failures: DocumentationFailure[] = [];
  const status = frontmatter(input.source)?.get('status');
  if (status !== input.stage) {
    failures.push({
      file: input.file,
      detail: `status is ${status ?? 'missing'} but the task sits in ${input.stage}/`,
    });
  }
  const sections = openCheckboxSections(input.source);
  const open = sections.length > 0;
  if (input.stage === 'done') {
    /*
     * The acceptance is the one section where an unticked line in a closed task is a
     * claim, not a record. A closed task may honestly carry an open box in the plan —
     * a route, not a result: plans change while the work is done and a dropped step
     * belongs in the record — but the acceptance is the contract of doneness, so an
     * unproven line there and `status: done` cannot both be true. Refusing every open
     * box made the rule unusable against a real backlog, and refusing none is what let
     * two tasks close with acceptance nobody had proven.
     */
    for (const { section, heading } of sections) {
      if (section !== 'acceptance') continue;
      failures.push({
        file: input.file,
        detail: `a closed task leaves an unticked line under ${heading}, so it claims to be finished with work it never proved`,
      });
    }
  }
  /* The work is recorded when a ticked item carries the `done` field that says what was made. */
  const recorded = taskItems(input.source).some(
    (item) => item.state === 'done' && item.fields.some((field) => field.key === 'done'),
  );
  if (input.stage !== 'done' && !open && recorded) {
    failures.push({
      file: input.file,
      detail: `every box is closed and the work is recorded, but the task never left ${input.stage}/`,
    });
  }
  return failures;
}

function localLinkTargets(source: string): string[] {
  const targets: string[] = [];
  for (const match of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1];
    if (!raw || raw.startsWith('#') || /^[a-z]+:/i.test(raw)) continue;
    const target = raw.split('#')[0]?.split('?')[0];
    if (target) targets.push(decodeURIComponent(target.replace(/^<|>$/g, '')));
  }
  return targets;
}

/**
 * Where the task files are, which is not always where the source is.
 *
 * A repository whose backlog is kept outside its checkout has no
 * `docs/backlog/` here at all, so every stage read returns nothing and every
 * backlog rule below runs over an empty set. That is not a green — it is a
 * measurement nobody took, and it is the reason this parameter exists rather
 * than the root being assumed to answer both questions.
 */
/**
 * Whether a stamp names a moment that has not happened yet.
 *
 * It compared the stamp's own calendar date with today's date in UTC, and the
 * two live in different zones: a stamp written at 00:52 +07:00 is 17:52 UTC on
 * the previous day, so for seven hours of every morning an honest "now" read as
 * the future and the gate refused a document for being written. A stamp with a
 * time and an offset is a moment and is compared as one; a bare date is future
 * only once no zone on Earth has reached it yet (UTC+14).
 */
export function stampIsInTheFuture(value: string, now: Date): boolean {
  const at = stampInstant(value);
  if (at !== null) return at > now.getTime();
  const latestDate = new Date(now.getTime() + 14 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return value.slice(0, 10) > latestDate;
}

export async function documentationFailures(
  root: string,
  today = new Date(),
  backlogRoot: string = root,
): Promise<DocumentationFailure[]> {
  const failures: DocumentationFailure[] = [];
  const files = await markdownFiles(root);
  for (const file of files) {
    const absolute = path.join(root, file);
    const source = await Bun.file(absolute).text();
    if (file === 'README.md') {
      if (/Current[^\n]*v\d+\.\d+\.\d+/i.test(source)) {
        failures.push({
          file,
          detail: 'current release must use releases/latest, not a version pin',
        });
      }
      if (/v0\.5\.0/.test(source)) {
        failures.push({ file, detail: 'stale v0.5.0 release example remains' });
      }
    } else {
      const fields = frontmatter(source);
      if (!fields) {
        failures.push({ file, detail: 'frontmatter is missing' });
      } else {
        for (const field of [
          'title',
          'description',
          'type',
          'status',
          'created',
          'updated',
        ]) {
          if (!fields.get(field)) failures.push({ file, detail: `${field} is missing` });
        }
        for (const field of ['created', 'updated', 'released']) {
          const value = fields.get(field);
          if (value && stampIsInTheFuture(value, today)) {
            failures.push({ file, detail: `${field} is in the future: ${value}` });
          }
        }
      }
    }
    for (const target of localLinkTargets(source)) {
      const resolved = path.resolve(path.dirname(absolute), target);
      if (
        !resolved.startsWith(`${root}${path.sep}`) ||
        !(await Bun.file(resolved).exists())
      ) {
        failures.push({ file, detail: `broken local link: ${target}` });
      }
    }
  }
  for (const entry of await backlogFiles(backlogRoot)) {
    failures.push(
      ...backlogFailures({
        file: entry.file,
        stage: entry.stage,
        source: await Bun.file(path.join(backlogRoot, entry.file)).text(),
      }),
    );
  }
  return failures;
}

/**
 * The research pass, as its own answer rather than folded into the failures.
 *
 * Two different things come out of it and only one of them is a failure: what a
 * document written under the form gets wrong, and how many documents predate the form
 * entirely. Printing the second as a failure would redden a repository for its own
 * history; dropping it would hide the size of the migration, which is the number
 * somebody has to see before deciding to adopt the rule. So the report carries both
 * and the caller decides.
 *
 * Read from both roots, because that is where research is: this checkout keeps
 * architecture and decisions, and a repository whose internal record lives outside it
 * keeps its research there. Reading one root would have made the rule look enforced
 * while never seeing a single document.
 */
export async function researchPass(input: {
  root: string;
  backlogRoot: string;
  today?: Date;
}): Promise<{ failures: DocumentationFailure[]; notes: string[] }> {
  const failures: DocumentationFailure[] = [];
  const notes: string[] = [];
  for (const researchRoot of [...new Set([input.root, input.backlogRoot])]) {
    /*
     * Not caught. A root with no declaration reads as `null` and owes nothing, which
     * is a fact; a declaration that exists and cannot be parsed is a different fact,
     * and swallowing it here would turn "this repository's declaration is broken" into
     * "this repository declares no rule" — the same collapse of "I do not know" into "I
     * know there is nothing to check" that this package refuses everywhere else. An earlier
     * draft of this line had the catch, and the gate then read a malformed fixture as
     * a repository that had simply not adopted the rule.
     */
    const declaration = await readPassport(researchRoot);
    const since = declaration?.rules?.researchSince ?? null;
    const report = await inspectResearchContract({
      root: researchRoot,
      since,
      ...(input.today ? { today: input.today } : {}),
    });
    if (report.examined === 0) continue;
    notes.push(describeResearchContract(report));
    /* Enforced only from a declared date; otherwise the count above is the answer. */
    if (since === null) continue;
    for (const finding of report.findings) {
      failures.push({
        file: finding.file,
        detail: `${finding.field}: ${finding.reason} — ${finding.hint}`,
      });
    }
  }
  return { failures, notes };
}

/** How many task files the backlog rules actually judged. */
export async function backlogDenominator(backlogRoot: string): Promise<number> {
  return (await backlogFiles(backlogRoot)).length;
}

/**
 * What the verdict line is allowed to claim.
 *
 * It used to end with «and backlog lifecycle verified» unconditionally, and in
 * this checkout the backlog rules had nothing to read: no `docs/backlog/`, five
 * empty stage reads, zero task files judged. The sentence was true about the
 * rules and false about this repository, and it printed on every release for
 * weeks while closed tasks carried unticked acceptance a directory away. A
 * green over an empty scan says nothing, so the count travels with the claim
 * and an empty scan is reported as a measurement not taken.
 */
export function backlogVerdict(examined: number): string {
  return examined > 0
    ? `backlog lifecycle across ${examined} task file(s)`
    : 'backlog lifecycle NOT examined: no task files were found, so this run says nothing about a backlog kept outside this checkout — pass its root as the first argument to judge one';
}

/**
 * What naming a root commits the caller to.
 *
 * The argument is not a hint, it is a claim that a backlog is kept there — so
 * an empty scan under it is an unmet claim and has to be red. Without the
 * argument nobody claimed anything, and an empty scan stays the honest `?`
 * above: a measurement not taken.
 *
 * Measured before this existed, by exit code and not by reading the line:
 * `/nonexistent/path` produced the same `?` and the same exit 0 as a checkout
 * that genuinely keeps no external backlog. A typo in a caller therefore bought
 * a green run that examined nothing. Worse, a person who pointed at the
 * `docs/backlog` directory itself — one level below what this reads — was told
 * "no task files were found" about a tree holding thirty of them, and the
 * sentence was plausible enough to believe twice.
 *
 * The two refusals are kept apart because they are different mistakes: a path
 * that is not there is a typo, a path that is there and empty is usually a root
 * aimed one directory too deep. Saying which one saves the reader the guess
 * this gate just cost.
 */
export function assertedBacklogRefusal(input: {
  asserted: boolean;
  root: string;
  exists: boolean;
  examined: number;
}): string | null {
  if (!input.asserted || input.examined > 0) return null;
  return input.exists
    ? `Backlog root ${input.root} holds no task files. This gate reads <root>/docs/backlog/<stage>/*.md, so a root aimed at the backlog directory itself reads as empty.`
    : `Backlog root ${input.root} does not exist.`;
}

export async function checkDocumentation(
  root: string,
  options: { backlogRoot?: string; log?: (line: string) => void } = {},
): Promise<void> {
  const asserted = options.backlogRoot !== undefined;
  const backlogRoot = options.backlogRoot ?? root;
  const log = options.log ?? ((line: string) => console.log(line));
  const today = new Date();
  const research = await researchPass({ root, backlogRoot, today });
  const failures = [
    ...(await documentationFailures(root, today, backlogRoot)),
    ...research.failures,
  ];
  if (failures.length > 0) {
    throw new Error(
      `Documentation gate failed:\n${failures.map((failure) => `- ${failure.file}: ${failure.detail}`).join('\n')}`,
    );
  }
  const examined = await backlogDenominator(backlogRoot);
  const refusal = assertedBacklogRefusal({
    asserted,
    root: backlogRoot,
    exists: (await orNullWhenAbsent(() => stat(backlogRoot))) !== null,
    examined,
  });
  if (refusal) throw new Error(refusal);
  log(
    `${examined > 0 ? '✓' : '?'} documentation frontmatter, dates, current release, local links verified; ${backlogVerdict(examined)}`,
  );
  for (const note of research.notes) log(`  research: ${note}`);
}

if (import.meta.main) {
  await checkDocumentation(path.resolve(import.meta.dir, '..'), {
    backlogRoot: process.argv[2],
  });
}
