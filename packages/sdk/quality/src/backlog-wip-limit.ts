import path from 'node:path';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import {
  parentSessionAddress,
  participantKeyOf,
  sessionKeyOf,
} from './participant-identity.ts';
import { readTaskCard } from './task-card.ts';
import { taskWorkState } from './task-check.ts';
import { taskExecutor } from './task-executor.ts';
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

interface ActiveTask {
  /** As the journal has it, for the report. */
  written: string;
  /** Who signed and its session, as keys two tasks are compared by (`sessionKeyOf`). */
  address: string;
  parent: string;
  pipeline: string | null;
  order: number | null;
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
      other.order === 0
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
    const card = readTaskCard({ file, text, vocabulary: null });
    /* Written and waiting for a run: nobody works on it. */
    if (taskWorkState(card) === 'checking') continue;
    const executor = taskExecutor(card.participants);
    if (executor === null) continue;
    active.set(file, {
      written: executor.address,
      address: participantKeyOf(executor.address),
      parent: sessionKeyOf(executor.address),
      pipeline: card.pipeline,
      order: card.order,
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
    if (info.pipeline === null || info.order !== 0) continue;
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
  for (const [key, files] of [...byExecutor.entries()].sort(([a], [b]) =>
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
    const task = first === undefined ? undefined : active.get(first);
    if (first === undefined || task === undefined) continue;
    /* The tasks may name one session differently; the one the finding is about says how it is shown. */
    const address =
      key === task.parent ? parentSessionAddress(task.written) : task.written;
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
