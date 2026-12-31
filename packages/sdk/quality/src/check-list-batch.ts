import { resolveNodeQueueState } from '../../release/src/node/run-policy.ts';
import { type RunBatch, readRunBatches } from '../../release/src/run/run-batch.ts';
import { nodeRunProgressRoot } from '../../release/src/run/run-history.ts';
import { describeShippable, judgeCheckList } from './check-list-release.ts';
import { describeProject } from './project/describe.ts';
import { findTask } from './task-find.ts';

export type BatchWithList = Pick<RunBatch, 'repository' | 'project' | 'list'>;

/** The common lists the open batches of this project name on this machine, each once. */
export async function listsOfOpenBatches(
  cwd: string,
  given?: readonly BatchWithList[],
): Promise<string[]> {
  const node = given === undefined ? await resolveNodeQueueState() : null;
  const batches = given ?? (node === null ? [] : await readRunBatches(node.stateRoot));
  if (batches.length === 0) return [];
  const { project, repository } = await describeProject(cwd);
  return [
    ...new Set(
      batches.flatMap((batch) =>
        batch.list !== null &&
        (batch.repository === repository ||
          (batch.project !== null && batch.project === project))
          ? [batch.list]
          : [],
      ),
    ),
  ];
}

/** Why the open batches of a repository do not let its tree out; `null` when they do, or there is none with a list. */
export async function commonListRefusal(
  root: string,
  input: {
    readonly batches?: readonly BatchWithList[];
    readonly progressRoot?: string;
    readonly say?: (line: string) => void;
  } = {},
): Promise<string | null> {
  const refused: string[] = [];
  for (const named of await listsOfOpenBatches(root, input.batches)) {
    const answer = await judgeCheckList(await findTask(root, named), {
      tree: root,
      progressRoot: input.progressRoot ?? (await nodeRunProgressRoot()),
    });
    const lines = describeShippable(answer);
    if (answer.isShippable) for (const line of lines) input.say?.(line);
    else refused.push(...lines);
  }
  return refused.length === 0 ? null : refused.join('\n');
}
