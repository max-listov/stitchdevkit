import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { proseMask } from '../../src/markdown-fence.ts';
import type { PlanTask } from './plan-tasks.ts';
import { isOpenTask, readPlanTasks } from './plan-tasks.ts';

/**
 * The numbers a plan writes down, recomputed from the graph they describe.
 *
 * A wave table and a sentence such as "79 open" are derived facts typed by hand, so they go
 * stale silently and the check that reads the graph stays green while the document lies.
 * A project declares where its numbers stand; which words surround them is its own.
 */

const RegExpSourceSchema = z.string().superRefine((source, context) => {
  try {
    new RegExp(source, 'u');
  } catch (error) {
    context.addIssue({ code: 'custom', message: String(error) });
  }
});

export const PlanCountSchema = z.union([
  z.strictObject({ count: z.enum(['total', 'open']) }),
  /* `children` counts typed `part-of` members; `chain` the open tasks a task waits for. */
  z.strictObject({ count: z.enum(['children', 'chain']), of: z.string().min(1) }),
]);
export type PlanCount = z.infer<typeof PlanCountSchema>;

export const PlanNumbersDeclarationSchema = z.strictObject({
  schema: z.literal('plan-numbers/v1'),
  backlogRoots: z.array(z.string().min(1)).min(1).default(['docs/backlog']),
  /** Open tasks no wave table lists, such as the umbrella that holds the plan itself. */
  outside: z.array(z.string().min(1)).default([]),
  /** `header` is the first cell of the header row, which begins the table. */
  waveTables: z
    .array(z.strictObject({ document: z.string().min(1), header: z.string().min(1) }))
    .default([]),
  /** Each capture group of `pattern` is compared with the value at its position. */
  counts: z
    .array(
      z.strictObject({
        document: z.string().min(1),
        pattern: RegExpSourceSchema,
        values: z.array(PlanCountSchema).min(1),
      }),
    )
    .default([]),
});
export type PlanNumbersDeclaration = z.infer<typeof PlanNumbersDeclarationSchema>;

/** The name a wave table writes: the file without its date and extension. */
export const shortTaskName = (file: string): string =>
  file.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, '');

function waveEligibleTasks(
  tasks: readonly PlanTask[],
  outside: readonly string[],
): PlanTask[] {
  return tasks.filter(
    (task) => isOpenTask(task) && !outside.includes(task.file) && !task.fields.owner,
  );
}

function collidingShortNames(tasks: readonly PlanTask[]): Map<string, string[]> {
  const byShort = new Map<string, Set<string>>();
  for (const task of tasks) {
    const short = shortTaskName(task.file);
    const files = byShort.get(short);
    if (files === undefined) byShort.set(short, new Set([task.file]));
    else files.add(task.file);
  }
  const collisions = new Map<string, string[]>();
  for (const [short, files] of byShort)
    if (files.size > 1) collisions.set(short, [...files].sort());
  return collisions;
}

/**
 * A wave is the longest path along `depends-on` through open tasks; a closed task does not
 * count. A task with an `owner` is work handed to somebody else and stands in no wave. A
 * cycle has no wave at all, so it is returned rather than given a number. When two distinct
 * wave-eligible open tasks share the same short name across dates, each is keyed by its
 * unambiguous file stem (without `.md`) instead of silently overwriting the other.
 */
export function computeWaves(
  tasks: readonly PlanTask[],
  outside: readonly string[] = [],
): Map<string, number> {
  const byName = new Map(tasks.map((task) => [task.file, task]));
  const memo = new Map<string, number>();
  const waveOf = (file: string, trail: readonly string[]): number => {
    const known = memo.get(file);
    if (known !== undefined) return known;
    const from = trail.indexOf(file);
    if (from !== -1) return -1;
    const task = byName.get(file);
    if (task === undefined || !isOpenTask(task)) return -1;
    const next = [...trail, file];
    const wave = 1 + Math.max(-1, ...task.dependsOn.map((name) => waveOf(name, next)));
    memo.set(file, wave);
    return wave;
  };
  const eligible = waveEligibleTasks(tasks, outside);
  const collisions = collidingShortNames(eligible);
  const waves = new Map<string, number>();
  for (const task of eligible) {
    const short = shortTaskName(task.file);
    const key = collisions.has(short) ? task.file.replace(/\.md$/, '') : short;
    waves.set(key, waveOf(task.file, []));
  }
  return waves;
}

