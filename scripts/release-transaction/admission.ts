import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { assertCandidateFit } from './candidate-preflight.ts';
import { stageIsPending, type TransactionContext } from './context.ts';
import type { ReleaseTransactionOutcome } from './contract.ts';
import { redactReleaseLog } from './io.ts';
import { recordedReleaseStage } from './journal.ts';
import { identityPreflight } from './signing-identity.ts';
import { deterministicOutcomeState, observeTerminal } from './terminal-records.ts';

/**
 * What the sealed candidate must satisfy before the transaction creates anything:
 * the node holds the headroom, the installation is the sealed one, the signing
 * identity is complete and the candidate is the commit that is checked out and
 * meets the repository's commit rules.
 *
 * This precedes workspace creation and the first install. The coverage runner asks
 * the headroom question for standalone gates too, but a release transaction must
 * not wait until its nested gate reaches that runner: by then it has already
 * cloned, installed and recorded gates-running.
 *
 * It answers with the public key to verify against, or with the outcome that ends
 * the transaction: `identity-incomplete` when the private half is missing, `failed`
 * (at the sealed boundary, recorded under a state derived from the profile alone)
 * for any other refusal.
 */
const AdmissionRefusalSchema = z.object({ candidateSha: z.string(), code: z.string() });

/** Where the last admission refusal of this version is remembered, so a retry is not a new attempt. */
function refusalMarker(tx: TransactionContext): string {
  return path.join(tx.root, 'admission-refusal.json');
}

/**
 * Whether this refusal repeats the one already published for the same candidate. A release
 * that waits for the node — memory, the installation — is refused again on each retry, and
 * each retry seals a fresh profile; publishing every one fills the publication journal with
 * attempts that say the same thing, so a repeat stays on the operator's terminal.
 */
async function repeatsPublishedRefusal(
  tx: TransactionContext,
  code: string,
): Promise<boolean> {
  const previous = await readFile(refusalMarker(tx), 'utf8')
    .then((text) => AdmissionRefusalSchema.safeParse(JSON.parse(text)))
    // tolerates: no remembered refusal, or one that cannot be read, means this one is published
    .catch(() => null);
  return (
    previous?.success === true &&
    previous.data.candidateSha === tx.profile.candidateSha &&
    previous.data.code === code
  );
}

export async function admitTransaction(
  tx: TransactionContext,
  options: { stopAfterGates?: boolean } = {},
): Promise<{ publicKeyPem: string } | ReleaseTransactionOutcome> {
  const { profile, environment } = tx;
  try {
    /*
     * The headroom is what the gates need. A transaction resumed after its gates passed runs
     * none of them again, so it is not refused for memory it will not use.
     */
    const recorded = await recordedReleaseStage({
      root: tx.root,
      candidateSha: profile.candidateSha,
      version: profile.version,
      expectedUid: environment.ownerUid,
    });
    await environment.headroom(profile, {
      gates: recorded === null || stageIsPending(recorded, 'gates-passed'),
    });
    await environment.installationPolicy(profile);
    const identity = await identityPreflight(profile, environment.ownerUid);
    if ('status' in identity) {
      await observeTerminal(
        tx,
        deterministicOutcomeState(profile, 'identity-incomplete'),
        'identity-incomplete',
      );
      return identity;
    }
    await assertCandidateFit(
      profile,
      (argv) => tx.shell.root(argv, profile.repositoryRoot),
      { gatesOnly: options.stopAfterGates === true },
    );
    await rm(refusalMarker(tx), { force: true });
    return identity;
  } catch (error) {
    await mkdirExactMode(tx.root, { mode: 0o751, recursive: true });
    const message = redactReleaseLog(
      error instanceof Error ? error.message : String(error),
    );
    const code = message.split(':', 1)[0] ?? message;
    if (!(await repeatsPublishedRefusal(tx, code))) {
      await observeTerminal(
        tx,
        deterministicOutcomeState(profile, 'failed'),
        'failed',
        message,
      );
      await writeFileExactMode(
        refusalMarker(tx),
        JSON.stringify({ candidateSha: profile.candidateSha, code }),
        { mode: 0o640 },
      );
    }
    return { status: 'failed', boundary: 'candidate-sealed', message };
  }
}
