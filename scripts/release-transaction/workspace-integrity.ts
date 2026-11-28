import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export type WorkspaceCommand = (argv: string[], cwd: string) => Promise<string>;

async function absent(file: string): Promise<boolean> {
  return await lstat(file).then(
    () => false,
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'ENOENT',
  );
}

export async function verifyCandidateWorkspace(input: {
  workspace: string;
  candidateSha: string;
  command: WorkspaceCommand;
}): Promise<void> {
  const gitDirectory = path.join(input.workspace, '.git');
  const metadata = await lstat(gitDirectory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('Candidate workspace must own a real Git directory');
  }
  const [resolvedGit, reportedGit, reportedCommon, head, status, replacements] =
    await Promise.all([
      realpath(gitDirectory),
      input.command(['git', 'rev-parse', '--absolute-git-dir'], input.workspace),
      input.command(['git', 'rev-parse', '--git-common-dir'], input.workspace),
      input.command(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], input.workspace),
      input.command(
        ['git', 'status', '--porcelain=v1', '--untracked-files=all'],
        input.workspace,
      ),
      input.command(
        ['git', 'for-each-ref', '--format=%(refname)', 'refs/replace'],
        input.workspace,
      ),
    ]);
  const resolvedReportedGit = await realpath(path.resolve(input.workspace, reportedGit));
  const resolvedCommon = await realpath(path.resolve(input.workspace, reportedCommon));
  if (resolvedReportedGit !== resolvedGit || resolvedCommon !== resolvedGit) {
    throw new Error('Candidate workspace shares or redirects its Git object store');
  }
  if (head !== input.candidateSha) throw new Error('Candidate workspace HEAD changed');
  if (status !== '')
    throw new Error('Candidate workspace tracked or untracked bytes changed');
  if (replacements !== '')
    throw new Error('Candidate workspace contains replacement refs');
  for (const forbidden of [
    path.join(gitDirectory, 'objects', 'info', 'alternates'),
    path.join(gitDirectory, 'info', 'grafts'),
    path.join(gitDirectory, 'shallow'),
  ]) {
    if (!(await absent(forbidden))) {
      throw new Error(
        `Candidate workspace contains forbidden Git indirection: ${forbidden}`,
      );
    }
  }
}
