import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { publishDocument, withDocumentLock } from '../document-lock.ts';
import { documentVocabulary } from '../document-vocabulary.ts';
import { EVIDENCE_MANIFEST, evidenceFiles } from '../evidence/schema.ts';
import {
  type EvidenceFinding,
  formatEvidenceFinding,
  inspectEvidenceFiles,
} from '../evidence-files.ts';
import { evidenceOfTask, unprovenClaims, vocabularyOf } from '../evidence-of-task.ts';
import { completeDraft } from './draft.ts';
import { storeLastRound, takeBack } from './media.ts';
import { evidenceSection } from './section.ts';
import { formatLikeRepository } from './tools.ts';

function refuse(problems: readonly EvidenceFinding[]): never {
  throw new Error(
    `evidence-not-in-form:\n${problems
      .map((problem) => `- ${formatEvidenceFinding(problem)}`)
      .join('\n')}`,
  );
}

/** The whole text at once or none of it: a build that is stopped leaves the draft or the finished manifest. */
async function putInPlace(file: string, text: string): Promise<void> {
  const before = await stat(file);
  await withDocumentLock(file, (lock) =>
    publishDocument(file, before, async (staged) => {
      await writeFileExactMode(staged, text, { mode: before.mode & 0o777, flag: 'wx' });
      await lock.assertHeld();
    }),
  );
}

/** What a build made of a draft. */
export interface BuiltEvidence {
  readonly folder: string;
  readonly manifest: string;
  readonly round: string;
  /** What became of each file that was changed or could not be. */
  readonly notes: string[];
  /** The `## Evidence` section for the text of the task. */
  readonly section: string;
}

/**
 * Bring the evidence of a task from the draft of its author to the contract: ids, the path of the task and the commit
 * are filled in, the shots of the last round are stored in the form a repository keeps, and every file is checked. A
 * refusal leaves the folder as it was.
 */
export async function buildTaskEvidence(
  file: string,
  options: { readonly keepStills?: boolean; readonly now?: number } = {},
): Promise<BuiltEvidence> {
  const of = await evidenceOfTask(file);
  if (of === null)
    throw new Error(
      `evidence-not-a-task: ${file} is not a task in <docs>/backlog/<stage>/<task>.md`,
    );
  if (!(await lstatOrNull(path.join(of.root, of.task)))?.isFile())
    throw new Error(`evidence-task-missing: ${of.task} does not exist`);
  const manifestFile = path.join(of.folder, EVIDENCE_MANIFEST);
  if (!(await lstatOrNull(manifestFile))?.isFile())
    throw new Error(
      `evidence-draft-missing: write ${path.relative(of.root, manifestFile)} first, beside the shots`,
    );
  const draft = await readFile(manifestFile, 'utf8');
  const manifest = await completeDraft(parseJsonOrNull(draft), {
    task: of.task,
    root: of.root,
    now: options.now ?? Date.now(),
  });
  const unproven = await unprovenClaims(of, manifest);
  if (unproven.length > 0) refuse(unproven);

  const changes = await storeLastRound(manifest, of.folder, {
    keepStills: options.keepStills ?? false,
  });
  let replaced = false;
  try {
    const findings = await inspectEvidenceFiles(of.root, of.folder, manifest);
    if (findings.length > 0) refuse(findings);
    await putInPlace(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    replaced = true;
    await formatLikeRepository(manifestFile, of.root);
  } catch (error) {
    if (replaced) await putInPlace(manifestFile, draft);
    await takeBack(of.folder, changes);
    throw error;
  }
  const kept = new Set(
    manifest.rounds.flatMap(({ items }) => items.flatMap(evidenceFiles)),
  );
  for (const replaced of changes.replaced)
    if (!kept.has(replaced)) await rm(path.join(of.folder, replaced), { force: true });
  const beside = path
    .relative(path.dirname(path.join(of.root, of.task)), of.folder)
    .split(path.sep)
    .join('/');
  return {
    folder: of.folder,
    manifest: manifestFile,
    round: manifest.rounds.at(-1)?.id ?? '',
    notes: changes.notes,
    section: evidenceSection(
      manifest,
      beside,
      (await vocabularyOf(of.root)) ?? documentVocabulary('en'),
    ),
  };
}
