import {
  captureGateFreshnessProof,
  type GateFreshnessProof,
  recordGateFreshnessProof,
} from '../packages/sdk/src/gate-freshness.ts';
import type { OsAccountLookup } from '../packages/sdk/src/os-account.ts';
import type { GateSelection } from './gate-selection.ts';

/**
 * The tree a whole run proves, for the checkout's freshness receipt (`gate-status`): taken from
 * the run's snapshot before the stages and before it changes hands, so an edit of the checkout
 * meanwhile reads as stale. A selective run proves only what it selected and records nothing.
 */
export async function captureWholeRunProof(input: {
  scope: Pick<GateSelection, 'mode'>;
  checkout: string;
  snapshotRoot: string;
  environment: Readonly<Record<string, string | undefined>>;
}): Promise<GateFreshnessProof | null> {
  if (input.scope.mode !== 'full') return null;
  return captureGateFreshnessProof({
    root: input.checkout,
    snapshotRoot: input.snapshotRoot,
    environment: input.environment,
  });
}

/** Writes the receipt of a green whole run and prints the line that says where, or why not. */
export async function recordWholeRunProof(input: {
  checkout: string;
  proof: GateFreshnessProof;
  environment: Readonly<Record<string, string | undefined>>;
  accountOf?: OsAccountLookup;
}): Promise<{ written: boolean; line: string }> {
  const recorded = await recordGateFreshnessProof({
    root: input.checkout,
    proof: input.proof,
    environment: input.environment,
    ...(input.accountOf === undefined ? {} : { accountOf: input.accountOf }),
  });
  return { written: recorded.written, line: `→ ${recorded.line}` };
}
