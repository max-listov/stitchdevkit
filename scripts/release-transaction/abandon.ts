import { rename } from 'node:fs/promises';
import path from 'node:path';
import { GitShaSchema, lstatOrNull, readdirOrEmpty, withFileFence } from 'stitchdevkit';
import { z } from 'zod';
import type { StageCapture } from '../../packages/sdk/release/src/engine/command.ts';
import { checkGateScopeGone } from '../../packages/sdk/release/src/node/release/abandoned-release-transaction-io.ts';
import { ReleaseTransactionStateSchema } from './contract.ts';
import { readRootOwnedFile } from './io.ts';
import { projectCanonicalReleaseTransition } from './publication-projection.ts';

/**
 * Give up on an attempt that never left this machine.
 *
 * A transaction seals `version × candidate × intent` before it runs the gates —
 * which is exactly when the candidate most often needs correcting — and a
 * corrected candidate for the same version is then refused, because the sealed
 * identity no longer matches. The refusal is right; the absence of a way out of
 * it was not. The only working move was to rename the state directory by hand,
 * and the state root already carried five sets of footprints proving people
 * had done just that.
 *
 * Doing it by hand is also unchecked in the place the transaction is supposed
 * to be checked: it runs as root against the directory holding the transition
 * journal, and nothing verifies that the attempt being discarded really
 * published nothing.
 *
 * So abandoning is an operation with a precondition. An attempt that produced a
 * tag object, staged the origin, published a version or promoted a channel is
 * refused: those artifacts exist outside this directory, some of them signed,
 * and what to do about them is a decision rather than a cleanup. Everything
 * else — a candidate that never got past its gates — is moved aside under a
 * name that records what it was, and nothing is deleted.
 */
export const AbandonedTransactionSchema = z.strictObject({
  status: z.literal('abandoned'),
  version: z.string().min(1),
  candidateSha: GitShaSchema,
  boundary: ReleaseTransactionStateSchema.shape.state,
  archivedAt: z.string().min(1),
});
export type AbandonedTransaction = z.infer<typeof AbandonedTransactionSchema>;

/** States that can still be abandoned: nothing outside this directory exists yet. */
const ABANDONABLE: readonly string[] = [
  'candidate-sealed',
  'gates-running',
  'gates-passed',
];

export function describePublishedAttempt(state: {
  state: string;
  tagObject: string | null;
  suiteDigest: string | null;
  channelRevision: number | null;
}): string | null {
  if (state.tagObject !== null) return `a tag object (${state.tagObject})`;
  if (state.suiteDigest !== null) return `a materialized suite (${state.suiteDigest})`;
  if (state.channelRevision !== null) {
    return `a promoted channel (revision ${state.channelRevision})`;
  }
  if (!ABANDONABLE.includes(state.state)) return `state ${state.state}`;
  return null;
}

/** What an attempt of `version` published, or `null` when it can still be set aside. */
export async function publishedByAttempt(input: {
  stateRoot: string;
  version: string;
  expectedUid?: number;
}): Promise<string | null> {
  const state = ReleaseTransactionStateSchema.parse(
    JSON.parse(
      await readRootOwnedFile(
        path.join(input.stateRoot, input.version, 'state.json'),
        1_048_576,
        input.expectedUid ?? 0,
      ),
    ),
  );
  return describePublishedAttempt(state);
}

export async function abandonReleaseTransaction(input: {
  stateRoot: string;
  version: string;
  /** Distinct per archive so two abandonments of one version cannot collide. */
  suffix: string;
  /**
   * Who must own the sealed state, root on a real node.
   *
   * Named rather than assumed because the journal already names it: the same
   * state machine is exercised by tests that do not run as root, and a contract
   * that can only be satisfied by one user is a contract only one environment
   * can check.
   */
  expectedUid?: number;
  /**
   * Where the attempt's publication run is closed, and why. Without a terminal event the run
   * reads as running for as long as the journal is kept, although nothing will move it again.
   */
  publication?: { root: string; reason: string };
  /** Optional command runner override for inspecting a recorded `gate-scope.json`. */
  captureScope?: StageCapture;
}): Promise<AbandonedTransaction> {
  const root = path.join(input.stateRoot, input.version);
  const readState = async () =>
    ReleaseTransactionStateSchema.parse(
      JSON.parse(
        await readRootOwnedFile(
          path.join(root, 'state.json'),
          1_048_576,
          input.expectedUid ?? 0,
        ),
      ),
    );
  /* Verify the directory exists and capture its inode before taking the fence so a missing version fails with ENOENT. */
  await readState();
  const dirBefore = await lstatOrNull(root);
  if (dirBefore === null) {
    const missing = new Error(`ENOENT: ${root}`);
    Object.assign(missing, { code: 'ENOENT' });
    throw missing;
  }
  const fenced = await withFileFence({
    lockFile: path.join(root, 'transaction.lock'),
    action: async (): Promise<AbandonedTransaction> => {
      const dirLive = await lstatOrNull(root);
      if (
        dirLive === null ||
        dirLive.dev !== dirBefore.dev ||
        dirLive.ino !== dirBefore.ino
      ) {
        throw new Error(
          `release-attempt-moved: ${input.version} directory changed before lock verification`,
        );
      }
      const state = await readState();
      const published = describePublishedAttempt(state);
      if (published) {
        throw new Error(
          `release-attempt-published: ${input.version} already produced ${published}. ` +
            'Those artifacts exist outside this directory and some of them are signed, so what ' +
            'happens to them is a decision rather than a cleanup.',
        );
      }
      const gateScope = await checkGateScopeGone({
        dir: root,
        expectedUid: input.expectedUid ?? 0,
        ...(input.captureScope ? { captureScope: input.captureScope } : {}),
      });
      if (!gateScope.ok) {
        throw new Error(
          `release-attempt-gate-scope-active: ${input.version} cannot be abandoned while its recorded gate scope is not proven gone (${gateScope.reason})`,
        );
      }
      const archive = path.join(
        input.stateRoot,
        `abandoned-${input.version}-${state.candidateSha.slice(0, 8)}-${input.suffix}`,
      );
      const existing: string[] = await readdirOrEmpty(input.stateRoot);
      if (existing.includes(path.basename(archive))) {
        throw new Error(`release-attempt-archive-exists: ${archive}`);
      }
      await rename(root, archive);
      if (input.publication)
        await projectCanonicalReleaseTransition({
          publicationRoot: input.publication.root,
          state,
          terminalOutcome: 'superseded',
          occurredAt: new Date().toISOString(),
          detail: input.publication.reason,
        }).catch((error: unknown) => {
          // tolerates: the attempt is set aside either way; a journal that refuses is named, not fatal
          console.error(
            `release-abandon-publication-unrecorded: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      return AbandonedTransactionSchema.parse({
        status: 'abandoned',
        version: input.version,
        candidateSha: state.candidateSha,
        boundary: state.state,
        archivedAt: archive,
      });
    },
  });
  if (!fenced.acquired) {
    if ((await lstatOrNull(root)) === null) {
      const missing = new Error(`ENOENT: ${root}`);
      Object.assign(missing, { code: 'ENOENT' });
      throw missing;
    }
    throw new Error(
      `release-attempt-active: ${input.version} holds transaction.lock; stop the running controller before abandoning`,
    );
  }
  return fenced.value;
}
