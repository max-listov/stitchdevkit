import type { z } from 'zod';
import { contractGitSha, contractString } from '../contract/node-contract-primitives.ts';
import { contractObject } from '../contract/node-contract-shape.ts';

export const NodeReleaseCommitContract = contractObject({
  sha: contractGitSha(),
  /** The first line of its message. */
  subject: contractString({ min: 1 }),
});
export type NodeReleaseCommit = z.infer<typeof NodeReleaseCommitContract.writer>;
