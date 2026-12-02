import {
  captureGateFreshnessProof,
  type GateFreshnessProof,
  inspectGateFreshness,
  recordGateFreshnessProof,
} from '../packages/sdk/src/gate-freshness.ts';
import type { OsAccountLookup } from '../packages/sdk/src/os-account.ts';
import type { GateSelection } from './gate-selection.ts';

/**
 * The receipt a green gate run leaves for the tree it proved.
 *
 * A whole run and a selective one both leave a receipt, each under its own mode. A selective run
 * owes the tests its change can reach, which is what a patch version owes, and a release reads the
 * receipt as its proof of the gate, so a patch gated selectively must leave one too. A reader that
 * asks for a whole gate still refuses a selective receipt.
 */
export async function captureRunProof(input: {
  checkout: string;
  snapshotRoot: string;
  environment: Readonly<Record<string, string | undefined>>;
}): Promise<GateFreshnessProof | null> {
  return captureGateFreshnessProof({
    root: input.checkout,
    snapshotRoot: input.snapshotRoot,
    environment: input.environment,
  });
}

/**
 * A selective run never replaces a whole receipt of the same tree: the whole one proves more, and
 * running the lighter gate afterwards must not take that proof away.
 */
export async function recordRunProof(input: {
  scope: Pick<GateSelection, 'mode'>;
  checkout: string;
  proof: GateFreshnessProof;
  environment: Readonly<Record<string, string | undefined>>;
  accountOf?: OsAccountLookup;
}): Promise<{ written: boolean; line: string }> {
  const accountOf = input.accountOf === undefined ? {} : { accountOf: input.accountOf };
  if (input.scope.mode === 'selective') {
    // tolerates: a store that cannot be read has no whole receipt to keep; the selective one is written below, or its own failure is said.
    const whole = await inspectGateFreshness({
      root: input.checkout,
      environment: input.environment,
      ...accountOf,
    }).catch(() => null);
    if (whole?.status === 'fresh')
      return {
        written: true,
        line: `→ gate freshness receipt: the whole-gate receipt of this tree is kept (${whole.receiptPath})`,
      };
  }
  const recorded = await recordGateFreshnessProof({
    root: input.checkout,
    proof: input.proof,
    mode: input.scope.mode,
    environment: input.environment,
    ...accountOf,
  });
  return { written: recorded.written, line: `→ ${recorded.line}` };
}
