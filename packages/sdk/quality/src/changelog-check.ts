import path from 'node:path';
import { ChangelogReadError } from '../../release/src/changelog/changelog-error.ts';
import {
  CHANGELOG_MAX_BYTES,
  readChangelogSections,
} from '../../release/src/release/changelog.ts';
import { readBoundedRegularFileOrNull } from '../../src/bounded-file.ts';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { changelogSummaryLane } from './cli-lanes.ts';
/** One refusal of a changelog the release engine would refuse, where it is. */
export interface ChangelogFinding {
  file: string;
  line: number;
  message: string;
}

/**
 * The changelog of the repository and of every workspace package it declares, read the way the
 * release engine reads it.
 *
 * The engine refuses a release whose changelog it cannot read (a duplicated version, a
 * `release-tasks` block outside a heading, a malformed task list), and it does so at the release,
 * after the gates were green: the same parser run by the check names the line while it is still
 * an edit. What a project adds to the contract (calendar versions, client notes) stays in the
 * project; this reads only what the engine itself requires.
 *
 * The summary paragraph is part of that requirement: the product release unit the project's
 * declaration names says whether its notes must open with one (`summaryPolicy`), and the deploy
 * refuses a release without it (`changelog-summary-check.ts`, loaded when a changelog parsed, so
 * the command line stays clear of the release engine); a project without one is judged by the parser
 * alone.
 */
export async function checkChangelogs(
  root: string,
  summary: (root: string) => Promise<ChangelogFinding[]> = async (root) =>
    (await changelogSummaryLane()).releaseSummaryFindings(root),
): Promise<{ files: number; findings: ChangelogFinding[] }> {
  const directories = [
    root,
    ...(await workspaceManifestFiles(root)).map((file) => path.dirname(file)),
  ];
  const findings: ChangelogFinding[] = [];
  let files = 0;
  for (const directory of directories) {
    const changelog = path.join(directory, 'CHANGELOG.md');
    const markdown = await readBoundedRegularFileOrNull(changelog, CHANGELOG_MAX_BYTES);
    if (markdown === null) continue;
    files += 1;
    const file = path.relative(root, changelog).replaceAll('\\', '/');
    try {
      readChangelogSections(markdown);
    } catch (error) {
      if (!(error instanceof ChangelogReadError)) throw error;
      for (const issue of error.issues)
        findings.push({
          file,
          line: issue.line,
          message: `${issue.reason}${issue.version ? ` (${issue.version})` : ''}: ${issue.message}`,
        });
    }
  }
  if (findings.length === 0) findings.push(...(await summary(root)));
  return { files, findings };
}
