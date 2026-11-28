import path from 'node:path';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { BACKLOG_STAGES, type BacklogStage } from './backlog-reference.ts';

type BacklogFileLocation =
  | { kind: 'task'; stage: BacklogStage }
  | { kind: 'invalid-task'; root: string }
  | { kind: 'invalid-outbox'; root: string }
  | { kind: 'document' }
  | { kind: 'outside' };

/** Task identity comes from one immediate canonical stage, never from a header status. */
export function backlogFileLocation(
  file: string,
  backlogRoots: readonly string[],
): BacklogFileLocation {
  for (const root of [...backlogRoots].sort(
    (left, right) => right.length - left.length,
  )) {
    const relative = path.relative(root, file);
    if (
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      continue;
    const segments = relative.split(path.sep);
    if (segments[0] === 'outbox') return { kind: 'invalid-outbox', root };
    if (!file.endsWith('.md') || path.basename(file) === 'README.md')
      return { kind: 'document' };
    const stage = BACKLOG_STAGES.find((candidate) => candidate === segments[0]);
    return stage !== undefined && segments.length === 2
      ? { kind: 'task', stage }
      : { kind: 'invalid-task', root };
  }
  return { kind: 'outside' };
}

/**
 * Locates any Markdown file inside `<root>/outbox/<recipient>/...`, distinguishing a
 * canonical three-segment task draft (`outbox/<recipient>/<slug>.md`, excluding README and
 * hidden names) from auxiliary files (`README.md`, nested notes) that still belong to the
 * recipient folder and remain subject to public-outbox privacy checks.
 */
export function outboxDraftLocation(
  file: string,
  roots: readonly string[],
): { recipient: string; isTaskDraft: boolean } | null {
  for (const root of roots) {
    const relative = path.relative(root, file);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      continue;
    const segments = relative.split(path.sep);
    if (segments.length < 3 || segments[0] !== 'outbox') continue;
    const recipient = segments[1];
    if (!recipient || recipient.startsWith('.')) continue;
    const basename = segments.at(-1) ?? '';
    const isTaskDraft =
      segments.length === 3 &&
      !basename.startsWith('.') &&
      basename.endsWith('.md') &&
      basename.length > 3 &&
      basename.toLowerCase() !== 'readme.md';
    return { recipient, isTaskDraft };
  }
  return null;
}

/** A link or special file is not read through: following it would check bytes this tree does not hold. */
export function unreadableMarkdownFinding(file: string): BacklogFinding {
  return {
    file,
    line: 1,
    token: path.basename(file),
    reason: 'not-a-regular-file',
    hint: 'This .md entry is a symbolic link or a special file, so no rule has read it. Replace it with the regular file it stands for, or remove it.',
    repairable: false,
  };
}

/** A misplaced file stays refused and cannot be repaired as an unrestricted document. */
export function unknownStageFolderFinding(file: string, root: string): BacklogFinding {
  return {
    file,
    line: 1,
    token: path.relative(root, path.dirname(file)) || '.',
    reason: 'unknown-stage-folder',
    hint: `A task belongs directly in ${root}/{${BACKLOG_STAGES.join(',')}}. Move this file to its stage and express the kind of work in category; outbox parcels and README.md are documents, not tasks. --write does not move or rewrite a misplaced task.`,
    repairable: false,
  };
}
