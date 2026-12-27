import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import type { NodeUpdateStage } from './contract.ts';
import { formatNodeLoad, isNodeUnderLoad, type NodeLoadSnapshot } from './load-budget.ts';

/** Under a node's state root: one file for each failed update the node still keeps. */
export const NODE_UPDATE_FAILURES_DIRECTORY = 'node-update-failures';

/** How many failures of one stage a node keeps; an older one of that stage is removed. */
export const NODE_UPDATE_FAILURES_KEPT_PER_STAGE = 16;

const MAX_RECORD_BYTES = 1_048_576;

/** `<time>.<stage>.<operation>.log`: the time sorts as text, and no stage holds a dot. */
const RECORD_NAME =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.([a-z-]+)\.[0-9a-f]{8}\.log$/;

export interface NodeUpdateFailure {
  at: Date;
  stage: NodeUpdateStage;
  operationId: string;
  fromVersion: string | null;
  targetVersion: string | null;
  /** Host load measured at failure time, when recorded by the update owner. */
  load?: NodeLoadSnapshot;
  /** The whole cause, as text for the operator of the node. */
  cause: string;
}

/**
 * Files a failed update under the node's state root, beside the ones filed before it.
 *
 * A node used to keep one file that every failure replaced, and the failures are not equally
 * common: a scheduled self-verification runs four times an hour and an install a few times a
 * week. On one node the cause of a refused install was replaced, within six hours, by two
 * self-verifications that ran out of time. So each failure is a file of its own, and what is
 * removed is counted by stage: any number of failures of one stage leaves the records of every
 * other stage where they are. A record opens with one line (when, the stage, the operation,
 * the version the node was on and the one it was moving to) and the cause follows.
 */
export async function recordNodeUpdateFailure(
  stateRoot: string,
  failure: NodeUpdateFailure,
): Promise<string> {
  const directory = path.join(stateRoot, NODE_UPDATE_FAILURES_DIRECTORY);
  /* Only its own directory: a state root that is not there is not this record's to create. */
  await mkdirExactMode(directory, { mode: 0o700, recursive: false }).catch(
    (error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
        throw error;
    },
  );
  const at = failure.at.toISOString();
  const file = path.join(
    directory,
    `${at.replaceAll(':', '-')}.${failure.stage}.${failure.operationId.slice(0, 8)}.log`,
  );
  const loadLine = failure.load
    ? `host-load: ${formatNodeLoad(failure.load)} reason=${isNodeUnderLoad(failure.load) ? 'node-load' : 'normal'}`
    : null;
  await writeFileAtomic(
    file,
    [
      `${at} stage=${failure.stage} operation=${failure.operationId} from=${failure.fromVersion ?? 'none'} target=${failure.targetVersion ?? 'none'}`,
      ...(loadLine === null ? [] : [loadLine]),
      failure.cause,
    ]
      .join('\n')
      .slice(0, MAX_RECORD_BYTES),
    { mode: 0o600 },
  );
  const ofThisStage = (await readdir(directory))
    .filter((name) => RECORD_NAME.exec(name)?.[1] === failure.stage)
    .sort();
  for (const name of ofThisStage.slice(0, -NODE_UPDATE_FAILURES_KEPT_PER_STAGE))
    await rm(path.join(directory, name), { force: true });
  return file;
}
