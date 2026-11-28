import path from 'node:path';
import { fieldOf, frontmatterOf } from './backlog-contract-corpus.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import { isRouteKey } from './participant-identity.ts';
import type { RelationDocument } from './task-relation-graph.ts';

/**
 * Cross-task WIP enforcement in `in-progress/`.
 *
 * Where `maxInProgressPerAddress` is declared, a sequential executor keeps at most that many
 * tasks in `in-progress/`. A coordinator with `K` active workers on distinct executors
 * (a subagent marker `<address>/<worker>` counts as one only when the delegation is declared)
 * plus one active umbrella/release task whose `part-of` or `pipeline` children run under
 * other executors is not refused.
 */

/**
 * Resolves the active AI executor address for an `in-progress/` task from the latest
 * `implemented` or `led` row. Returns `null` if the latest active row belongs to a human
 * (no `address`) or if no `implemented`/`led` row is present, preventing misattribution
 * to an author, handover sender or superseded AI worker.
 */
function activeExecutorAddress(text: string): string | null {
  const entries = participantsOf(frontmatterOf(text));
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    if (entry.role !== 'implemented' && entry.role !== 'led') continue;
    if (entry.name !== '' && entry.address === '') return null;
    if (entry.address !== '') return entry.address;
  }
  return null;
}

function localRelationTargetBasename(
  ref: string,
  repositoryKey: string | undefined,
): string | null {
  const parsed = parseBacklogReference(ref);
  if (!parsed.ok) return null;
  if (parsed.reference.kind === 'task') return parsed.reference.name;
  if (parsed.reference.kind === 'local-path') return path.basename(parsed.reference.path);
  if (
    parsed.reference.kind === 'foreign-task' &&
    repositoryKey !== undefined &&
    parsed.reference.key === repositoryKey
  ) {
    return parsed.reference.name;
  }
  return null;
}

/**
 * The session an address belongs to: the address without its subagent marker segments.
 *
 * A marker (`<machine>:<session>/<worker>`, `<machine>:app/<uuid>/<worker>`) records provenance
 * under the parent session and is not a session of its own (`isRouteKey`). So a marker alone
 * does not make a second executor: one session signing `…/w1`, `…/w2` is still one session.
 * An address that is not a route key is its own parent.
 */
function parentSessionAddress(address: string): string {
  if (!isRouteKey(address)) return address;
  const colon = address.indexOf(':');
  const segments = address.slice(colon + 1).split('/');
  const kept = segments[0] === 'app' ? segments.slice(0, 2) : segments.slice(0, 1);
  return `${address.slice(0, colon + 1)}${kept.join('/')}`;
}

interface ActiveTask {
  address: string;
  parent: string;
  pipeline: string | null;
  order: string | null;
}

/**
 * Whether a task under a subagent marker is declared delegated by its parent session: it is
 * `part-of` an active task the parent holds, or shares a `pipeline` with the parent's
 * `order: 0` task. Only declared delegation makes the worker a separate executor.
 */
function delegatedByParent(input: {
  file: string;
  task: ActiveTask;
  active: ReadonlyMap<string, ActiveTask>;
  partOf: ReadonlyMap<string, readonly string[]>;
}): boolean {
  const { task, active } = input;
  if (task.address === task.parent) return false;
  if (
    (input.partOf.get(input.file) ?? []).some(
      (umbrella) => active.get(umbrella)?.address === task.parent,
    )
  )
    return true;
  if (task.pipeline === null) return false;
  for (const other of active.values()) {
    if (
      other.address === task.parent &&
      other.pipeline === task.pipeline &&
      other.order === '0'
    )
      return true;
  }
  return false;
}

/**
 * Finds executors holding more than `maxPerAddress` active `in-progress/` tasks, once per
 * executor: the hint names every task it holds and the ones over the limit.
 *
 * Off until the repository declares `maxInProgressPerAddress`: a board is the current state
 * of work, and a limit nobody chose turned boards that changed nothing red on upgrade.
 *
 * An executor is a session. A task signed under a subagent marker counts toward its parent
 * session unless the parent declared the delegation (`delegatedByParent`); a delegated worker
 * is its own executor. One active umbrella/coordinator task whose `part-of` or shared
 * `pipeline` (`order: 0`) children run under other executors keeps its own slot outside the
 * sequential limit and is never itself named ahead of excess sequential work.
 */
