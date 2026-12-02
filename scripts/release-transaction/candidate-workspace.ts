import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { withGateUmask } from '../gate-umask.ts';
import type { TransactionContext } from './context.ts';
import { reclaimFinishedScratch } from './scratch-reclaim.ts';
import { verifyCandidateWorkspace } from './workspace-integrity.ts';
import {
  assertWorkspaceMaintenanceIdle,
  disableWorkspaceMaintenance,
  WORKSPACE_GIT_CONFIG,
} from './workspace-maintenance.ts';

/**
 * Prove the gate workspace is still the sealed candidate and nothing else: a real
 * Git directory of its own, HEAD at the sealed commit, no byte changed, no
 * replacement ref, graft, shallow file or alternate object store. The gate account
 * owns the directory, so the commands run as that account.
 */
export async function assertCandidateWorkspace(
  tx: TransactionContext,
  workspace: string,
): Promise<void> {
  await verifyCandidateWorkspace({
    workspace,
    candidateSha: tx.profile.candidateSha,
    command: tx.shell.gateUser,
  });
}

/**
 * The workspace the gates run in: this transaction's own clone at the sealed
 * candidate, owned by the gate account.
 *
 * An existing workspace at the candidate is reused when it still verifies, which
 * is what lets a resumed transaction skip the clone. A clone that exists and
 * points elsewhere refuses; one that does not verify is rebuilt. A fresh clone is
 * verified straight away, before any gate code has run in it, so a workspace the
 * verifier would refuse costs the clone and not the gates.
 */
export async function ensureCandidateWorktree(tx: TransactionContext): Promise<string> {
  return await withGateUmask(async () => {
    const { profile, shell } = tx;
    const reclaimed = await reclaimFinishedScratch(profile);
    if (reclaimed.length > 0) {
      console.log(
        `→ reclaimed ${reclaimed.length} scratch director(ies) from finished transactions: ${reclaimed
          .map((target) => path.relative(profile.stateRoot, target))
          .join(', ')}`,
      );
    }
    const workspace = path.join(tx.root, 'workspace');
    const gateHome = path.join(tx.root, 'gate-home');
    await mkdir(gateHome, { recursive: true });
    await shell.handToGateUser(gateHome);
    await shell.gateUser(
      ['git', 'config', '--global', '--replace-all', 'safe.directory', workspace],
      gateHome,
    );
    // Local transport opens .git directly when the root controller clones this gate-user tree.
    await shell.gateUser(
      [
        'git',
        'config',
        '--global',
        '--add',
        'safe.directory',
        path.join(workspace, '.git'),
      ],
      gateHome,
    );
    /*
     * git answers a missing workspace and an unreadable one with the same refusal, and either
     * way no answer means there is nothing of this transaction's to protect: the clone below
     * replaces whatever directory is there. An answer is a workspace that exists, and it is
     * reused only when it is the sealed candidate and still verifies; a workspace that holds
     * another commit, or this one with its bytes changed, is kept as it is and the
     * transaction refuses, because rebuilding it would erase what changed it.
     */
    // tolerates: no answer means no workspace of this transaction's to protect, as the comment above states; the clone below replaces the directory.
    const head = await shell
      .gateUser(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], workspace)
      .catch((error: unknown) => {
        if (tx.environment.signal?.aborted) throw error;
        return null;
      });
    if (head === profile.candidateSha) {
      const refusal = await assertCandidateWorkspace(tx, workspace).then(
        () => null,
        (cause: unknown) => cause,
      );
      if (refusal === null) {
        await disableWorkspaceMaintenance(shell, workspace);
        return workspace;
      }
      throw new Error(
        `Transaction workspace no longer verifies as the sealed candidate: ${refusal instanceof Error ? refusal.message : String(refusal)}`,
        { cause: refusal },
      );
    }
    if (head !== null)
      throw new Error('Transaction workspace points to another candidate');
    // tolerates: the workspace is no registered worktree on a first run; the `rm` below removes the directory either way.
    await shell
      .root(['git', 'worktree', 'remove', '--force', workspace], profile.repositoryRoot)
      .catch((error: unknown) => {
        if (tx.environment.signal?.aborted) throw error;
        return null;
      });
    await rm(workspace, { recursive: true, force: true });
    await shell.root(
      [
        'git',
        'clone',
        ...WORKSPACE_GIT_CONFIG.flatMap((setting) => ['--config', setting]),
        '--local',
        '--no-hardlinks',
        '--no-checkout',
        profile.repositoryRoot,
        workspace,
      ],
      profile.repositoryRoot,
    );
    await assertWorkspaceMaintenanceIdle(workspace);
    await shell.handToGateUser(workspace);
    await shell.gateUser(
      ['git', 'checkout', '--detach', profile.candidateSha],
      workspace,
    );
    await assertCandidateWorkspace(tx, workspace);
    return workspace;
  });
}

/**
 * Make the repository's release tag visible inside the gate workspace and check it
 * names the same objects the transaction created.
 *
 * The fetch carries one explicit ref and no other, so it cannot add a replacement
 * ref, a graft, a shallow file or an alternate store, and it leaves the working
 * tree alone. The exact workspace is verified before its clone-local maintenance
 * policy is changed, including when a transaction resumes after its gates.
 */
export async function syncAnnotatedTagToWorkspace(
  tx: TransactionContext,
  workspace: string,
  tagObject: string,
): Promise<void> {
  const { profile, shell } = tx;
  const tagRef = `refs/tags/v${profile.version}`;
  await assertCandidateWorkspace(tx, workspace);
  await disableWorkspaceMaintenance(shell, workspace);
  await shell.root(
    [
      'git',
      '-c',
      `safe.directory=${workspace}`,
      'fetch',
      '--no-auto-maintenance',
      '--no-tags',
      '--force',
      profile.repositoryRoot,
      `+${tagRef}:${tagRef}`,
    ],
    workspace,
  );
  await assertWorkspaceMaintenanceIdle(workspace);
  await shell.handToGateUser(path.join(workspace, '.git'));
  const observedTag = await shell.gateUser(
    ['git', 'rev-parse', '--verify', tagRef],
    workspace,
  );
  const peeled = await shell.gateUser(['git', 'rev-parse', `${tagRef}^{}`], workspace);
  if (observedTag !== tagObject || peeled !== profile.candidateSha) {
    throw new Error('Transaction workspace tag disagrees with sealed owner tag');
  }
}
