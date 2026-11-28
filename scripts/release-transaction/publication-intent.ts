import {
  commandText,
  requireExitZero,
  runFiniteCommand,
  UtcInstantSchema,
} from 'stitchdevkit';
import {
  ReleaseWorkItemReferenceSchema,
  sealReleaseIntentDeclaration,
} from 'stitchdevkit/release';
import { z } from 'zod';

/** The longest purpose a release intent declaration carries. */
const PURPOSE_MAX = 4_096;

/**
 * The git notes ref that carries a candidate's work items. A note belongs to the commit, so both
 * seals of one release read the same list; it stays in the checkout that released, because the
 * items name a backlog this repository does not publish.
 */
export const WORK_ITEMS_NOTES_REF = 'refs/notes/devkit/work-items';

export const ReleaseWorkItemsNoteSchema = z.array(ReleaseWorkItemReferenceSchema).max(64);

/** The work items noted on the candidate, or `null` when it carries no note. */
export async function readCandidatePrivateNote(input: {
  repositoryRoot: string;
  candidateSha: string;
  ref: string;
}): Promise<unknown | null> {
  const git = async (args: string[]) => {
    const outcome = await runFiniteCommand({
      argv: ['git', 'notes', `--ref=${input.ref}`, ...args],
      cwd: input.repositoryRoot,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    requireExitZero(outcome, `git notes ${args.join(' ')}`);
    return commandText(outcome, 'stdout', { trim: true });
  };
  /* `list` names every noted commit and answers an absent ref with nothing, so absence is read, not inferred from a refusal. */
  const noted = (await git(['list']))
    .split('\n')
    .some((line) => line.split(' ')[1] === input.candidateSha);
  if (!noted) return null;
  return JSON.parse(await git(['show', input.candidateSha]));
}

/**
 * What a suite release declares it is for: the message of the commit it releases, which the
 * operator wrote for it (`--gates-only --message`), dated when that commit was made. Both seals of
 * one release read the same commit, so every transition of the run carries the same declaration.
 * The work items behind a suite release live in a backlog this repository does not hold: the
 * operator declares them as a note on the candidate (`--work-items`); an empty note declares that
 * the release carries none, and without a note they are `not-provided` rather than guessed from
 * closed tasks.
 */
export async function candidateReleaseIntent(input: {
  repositoryRoot: string;
  candidateSha: string;
}): Promise<ReturnType<typeof sealReleaseIntentDeclaration>> {
  const outcome = await runFiniteCommand({
    argv: ['git', 'show', '--no-patch', '--format=%cI%n%B', input.candidateSha],
    cwd: input.repositoryRoot,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 30_000,
  });
  requireExitZero(outcome, `git show ${input.candidateSha}`);
  const [committedAt = '', ...message] = commandText(outcome, 'stdout', {
    trim: true,
  }).split('\n');
  const purpose = message.join('\n').trim();
  const noted = await readCandidatePrivateNote({ ...input, ref: WORK_ITEMS_NOTES_REF });
  const workItems = noted === null ? null : ReleaseWorkItemsNoteSchema.parse(noted);
  return sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose:
      purpose === ''
        ? { status: 'not-provided' }
        : { status: 'declared', text: purpose.slice(0, PURPOSE_MAX) },
    workItems:
      workItems === null
        ? { status: 'not-provided' }
        : workItems.length === 0
          ? { status: 'none' }
          : { status: 'declared', items: workItems },
    provenance: {
      kind: 'human-authored',
      declaredAt: UtcInstantSchema.parse(new Date(committedAt).toISOString()),
    },
    workItemTransitions: { status: 'unknown', reason: 'not-declared' },
  });
}
