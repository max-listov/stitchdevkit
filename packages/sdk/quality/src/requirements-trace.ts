import type { TraceEntry, TraceWorld } from './requirements-trace-contract.ts';
import { squeezeQuoted } from './requirements-trace-specs.ts';

/**
 * A requirements document, proven whole: every block has an entry, every entry quotes its block
 * on the page the customer can open, and the entry reaches a specification, a task and a check.
 * Both directions are read, because a task claiming a block the trace does not name is the same
 * loss as a block nobody claims.
 */

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function inspectKind(entry: TraceEntry, label: string, world: TraceWorld): string[] {
  const blockKind = world.blockKinds.get(entry.id);
  if (blockKind === 'heading')
    return entry.kind === 'context' ? [`${label}: context on a heading block`] : [];
  const excused = world.nonRequirements.has(entry.id);
  if (entry.kind !== 'requirement' && !excused)
    return [
      `${label}: kind ${entry.kind} on a ${blockKind} block has no recorded reason`,
    ];
  if (entry.kind === 'requirement' && excused)
    return [`${label}: requirement is listed as a non-requirement block`];
  return [];
}

function inspectTaskClaims(entries: readonly TraceEntry[], world: TraceWorld): string[] {
  const findings: string[] = [];
  const named = new Map<string, Set<string>>();
  for (const entry of entries) {
    const tasks = named.get(entry.id) ?? new Set<string>();
    if (entry.task) tasks.add(entry.task);
    for (const task of entry.alsoTasks) tasks.add(task);
    named.set(entry.id, tasks);
  }
  for (const [file, ids] of world.taskRequirements)
    for (const id of ids)
      if (!named.get(id)?.has(file))
        findings.push(`${file}: claims ${id}, trace does not name the task`);
  for (const entry of entries) {
    const label = `${entry.id} (${entry.spec})`;
    for (const task of entry.alsoTasks) {
      if (!world.taskFiles.has(task)) findings.push(`${label}: unknown task ${task}`);
      else if (world.frozenTasks?.has(task)) continue;
      else if (!world.taskRequirements.get(task)?.has(entry.id))
        findings.push(`${label}: ${task} does not claim the block`);
    }
    if (
      entry.kind === 'requirement' &&
      entry.task &&
      world.taskRequirements.has(entry.task) &&
      !world.taskRequirements.get(entry.task)?.has(entry.id)
    )
      findings.push(`${label}: ${entry.task} does not claim the block`);
  }
  return findings;
}

function serviceIsKnown(service: string, world: TraceWorld): boolean {
  if (world.operations.has(service)) return true;
  return new RegExp(`(?<![\\w.])${escapeRegExp(service)}(?![\\w])`).test(world.specText);
}

function inspectEntry(entry: TraceEntry, world: TraceWorld): string[] {
  const label = `${entry.id} (${entry.spec})`;
  const block = world.blocks.get(entry.id);
  if (block === undefined) return [`${label}: unknown block`];
  const findings: string[] = [];
  if (squeezeQuoted(entry.quote) === '') findings.push(`${label}: quote holds no text`);
  else if (!squeezeQuoted(block).includes(squeezeQuoted(entry.quote)))
    findings.push(`${label}: quote is not in the source block`);
  const expectedPage =
    world.quotePages?.get(entry.id)?.[entry.quote] ?? world.pages.get(entry.id);
  if (expectedPage !== entry.page)
    findings.push(`${label}: page ${entry.page} differs from ${expectedPage}`);
  const [file, anchor] = entry.spec.split('#');
  const anchors = world.specAnchors.get(file ?? '');
  if (anchors === undefined) findings.push(`${label}: spec file is missing`);
  else if (anchor && !anchors.has(anchor))
    findings.push(`${label}: spec anchor #${anchor} is missing`);
  findings.push(...inspectKind(entry, label, world));
  if (entry.kind === 'requirement') {
    if (!entry.task) findings.push(`${label}: requirement has no task`);
    if (!entry.check?.trim()) findings.push(`${label}: requirement has no check`);
  }
  if (entry.task && !world.taskFiles.has(entry.task))
    findings.push(`${label}: unknown task ${entry.task}`);
  if (
    entry.kind === 'requirement' &&
    entry.disposition === 'covered' &&
    entry.task &&
    world.frozenTasks?.has(entry.task)
  )
    findings.push(`${label}: requirement is covered by frozen task ${entry.task}`);
  if (entry.screen && !world.routes.has(entry.screen))
    findings.push(`${label}: screen ${entry.screen} is not in ${world.routesLabel}`);
  if (entry.service && !serviceIsKnown(entry.service, world))
    findings.push(`${label}: service ${entry.service} is not in the specs`);
  for (const model of entry.models)
    if (!world.schema.has(model)) findings.push(`${label}: unknown model ${model}`);
  if (
    (entry.disposition === 'open-question' || entry.disposition === 'client-decided') &&
    entry.questions.length === 0
  )
    findings.push(`${label}: decision has no question`);
  for (const question of entry.questions)
    if (!world.questions.has(question))
      findings.push(`${label}: unknown question ${question}`);
  return findings;
}

export function inspectTrace(
  entries: readonly TraceEntry[],
  world: TraceWorld,
): string[] {
  const findings: string[] = [];
  const seen = new Set(entries.map((entry) => entry.id));
  for (const id of world.blocks.keys()) {
    if (!seen.has(id)) findings.push(`${id}: no trace entry`);
    if (!world.idPattern.test(id))
      findings.push(`${id}: block id does not match ${world.idPattern.source}`);
  }
  for (const id of world.nonRequirements.keys())
    if (!world.blocks.has(id)) findings.push(`${id}: unknown non-requirement block`);
  for (const entry of entries) findings.push(...inspectEntry(entry, world));
  findings.push(...inspectTaskClaims(entries, world));
  return findings;
}