export function inspectInProgressWip(input: {
  taskTexts: ReadonlyMap<string, string>;
  relationDocuments: readonly RelationDocument[];
  backlogRoots: readonly string[];
  maxPerAddress: number | undefined;
  repositoryKey?: string;
}): BacklogFinding[] {
  const limit = input.maxPerAddress;
  if (limit === undefined) return [];
  const active = new Map<string, ActiveTask>();
  const byBasename = new Map<string, string[]>();
  for (const [file, text] of input.taskTexts) {
    const location = backlogFileLocation(file, input.backlogRoots);
    if (location.kind !== 'task' || location.stage !== 'in-progress') continue;
    const address = activeExecutorAddress(text);
    if (address === null) continue;
    active.set(file, {
      address,
      parent: parentSessionAddress(address),
      pipeline: fieldOf(text, 'pipeline'),
      order: fieldOf(text, 'order'),
    });
    const base = path.basename(file);
    const files = byBasename.get(base);
    if (files === undefined) byBasename.set(base, [file]);
    else files.push(file);
  }
  if (active.size === 0) return [];

  const partOf = new Map<string, string[]>();
  for (const document of input.relationDocuments) {
    if (!active.has(document.file)) continue;
    for (const relation of document.relations) {
      if (relation.relation !== 'part-of') continue;
      const targetBase = localRelationTargetBasename(relation.ref, input.repositoryKey);
      if (targetBase === null) continue;
      const umbrellas = (byBasename.get(targetBase) ?? []).filter((file) =>
        active.has(file),
      );
      if (umbrellas.length > 0)
        partOf.set(document.file, [...(partOf.get(document.file) ?? []), ...umbrellas]);
    }
  }
  const executor = new Map<string, string>();
  for (const [file, task] of active)
    executor.set(
      file,
      delegatedByParent({ file, task, active, partOf }) ? task.address : task.parent,
    );

  const coordinatorUmbrellas = new Set<string>();
  for (const [child, umbrellas] of partOf)
    for (const umbrella of umbrellas)
      if (executor.get(umbrella) !== executor.get(child))
        coordinatorUmbrellas.add(umbrella);
  for (const [file, info] of active) {
    if (info.pipeline === null || info.order !== '0') continue;
    for (const [otherFile, other] of active) {
      if (
        otherFile !== file &&
        other.pipeline === info.pipeline &&
        executor.get(otherFile) !== executor.get(file)
      ) {
        coordinatorUmbrellas.add(file);
        break;
      }
    }
  }

  const byExecutor = new Map<string, string[]>();
  for (const [file, address] of executor) {
    const list = byExecutor.get(address);
    if (list === undefined) byExecutor.set(address, [file]);
    else list.push(file);
  }

  const findings: BacklogFinding[] = [];
  for (const [address, files] of [...byExecutor.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const sorted = [...files].sort();
    const umbrellas = sorted.filter((file) => coordinatorUmbrellas.has(file));
    const nonUmbrella = sorted.filter((file) => !coordinatorUmbrellas.has(file));
    const hasUmbrella = umbrellas.length > 0;
    const effectiveLimit = limit + (hasUmbrella ? 1 : 0);
    if (sorted.length <= effectiveLimit) continue;
    /* Keep the one exempted coordinator umbrella at the front so excess sequential tasks are named. */
    const ordered = [...umbrellas.slice(0, 1), ...nonUmbrella, ...umbrellas.slice(1)];
    const excess = ordered.slice(effectiveLimit);
    const first = excess[0];
    if (first === undefined) continue;
    findings.push({
      file: first,
      line: 1,
      token: address,
      reason: 'wip-limit-exceeded',
      hint: `${address} holds ${sorted.length} tasks in in-progress/ (limit ${effectiveLimit}${
        hasUmbrella ? ', including 1 active coordinator umbrella' : ''
      }): ${sorted.map((entry) => path.basename(entry)).join(', ')}. Over the limit: ${excess
        .map((entry) => path.basename(entry))
        .join(
          ', ',
        )}. Move queued or paused tasks back to planned/, or declare delegated work with \`part-of\` or a shared \`pipeline\` under the worker's own address`,
      repairable: false,
    });
  }
  return findings;
}
