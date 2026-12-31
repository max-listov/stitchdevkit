import path from 'node:path';
import {
  frontmatterOf,
  isArchivedBacklogFile,
  readDocumentNames,
  readTasks,
} from './backlog-contract-corpus.ts';
import { scanBacklogDocuments } from './backlog-contract-documents.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import { inspectTaskNames } from './backlog-contract-layout.ts';
import { inspectRelationGraph, linkedFiles } from './backlog-contract-relations.ts';
import { checkerOrigin } from './backlog-contract-report.ts';
import type {
  BacklogContractInput,
  BacklogContractReport,
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import { resolveBacklogContractSettings } from './backlog-contract-settings.ts';
import { inspectDuplicateTasks } from './backlog-duplicate-tasks.ts';
import { inspectOutboxPrivateReferences } from './backlog-outbox.ts';
import { unknownBacklogFolders } from './backlog-root-folders.ts';
import { inspectUndeclaredVocabulary } from './backlog-vocabulary-lane.ts';
import { inspectInProgressWip } from './backlog-wip-limit.ts';
import { findPairedSourceCheckout } from './client-source-names.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { splitExecutorProse } from './executor-prose.ts';
import { acceptHistoricalFindings } from './owner-accepted-history.ts';
import type { ParticipantIdentityAudit } from './participant-identity-audit.ts';
import { readRegisteredRawArtifacts } from './registered-raw-artifacts.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';
import { parseTaskBody } from './task-body.ts';
import { inspectTransferTargets, owesTaskRule } from './task-body-evidence.ts';
import {
  dirtyWorkingTreeFiles,
  inspectEditedAfterCompleted,
  inspectEvidencePaths,
} from './task-body-evidence-fs.ts';

/**
 * The backlog contract, checked and repaired by one body of code.
 *
 * A separate migrator and a separate gate would be two independent statements
 * of what a correct reference looks like, and two such statements diverge: the
 * gate gains a rule, the migrator never hears about it. They are one thing here
 * — `findings` says what is wrong and carries the repair, and writing applies
 * exactly the repairs that were reported. A one-shot migrator would also be
 * permanent freight in a lockstep package while being useful once per
 * repository; a checker with a fix mode earns its permanence honestly, because
 * new documents keep being written with stage paths in them.
 *
 * Nothing here knows which repositories exist. Keys are opaque, the registry is
 * the consumer's, and identity is issued by that registry rather than claimed
 * by the document — so this code refuses shapes, never names. A caller holding
 * the registry may pass it, and then membership is checked against what the
 * caller knows rather than against anything decided here.
 */

/*
 * One re-export, and it is the contract rather than a barrel.
 *
 * A caller of `inspectBacklogContract` needs the shape of what it takes and
 * what it gives back, so those travel with it; everything else now lives where
 * it is defined and is imported from there. The alternative was re-exporting all
 * fifteen former names through this file, which is a barrel — the project's own
 * lint rule refuses one, and the reason it refuses is exactly what a split is
 * for: a module graph where importing the orchestrator drags in every lane.
 * Measured before deciding: outside this repository the entry point is imported
 * for `inspectBacklogContract` and nothing else.
 */

/**
 * The checkout of the paired source repository, for the source files a task cites; `null`, said
 * once as a warning, when the workspace has a source and its checkout cannot be found: a path
 * that cannot be checked is unchecked, not present and not absent.
 */
async function pairedSourceCheckout(
  root: string,
  parsed: BacklogContractSettings,
  warnings: BacklogFinding[],
): Promise<{ root: string; repositoryId: string } | null> {
  const source = parsed.sourceRepository;
  if (source === undefined) return null;
  try {
    return {
      root: await findPairedSourceCheckout({
        privateRoot: root,
        sourceRepositoryId: source.repositoryId,
        ...(parsed.sourceCheckout === undefined
          ? {}
          : { sourceRoot: parsed.sourceCheckout }),
      }),
      repositoryId: source.repositoryId,
    };
  } catch (error) {
    warnings.push({
      file: '.passport.json',
      line: 1,
      token: source.repositoryId,
      reason: 'paired-source-unchecked',
      hint: `The source files tasks cite were not checked: ${error instanceof Error ? error.message : String(error)}`,
      repairable: false,
    });
    return null;
  }
}

export async function inspectBacklogContract(
  input: BacklogContractInput,
): Promise<BacklogContractReport> {
  const parsed = await resolveBacklogContractSettings(input);
  const participantIdentity: ParticipantIdentityAudit = {
    policy: parsed.participantPolicy ?? null,
    since: parsed.participantIdentitySince ?? null,
    sessionNameSince: parsed.participantSessionNameSince ?? null,
    modelRequiredSince: parsed.participantModelRequiredSince ?? null,
    projectSince: parsed.participantProjectSince ?? null,
    entries: 0,
    complete: 0,
    incomplete: 0,
    unknown: 0,
    issues: [],
  };
  const root = path.resolve(parsed.root);
  const resolvedBacklog = await resolveBacklogRoots(root, parsed.backlogRoots);
  const backlogRoots = resolvedBacklog.roots;
  const documentationRoots = (
    await resolveDocumentationRoots(root, parsed.documentationRoots)
  ).roots;
  const rawArtifacts = await readRegisteredRawArtifacts({
    root,
    registryFile: parsed.rawArtifactRegistry,
    documentationRoots,
    backlogRoots,
  });
  const tasks = await readTasks(root, backlogRoots);
  const documents = await readDocumentNames(root, [
    ...documentationRoots,
    ...backlogRoots,
  ]);
  const leftovers = await unknownBacklogFolders(root, backlogRoots);
  const scan = await scanBacklogDocuments({
    root,
    settings: parsed,
    backlogRoots,
    documentationRoots,
    tasks,
    documents,
    rawArtifacts: rawArtifacts.files,
    findings: [...leftovers.findings, ...inspectTaskNames({ backlogRoots, tasks })],
    participantIdentity,
  });
  const { findings, unsettleable, authorless, unexamined } = scan;
  const undeclared = await inspectUndeclaredVocabulary({
    root,
    settings: parsed,
    taskTexts: scan.taskTexts,
  });
  if (undeclared.finding !== null) findings.push(undeclared.finding);
  if (undeclared.repair !== null) {
    scan.repairs.set(undeclared.repair.file, undeclared.repair.contents);
    scan.repairOriginals.set(undeclared.repair.file, undeclared.repair.original);
  }
  const vocabulary = declaredVocabulary(parsed.vocabulary);
  const sourceWarnings: BacklogFinding[] = [];
  if (parsed.taskEvidenceSince !== undefined && vocabulary !== null) {
    const pairedSource =
      parsed.sourceRepository === undefined
        ? undefined
        : { documentationRoot: parsed.sourceRepository.documentationRoot };
    const sourceCheckout = await pairedSourceCheckout(root, parsed, sourceWarnings);
    for (const [taskFile, taskText] of scan.taskTexts) {
      const participants = participantsOf(frontmatterOf(taskText));
      if (!owesTaskRule(taskText, { since: parsed.taskEvidenceSince, participants }))
        continue;
      const items = parseTaskBody(taskText, vocabulary).items;
      /*
       * A closed record cannot follow the tree it cites: a file renamed or removed after
       * `completed` would leave it red forever with nothing anyone may edit. Its paths were
       * judged when it closed (`stamp`, `inspectDocumentBody`); here they are named, not counted.
       */
      const paths = await inspectEvidencePaths({
        root,
        file: taskFile,
        items,
        backlogRoots,
        documentationRoots,
        taskNames: new Set(tasks.keys()),
        ...(pairedSource === undefined ? {} : { pairedSource }),
        ...(sourceCheckout === null ? {} : { sourceCheckout }),
        vocabulary,
      });
      (isArchivedBacklogFile(taskFile, backlogRoots) ? unsettleable : findings).push(
        ...paths,
      );
      findings.push(
        ...inspectTransferTargets({
          file: taskFile,
          items,
          taskTexts: scan.taskTexts,
          registeredKeys: parsed.registeredKeys,
          vocabulary,
        }),
      );
    }
  }
  const warnings = [
    ...sourceWarnings,
    ...inspectDuplicateTasks({ taskTexts: scan.taskTexts, backlogRoots }),
    ...(parsed.taskEvidenceSince === undefined || vocabulary === null
      ? []
      : await inspectEditedAfterCompleted({
          root,
          taskTexts: scan.taskTexts,
          backlogRoots,
          since: parsed.taskEvidenceSince,
          dirtyFiles: await dirtyWorkingTreeFiles(root),
          vocabulary,
        })),
  ];
  findings.push(
    ...inspectInProgressWip({
      taskTexts: scan.taskTexts,
      relationDocuments: scan.relationDocuments,
      backlogRoots,
      maxPerAddress: parsed.maxInProgressPerAddress,
      ...(parsed.repositoryKey === undefined
        ? {}
        : { repositoryKey: parsed.repositoryKey }),
    }),
  );
  findings.push(
    ...inspectOutboxPrivateReferences({
      outboxTexts: scan.outboxTexts,
      documentationRoots,
      settings: parsed,
    }),
  );
  /*
   * What is left after conversion, and only that: a line yielding fewer than a
   * harness and a model cannot be split without inventing the missing half.
   * Counted and named, never failed — a red that can only burn forever teaches
   * ignoring the next real one.
   */
  const proseSigned = [...scan.executors.values()]
    .flatMap((written) => written.split(';').map((part) => part.trim()))
    .filter((written) => written !== '' && splitExecutorProse(written) === null).length;
  const taskRelations = inspectRelationGraph({
    relationDocuments: scan.relationDocuments,
    externalDocuments: [
      ...(parsed.relationDocuments ?? []),
      ...(await linkedFiles({
        root: parsed.root,
        relationDocuments: scan.relationDocuments,
        externalDocuments: parsed.relationDocuments ?? [],
        repositoryKey: parsed.repositoryKey ?? 'local',
      })),
    ],
    repositoryKey: parsed.repositoryKey ?? 'local',
    ...(parsed.sourceRepository === undefined
      ? {}
      : { sourceRepositoryId: parsed.sourceRepository.repositoryId }),
    completeRepositories: parsed.completeRelationRepositories ?? [],
    backlogRoots,
    findings,
    unsettleable,
  });
  const rawFindings = [...findings, ...unsettleable];
  const ownerAcceptedHistory = await acceptHistoricalFindings({
    root: parsed.root,
    tasks: scan.taskTexts,
    decisions: parsed.ownerAcceptedHistory ?? [],
    findings,
    unsettleable,
  });
  for (const { finding } of ownerAcceptedHistory)
    if (!authorless.includes(finding.file)) authorless.push(finding.file);
  return {
    relationDocuments: scan.relationDocuments,
    taskRelations,
    participantIdentity: {
      ...participantIdentity,
      issues: participantIdentity.issues.sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.entry - b.entry ||
          a.field.localeCompare(b.field),
      ),
    },
    findings,
    warnings,
    rawFindings,
    ownerAcceptedHistory,
    unsettleable,
    repairs: scan.repairs,
    repairOriginals: scan.repairOriginals,
    tasks,
    appliedRequirements: [
      ...(parsed.requiredFields ?? []),
      ...(parsed.requiredSections ?? []).map(({ section, ...requirement }) => ({
        ...requirement,
        field: `section ${section}`,
      })),
    ].map((requirement) => ({
      field: requirement.field,
      since: requirement.since,
      basis: requirement.basis ?? 'created',
      ...(requirement.reason === undefined ? {} : { reason: requirement.reason }),
    })),
    unexaminedProseInClosedRecords: unexamined.prose,
    unexaminedProseStillMoving: unexamined.moving,
    unexaminedProseAlreadyRotted: unexamined.rotted,
    unexaminedProseDead: unexamined.dead,
    unexaminedProsePatterns: unexamined.patterns,
    outsideFindings:
      unsettleable.length +
      warnings.length +
      ownerAcceptedHistory.length +
      unexamined.prose,
    externalRelations: taskRelations.unresolved.length,
    authorlessJournals: authorless.length,
    authoredRequirementDeclared: (parsed.requiredParticipantRoles ?? []).some(
      (requirement) => requirement.roles.includes('authored'),
    ),
    proseExecutors: proseSigned,
    repositoryKeyDeclared: parsed.repositoryKey !== undefined,
    backlogRootExpansions: resolvedBacklog.expansions,
    unknownStageFolders: new Set([
      ...leftovers.folders,
      ...findings
        .filter(
          (finding) =>
            finding.reason === 'unknown-stage-folder' &&
            !leftovers.folders.includes(finding.file),
        )
        .map((finding) => path.dirname(finding.file)),
    ]).size,
    rawArtifactRegistryRootsIgnored: rawArtifacts.ignoredRoots.length,
    pairedRepos: parsed.pairedRepos ?? [],
    checkerOrigin: checkerOrigin(root),
  };
}
