import { stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { inspectTaskStatement } from './backlog-task-statement.ts';
import { withOrderedHeader } from './document-header-order.ts';
import { numberFor } from './document-id.ts';
import { DOCUMENT_ID_FIELD } from './document-id-schema.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { withParticipantRow } from './document-participants.ts';
import { documentPassportAt } from './document-passport.ts';
import { documentStamp, headerOrderOf, stampFrontmatter } from './document-stamp.ts';
import { ownerNames, resolveDocumentStampZone } from './document-stamp-zone.ts';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  writtenLabel,
} from './document-vocabulary.ts';
import type { RequiredSection } from './passport-rules-schema.ts';
import { inspectDocumentBody } from './task-body-document.ts';
import { readTaskCard } from './task-card.ts';
import {
  makeStage,
  refusal,
  type TaskChanged,
  type TaskWriter,
  vocabularyOf,
} from './task-move.ts';
import { inspectOwnerWitness } from './task-owner-witness.ts';
import { newTaskSections } from './task-sections.ts';
import { withHeaderField } from './task-text.ts';

export interface NewTask {
  /** The backlog the task goes to: a directory that holds stages, or `outbox/<recipient>`, which holds the drafts themselves. */
  readonly backlog: string;
  /** Words of the file name after its date. */
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly priority: string;
  readonly requestedBy: string | undefined;
  /** The text under the title; without it the sections stand empty. */
  readonly text: string | undefined;
}

function newTaskSource(
  task: NewTask,
  vocabulary: DocumentVocabulary,
  order: readonly string[],
  required: readonly RequiredSection[] | undefined,
  id: string | null,
) {
  let source = '---\n---\n';
  for (const [field, value] of [
    ['title', task.title],
    ['description', task.description],
    ['status', 'inbox'],
    ['requested-by', task.requestedBy ?? null],
    ['category', task.category],
    ['priority', task.priority],
    [DOCUMENT_ID_FIELD, id],
  ] as const)
    source = withHeaderField(source, field, value, order);
  const text =
    task.text?.trim() ??
    newTaskSections(required)
      .map((section) => `## ${writtenLabel(vocabulary, section)}`)
      .join('\n\n');
  return `${source}\n${text.startsWith('# ') ? '' : `# ${task.title}\n\n`}${text}\n`;
}

/** Writes a new task into `inbox`, dated and signed; a refused one leaves no file. */
export async function createTask(
  task: NewTask,
  writer: TaskWriter,
): Promise<TaskChanged> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(task.slug))
    throw new Error(
      `task-name-invalid: ${task.slug}; use small latin letters, digits and hyphens`,
    );
  const folder =
    path.basename(path.dirname(task.backlog)) === 'outbox'
      ? task.backlog
      : path.join(task.backlog, 'inbox');
  const governing = await documentPassportAt(folder);
  if (governing === null)
    throw new Error(`task-passport-required: no .passport.json above ${task.backlog}`);
  const root = governing.directory;
  const order = headerOrderOf(governing);
  const zone = await resolveDocumentStampZone({
    file: path.join(folder, `${task.slug}.md`),
    governing,
    environment: writer.environment,
  });
  const now = writer.now ?? new Date();
  const at = documentStamp(now, zone.zone);
  const day = at.slice(0, 10);
  const name = /^\d{4}-\d{2}-\d{2}-/.test(task.slug)
    ? `${task.slug}.md`
    : `${day}-${task.slug}.md`;
  const file = path.join(folder, name);
  await makeStage(path.dirname(file));
  return withDocumentLock(file, async (lock) => {
    if ((await lstatOrNull(file)) !== null)
      throw new Error(`task-exists: ${path.relative(root, file)} is already there`);
    const vocabulary = vocabularyOf(
      declaredVocabulary(governing.passport.rules?.vocabulary),
    );
    const signed = await withParticipantRow(
      {
        real: file,
        source: newTaskSource(
          task,
          vocabulary,
          order,
          governing.passport.rules?.requiredSections,
          await numberFor(root, path.relative(root, file)),
        ),
      },
      { ...writer, now, stage: 'inbox', fields: { role: 'authored', ...writer.signer } },
    );
    const dated = stampFrontmatter({
      source: signed.source,
      fields: ['created', 'updated'],
      stamp: at,
      fieldOrder: order,
    });
    const source = withOrderedHeader(dated) ?? dated;
    const relative = path.relative(root, file);
    const card = readTaskCard({ file: relative, text: source, vocabulary });
    const unread = [
      card.categoryError,
      card.priorityError,
      ...card.errors.map(({ message }) => message),
    ];
    const said = unread.filter((message) => message !== null);
    if (said.length > 0) throw new Error(`task-header-invalid: ${said.join('; ')}`);
    const findings = [
      ...inspectTaskStatement(relative, source),
      ...inspectOwnerWitness(
        relative,
        source,
        vocabulary,
        await ownerNames(writer.environment),
      ),
      ...(await inspectDocumentBody({ root, file: relative, markdown: source })),
    ];
    if (findings.length > 0)
      throw new Error(refusal(findings, `task-not-created: ${name}`));
    await publishDocument(file, await stat(path.dirname(file)), async (staged) => {
      await writeFileExactMode(staged, source, { mode: 0o644, flag: 'wx' });
      await lock.assertHeld();
    });
    return {
      file,
      from: 'inbox',
      stage: 'inbox',
      title: card.title,
      at,
      dropped: [],
      ticked: [],
      numbers: null,
    };
  });
}
