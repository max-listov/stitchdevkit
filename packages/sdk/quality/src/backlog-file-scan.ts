import { frontmatterOf, isArchivedBacklogFile } from './backlog-contract-corpus.ts';
import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import type { BacklogStage } from './backlog-reference.ts';

/** Stage paths in the prose of a closed record, which is history rather than a finding. */
export interface UnexaminedProse {
  prose: number;
  moving: number;
  rotted: number;
  dead: number;
  patterns: number;
}

/**
 * One document while the lanes of `inspectBacklogFile` run over it.
 *
 * The lanes share three things and nothing else: the lines they may rewrite, the
 * two places a finding can go and the flag that says a line moved. They take the
 * scan as an argument rather than closing over it, so what a lane can touch is
 * what this type names. The order they run in is the caller's, and it is
 * load-bearing: see `inspectBacklogFile`.
 */
export interface FileScan {
  readonly file: string;
  readonly text: string;
  readonly backlogRoots: readonly string[];
  /** The documentation roots as resolved for this tree, patterns already expanded. */
  readonly documentationRoots: readonly string[];
  readonly settings: BacklogContractSettings;
  readonly tasks: Map<string, BacklogStage[]>;
  readonly documents: Set<string>;
  /** Basenames of non-task documents under documentation roots (and raw artifacts) that can collide with a task basename. */
  readonly nonTaskDocuments: ReadonlySet<string>;
  /** The document as the repairs leave it; lanes rewrite entries in place. */
  readonly lines: string[];
  readonly frontmatter: string;
  /**
   * A reference inside a closed record is read where it can be corrected,
   * and in a closed record it cannot. The repair is withheld by the stage
   * the repository declared unwritable, so the finding survives every
   * `--write` and every review: one consumer carried forty-seven of them,
   * none repairable without editing history, and their exit code was one
   * whether or not anything was actually wrong — which is a control that
   * cannot tell its two states apart. This is the rule prose in closed
   * records already follows; the two lanes simply reached it separately.
   */
  readonly inClosedRecord: boolean;
  readonly location: ReturnType<typeof backlogFileLocation>;
  /**
   * A task, as opposed to a document that happens to live under a
   * documentation root. The declared header describes what a task carries;
   * an architecture note owes `type` to a different gate, and a rule that
   * cannot tell the two apart calls thirteen correct documents wrong.
   */
  readonly isTask: boolean;
  readonly findings: BacklogFinding[];
  /** Findings in a stage the repository declared unwritable: real, and not this run's to fix. */
  readonly unsettleable: BacklogFinding[];
  /** Where a finding about a reference goes: the closed record's cannot be repaired. */
  readonly reference: BacklogFinding[];
  readonly unexamined: UnexaminedProse;
  changed: boolean;
}

export function openFileScan(input: {
  file: string;
  text: string;
  backlogRoots: readonly string[];
  documentationRoots: readonly string[];
  settings: BacklogContractSettings;
  tasks: Map<string, BacklogStage[]>;
  documents: Set<string>;
  nonTaskDocuments?: ReadonlySet<string>;
}): FileScan {
  const { file, text, backlogRoots } = input;
  const findings: BacklogFinding[] = [];
  const unsettleable: BacklogFinding[] = [];
  const inClosedRecord = isArchivedBacklogFile(file, backlogRoots);
  const location = backlogFileLocation(file, backlogRoots);
  const isTask = location.kind === 'task';
  return {
    ...input,
    nonTaskDocuments: input.nonTaskDocuments ?? new Set<string>(),
    lines: text.split('\n'),
    frontmatter: frontmatterOf(text),
    inClosedRecord,
    location,
    isTask,
    findings,
    unsettleable,
    reference: inClosedRecord ? unsettleable : findings,
    unexamined: { prose: 0, moving: 0, rotted: 0, dead: 0, patterns: 0 },
    changed: false,
  };
}

/** A finding in a closed record is named and not repaired. */
export function reportOnRecord(scan: FileScan, finding: BacklogFinding): void {
  (scan.inClosedRecord ? scan.unsettleable : scan.findings).push(finding);
}
