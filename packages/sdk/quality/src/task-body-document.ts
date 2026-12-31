import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import {
  frontmatterOf,
  isArchivedBacklogFile,
  readTasks,
} from './backlog-contract-corpus.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { resolveBacklogContractSettings } from './backlog-contract-settings.ts';
import {
  backlogFileLocation,
  unknownStageFolderFinding,
} from './backlog-file-location.ts';
import { outboxCanonicalPathFinding } from './backlog-outbox.ts';
import { documentPassportAt } from './document-passport.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import {
  undeclaredVocabularyHint,
  vocabulariesOfCorpus,
} from './document-vocabulary-declaration.ts';
import { readPassportForCatalog } from './passport.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';
import { parseTaskBody } from './task-body.ts';
import { inspectTaskBody } from './task-body-contract.ts';
import { inspectTransferTargets, owesTaskRule } from './task-body-evidence.ts';
import { inspectEvidencePaths } from './task-body-evidence-fs.ts';
import { inspectRequiredSections } from './task-sections.ts';

type DocumentBodyInput =
  | { file: string; closing?: boolean; root?: never; markdown?: never }
  | { root: string; file: string; markdown: string; closing?: never };

/**
 * What the body of one task document owes, asked of the document alone.
 *
 * The backlog check answers the same question for a whole repository, in the time a whole
 * repository takes, at the end of a run. The writer of one document needs the answer when
 * it writes, so this reads the declaration that governs the file, decides by the same
 * rules whether the task owes the form (`taskBodySince` / `taskEvidenceSince`, its `created`
 * and its journal) and whether it is a closed record, and returns the findings the check
 * would make for the body. A document that is not a task of a declared backlog, or a
 * repository that declared none of `taskBodySince`, `taskEvidenceSince` and
 * `requiredSections`, owes nothing and yields none.
 *
 * Supply `root`, `file` and `markdown` to inspect prepared text in the specified checkout.
 * Findings use paths relative to that root. A future file and its stage may be absent.
 * The checkout and its declaration are read, but the document is never written.
 *
 * With only `file`, inspect the saved document under its nearest passport.
 * `closing` tests that document as a closed record before it moves to `done/`.
 */
export async function inspectDocumentBody(
  input: DocumentBodyInput,
): Promise<BacklogFinding[]> {
  if (input.root !== undefined || input.markdown !== undefined) {
    const { root, markdown } = input;
    if (typeof root !== 'string' || root === '' || typeof markdown !== 'string')
      throw new TypeError(
        'A prospective task body requires a checkout root and Markdown',
      );
    const location = await prospectiveTaskPath(root, input.file);
    return inspectScopedDocumentBody({
      ...location,
      readMarkdown: () => markdown,
      prospective: true,
    });
  }
  const real = await realpath(path.resolve(input.file));
  const declared = await documentPassportAt(real);
  if (declared === null) return [];
  const { directory } = declared;
  return inspectScopedDocumentBody({
    directory,
    file: path.relative(directory, real),
    readMarkdown: () => readFile(real, 'utf8'),
    closing: input.closing,
  });
}

async function prospectiveTaskPath(
  root: string,
  target: string,
): Promise<{ directory: string; file: string }> {
  // Resolving a parent component can hide a preceding symbolic link before lstat sees it.
  if (target.split(path.sep).includes('..'))
    throw new Error(
      `task-body-file-path-invalid: ${target} has a parent directory component`,
    );
  const checkout = path.resolve(root);
  const file = path.relative(checkout, path.resolve(checkout, target));
  const parts = file.split(path.sep);
  if (file === '' || parts[0] === '..' || path.isAbsolute(file))
    throw new Error(`task-body-file-outside-checkout: ${target}`);

  const directory = await realpath(checkout);
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = await lstatOrNull(current);
    if (entry === null) break;
    const leaf = index === parts.length - 1;
    if (leaf ? !entry.isFile() : !entry.isDirectory())
      throw new Error(
        `task-body-file-path-invalid: ${current} must be ${leaf ? 'a regular file' : 'a directory'}`,
      );
  }
  return { directory, file };
}

async function inspectScopedDocumentBody(input: {
  directory: string;
  file: string;
  readMarkdown: () => string | Promise<string>;
  closing?: boolean;
  prospective?: boolean;
}): Promise<BacklogFinding[]> {
  const { directory, file } = input;
  const settings = await resolveBacklogContractSettings(
    { root: directory },
    readPassportForCatalog,
  );
  const { roots } = await resolveBacklogRoots(directory, settings.backlogRoots, {
    prospectiveFile: input.prospective ? file : undefined,
  });
  const location = backlogFileLocation(file, roots);
  if (location.kind === 'invalid-task')
    return [unknownStageFolderFinding(file, location.root)];
  if (location.kind === 'invalid-outbox') {
    const docRoots = (
      await resolveDocumentationRoots(directory, settings.documentationRoots)
    ).roots;
    return [outboxCanonicalPathFinding(file, location.root, docRoots)];
  }
  if (
    location.kind !== 'task' ||
    (settings.taskBodySince === undefined &&
      settings.taskEvidenceSince === undefined &&
      settings.requiredSections === undefined)
  )
    return [];
  const text = await input.readMarkdown();
  const vocabulary = declaredVocabulary(settings.vocabulary);
  if (vocabulary === null)
    return [
      {
        file: PASSPORT_FILE,
        line: 1,
        token: 'rules.vocabulary',
        reason: 'vocabulary-undeclared',
        hint: undeclaredVocabularyHint(vocabulariesOfCorpus([text]), PASSPORT_FILE),
        repairable: false,
      },
    ];
  const participants = participantsOf(frontmatterOf(text));
  const findings = [
    ...inspectRequiredSections(file, text, {
      required: settings.requiredSections,
      vocabulary,
      stage: location.stage,
    }),
    ...inspectTaskBody(file, text, {
      since: settings.taskBodySince,
      evidenceSince: settings.taskEvidenceSince,
      participants,
      closedRecord: input.closing === true || isArchivedBacklogFile(file, roots),
      vocabulary,
    }),
  ];
  if (owesTaskRule(text, { since: settings.taskEvidenceSince, participants })) {
    const items = parseTaskBody(text, vocabulary).items;
    const tasks = await readTasks(directory, roots);
    const docRoots = (
      await resolveDocumentationRoots(directory, settings.documentationRoots)
    ).roots;
    const pairedSource =
      settings.sourceRepository === undefined
        ? undefined
        : { documentationRoot: settings.sourceRepository.documentationRoot };
    findings.push(
      ...(await inspectEvidencePaths({
        root: directory,
        file,
        items,
        backlogRoots: roots,
        documentationRoots: docRoots,
        taskNames: new Set(tasks.keys()),
        ...(pairedSource === undefined ? {} : { pairedSource }),
        vocabulary,
      })),
    );
    if (items.some((item) => item.state === 'moved')) {
      const taskTexts = new Map<string, string>([[file, text]]);
      for (const backlogRoot of roots) {
        for (const [name, stages] of tasks) {
          for (const stage of stages) {
            const rel = path.join(backlogRoot, stage, name);
            if (taskTexts.has(rel)) continue;
            const candidate = await lstatOrNull(path.join(directory, rel));
            if (candidate === null || !candidate.isFile()) continue;
            taskTexts.set(rel, await readFile(path.join(directory, rel), 'utf8'));
          }
        }
      }
      findings.push(
        ...inspectTransferTargets({
          file,
          items,
          taskTexts,
          registeredKeys: settings.registeredKeys,
          vocabulary,
        }),
      );
    }
  }
  return findings;
}
