import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isArchivedBacklogFile } from './backlog-contract-corpus.ts';
import { inspectBacklogFile } from './backlog-contract-file.ts';
import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import {
  backlogFileLocation,
  outboxDraftLocation,
  unreadableMarkdownFinding,
} from './backlog-file-location.ts';
import type { UnexaminedProse } from './backlog-file-scan.ts';
import { markdownTree } from './backlog-files.ts';
import { effectiveDocumentParticipantPolicy } from './backlog-outbox.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { inspectTaskStatement } from './backlog-task-statement.ts';
import {
  inspectParticipantIdentity,
  type ParticipantIdentityAudit,
} from './participant-identity-audit.ts';
import type { RelationDocument } from './task-relation-graph.ts';

/** What the scan of every document in the backlog and the documentation roots learned. */
interface DocumentScan {
  readonly findings: BacklogFinding[];
  readonly unsettleable: BacklogFinding[];
  readonly repairs: Map<string, string>;
  readonly repairOriginals: Map<string, string>;
  readonly relationDocuments: RelationDocument[];
  readonly taskTexts: Map<string, string>;
  readonly outboxTexts: Map<string, string>;
  readonly executors: Map<string, string>;
  readonly authorless: string[];
  readonly unexamined: UnexaminedProse;
  readonly participantIdentity: ParticipantIdentityAudit;
}

interface DocumentRoots {
  root: string;
  settings: BacklogContractSettings;
  backlogRoots: readonly string[];
  documentationRoots: readonly string[];
  tasks: Map<string, BacklogStage[]>;
  documents: Set<string>;
  rawArtifacts: ReadonlyMap<string, Buffer>;
}

function recordRawArtifact(
  scan: DocumentScan,
  settings: BacklogContractSettings,
  file: string,
  bytes: Buffer,
  registered: Buffer,
): void {
  if (!registered.equals(bytes))
    throw new Error(`raw-artifact-changed-during-inspection: ${file}`);
  // Raw bytes remain graph targets; their captured citations are historical observations.
  scan.relationDocuments.push({
    repository: settings.repositoryKey ?? 'local',
    file,
    kind: 'document',
    relations: [],
  });
  scan.unsettleable.push({
    file,
    line: 1,
    token: file,
    reason: 'registered-raw-artifact',
    hint: 'Exact registered SHA-256 verified; captured bytes are immutable evidence, not an authored document.',
    repairable: false,
  });
}

function auditParticipantIdentity(
  scan: DocumentScan,
  roots: DocumentRoots,
  file: string,
  text: string,
): void {
  const { settings } = roots;
  const policy = effectiveDocumentParticipantPolicy({
    file,
    text,
    documentationRoots: roots.documentationRoots,
    repositoryPolicy: settings.participantPolicy,
    outboxRecipientPolicies: settings.outboxRecipientPolicies,
    sourceRepository: settings.sourceRepository,
  });
  const identity = inspectParticipantIdentity({
    file,
    text,
    policy,
    since: settings.participantIdentitySince,
    sessionNameSince: settings.participantSessionNameSince,
    modelRequiredSince: settings.participantModelRequiredSince,
    projectSince: settings.participantProjectSince,
  });
  const audit = scan.participantIdentity;
  audit.entries += identity.entries;
  audit.complete += identity.complete;
  audit.incomplete += identity.incomplete;
  audit.unknown += identity.unknown;
  audit.issues.push(...identity.issues);
  // Identity audit stays strict; the backlog distinguishes unwritable records from active intake.
  const identityFindings = isArchivedBacklogFile(file, roots.backlogRoots)
    ? scan.unsettleable
    : scan.findings;
  for (const issue of identity.issues.filter((item) => item.disposition === 'enforced')) {
    identityFindings.push({
      file,
      line: 1,
      token: `participants[${issue.entry}].${issue.field}`,
      reason: 'participant-identity',
      hint: issue.message,
      repairable: false,
    });
  }
}

