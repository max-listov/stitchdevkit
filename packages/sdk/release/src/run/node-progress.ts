import path from 'node:path';
import type { probeProcessOwner } from 'stitchkit/process';
import { readUnplannedFailures } from '../../../src/run-failure.ts';
import {
  type NodeRunProgressSnapshot,
  NodeRunProgressSnapshotSchema,
  type RunProgressUnavailableReason,
} from '../../../src/run-progress-contract.ts';
import {
  RunProgressReadError,
  readRunProgressFiles,
} from '../../../src/run-progress-files.ts';
import { accountRunProgressRoot } from '../../../src/run-progress-store.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';

/**
 * Read live and recently finished run progress records from the node's progress store.
 *
 * On a node with a run policy, progress lives beside `run-admissions.json` under
 * `<stateRoot>/run-progress`; on an unmanaged node it lives beside `named-runs` under the current
 * OS account's state root. An unreadable policy, directory or record yields `unavailable` with the
 * reason and detail — never an empty list of runs.
 */
export async function readNodeRunProgress(
  input: {
    profileFile?: string;
    progressRoot?: string;
    now?: () => Date;
    retentionMs?: number;
    probeOwner?: typeof probeProcessOwner;
  } = {},
): Promise<NodeRunProgressSnapshot> {
  const now = input.now ?? (() => new Date());
  const observedAt = now().toISOString();
  const unavailable = (reason: RunProgressUnavailableReason, detail: string) =>
    NodeRunProgressSnapshotSchema.parse({
      status: 'unavailable',
      observedAt,
      reason,
      detail,
    });

  let root = input.progressRoot;
  if (root === undefined) {
    let queueState: Awaited<ReturnType<typeof resolveNodeQueueState>>;
    try {
      queueState = await resolveNodeQueueState(input.profileFile);
    } catch (error) {
      return unavailable(
        'policy-unreadable',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (queueState !== null) {
      root = path.join(queueState.stateRoot, 'run-progress');
    } else {
      try {
        root = await accountRunProgressRoot();
      } catch (error) {
        if (error instanceof RunProgressReadError) {
          return unavailable(error.reason, error.detail);
        }
        return unavailable(
          'store-unreadable',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  try {
    const runs = await readRunProgressFiles(root, {
      now,
      ...(input.retentionMs === undefined ? {} : { retentionMs: input.retentionMs }),
      ...(input.probeOwner === undefined ? {} : { probeOwner: input.probeOwner }),
    });
    const unplannedFailures = await readUnplannedFailures(root, {
      now,
      ...(input.retentionMs === undefined ? {} : { retentionMs: input.retentionMs }),
    });
    return NodeRunProgressSnapshotSchema.parse({
      status: 'ok',
      observedAt,
      runs,
      unplannedFailures,
    });
  } catch (error) {
    if (error instanceof RunProgressReadError) {
      return unavailable(error.reason, error.detail);
    }
    return unavailable(
      'store-unreadable',
      error instanceof Error ? error.message : String(error),
    );
  }
}
