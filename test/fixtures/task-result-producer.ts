import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { TaskResultIdentitySchema } from '../../packages/sdk/quality/src/task-result-contract.ts';
import { createExactAnnotatedTag } from '../../scripts/release-transaction/annotated-tag.ts';
import {
  ensureCandidateWorktree,
  syncAnnotatedTagToWorkspace,
} from '../../scripts/release-transaction/candidate-workspace.ts';
import {
  createTransactionContext,
  loadOrCreateState,
  transition,
} from '../../scripts/release-transaction/context.ts';
import { runCanonicalRelease } from '../../scripts/release-transaction/engine.ts';
import { packAndStageOrigin } from '../../scripts/release-transaction/origin-stages.ts';
import { WORK_ITEMS_NOTES_REF } from '../../scripts/release-transaction/publication-intent.ts';
import { TASK_RESULTS_NOTES_REF } from '../../scripts/release-transaction/task-result-intent.ts';
import { writeNativeTaskResultSuite } from './native-task-result-suite.ts';
import {
  type TransactionFixture,
  transactionFixture,
} from './release-transaction-host.ts';
import { requireProcess } from './run-process.ts';
export const RESULT = TaskResultIdentitySchema.parse({
  task: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
  implementationId: '80ae9a20-0a74-4baf-984f-cec97c0aa064',
});
export async function taskResultProducerFixture(
  badDigest = false,
  declareContent = false,
) {
  const value = await transactionFixture({ publicationIdentity: true, declareContent });
  if (declareContent) {
    await requireProcess(
      [
        'git',
        'notes',
        `--ref=${WORK_ITEMS_NOTES_REF}`,
        'add',
        '--message',
        '[]',
        value.profile.candidateSha,
      ],
      value.repository,
    );
  }
  await requireProcess(
    [
      'git',
      'notes',
      `--ref=${TASK_RESULTS_NOTES_REF}`,
      'add',
      '--message',
      JSON.stringify([
        {
          result: RESULT,
          acceptedAt: new Date(Date.now() - 1000).toISOString(),
          packages: [
            {
              name: 'stitchdevkit',
              includedFiles: [
                {
                  path: 'index.js',
                  digest: badDigest
                    ? '0'.repeat(64)
                    : createHash('sha256')
                        .update('export const accepts = (value) => value.length <= 5;\n')
                        .digest('hex'),
                },
              ],
            },
          ],
        },
      ]),
      value.profile.candidateSha,
    ],
    value.repository,
  );
  value.behaviour.pack = async (destination) => {
    await writeNativeTaskResultSuite(
      path.join(value.transactionRoot, 'native-pack'),
      destination,
      value.profile.version,
      value.profile.candidateSha,
    );
  };
  return value;
}

/** Real native stage boundary, with no forged state or artificial published bytes. */
export async function stageTaskResultProducer(
  value: TransactionFixture,
  note: string,
  sealComposition = true,
) {
  const gate = await runCanonicalRelease(value.profile, value.environment, {
    stopAfterGates: true,
  });
  if (gate.status !== 'gates-passed')
    throw new Error(`task-result-fixture-gate-refused: ${JSON.stringify(gate)}`);
  const tx = createTransactionContext(value.profile, value.environment);
  const gated = await loadOrCreateState(tx);
  const tagObject = await createExactAnnotatedTag(tx);
  const tagged = await transition(tx, gated, 'tagged', {
    tagObject,
    ...(sealComposition
      ? { taskResultCompositionDigest: canonicalDigest(JSON.parse(note)) }
      : {}),
  });
  const workspace = await ensureCandidateWorktree(tx);
  await syncAnnotatedTagToWorkspace(tx, workspace, tagObject);
  const manifest = await packAndStageOrigin(tx, {
    workspace,
    logs: path.join(tx.root, 'logs'),
    privateKeyPem: await readFile(value.profile.privateKeyPath, 'utf8'),
    invocationId: tagged.invocationId,
  });
  await transition(tx, tagged, 'origin-staged', {
    releaseDigest: manifest.releaseDigest,
    suiteDigest: manifest.suiteDigest,
  });
  const statePath = path.join(value.transactionRoot, 'state.json');

  return { tx, statePath, invocationId: tagged.invocationId };
}