function inspectDocument(
  scan: DocumentScan,
  roots: DocumentRoots,
  file: string,
  text: string,
  nonTaskDocuments: ReadonlySet<string>,
): void {
  const { settings } = roots;
  const inspected = inspectBacklogFile({
    file,
    text,
    backlogRoots: roots.backlogRoots,
    documentationRoots: roots.documentationRoots,
    settings,
    tasks: roots.tasks,
    documents: roots.documents,
    nonTaskDocuments,
  });
  if (inspected.isTask) scan.taskTexts.set(file, text);
  const outboxLocation = inspected.isTask
    ? null
    : outboxDraftLocation(file, roots.documentationRoots);
  if (outboxLocation !== null) scan.outboxTexts.set(file, text);
  const outboxDraft = outboxLocation?.isTaskDraft === true;
  const relationDocument: RelationDocument = {
    repository: settings.repositoryKey ?? 'local',
    file,
    kind: inspected.isTask ? 'task' : 'document',
    relations: inspected.relations,
  };
  if (outboxDraft) {
    relationDocument.outboxDraft = true;
    scan.findings.push(...inspectTaskStatement(file, text));
  }
  scan.relationDocuments.push(relationDocument);
  scan.findings.push(...inspected.findings);
  scan.unsettleable.push(...inspected.unsettleable);
  if (inspected.repaired !== null) {
    scan.repairs.set(file, inspected.repaired);
    scan.repairOriginals.set(file, text);
  }
  if (inspected.executor !== null) scan.executors.set(file, inspected.executor);
  if (inspected.authorless) scan.authorless.push(file);
  scan.unexamined.prose += inspected.unexamined.prose;
  scan.unexamined.moving += inspected.unexamined.moving;
  scan.unexamined.rotted += inspected.unexamined.rotted;
  scan.unexamined.dead += inspected.unexamined.dead;
  scan.unexamined.patterns += inspected.unexamined.patterns;
}

/**
 * The backlog is read whether or not it sits under a documentation root.
 *
 * These are two independent settings and the code treated one as containing
 * the other: every per-file check — the lifecycle, the required fields, the
 * requester — ran only from this loop, so a repository whose backlog lay
 * outside its declared documentation roots had its tasks counted, its
 * requirements printed in the header, and none of them applied. The report
 * announced the requirements it had read over a backlog nothing had asked
 * anything of. A consumer isolated it with three trees differing in one
 * variable: `notes/backlog` under `notes` and `docs/backlog` under `docs`
 * each produced the finding, and `docs/backlog` under `data/docs` was green.
 *
 * A file is visited once, so a backlog inside a documentation root is read
 * exactly once.
 */
export async function scanBacklogDocuments(
  roots: DocumentRoots & {
    /** Findings found before any document was read; the scan continues the same list. */
    findings: BacklogFinding[];
    participantIdentity: ParticipantIdentityAudit;
  },
): Promise<DocumentScan> {
  const scan: DocumentScan = {
    findings: roots.findings,
    unsettleable: [],
    repairs: new Map(),
    repairOriginals: new Map(),
    relationDocuments: [],
    taskTexts: new Map(),
    outboxTexts: new Map(),
    executors: new Map(),
    authorless: [],
    unexamined: { prose: 0, moving: 0, rotted: 0, dead: 0, patterns: 0 },
    participantIdentity: roots.participantIdentity,
  };
  const seen = new Set<string>();
  const collected: Array<{ file: string; absolute: string }> = [];
  const nonTaskDocuments = new Set<string>();
  for (const scanRoot of [...roots.documentationRoots, ...roots.backlogRoots]) {
    const tree = await markdownTree(path.join(roots.root, scanRoot));
    for (const absolute of tree.unreadable) {
      const file = path.relative(roots.root, absolute);
      if (seen.has(file)) continue;
      seen.add(file);
      scan.findings.push(unreadableMarkdownFinding(file));
    }
    for (const absolute of tree.files) {
      const file = path.relative(roots.root, absolute);
      if (seen.has(file)) continue;
      seen.add(file);
      collected.push({ file, absolute });
      if (
        roots.rawArtifacts.has(file) ||
        backlogFileLocation(file, roots.backlogRoots).kind !== 'task'
      ) {
        nonTaskDocuments.add(path.basename(file));
      }
    }
  }
  for (const { file, absolute } of collected) {
    const bytes = await readFile(absolute);
    const text = bytes.toString('utf8');
    const registered = roots.rawArtifacts.get(file);
    if (registered !== undefined) {
      recordRawArtifact(scan, roots.settings, file, bytes, registered);
      continue;
    }
    auditParticipantIdentity(scan, roots, file, text);
    inspectDocument(scan, roots, file, text, nonTaskDocuments);
  }
  return scan;
}