/** Every cycle of the whole graph, closed and handed-over tasks included. */
export function dependencyCycles(tasks: readonly PlanTask[]): string[][] {
  const byName = new Map(tasks.map((task) => [task.file, task]));
  const cycles: string[][] = [];
  const finished = new Set<string>();
  const visit = (file: string, trail: readonly string[]) => {
    const from = trail.indexOf(file);
    if (from !== -1) {
      cycles.push([...trail.slice(from), file]);
      return;
    }
    if (finished.has(file)) return;
    for (const name of byName.get(file)?.dependsOn ?? []) visit(name, [...trail, file]);
    finished.add(file);
  };
  for (const task of tasks) visit(task.file, []);
  return cycles;
}

/** What the graph itself owes: one stage per task, and a target for every dependency. */
export function inspectPlanGraph(tasks: readonly PlanTask[]): string[] {
  const seen = new Set<string>();
  const findings: string[] = [];
  for (const task of tasks) {
    if (seen.has(task.file))
      findings.push(`${task.file}: the task has more than one stage`);
    seen.add(task.file);
  }
  const frozen = new Set(
    tasks.filter((task) => task.stage === 'icebox').map((task) => task.file),
  );
  for (const task of tasks)
    for (const name of task.dependsOn) {
      if (!seen.has(name)) findings.push(`${task.file}: depends on unknown task ${name}`);
      /* A frozen dependency is no wave of its own, so without this the task reads as ready. */
      if (frozen.has(name) && isOpenTask(task))
        findings.push(`${task.file}: depends on frozen task ${name}`);
    }
  for (const cycle of dependencyCycles(tasks))
    findings.push(`dependency cycle: ${cycle.join(' -> ')}`);
  return findings;
}

/** The rows of the table that begins at `header`: every wave listed for each backticked task name, in row order. */
export function parseWaveTable(markdown: string, header: string): Map<string, number[]> {
  const table = new Map<string, number[]>();
  const lines = markdown.split('\n');
  const prose = proseMask(lines);
  let inTable = false;
  for (const [index, rawLine] of lines.entries()) {
    if (!prose[index]) {
      inTable = false;
      continue;
    }
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith(`| ${header} |`)) inTable = true;
    else if (!line.startsWith('|')) inTable = false;
    const row = /^\| (\d+) \|(.+)\|$/.exec(line);
    if (row === null || !inTable) continue;
    const wave = Number(row[1]);
    for (const match of (row[2] ?? '').matchAll(/`([a-z0-9-]+)`/g)) {
      const name = match[1] ?? '';
      const entries = table.get(name);
      if (entries === undefined) table.set(name, [wave]);
      else entries.push(wave);
    }
  }
  return table;
}

function listedWavesOf(entry: number | readonly number[] | undefined): readonly number[] {
  if (entry === undefined) return [];
  return typeof entry === 'number' ? [entry] : entry;
}

export function inspectWaveTable(
  label: string,
  table: ReadonlyMap<string, number | readonly number[]>,
  waves: ReadonlyMap<string, number>,
): string[] {
  const findings: string[] = [];
  if (table.size === 0) return [`${label}: no wave table found`];
  for (const [name, wave] of waves) {
    const listed = listedWavesOf(table.get(name));
    if (listed.length === 0) {
      findings.push(
        `${label}: ${name} is missing from the wave table, computed wave ${wave}`,
      );
      continue;
    }
    if (listed.length > 1)
      findings.push(
        `${label}: ${name} is listed ${listed.length} times in the wave table (waves ${listed.join(', ')}), computed ${wave}`,
      );
    for (const entry of listed)
      if (entry !== wave)
        findings.push(`${label}: ${name} stands in wave ${entry}, computed ${wave}`);
  }
  for (const [name, raw] of table) {
    if (waves.has(name)) continue;
    const listed = listedWavesOf(raw);
    findings.push(`${label}: wave table names ${name}, no such open task`);
    if (listed.length > 1)
      findings.push(
        `${label}: ${name} is listed ${listed.length} times in the wave table (waves ${listed.join(', ')})`,
      );
  }
  return findings;
}

