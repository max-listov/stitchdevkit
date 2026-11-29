import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import {
  inspectDuplicateKeys,
  inspectFrontmatterSyntax,
  inspectHeaderShape,
  inspectRedundantQuotes,
} from './backlog-file-header.ts';
import {
  inspectLifecycleLanes,
  inspectTaskObligations,
} from './backlog-file-lifecycle.ts';
import { unknownStageFolderFinding } from './backlog-file-location.ts';
import { inspectProse } from './backlog-file-prose.ts';
import {
  inspectLineLinks,
  inspectReferenceFields,
  inspectRelatedField,
} from './backlog-file-references.ts';
import { openFileScan, type UnexaminedProse } from './backlog-file-scan.ts';
import { inspectTaskWaitingOn } from './backlog-file-waiting-on.ts';
import { outboxCanonicalPathFinding } from './backlog-outbox.ts';
import type { BacklogStage } from './backlog-reference.ts';
import type { TaskRelation } from './task-relations.ts';

/**
 * Everything one document is asked, in the order the lanes have to run in.
 *
 * This was the body of a loop inside a four-hundred-and-seventy-six-line
 * function, and the order between its lanes is load-bearing rather than
 * incidental: a duplicated key stops the field reorder, the quoting repair runs
 * before the parser is asked whether the block is YAML, and the repaired lines
 * are collected after the journal lane because that lane rewrites them too.
 * Each of those is a comment below, and each was invisible while they shared a
 * scope with ten accumulators.
 *
 * It returns what it found instead of reaching out to add it. Ten `push`
 * targets in a closure is how a lane starts contributing to a counter nobody
 * expected — one of them, a set of closed records, was filled on every document
 * and read by nothing at all.
 */
type BacklogFileInspection = {
  readonly relations: TaskRelation[];
  readonly isTask: boolean;
  readonly findings: BacklogFinding[];
  /** Findings in a stage the repository declared unwritable: real, and not this run's to fix. */
  readonly unsettleable: BacklogFinding[];
  /** The document as the repairs would leave it, or `null` when nothing moved. */
  readonly repaired: string | null;
  /** Who the journal names, as one string, or `null` when it names nobody. */
  readonly executor: string | null;
  /** Whether the journal is one that says nobody wrote this. */
  readonly authorless: boolean;
  /** Stage paths in the prose of a closed record, which is history rather than a finding. */
  readonly unexamined: UnexaminedProse;
};

export function inspectBacklogFile(input: {
  file: string;
  text: string;
  backlogRoots: readonly string[];
  documentationRoots: readonly string[];
  settings: BacklogContractSettings;
  tasks: Map<string, BacklogStage[]>;
  documents: Set<string>;
  nonTaskDocuments?: ReadonlySet<string>;
}): BacklogFileInspection {
  const scan = openFileScan(input);
  if (scan.location.kind === 'invalid-task')
    scan.findings.push(unknownStageFolderFinding(scan.file, scan.location.root));
  else if (scan.location.kind === 'invalid-outbox')
    scan.findings.push(
      outboxCanonicalPathFinding(scan.file, scan.location.root, scan.documentationRoots),
    );
  const relations = inspectRelatedField(scan);
  inspectReferenceFields(scan);
  inspectLineLinks(scan);
  inspectDuplicateKeys(scan);
  inspectRedundantQuotes(scan);
  inspectHeaderShape(scan);
  inspectFrontmatterSyntax(scan);
  inspectTaskWaitingOn(scan);
  inspectProse(scan);
  const reading = inspectLifecycleLanes(scan);
  inspectTaskObligations(scan, reading);
  /*
   * Collected after every lane, because the executor lane rewrites lines
   * too and it runs for any document carrying a journal. Collecting before
   * it produced a finding with no repair beside it — reported and, on
   * `--write`, silently not applied.
   */
  return {
    relations,
    isTask: scan.isTask,
    findings: scan.findings,
    unsettleable: scan.unsettleable,
    repaired: scan.changed ? scan.lines.join('\n') : null,
    executor: reading.executor,
    authorless: reading.authorless,
    unexamined: scan.unexamined,
  };
}
