import path from 'node:path';
import { readDirentsOrNull } from '../../src/fs-presence.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { markdownTree } from './backlog-files.ts';
import { BACKLOG_STAGES } from './backlog-reference.ts';

const STAGES = new Set<string>(BACKLOG_STAGES);

/** Whether a folder holds anything the per-file findings already name. */
async function holdsTaskEntries(folder: string): Promise<boolean> {
  const tree = await markdownTree(folder);
  return (
    tree.unreadable.length > 0 ||
    tree.files.some((file) => path.basename(file) !== 'README.md')
  );
}

/**
 * Folders a backlog root may not hold that no task finding names: an empty leftover, a folder
 * of README files or other bytes. A backlog root holds its five canonical stages only, and a
 * stage holds tasks only; the topmost such folder is named once, and a folder that does hold
 * files is named through its per-file finding.
 *
 * The retired `<backlogRoot>/outbox/` is judged by what it holds: each Markdown file in it is
 * refused as `outbox-canonical-path` by the per-file lane, and an outbox with no Markdown in it
 * is passed over. Git keeps no empty folder, so a local checkout and its clean clone would
 * otherwise disagree about the same commit, and the hint about moving drafts would describe
 * drafts that are not there.
 */
export async function unknownBacklogFolders(
  root: string,
  backlogRoots: readonly string[],
): Promise<{ folders: string[]; findings: BacklogFinding[] }> {
  const folders: string[] = [];
  const findings: BacklogFinding[] = [];
  const visit = async (backlogRoot: string, directory: string, top: boolean) => {
    const entries = await readDirentsOrNull(path.join(root, directory));
    if (entries === null) return;
    for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
      const child = path.join(directory, entry.name);
      if (top && entry.name === 'outbox') continue;
      if (top && STAGES.has(entry.name)) {
        await visit(backlogRoot, child, false);
        continue;
      }
      if (await holdsTaskEntries(path.join(root, child))) continue;
      folders.push(child);
      findings.push({
        file: child,
        line: 1,
        token: path.relative(backlogRoot, child),
        reason: 'unknown-stage-folder',
        hint: `${backlogRoot} holds only ${BACKLOG_STAGES.join(', ')}, and a stage holds only tasks; this folder holds no task, so it is a leftover nothing reads. Remove it.`,
        repairable: false,
      });
    }
  };
  for (const backlogRoot of backlogRoots) await visit(backlogRoot, backlogRoot, true);
  return { folders: folders.sort(), findings };
}