/** The open tasks `file` waits for, directly or not, itself excluded. */
export function openChain(tasks: readonly PlanTask[], file: string): Set<string> {
  const byName = new Map(tasks.map((task) => [task.file, task]));
  const chain = new Set<string>();
  const pending = [file];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    for (const dependency of byName.get(name)?.dependsOn ?? []) {
      const target = byName.get(dependency);
      if (chain.has(dependency) || dependency === file) continue;
      if (target !== undefined && !isOpenTask(target)) continue;
      chain.add(dependency);
      pending.push(dependency);
    }
  }
  return chain;
}

export function countOf(tasks: readonly PlanTask[], value: PlanCount): number {
  if ('of' in value)
    return value.count === 'chain'
      ? openChain(tasks, value.of).size
      : tasks.filter((task) => task.parents.includes(value.of)).length;
  return value.count === 'total' ? tasks.length : tasks.filter(isOpenTask).length;
}

/** A count in prose equals the computed one; a sentence that is gone is itself a finding. */
export function inspectCount(
  label: string,
  markdown: string,
  pattern: RegExp,
  expected: readonly number[],
): string[] {
  const match = pattern.exec(markdown);
  if (match === null) return [`${label}: sentence ${pattern.source} is missing`];
  const written = match.slice(1).map(Number);
  return written.join() === expected.join()
    ? []
    : [`${label}: written ${written.join('/')}, computed ${expected.join('/')}`];
}

/** A closed task says when it closed and waits for nothing; an open one has not closed. */
export function inspectPlanLifecycle(tasks: readonly PlanTask[]): string[] {
  const findings: string[] = [];
  for (const task of tasks) {
    const waiting = task.fields['waiting-on'];
    const hasWait = Array.isArray(waiting) ? waiting.length > 0 : Boolean(waiting);
    if (task.stage === 'done') {
      if (!task.fields.completed)
        findings.push(`${task.file}: done task has no completed`);
      if (hasWait) findings.push(`${task.file}: done task still has waiting-on`);
    } else if (task.fields.completed)
      findings.push(`${task.file}: open task has completed`);
  }
  return findings;
}

/** Every finding of one declaration against the tree at `root`. */
export async function inspectPlanNumbers(
  root: string,
  declaration: PlanNumbersDeclaration,
): Promise<{ findings: string[]; tasks: number; open: number }> {
  const { tasks, unreadable } = await readPlanTasks(root, declaration.backlogRoots);
  const collisions = collidingShortNames(waveEligibleTasks(tasks, declaration.outside));
  const waves = computeWaves(tasks, declaration.outside);
  const findings = [
    ...unreadable.map((file) => `${file}: the header cannot be read`),
    ...inspectPlanGraph(tasks),
    ...inspectPlanLifecycle(tasks),
  ];
  const read = (document: string) => readFile(path.join(root, document), 'utf8');
  for (const { document, header } of declaration.waveTables) {
    const table = parseWaveTable(await read(document), header);
    findings.push(...inspectWaveTable(document, table, waves));
    for (const [shortName, files] of collisions)
      if (table.has(shortName) && !waves.has(shortName))
        findings.push(
          `${document}: ${shortName} is ambiguous across open tasks (${files.join(', ')})`,
        );
  }
  for (const { document, pattern, values } of declaration.counts)
    findings.push(
      ...inspectCount(
        document,
        await read(document),
        new RegExp(pattern, 'u'),
        values.map((value) => countOf(tasks, value)),
      ),
    );
  return { findings, tasks: tasks.length, open: tasks.filter(isOpenTask).length };
}
